/** A fresh, supervised CLI process and MCP bridge for each ACP prompt. */
import { randomUUID } from 'node:crypto'
import { delimiter, isAbsolute } from 'node:path'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { agentVariables, withoutDirectory, workerBin } from '../../../infra/environment.ts'
import { startMcpBridge, type McpBridgeHandle } from '../../agent-host/mcp-bridge.ts'
import { requireWorkerProcessTree, spawnProcessTree, type ManagedProcess } from '../../agent-host/process-tree.ts'
import { structuredExecutionError } from '../../application/transient-error.ts'
import type {
  AgentAdapter, AgentHostServices, AgentOpenSpec, AgentProvider, AgentRuntime, AgentSession, AttemptObservation,
  ConversationRef, ExecutionError, ExecutionEventPayload, ExecutionTurn, InputReceipt,
  JsonValue, RecoveryObservation, RuntimeProbe,
} from '../../contracts/hosted.ts'
import type { LocalProviderAdapterHost } from '../shared/registration.ts'
import { ACP_CAPABILITIES } from '../shared/cli-capabilities.ts'
import { formatExternalAgentTurnPrompt, validateTurnImages } from '../shared/turn-prompt.ts'
import type { AcpCliProvider, AcpLaunch } from './catalog.ts'
import { probeAcpBinary } from './discovery.ts'
import { parseRuntimeOptions, runtimeSchemaOf } from '../shared/agent-defaults.ts'
import { AcpFailure, AcpTransport, isRecord } from './transport.ts'
import { AcpUpdates } from './updates.ts'
import { selectSessionModel } from './session-options.ts'

const version = '1.0.0'
const now = (): string => new Date().toISOString()

export { ACP_CAPABILITIES }

function failure(code: string, message: string, phase: ExecutionError['phase']): Error {
  return Object.assign(new Error(message), { executionError: { code, message, phase, retryable: false } })
}

function mappedError(error: unknown): ExecutionError {
  const structured = structuredExecutionError(error)
  if (structured) return structured
  const known = error instanceof AcpFailure ? error : undefined
  return {
    code: 'ACP_TURN_FAILED', phase: 'observe', retryable: known?.retryable ?? false,
    message: (known?.retryable ? 'Temporary network error. ' : '') + (known?.message ?? 'ACP session or tool bridge failed.'),
    ...(known ? { providerCode: known.providerCode } : {}),
  }
}

function binaryFor(runtime: AgentRuntime): string {
  const binary = isRecord(runtime.options) && typeof runtime.options.binary === 'string' ? runtime.options.binary : runtime.installationRef
  if (!isAbsolute(binary)) throw failure('ACP_UNAVAILABLE', 'ACP requires an installed CLI resolved by the execution host.', 'configuration')
  return binary
}

function validateOpen({ spec, runtime, workspace, purpose }: AgentOpenSpec, provider: AcpCliProvider): AcpLaunch {
  if (provider.id !== runtime.providerId || spec.target.providerId !== provider.id || runtime.connection !== 'acp'
    || !isAbsolute(workspace.directory)) throw failure('ACP_CONFIGURATION_INVALID', 'Invalid ACP runtime or workspace.', 'configuration')
  binaryFor(runtime)
  const definition = provider.executionConfiguration
  const local = isRecord(runtime.options) ? { ...runtime.options } : undefined
  if (local) delete local.binary
  if (!definition && (local?.model || (isRecord(spec.runtimeOptions) && spec.runtimeOptions.model))) {
    throw failure('ACP_MODEL_UNSUPPORTED', 'ACP uses the installed CLI default model.', 'configuration')
  }
  const defaults = local && parseRuntimeOptions(definition, local)
  const overrides = parseRuntimeOptions(definition, spec.runtimeOptions)
  if (!defaults || !overrides || (definition && (!provider.prepare || definition.providerId !== provider.id))) {
    throw failure('ACP_OPTIONS_UNSUPPORTED', 'ACP commands, arguments and environment are selected by the execution host.', 'configuration')
  }
  if (spec.continuity.kind === 'resume') {
    const saved = spec.continuity.conversation
    if (saved.providerId !== provider.id || saved.runtimeId !== spec.target.runtimeId || saved.nodeId !== spec.target.nodeId
      || saved.continuity !== 'native-session' || !(saved.nativeSessionId ?? saved.nativeThreadId)?.trim()
      || (saved.nativeSessionId && saved.nativeThreadId && saved.nativeSessionId !== saved.nativeThreadId)) {
      throw failure('ACP_INVALID_SESSION', 'Saved ACP session does not match the selected target.', 'recover')
    }
  }
  const values = { ...defaults, ...overrides }
  if (purpose === 'model-test') {
    if (!provider.prepareModelTest) throw failure('ACP_MODEL_TEST_UNSUPPORTED', `${provider.title} has no model test execution mode.`, 'configuration')
    const model = typeof values.model === 'string' ? values.model : undefined
    return provider.prepareModelTest(provider.args, model)
  }
  return provider.prepare?.(provider.args, values) ?? { args: provider.args }
}

