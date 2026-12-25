/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import path from 'node:path'
import { z } from 'zod'
import { key, type Ticket } from '@superagent-studio/core'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import { FilePushGate, formatDevlogPriors, normalizeDevlogPath, type DevlogStore } from './devlog.ts'
import type { Effects } from './effects.ts'
import type { Followup } from './notices.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import type { MasterSessionMonitor } from './master-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import { defaultCredentialPaths, repositoryCredentialPaths, fileToolTarget, guardAllowPaths, guardDecision, type GuardRole } from './guard.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import { skillEnvPendingDir, SKILL_ENV_GUIDANCE } from './tools/skill-env.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'> & { readonly devlog?: Pick<DevlogStore, 'recall'> }
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'enqueueFollowup' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterMonitor?: MasterSessionMonitor
  readonly masterId: string
  readonly stateDir?: string
  /** Skill environment manifest: protected from every tool, and the reason the prompt names skill_env and run_skill_command. */
  readonly skillEnvFile?: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Prevents a surviving worker or subagent from using the credentials of a different repository deployment. */
  authorizationIssue?(ticket: Ticket): string | undefined
  repositoryMatches?(ticket: Ticket): boolean
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
  /** Controlled skill tools shared with a ticket's subagents, without its report or orchestration tools. */
  skillTools?(ticket?: Ticket): Tool[]
  /** Pluggable decoration & preset policy for executor workers and subagents (e.g., `createDshWorkerPolicy()`). */
  readonly workerPolicy?: WorkerSessionPolicy
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; a worker's subagent owns only skill tools, guidance and limits.
 */
export interface SessionBinding {
  disposers: (() => void)[]
  filePush?: FilePushGate
  scope?: Context
  /** Prompt revision plus enabled Source skill contents; Sources can change without a prompt save. */
  skills?: { revision: number; fingerprint: string; dispose: () => void }
  subagent?: true
}

export interface SessionDecorateHelpers {
  readonly context: Context
  readonly host: SessionsHost
  attach(agent: Agent, binding: SessionBinding): void
  isBound(agent: Agent, binding: SessionBinding): boolean
  promptFor(agent: Agent, bind: boolean): PromptVersion
  bindSkills(binding: SessionBinding, version: PromptVersion): void
  registerTools(agent: Agent, binding: SessionBinding, tools: readonly Tool[]): void
  guardCall(agent: Agent, role: GuardRole, ticket: Ticket | undefined, execution?: { name?: string; arguments?: unknown }): string | undefined
  recordModelRetry(agent: Agent): void
}

