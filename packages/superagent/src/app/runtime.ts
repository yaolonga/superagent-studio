/** Application composition root and lifecycle manager for dsh-superagent. */
import { stat, readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { currentWorkspaceAttempt } from '../execution/application/workspace-identity.ts'
import { authorizationMessage, authorizeTicket, Engine, key, latestAssignment, liveTicket, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '@superagent-studio/core'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { dingtalkSettings } from '../sources/dingtalk/index.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { WorktreeCleaner } from '../execution/application/cleanup.ts'
import { ExecutionService } from '../execution/application/execution-service.ts'
import { RouteInventory } from '../execution/application/route-inventory.ts'
import { currentDshDefaultModel, ExecutionRouter } from '../execution/application/route-policy.ts'
import { HostedAgentDriver } from '../execution/application/hosted-driver.ts'
import { WorkerSlots } from '../execution/application/slots.ts'
import { DefaultTargetResolver } from '../execution/application/target-resolver.ts'
import { EmbeddedDshDriver } from '../execution/builtin-dsh/driver.ts'
import { createDshWorkerPolicy } from '../execution/builtin-dsh/worker-sessions.ts'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { AgentHost, LocalExecutionGateway } from '@superagent-studio/agent-host/host'
import { ControlToolService } from '../execution/agent-host/tool-service.ts'
import { createBuiltinLocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'
import { ProviderRuntimeInventory, type ProviderRuntimeFilter } from '@superagent-studio/agent-host/providers/runtime-inventory'
import { RemoteNodeRegistry } from '@superagent-studio/agent-host/remote/node-registry'
import { JsonRpcRemoteError } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import { REMOTE_ERROR_CODES } from '@superagent-studio/contracts/remote-protocol'
import { resolveDeploymentGitCredential } from './delivery/git-credentials.ts'
import { DirectClientPool } from '@superagent-studio/agent-host/remote/direct/client-pool'
import { RoutedExecutionGateway } from '@superagent-studio/agent-host/remote/routed-gateway'
import { RemoteWsServer } from '@superagent-studio/agent-host/remote/ws-transport'
import { sourceTrigger, triggerMessage } from '../execution/application/messages.ts'
import { workerSessionId } from '../execution/application/ticket-execution.ts'
import { executionMatchesDeployment } from '../execution/application/repository-origin.ts'
import { downloadTriggerAttachments } from '../sources/inbound-media.ts'
import { readStudioAttachment } from '../sources/studio/attachments.ts'
import { recordAttachmentStatus, type AttachmentResolver } from '../execution/application/attachments.ts'
import { activeCredentials as activeDingTalkCredentials } from '../sources/dingtalk/read.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import { MonitorActivity } from './monitor-activity.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/repo/github/pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { Watchdog } from './watchdog.ts'
import { until } from '../infra/until.ts'
import { MasterSessionMonitor } from './master-health.ts'
import { SemanticWatchdog } from './watchdog/semantic.ts'
import { CiTrials } from './ci-trial/index.ts'
import { feishuSettings } from '../sources/feishu/index.ts'
import { StudioEventBus, bindStudioEventBus, sendStudioAlert } from '../sources/studio/channel.ts'
import { handleStudioIngest, handleStudioStream, handleStudioStreamAck } from '../sources/studio/ingress.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { RepoDeliveryService, readLocalExecutionHead } from './delivery/service.ts'
import { skillEnvTools } from './tools/skill-env.ts'
import { answerFromSource } from './interaction/source-answer.ts'
import { HubDiscoveryClient, type HubNodeInventoryItem } from '@superagent-studio/agent-host/remote/hub-client'
import { remoteConnectionFlags } from '@superagent-studio/contracts/connection-config'
import { authorizeRuntimeExecutionGateway, withRuntimeRemoteAuthorization } from './remote-execution-authorization.ts'
import { resolveRemoteInboundAttachment } from './remote-artifact-path.ts'
import { ArtifactStore } from '@superagent-studio/agent-host/remote/artifacts/store'
import { artifactError, publishArtifactSchema } from '@superagent-studio/agent-host/remote/artifacts/protocol'
import { authorizeRuntimeRemoteExecution } from './remote-execution-authorization.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `ExecutionService`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly artifacts: ArtifactStore
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: ExecutionService
  private readonly activity = new MonitorActivity()
  private readonly runningTicketIds!: () => string[]
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly masterMonitor: MasterSessionMonitor
  readonly watchdog: Watchdog
  readonly semanticWatchdog: SemanticWatchdog
  readonly ciTrials: CiTrials
  readonly cleaner: WorktreeCleaner
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly router: ExecutionRouter
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  private recovering?: Promise<void>
  private readonly providerInventory: ProviderRuntimeInventory
  readonly remoteRegistry: RemoteNodeRegistry
  private remoteSync: Promise<void> = Promise.resolve()
  private remoteWsServer?: { server: RemoteWsServer; key: string }
  private readonly directClients: DirectClientPool
  private hubDiscovery?: HubDiscoveryClient
  private hubDiscoveryKey?: string
  private readonly studioBus: StudioEventBus
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const artifacts = this.artifacts = new ArtifactStore(store.db, join(machine.stateDir, 'remote-artifacts'))
      this.studioBus = new StudioEventBus(join(machine.stateDir, 'studio-events.json'))
      bindStudioEventBus(this.studioBus)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const dingtalk = () => !!this.sources?.instance('dingtalk')?.enabled
      const gitea = () => setup.configured() && setup.deployment.provider === 'gitea'
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu, dingtalk, gitea)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const deploymentOf = () => (setup.configured() ? setup.deployment : undefined)
      const policy = () => settingsPolicy(store.settings(), sources)
      const authorizationIssue = (ticket: Ticket) => {
        const basis = ticket.mandate?.basis
        const decision = authorizeTicket(ticket, policy(), basis?.source && basis.scope ? undefined : store.triggers.get(ticket.origin.triggerId))
        return decision.state === 'allowed' ? undefined : authorizationMessage(decision)
      }
      const repositoryMatches = (ticket: Ticket) => executionMatchesDeployment(ticket, store.triggers.get(ticket.origin.triggerId), deploymentOf())
      // Local start is authorized before AgentHost persists its Attempt. Remote callbacks must also own that Attempt.
      const dispatchIssue = (ref: AttemptRef, ticket = store.tickets.get(ref.scope.ticketId)) => {
        const assignment = ticket && latestAssignment(ticket)
        if (this.lifetime.aborted || !ticket || !liveTicket(ticket) || assignment?.id !== ref.scope.assignmentId || assignment.state === 'ended') {
          return 'Assignment is no longer active'
        }
        return repositoryMatches(ticket) ? authorizationIssue(ticket) : 'Ticket repository is unknown or differs from this Profile'
      }
      const authorizedAttempt = (ref: AttemptRef, running = false) => {
        const ticket = store.tickets.get(ref.scope.ticketId)
        if (!ticket || dispatchIssue(ref, ticket) || !currentWorkspaceAttempt(store.execution, ref)
          || (running && latestAssignment(ticket)?.state !== 'running')) return undefined
        return ticket
      }
      const inboundDirectory = (ref: AttemptRef) => {
        const ticket = authorizedAttempt(ref)
        if (!ticket) throw artifactError('ATTEMPT_INVALID', 'Current execution and mandate must authorize artifact download')
        return ticket.execution?.directory
      }
      const ciTrials = this.ciTrials = new CiTrials({ store, deployment: deploymentOf, policy: () => {
        const source = sources.instance('github')
        return source?.enabled && source.config.observeCi === true ? store.settings().executor.ciTrial : undefined
      }, paused: () => this.closing() || this.paused(), report })
      const resources: ResourceHost = { store, artifacts, ciTrials, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize,
        dingtalkPageSize: () => dingtalkSettings(sources).readPageSize, sourceLink: link,
        get execution() { return runtime.executor.legacyReader } }
      const masterHealth = board.claim('master', { state: 'ready', detail: '主 Session 初始化中' })
      const masterMonitor = this.masterMonitor = new MasterSessionMonitor({
        masterId,
        health: masterHealth,
        getAgent: id => ctx.agents.get(id),
        closing: () => this.closing(),
      })
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterMonitor, masterId,
        stateDir: machine.stateDir, lifetime: this.lifetime,
        skillEnvFile: machine.skillEnvFile,
        closing: () => this.closing(), environment,
        repositoryMatches, authorizationIssue,
        tools: (agent, ticket) => {
          if (!ticket) return mainTools(this.toolHost, agent)
          const workerId = workerSessionId(ticket.id)
          return executorTools(this.toolHost, ticket, { isCurrent: () => {
            const current = store.tickets.get(ticket.id)
            return String(agent.id) === workerId && !!current && liveTicket(current) && !authorizationIssue(current)
          } })
        },
        // A worker's subagents get these tools too, bound to the same Ticket rather than inheriting control tools.
        skillTools: ticket => skillEnvTools({ file: machine.skillEnvFile, stateDir: machine.stateDir, subprocess: ctx.subprocess, lifetime: this.lifetime },
          ticket ? 'worker' : 'orchestrator', () => ticket ? store.tickets.get(ticket.id)?.execution?.directory : undefined),
        workerPolicy: createDshWorkerPolicy() })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged, recheckAuthorizations: () => this.engine.recheckAuthorizations() }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() },
        onExecutorSaved: () => { void this.syncRemoteWsServer() } })
      const workerHealth = board.claim('worker')
      let dshDriver: EmbeddedDshDriver
      let hostedDriver: HostedAgentDriver
      this.runningTicketIds = () => [...dshDriver.runningTicketIds(), ...(hostedDriver?.runningTicketIds() ?? [])]
      const slots = new WorkerSlots(this.runningTicketIds, () => store.settings().executor.maxWorkers)
      const resolveAttachments: AttachmentResolver = (ticket, trigger, text, workDir, signal, contextOnly, onStatus) =>
        downloadTriggerAttachments({
          trigger, text, workDir, signal, contextOnly, commands,
          dingtalk: activeDingTalkCredentials(),
          readStudioAttachment: id => readStudioAttachment(machine.stateDir, id),
          onStatus: items => {
            recordAttachmentStatus(store, ticket, items)
            onStatus?.(items)
          },
        })
      dshDriver = new EmbeddedDshDriver({ context: ctx, get engine() { return runtime.engine }, store, effects, health: workerHealth, machine,
        get deployment() { return deploymentOf() }, slots, authorizationIssue, ownsTicket: ticketId => store.execution.listRunsForTicket(ticketId).length === 0,
        lifetime: this.lifetime, sessions, prompts, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger), resolveAttachments, masterId })

      const controlToolService = new ControlToolService({
        store,
        ledger: store.execution,
        get executorToolsHost() { return runtime.toolHost },
        stateDir: machine.stateDir,
        skillEnvFile: machine.skillEnvFile,
        subprocess: ctx.subprocess,
        lifetime: this.lifetime,
        repositoryMatches, authorizationIssue,
      })
      const localProviders = createBuiltinLocalProviderCatalog()
      const agentRegistry = new DefaultAgentRegistry()
      const adapterHost = {
        stateDir: machine.stateDir,
        toolsForTicket: (ticketId: string) => {
          const t = store.tickets.get(ticketId)
          return t ? controlToolService.toolsFor(t).schemas : []
        },
        environmentForTicket: (ticketId: string) => {
          const t = store.tickets.get(ticketId)
          return t ? Object.fromEntries(environment(t).map(v => [v.key, v.value])) : {}
        },
      }
      for (const provider of localProviders.list()) {
        agentRegistry.register(provider.createAdapter(adapterHost))
      }
      const providerRuntimes = this.providerInventory = new ProviderRuntimeInventory(localProviders, agentRegistry.list(), {
        stateDir: machine.stateDir, signal: this.lifetime,
      })
      const targetResolver = new DefaultTargetResolver({
        registry: agentRegistry,
        supportsNodeOptionOverrides: id => this.remoteRegistry.getNode(id)?.nodeOptionOverridesVersion === 1,
        resolveProviderOptions: (id, settings, placement) => localProviders.resolveOptions(id, settings.executor, placement),
        resolveProviderOverrides: (id, settings) => localProviders.explicitOptions(id, settings.executor),
      })
      const agentHost = new AgentHost({
        ledger: store.execution,
        registry: agentRegistry,
        toolService: controlToolService,
        verifyConfigRevision: true,
        canRecoverCommand: cmd => {
          if (cmd.kind === 'cancel') return { ok: true }
          if (this.closing()) return { ok: false, code: 'HOST_CLOSING', reason: 'Execution command recovery aborted because host is stopping' }
          if (this.paused()) return { ok: false, code: 'PROFILE_PAUSED', reason: 'Execution command recovery deferred while Profile is paused' }
          const ticket = store.tickets.get(cmd.ref.scope.ticketId)
          if (!ticket || !liveTicket(ticket)) {
            return { ok: false, code: 'TICKET_NOT_LIVE', reason: `Ticket ${cmd.ref.scope.ticketId} is no longer live` }
          }
          const latestAsg = latestAssignment(ticket)
          if (!latestAsg || latestAsg.id !== cmd.ref.scope.assignmentId || (latestAsg.state !== 'pending' && latestAsg.state !== 'running')) {
            return { ok: false, code: 'ASSIGNMENT_INVALID', reason: `Assignment ${cmd.ref.scope.assignmentId} is no longer active` }
          }
          const origin = store.triggers.get(ticket.origin.triggerId)
          if (!executionMatchesDeployment(ticket, origin, deploymentOf())) {
            return { ok: false, code: 'ORIGIN_MISMATCH', reason: 'Ticket repository is unknown or differs from this Profile' }
          }
          const issue = authorizationIssue(ticket)
          if (issue) return { ok: false, code: 'MANDATE_INVALID', reason: issue }
          if (cmd.kind === 'start') {
            const planCheck = targetResolver.resolve({
              settings: store.settings(),
              ticket,
              promptRevision: cmd.spec.brief.prompt.revision,
              promptDigest: cmd.spec.brief.prompt.digest,
              skillsDigest: '',
              priorTarget: cmd.spec.target,
            })
            if (!planCheck.ok) {
              return { ok: false, code: planCheck.error.code, reason: planCheck.error.message }
            }
            if (planCheck.plan.requirements.allowInternalSubagents !== cmd.spec.requirements.allowInternalSubagents) {
              return { ok: false, code: 'POLICY_CHANGED', reason: 'Executor subagent policy changed before command recovery' }
            }
            if (planCheck.plan.target.configRevision !== cmd.spec.target.configRevision) {
              return { ok: false, code: 'CONFIG_MISMATCH', reason: 'Executor runtime settings changed before command recovery' }
            }
          }
          return { ok: true }
        },
        resolveRuntime: async (runtimeId, { target: { providerId } }) => {
          // A ticket can arrive before the panel has probed this CLI.
          const status = await providerRuntimes.refreshIfStale(providerId)
          return localProviders.resolveRuntime(providerId, runtimeId, store.settings().executor, {
            stateDir: machine.stateDir,
            cachedBinaryPath: () => status?.state === 'available' ? status.binaryPath ?? null : null,
          })
        },
        resolveBinding: (ref, bindingId) => {
          // A slow CLI probe may finish after the assignment was withdrawn.
          const issue = dispatchIssue(ref)
          if (issue) throw new Error(issue)
          return hostedDriver.getBinding(bindingId.replace(/^bind-/, ''))
        },
      })
      const localGateway = new LocalExecutionGateway(agentHost)
      this.remoteRegistry = new RemoteNodeRegistry({
        ...(machine.profileId ? { owner: { controllerId: this.masterId, profileId: machine.profileId } } : {}),
        directBindings: { initial: store.get(KV.runtime.directClients) ?? [], save: entries => store.set(KV.runtime.directClients, entries) },
        onControlCall: async (nodeId, request, requestSignal) => {
          return withRuntimeRemoteAuthorization({
            controllerId: this.masterId,
            nodeId,
            profileId: machine.profileId,
            attempt: store.execution.getAttempt(request.ref.attemptId),
            ref: request.ref,
            action: 'callback',
          }, async () => {
            const binding = hostedDriver.getBinding(request.ref.attemptId)
            if (!binding) {
              return {
                callId: request.callId,
                state: 'denied',
                error: { code: 'BINDING_NOT_FOUND', message: `No active tool binding for attempt ${request.ref.attemptId}`, phase: 'tool', retryable: false },
              }
            }
            const controller = new AbortController()
            const onAbort = () => controller.abort()
            const onRequestAbort = () => controller.abort(requestSignal.reason)
            this.lifetime.addEventListener('abort', onAbort, { once: true })
            requestSignal.addEventListener('abort', onRequestAbort, { once: true })
            if (this.lifetime.aborted) onAbort()
            if (requestSignal.aborted) onRequestAbort()
            try {
              return await controlToolService.invoke(
                { kind: 'agent-host', ref: request.ref, bindingId: binding.bindingId, deadline: request.deadline },
                binding,
                request,
                controller.signal,
              )
            } finally {
              this.lifetime.removeEventListener('abort', onAbort)
              requestSignal.removeEventListener('abort', onRequestAbort)
            }
          }, decision => ({
            callId: request.callId,
            state: 'denied',
            error: { code: decision.code, message: decision.message, phase: 'tool', retryable: false },
          }))
        },
        onGitCredential: async (nodeId, params, requestSignal) => {
          const decision = authorizeRuntimeRemoteExecution({
            controllerId: this.masterId,
            nodeId,
            profileId: machine.profileId,
            attempt: store.execution.getAttempt(params.ref.attemptId),
            ref: params.ref,
            action: 'callback',
          })
          if (!decision.allowed) {
            throw new JsonRpcRemoteError({
              code: REMOTE_ERROR_CODES.UNAUTHORIZED,
              message: decision.message,
              data: { code: decision.code, message: decision.message, phase: 'prepare', retryable: false },
            })
          }
          const requireDeployment = () => {
            const deployment = deploymentOf()
            if (!deployment || !authorizedAttempt(params.ref)) {
              const message = 'Current execution and mandate must authorize scoped Git credentials'
              throw new JsonRpcRemoteError({ code: REMOTE_ERROR_CODES.UNAUTHORIZED, message,
                data: { code: 'ATTEMPT_INVALID', message, phase: 'prepare', retryable: false } })
            }
            return deployment
          }
          const deployment = requireDeployment()
          const controller = new AbortController()
          const onAbort = () => controller.abort()
          const onRequestAbort = () => controller.abort(requestSignal.reason)
          this.lifetime.addEventListener('abort', onAbort, { once: true })
          requestSignal.addEventListener('abort', onRequestAbort, { once: true })
          if (this.lifetime.aborted) onAbort()
          if (requestSignal.aborted) onRequestAbort()
          try {
            const credential = await resolveDeploymentGitCredential(deployment, params, controller.signal)
            controller.signal.throwIfAborted()
            if (requireDeployment() !== deployment) throw new Error('Profile deployment changed during credential resolution')
            return credential
          } finally {
            this.lifetime.removeEventListener('abort', onAbort)
            requestSignal.removeEventListener('abort', onRequestAbort)
          }
        },
        artifactUploads: {
          store: artifacts,
          authorize: (nodeId, ref) => {
            const decision = authorizeRuntimeRemoteExecution({ controllerId: this.masterId, nodeId,
              profileId: machine.profileId, attempt: store.execution.getAttempt(ref.attemptId), ref, action: 'callback' })
            if (!decision.allowed) throw artifactError(decision.code, decision.message)
            if (!authorizedAttempt(ref, true)) {
              throw artifactError('ATTEMPT_INVALID', 'Current execution and mandate must authorize artifact upload')
            }
          },
        },
        resolveArtifactDownload: (nodeId, params) => {
          const { ref, path } = params
          const decision = authorizeRuntimeRemoteExecution({ controllerId: this.masterId, nodeId,
            profileId: machine.profileId, attempt: store.execution.getAttempt(ref.attemptId), ref, action: 'read' })
          if (!decision.allowed) throw artifactError(decision.code, decision.message)
          return resolveRemoteInboundAttachment(inboundDirectory(ref), path)
        },
        onArtifactFetch: async (nodeId, params) => {
          return withRuntimeRemoteAuthorization({
            controllerId: this.masterId,
            nodeId,
            profileId: machine.profileId,
            attempt: store.execution.getAttempt(params.ref.attemptId),
            ref: params.ref,
            action: 'read',
          }, async () => {
            const requested = resolveRemoteInboundAttachment(inboundDirectory(params.ref), params.path)
            const file = await stat(requested)
            if (file.size > 2 * 1024 * 1024) throw artifactError('ARTIFACT_TOO_LARGE', 'Upgrade the node for binary attachment download')
            const contentBase64 = (await readFile(requested)).toString('base64')
            inboundDirectory(params.ref)
            return { fileName: basename(requested), contentBase64 }
          }, decision => { throw new Error(`${decision.code}: ${decision.message}`) })
        },
      })
      this.directClients = new DirectClientPool(this.remoteRegistry, this.lifetime)
      const routedGateway = new RoutedExecutionGateway(localGateway, this.remoteRegistry, store.execution)
      const gateway = authorizeRuntimeExecutionGateway({
        gateway: routedGateway, dispatchIssue,
        ledger: store.execution,
        controllerId: this.masterId,
        profileId: machine.profileId,
      })
      hostedDriver = new HostedAgentDriver({
        targetResolver, authorizationIssue,
        context: ctx,
        get engine() { return runtime.engine },
        store,
        effects,
        health: workerHealth,
        machine,
        controllerId: this.masterId,
        get deployment() { return deploymentOf() },
        lifetime: this.lifetime,
        sessions,
        prompts,
        slots,
        gateway,
        registry: agentRegistry,
        toolNamesForTicket: (ticket, remote) => controlToolService.toolsFor(ticket, remote).schemas.map(s => s.name),
        toolSchemasForTicket: (ticket, remote) => [
          ...controlToolService.toolsFor(ticket, remote).schemas.map(s => ({
            name: s.name, description: s.description, parameters: s.parameters as Record<string, never>,
          })),
          ...(remote ? [publishArtifactSchema] : []),
        ],
        resolveAttachments,
        closing: () => this.closing(),
        paused: () => this.paused(),
        environment,
        sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger),
      })
      const routeInventory = new RouteInventory({
        providers: agentRegistry.list(),
        refreshLocal: async id => providerRuntimes.refreshIfStale(id),
        local: id => providerRuntimes.status(id),
        liveNode: id => this.remoteRegistry.liveNode(id),
        runningNodes: () => [...dshDriver.runningTicketIds().map(() => 'self'), ...hostedDriver.runningTicketIds().flatMap(id => {
          const node = store.tickets.get(id)?.executionRoute?.nodeId ?? store.execution.listRunsForTicket(id).at(-1)?.target.nodeId
          return node ? [node] : []
        })],
        hasImages: trigger => [trigger, repliedTo({ store, sources }, trigger)].some(entry =>
          entry && !!sources.threadContext(entry)?.images(entry.text).length),
      })
      const executor = this.executor = new ExecutionService({
        routeInventory,
        embedded: dshDriver,
        hosted: hostedDriver,
        settings: () => store.settings(),
        ledger: store.execution,
        routeOfTicket: ticketId => store.tickets.get(ticketId)?.executionRoute,
        onRecover: () => agentHost.recoverCommands().then(() => undefined),
        onShutdown: () => agentHost.shutdown(),
      })
      const router = this.router = new ExecutionRouter(ctx, () => store.settings(), routeInventory, this.lifetime)
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects, router,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, artifacts, authorizationIssue, paused: () => this.paused(),
        onSent: message => this.activity.sent(message),
        relay: (id, text) => sessions.relay(id, text) })
      const { assessor } = this
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          store.afterCommit(() => this.activity.domain(store, event))
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.followup(followup)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository, setup.deployment.gitea?.baseUrl)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      this.semanticWatchdog = new SemanticWatchdog({
        store, controllerId: masterId, profileId: machine.profileId, paused: () => this.closing() || this.paused(),
        authorized: ticket => !authorizationIssue(ticket),
        stream: options => ctx.llm.stream(options), report: () => report('Read-only Watchdog evaluation unavailable'),
      })
      this.watchdog = new Watchdog({
        onPatrol: (tickets, state) => { void this.semanticWatchdog.patrol(tickets, state) },
        onAlert: incident => {
          if (!machine.profileId || !sources.channelAllowed({ source: 'studio', address: { projectId: machine.profileId } })) return
          sendStudioAlert(machine.profileId, {
            kind: incident.kind,
            incidentId: incident.id,
            level: incident.level,
            text: incident.detail,
            ...(incident.ticketId ? { ticketId: incident.ticketId } : {}),
          }, runtime.studioBus)
        },
        checkMaster: (nowMs, stallMs) => masterMonitor.findings(nowMs, stallMs),
        store, health: board.claim('watchdog'),
        paused: () => this.paused(),
        relay: (id, text) => sessions.relay(id, text),
        intervalMs: () => store.settings().executor.watchdogMinutes * 60_000,
      })
      const cleaner = this.cleaner = new WorktreeCleaner({
        store,
        stateDir: machine.stateDir,
        paused: () => this.closing() || this.paused(),
        removeRemote: async ticket => {
          const nodeId = ticket.executionRoute?.nodeId
          const profileId = machine.profileId
          if (!nodeId || nodeId === 'self' || !profileId || !this.remoteRegistry?.getPeer(nodeId)) return false
          const remoteAttempt = [...store.execution.listAttemptsForTicket(ticket.id)]
            .reverse()
            .find(attempt => attempt.scope.nodeId === nodeId && !!attempt.observation.workspaceDirectory)
          const remoteDir = remoteAttempt?.observation.workspaceDirectory
          if (!remoteDir) return false
          const result = await this.remoteRegistry.removeWorkspace(nodeId, {
            controllerId: this.masterId,
            profileId,
            ticketId: ticket.id,
            directory: remoteDir,
            force: false,
          })
          return result.removed
        },
      })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)); void cleaner.tick().catch(report) }
      const receive = (trigger: Trigger) => {
        const result = engine.receive(trigger)
        if (result === 'stored') {
          try { ciTrials.onTrigger(trigger) } catch (error) { report(error) }
        }
        return result
      }
      const passes = this.passes = new Passes({ engine: { receive, evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger),
        answerAttentionFromSource: (source, request) => answerFromSource({ configured: () => setup.configured(), closing: () => this.closing(),
          get deployment() { return setup.deployment }, settings: () => store.settings(), sources, tickets: store.tickets, triggers: store.triggers,
          engine, requestPass: () => { passes.request() } }, source, request) }
      const delivery = new RepoDeliveryService({
        store, authorizationIssue,
        context: () => runtime.context({ kind: 'github', health: ['github'] }),
        readLocalHead: readLocalExecutionHead,
      })
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, router,
        delivery,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  async providerRuntimes(refresh = false, filter?: ProviderRuntimeFilter) {
    return { providers: await this.providerInventory.list(refresh, filter) }
  }
  private syncRemoteWsServer(): Promise<void> {
    const operation = this.remoteSync.then(() => this.applyRemoteConnections())
    this.remoteSync = operation.catch(error => {
      this.ctx.logger.warn('remote connections failed to synchronize: %s', String(error))
    })
    return operation
  }

  private async applyRemoteConnections(): Promise<void> {
    if (this.closingFlag) return
    const cfg = this.store.settings().executor.remoteServer
    const envPort = Number(process.env.REMOTE_WS_PORT ?? process.env.DSH_SUPERAGENT_REMOTE_WS_PORT)
    const legacyEnabled = cfg?.enabled ?? (Number.isInteger(envPort) && envPort > 0)
    const mode = cfg?.mode ?? 'server'
    const host = cfg?.host || process.env.REMOTE_WS_HOST || process.env.DSH_SUPERAGENT_REMOTE_WS_HOST || '127.0.0.1'
    const port = cfg?.port ?? envPort
    const rawTokens = cfg?.tokens ?? (process.env.REMOTE_WS_TOKENS ?? process.env.DSH_SUPERAGENT_REMOTE_TOKENS ?? '')
      .split(/[\s,]+/).map(token => token.trim()).filter(Boolean)
    const nodeCredentials = cfg?.nodeCredentials ?? []
    const hub = cfg?.hub
    const connectionFlags = remoteConnectionFlags({ ...cfg, enabled: legacyEnabled, mode })
    const listenEnabled = connectionFlags.server
    const hubEnabled = connectionFlags.hub
    const serverKey = listenEnabled && Number.isInteger(port) && port > 0
      ? JSON.stringify({ host, port, rawTokens, nodeCredentials }) : ''
    const hubKey = hubEnabled && hub?.endpointUrl && hub.token ? JSON.stringify({ endpointUrl: hub.endpointUrl, token: hub.token }) : ''

    if (this.closingFlag) return

    if (this.remoteWsServer?.key !== serverKey) {
      const previous = this.remoteWsServer
      this.remoteWsServer = undefined
      if (previous) await previous.server.stop().catch(() => {})
      if (serverKey && !this.closingFlag) {
        const server = new RemoteWsServer({ host, port, ...(rawTokens.length ? { authTokens: rawTokens } : {}),
          ...(nodeCredentials.length ? { nodeCredentials } : {}), registry: this.remoteRegistry })
        this.remoteWsServer = { server, key: serverKey }
        await server.start().catch(error => {
          this.ctx.logger.warn('remote ws server failed to start: %s', String(error))
          if (this.remoteWsServer?.server === server) this.remoteWsServer = undefined
        })
      }
    }

    if (this.closingFlag) return
    this.directClients.sync(cfg)
    if (this.hubDiscovery && this.hubDiscoveryKey !== hubKey) {
      this.hubDiscovery.stop()
      this.hubDiscovery = undefined
      this.hubDiscoveryKey = undefined
    }
    if (!this.hubDiscovery && hubKey && hub) {
      const discovery = new HubDiscoveryClient({
        endpointUrl: hub.endpointUrl,
        token: hub.token,
        registry: this.remoteRegistry,
        ...(this.machine.profileId ? { profileId: this.machine.profileId } : {}),
      })
      this.hubDiscovery = discovery
      this.hubDiscoveryKey = hubKey
      discovery.start()
    }
  }

  private async stopRemoteConnections(): Promise<void> {
    // An in-flight listener start must finish before closing it. Queued config
    // changes observe closingFlag and cannot create new connection paths.
    await this.remoteSync
    const server = this.remoteWsServer?.server
    this.remoteWsServer = undefined
    this.directClients.stop()
    this.hubDiscovery?.stop()
    this.hubDiscovery = undefined
    this.hubDiscoveryKey = undefined
    try { await server?.stop() } catch (error) {
      this.ctx.logger.warn('remote ws server failed to stop: %s', String(error))
    } finally { this.remoteRegistry.clear() }
  }

  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(this.activity.listen(this.ctx), registerHttp(this.ctx, this.httpHost()))
    void this.ciTrials.recover()
    if (this.closing()) return
    void this.syncRemoteWsServer()
    this.providerInventory.warm()
    const configured = await this.setup.run(this.store.settings())
    if (this.closing()) return
    if (!configured) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    if (this.closing()) return
    this.masterMonitor.markInitialized()
    for (const id of this.settings.syncable()) {
      await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
      if (this.closing()) return
    }
    this.engine.recheckAuthorizations()
    const recovery = this.executor.recover().then(async () => {
      if (!this.closing()) await this.executor.resume()
    }).finally(() => {
      if (this.recovering === recovery) this.recovering = undefined
    })
    this.recovering = recovery
    await recovery
    if (this.closing()) return
    this.passes.start()
    this.effects.start()
    this.watchdog.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  async recoverMasterSession(): Promise<{ recovered: true; status: 'idle' | 'running' }> {
    if (this.closing() || this.lifetime.aborted) throw new Error('Orchestrator is stopping')
    const existing = this.ctx.agents.get(this.masterId as SessionId)
    if (existing && existing.status === 'running') {
      existing.cancel({ kind: 'user' }, { keepInbox: true })
      const idle = await until(existing.whenIdle(), this.lifetime, 3000)
      if (this.closing() || this.lifetime.aborted) throw new Error('Orchestrator is stopping')
      // whenIdle also follows newly woken work. A healthy replacement turn may already be running.
      if (idle === false && this.ctx.agents.get(this.masterId as SessionId) === existing && this.masterMonitor.snapshot().state !== 'ready') {
        throw new Error('主 Session 仍未响应，3 秒内未能确认恢复。请稍后检查运行状态。')
      }
    }
    const agent = await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    if (this.closing() || this.lifetime.aborted) throw new Error('Orchestrator is stopping')
    this.masterMonitor.markRecovered()
    this.passes.request()
    this.watchdog.tick(true)
    return { recovered: true, status: agent.status }
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, artifacts, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, sourceLinks, setup, passes } = this
    return { store, artifacts, commands: this.commands, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, sourceLinks,
      monitorActivity: this.activity, runningTicketIds: this.runningTicketIds,
      watchdog: this.watchdog, recoverMasterSession: () => runtime.recoverMasterSession(), get ready() { return runtime.ready }, get lastPassAt() { return passes.lastPassAt },
      retryArtifact: (ticketId, receiptId) => this.outbox.retryArtifact(ticketId, receiptId),
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog(),
      dshDefaultModel: () => currentDshDefaultModel(this.ctx),
      previewDispatch: (sample, signal) => this.router.preview(sample, signal),
      executionProviders: () => runtime.providerInventory.registrations(),
      providerRuntimes: (refresh, filter) => runtime.providerRuntimes(refresh, filter),
      remoteNodes: refresh => refresh ? runtime.remoteRegistry.refreshAllNodes() : runtime.remoteRegistry.listNodes(),
      readManagementPreview: (query, signal) => runtime.remoteRegistry.readManagementPreview(query, signal),
      actOnManagement: (query, signal) => runtime.remoteRegistry.actOnManagement(query, signal),
      directClients: () => runtime.directClients.statuses(runtime.store.settings().executor.remoteServer),
      hubNodes: (): HubNodeInventoryItem[] => runtime.hubDiscovery?.listInventory() ?? [],
      streamStudio: (headers, url, res) => {
        const bus = runtime.studioBus
        if (!bus) return { status: 404, body: { error: 'Studio event stream bus unavailable' } }
        const outcome = handleStudioStream({ sources, bus }, headers, url, res)
        if (outcome === 'streaming') {
          const instance = sources.instance<{ ingestSecret?: string }>('studio')
          if (instance?.enabled && instance.config.ingestSecret) {
            sources.healthEntries(['studio']).get('studio')?.set({ state: 'ready', detail: 'Studio handoff stream ready', at: new Date().toISOString() })
          }
        }
        return outcome
      },
      ackStudioStream: (headers, rawBody) => {
        const bus = runtime.studioBus
        if (!bus) return { status: 404, body: { error: 'Studio event stream bus unavailable' } }
        return handleStudioStreamAck({ sources, bus }, headers, rawBody)
      },
      ingestStudio: async (headers, rawBody) => {
        const outcome = await handleStudioIngest({
          stateDir: runtime.machine.stateDir,
          sources,
          receive: trigger => runtime.receive(trigger),
          describeThread: (key, label) => {
            store.threads.describe(key, { label, facts: { source: { value: { zh: 'Studio 助手', en: 'Studio assistant' } } } })
          },
        }, headers, rawBody)
        if (outcome.status === 200) {
          const instance = sources.instance<{ ingestSecret?: string }>('studio')
          if (instance?.enabled && instance.config.ingestSecret) {
            sources.healthEntries(['studio']).get('studio')?.set({ state: 'ready', detail: 'Studio handoff stream ready', at: new Date().toISOString() })
          }
        }
        return outcome
      } }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; this.watchdog.stop(); const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const masterAgent = this.ctx.agents.get(this.masterId as SessionId)
      masterAgent?.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.recovering ?? Promise.resolve(), this.ciTrials.stop(), this.semanticWatchdog.stop(),
        this.cleaner.drain(), this.effects.drain(), this.executor.cancelWorkers(), ...masterAgent ? [masterAgent.whenIdle()] : []])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      bindStudioEventBus(undefined)
      await this.ctx.sessionPersistence.flush()
    } finally {
      await this.stopRemoteConnections()
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