function environment(provider: AcpCliProvider, host: LocalProviderAdapterHost | undefined, ticketId: string) {
  const parent = scrubbedParentEnv()
  const home = provider.configHome && process.env[provider.configHome.from]?.trim()
  const config = provider.configHome && home && isAbsolute(home) ? { [provider.configHome.to]: home } : {}
  if (!host) return { ...parent, ...provider.env, ...config }
  const bin = workerBin(host.stateDir)
  return {
    ...parent, ...host.environmentForTicket(ticketId), ...agentVariables(host.stateDir), ...provider.env, ...config,
    PATH: [bin, withoutDirectory(parent.PATH ?? process.env.PATH ?? '', bin)].filter(Boolean).join(delimiter),
  }
}

/** Binds a trusted installed CLI to the hosted execution contract through ACP v1. */
export class AcpAdapter implements AgentAdapter {
  constructor(private readonly provider: AcpCliProvider, private readonly host?: LocalProviderAdapterHost) {}

  describe(): AgentProvider {
    return {
      id: this.provider.id, title: this.provider.title, adapterVersion: version, configSchemaVersion: this.provider.configSchemaVersion ?? 1,
      configSchema: z.toJSONSchema(runtimeSchemaOf(this.provider.executionConfiguration)) as JsonValue,
      connections: ['acp'], capabilities: ACP_CAPABILITIES,
    }
  }

  async probe(runtime: AgentRuntime, signal: AbortSignal): Promise<RuntimeProbe> {
    const base = {
      runtimeId: runtime.id, adapterVersion: version, configDigest: runtime.configRevision,
      authentication: 'unknown' as const, capabilities: ACP_CAPABILITIES, checkedAt: now(),
    }
    try {
      const binaryVersion = await probeAcpBinary(this.provider, binaryFor(runtime), signal)
      return { ...base, state: 'available', ...(binaryVersion ? { binaryVersion } : {}) }
    } catch {
      signal.throwIfAborted()
      return { ...base, state: 'missing', error: {
        code: 'ACP_UNAVAILABLE', message: 'Installed ACP CLI unavailable or version probe failed.', phase: 'configuration', retryable: false,
      } }
    }
  }

  async open(open: AgentOpenSpec, services: AgentHostServices, signal: AbortSignal): Promise<AgentSession> {
    const session = new AcpSession(this.provider, this.host, open, services)
    try {
      signal.throwIfAborted()
      session.prepare()
      requireWorkerProcessTree()
      return session
    } catch (error) {
      // The host already recorded 'starting'. Explicitly account for a rejection before process creation.
      await services.emit({ localEventId: randomUUID(), payload: { kind: 'attempt.status', observation: await session.inspect() } })
      throw error
    }
  }