export interface WorkerSessionPolicy {
  presetFor(sessionId: string, store: SessionsHost['store']): string | undefined
  decorate(agent: Agent, helpers: SessionDecorateHelpers): Promise<boolean>
}

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `ExecutionService`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  private readonly subscriptions: (() => void)[] = []
  private disposed = false
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    // Keep background retries independent of urgent steers. A missing master is retried, just like a relay.
    host.effects.handle('followup', ({ ticket_id, thread, follow_ups }, requestId) => this.prompt(host.masterId, requestId,
      JSON.stringify({ kind: 'follow_up_batch', ticket_id, thread, follow_ups }),
      { inject: `${follow_ups.length} follow-up(s) already delivered to ticket ${ticket_id} for its worker to decide` }), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    if (this.disposed || this.subscriptions.length) return
    const ctx = this.ctx
    this.subscriptions.push(ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.updateModelHealth()
      this.host.masterMonitor?.onDisposed(agent)
    }))
    this.subscriptions.push(ctx.on('session/event', (session, event) => {
      this.host.masterMonitor?.onSessionEvent(String(session.id), event)
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    }))
    this.subscriptions.push(ctx.on('agent/created', async ({ agent }) => {
      this.host.masterMonitor?.onCreated(agent)
      await this.decorate(agent)
      return undefined
    }))
    this.subscriptions.push(ctx.on('agent/error', ({ agent, turn, step, error }) => {
      this.host.masterMonitor?.onError(agent, turn, step, error)
    }))
    this.subscriptions.push(ctx.on('agent/assistant-stream', ({ agent }) => {
      this.host.masterMonitor?.onStreamActivity(agent)
    }))
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    const presetsScope = ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        if (this.disposed) return
        const agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : this.host.workerPolicy?.presetFor(sessionId, this.host.store)
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    this.subscriptions.push(() => { presetsScope.dispose().catch((error: unknown) => {
      ctx.logger.warn('dsh-superagent could not release the preset scope: %s', String(error))
    }) })
    this.subscriptions.push(ctx.on('agent/status', ({ agent, status }) => {
      this.host.masterMonitor?.onStatus(agent, status)
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    }))
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Only messages that cannot authorize a stop may be injected without waking the main Session. */
  followup(notice: Followup): void {
    if ('message' in notice) this.host.effects.enqueueFollowup(notice)
    else this.relay(notice.id, notice.text)
  }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) {
      if (resolved.error.code === 'session/not-found') return
      throw resolved.error
    }
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      // Zod attaches a non-JSON ~standard validator; DSH requires a detached JSON schema.
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: JSON.parse(JSON.stringify(z.toJSONSchema(schema))),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private helpers(): SessionDecorateHelpers {
    return {
      context: this.ctx,
      host: this.host,
      attach: (agent, binding) => { this.bindings.set(agent, binding) },
      isBound: (agent, binding) => this.bindings.get(agent) === binding,
      promptFor: (agent, bind) => this.promptFor(agent, bind),
      bindSkills: (binding, version) => { this.bindSkills(binding, version) },
      registerTools: (agent, binding, tools) => {
        const register = this.registerTool(agent, binding)
        for (const tool of tools) register(tool.name, tool.description, tool.schema, tool.execute)
      },
      guardCall: (agent, role, ticket, execution) => this.guardCall(agent, role, ticket, execution),
      recordModelRetry: agent => {
        this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
        if (agent.status === 'idle') this.retryHealth.clear(agent.id)
        this.updateModelHealth()
      },
    }
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.disposed || this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    if (!master) {
      await host.workerPolicy?.decorate(agent, this.helpers())
      return
    }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const composed = host.prompts.compose(version.config, 'orchestrator', undefined)
      // Keep Policy last in the orchestrator's composed prompt; skill guidance belongs before it.
      return `[dsh-superagent prompt revision ${version.revision}]\n${host.skillEnvFile ? `${SKILL_ENV_GUIDANCE}\n` : ''}${composed}\n`
    }, complete: true }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of [...host.tools(agent, undefined), ...(host.skillTools?.(undefined) ?? [])]) {
      register(tool.name, tool.description, tool.schema, tool.execute)
    }
    binding.disposers.push(agent.ctx.tools.restrict({ allow: ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill'] }),
      agent.ctx.tools.guard(execution => this.guardCall(agent, 'orchestrator', undefined, execution)))
  }
  private guardCall(agent: Agent, role: GuardRole, ticket: Ticket | undefined, execution?: { name?: string; arguments?: unknown }): string | undefined {
    if (!execution?.name) return undefined
    const settings = this.host.store.settings()
    const stateDir = this.host.stateDir
    const cwd = ticket?.execution?.directory ?? stateDir
    const skillEnvFile = this.host.skillEnvFile ?? (stateDir ? path.join(stateDir, 'credentials', 'skill-env.json') : undefined)
    const skillCredentialPaths = skillEnvFile ? [skillEnvFile, skillEnvPendingDir(skillEnvFile)] : []
    const denied = guardDecision({
      name: execution.name,
      arguments: execution.arguments,
      role,
      cwd,
    }, {
      protectedPaths: [...stateDir ? [stateDir] : [], ...skillCredentialPaths],
      allowPaths: stateDir ? guardAllowPaths(settings, stateDir) : [],
      credentialPaths: [...defaultCredentialPaths(), ...(stateDir ? repositoryCredentialPaths(stateDir) : []), ...skillCredentialPaths],
      blockedCommands: settings.executor.blockedCommands,
      routed: role === 'orchestrator' ? this.routed(agent) : undefined,
    })
    if (denied) return denied
    const devlog = this.host.store.devlog
    if (role === 'worker' && devlog) {
      const target = fileToolTarget({ name: execution.name, arguments: execution.arguments, role, cwd }, process.env, path)
      const binding = this.bindings.get(agent)
      if (binding && target) {
        const rel = normalizeDevlogPath(target, ticket?.execution?.directory)
        const gate = binding.filePush ??= new FilePushGate(file => devlog.recall({ files: [file], limit: 3 }))
        const push = gate.decide(agent.id, [rel])
        if (push) {
          return `Devlog recall for ${push.files.join(', ')}: review these past notes before editing, then repeat the tool call to proceed:\n${formatDevlogPriors(push.priors)}`
        }
      }
    }
    return undefined
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope) return
    const entries = this.host.prompts.skills(version.config)
    const fingerprint = JSON.stringify(entries)
    if (previous?.revision === version.revision && previous.fingerprint === fingerprint) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of entries) {
      const bundled = Object.hasOwn(bundledSkills, name) ? bundledSkills[name as keyof typeof bundledSkills] : undefined
      const description = bundled?.description ?? (content.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, fingerprint, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    const current = this.ctx.agents.get(agent.id)
    if (!current || current === agent) this.retryHealth.forget(agent.id)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** The DSH Context can survive a Runtime stop. Detach listeners before releasing agent bindings. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.agentDelivery.dispose()
    for (const unsubscribe of this.subscriptions.splice(0).reverse()) unsubscribe()
    for (const agent of [...this.bindings.keys()]) this.release(agent)
  }
}