  async inspectRecovery(open: AgentOpenSpec, observation: AttemptObservation): Promise<RecoveryObservation> {
    const ref = open.ref
    if (observation.ownedWork !== 'confirmed-stopped') {
      return { ref, observation, disposition: observation.ownedWork === 'active' ? 'still-running' : 'unknown', evidence: ['acp-stop-unconfirmed'] }
    }
    if (observation.state === 'terminal') return { ref, observation, disposition: 'terminal', evidence: ['terminal'] }
    const saved = observation.conversation
    if (saved?.continuity === 'native-session' && saved.nativeSessionId && saved.providerId === this.provider.id
      && saved.runtimeId === open.spec.target.runtimeId && saved.nodeId === open.spec.target.nodeId) {
      return { ref, observation, disposition: 'native-resumable', evidence: ['acp-load-session'] }
    }
    return { ref, observation, disposition: 'needs-context-rebuild', evidence: ['no-acp-session'] }
  }
}

interface ActiveTurn {
  stop(timedOut: boolean): void
  done: Promise<void>
}

/** Maintains conversation identity across successive supervised ACP processes. */
class AcpSession implements AgentSession {
  private launch!: AcpLaunch
  private active?: ActiveTurn
  private closed = false
  private readonly observation: AttemptObservation

  constructor(private readonly provider: AcpCliProvider, private readonly host: LocalProviderAdapterHost | undefined,
    private readonly open: AgentOpenSpec, private readonly services: AgentHostServices) {
    const continuity = open.spec.continuity
    this.observation = {
      ref: open.ref, nodeIncarnation: 'self', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0,
      ...(continuity.kind === 'resume' ? { conversation: continuity.conversation } : {}),
    }
  }

  prepare() { this.launch = validateOpen(this.open, this.provider) }

  private emit = (payload: ExecutionEventPayload) => this.services.emit({ localEventId: randomUUID(), payload })

  async submit(turn: ExecutionTurn, signal: AbortSignal): Promise<InputReceipt> {
    signal.throwIfAborted()
    if (this.closed || this.active || this.observation.ownedWork !== 'confirmed-stopped') {
      throw failure('ACP_SESSION_BUSY', 'ACP session is closed or has outstanding work.', 'input')
    }
    if (turn.mode !== 'next-turn') throw failure('ACP_INPUT_UNSUPPORTED', 'ACP requires a separate prompt turn.', 'input')
    const images = validateTurnImages(turn.inputs, ACP_CAPABILITIES, this.provider.id, turn.id)
    if (!images.ok) throw Object.assign(new Error(images.error.message), { executionError: images.error })
    const { runtime, workspace, ref } = this.open
    const worker = spawnProcessTree({
      command: binaryFor(runtime), args: this.launch.args, cwd: workspace.directory,
      env: { ...environment(this.provider, this.host, ref.scope.ticketId), ...this.launch.env }, keepStdinOpen: true,
    })
    this.observation.state = 'starting'
    this.observation.ownedWork = 'active'
    this.active = this.run(turn, worker, signal)
    return { turnId: turn.id, inputIds: turn.inputs.map(input => input.id), evidence: 'process-started', at: now() }
  }

  async inspect(): Promise<AttemptObservation> { return { ...this.observation } }

  async cancel(reason: string): Promise<AttemptObservation> {
    this.closed = true
    const active = this.active
    active?.stop(false)
    await active?.done
    this.observation.state = 'terminal'
    this.observation.exit ??= { kind: 'cancelled', at: now(), error: { code: 'CANCELLED', message: reason, phase: 'stop', retryable: false } }
    return this.inspect()
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.active) await this.cancel('ACP session closed.')
  }

  private run(turn: ExecutionTurn, worker: ManagedProcess, signal: AbortSignal): ActiveTurn {
    const { ref, spec, purpose } = this.open
    const modelTest = purpose === 'model-test'
    const maxMs = spec.budget.maxTurnMs
    const controller = new AbortController()
    const updates = new AcpUpdates(turn, this.emit, this.launch.permission ? {
      decide: this.launch.permission,
      request: async (category, description, details) => {
        const response = await this.services.controlCall({
          version: 1, callId: randomUUID(), ref, turnId: turn.id,
          deadline: new Date(Date.now() + (maxMs > 0 ? maxMs : 300_000)).toISOString(),
          kind: 'approval', category, description, details,
        }, controller.signal)
        return response.state === 'ok' && isRecord(response.result) && response.result.approved === true
      },
    } : undefined)
    let sessionId: string | undefined
    let bridge: McpBridgeHandle | undefined
    let stopError: ExecutionError | undefined
    let forceStop: ReturnType<typeof setTimeout> | undefined
    const rpc: AcpTransport = new AcpTransport(worker, {
      bridgeToken: () => bridge?.env.DSH_WORKER_MCP_TOKEN,
      update: async params => { if (!stopError && params.sessionId === sessionId) await updates.update(params.update) },
      permission: async params => !modelTest && !stopError && rpc.prompting && params.sessionId === sessionId
        ? updates.permission(params) : { outcome: { outcome: 'cancelled' } },
    })
    const stop = (timedOut: boolean) => {
      if (stopError) return
      stopError = timedOut
        ? { code: 'ACP_TURN_TIMEOUT', message: `ACP turn timed out after ${maxMs}ms.`, phase: 'observe', retryable: true }
        : { code: 'ACP_TURN_CANCELLED', message: 'ACP turn was cancelled.', phase: 'stop', retryable: false }
      this.observation.state = 'stopping'
      controller.abort()
      if (sessionId && rpc.prompting) {
        rpc.cancel(sessionId)
        forceStop = setTimeout(() => rpc.close(), 300)
      } else rpc.close()
    }
    const abort = () => stop(signal.reason?.name === 'TimeoutError')
    signal.addEventListener('abort', abort, { once: true })
    // A zero turn budget disables the deadline. Individual MCP calls still have a deadline.
    const timeout = maxMs > 0 ? setTimeout(() => stop(true), maxMs) : undefined
    timeout?.unref()
    const done = (async () => {
      let error: ExecutionError | undefined
      try {
        const initialized = await rpc.request('initialize', {
          protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-superagent', version },
        })
        if (!isRecord(initialized) || initialized.protocolVersion !== 1 || !isRecord(initialized.agentCapabilities)) {
          throw failure('ACP_PROTOCOL_INCOMPATIBLE', 'Expected ACP protocol v1 with agent capabilities.', 'start')
        }
        const saved = this.observation.conversation
        const resumeId = saved?.nativeSessionId ?? saved?.nativeThreadId
        const canLoad = initialized.agentCapabilities.loadSession === true
        if (resumeId && !canLoad) throw failure('ACP_RESUME_UNSUPPORTED', 'Agent did not advertise loadSession. Cannot resume the saved session.', 'recover')
        if (!modelTest) {
          const schemas = spec.tools.toolSchemas?.map(item => ({
            name: item.name, description: item.description, parameters: isRecord(item.parameters) ? item.parameters : {},
          })) ?? this.host?.toolsForTicket(ref.scope.ticketId) ?? []
          bridge = await startMcpBridge(ref, schemas.filter(item => spec.tools.toolNames.includes(item.name)), async (request, callSignal) => {
            if (!rpc.prompting || stopError || request.kind !== 'tool' || !spec.tools.toolNames.includes(request.name)) {
              return { callId: request.callId, state: 'denied', error: { code: 'ACP_TOOL_DENIED', message: 'No matching active ACP tool binding.', phase: 'tool', retryable: false } }
            }
            return this.services.controlCall({ ...request, turnId: turn.id }, callSignal)
          }, maxMs > 0 ? maxMs : undefined, controller.signal)
        }
        const params = {
          cwd: this.open.workspace.directory,
          mcpServers: bridge ? [{ name: 'dsh_worker', command: bridge.command, args: bridge.args,
            env: Object.entries(bridge.env).map(([name, value]) => ({ name, value })) }] : [],
        }
        const result = resumeId ? await rpc.request('session/load', { ...params, sessionId: resumeId }) : await rpc.request('session/new', params)
        if (!isRecord(result) || (resumeId && result.sessionId !== undefined && result.sessionId !== resumeId)) {
          throw failure('ACP_INVALID_SESSION', 'ACP returned a mismatched session.', 'start')
        }
        sessionId = resumeId ?? (typeof result.sessionId === 'string' ? result.sessionId : undefined)
        if (!sessionId?.trim()) throw failure('ACP_INVALID_SESSION', 'ACP session/new returned no sessionId.', 'start')
        const { mode, model, requireAdvertisedMode } = this.launch
        if (mode) {
          const modes = isRecord(result.modes) ? result.modes.availableModes : undefined
          if (requireAdvertisedMode && (!Array.isArray(modes) || !modes.some(entry => isRecord(entry) && entry.id === mode))) {
            throw failure('ACP_APPROVAL_MODE_UNSUPPORTED', `${this.provider.title} did not advertise ${mode} mode.`, 'configuration')
          }
          await rpc.request('session/set_mode', { sessionId, modeId: mode })
        }
        if (model) await rpc.request('session/set_model', { sessionId, modelId: model })
        if (this.launch.sessionModel && !await selectSessionModel(rpc, sessionId, result, this.launch.sessionModel)) {
          throw failure('ACP_MODEL_UNAVAILABLE', 'The CLI session did not confirm the requested model. Choose an advertised model or use the CLI default.', 'configuration')
        }
        const conversation: ConversationRef = {
          key: spec.continuity.kind === 'resume' ? spec.continuity.conversation.key : spec.continuity.conversationKey,
          providerId: this.provider.id, nodeId: spec.target.nodeId, runtimeId: spec.target.runtimeId,
          continuity: canLoad ? 'native-session' : 'host-context',
          ...(canLoad ? { nativeSessionId: sessionId, nativeThreadId: sessionId } : {}),
        }
        this.observation.conversation = conversation
        this.observation.state = 'running'
        await this.emit({ kind: 'attempt.started', conversation })
        await this.emit({ kind: 'turn.started', turnId: turn.id })
        const text = formatExternalAgentTurnPrompt(spec, turn, !resumeId, ref.scope.ticketId, purpose)
        const reply = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
        const reason = isRecord(reply) ? reply.stopReason : undefined
        if (reason !== 'end_turn') {
          const label = typeof reason === 'string' && ['max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(reason) ? reason : 'invalid_stop_reason'
          if (label === 'cancelled') stop(false)
          else throw new AcpFailure(`ACP prompt stopped with ${label}.`, label)
        }
      } catch (cause) {
        error = mappedError(cause)
      } finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        if (forceStop) clearTimeout(forceStop)
        rpc.close()
        await bridge?.close().catch(() => {
          error = { code: 'ACP_BRIDGE_CLOSE_FAILED', message: 'ACP tool bridge did not close cleanly.', phase: 'stop', retryable: false }
        })
        if (worker.isRunning()) await Promise.race([worker.exited, new Promise(resolve => setTimeout(resolve, 100))])
        const stopped = await worker.terminate(500).catch(() => 'unknown' as const)
        error = stopError ?? error
        this.observation.ownedWork = stopped
        if (stopped !== 'confirmed-stopped') {
          error = { code: 'ACP_STOP_UNCONFIRMED', message: 'Cannot confirm the ACP process tree stopped.', phase: 'stop', retryable: false }
          this.observation.exit = { kind: 'failure', at: now(), error }
        }
        this.observation.state = stopped === 'confirmed-stopped' && !this.closed ? 'idle' : 'terminal'
        if (!error) await updates.complete()
        const status = !error ? 'completed' : error.code === 'ACP_TURN_CANCELLED' ? 'interrupted' : 'failed'
        await this.emit({ kind: 'turn.ended', turnId: turn.id, status, ...(error ? { error } : {}) })
        await this.emit({ kind: 'attempt.status', observation: await this.inspect() })
        this.active = undefined
      }
    })().catch(async () => {
      // A failed ledger write cannot establish a successful handoff. Try to persist the terminal fact.
      this.observation.state = 'terminal'
      this.observation.exit = { kind: 'failure', at: now(), error: {
        code: 'ACP_EVENT_FAILED', message: 'Could not persist the ACP turn result.', phase: 'observe', retryable: false,
      } }
      this.closed = true
      this.active = undefined
      await this.emit({ kind: 'attempt.terminal', observation: await this.inspect() }).catch(() => {})
    })
    return { stop, done }
  }
}
