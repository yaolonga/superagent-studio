/**
 * Node-local `AgentHost` and `LocalExecutionGateway`:
 * implements durable command idempotency, attempt session management, read-only reconciliation,
 * ordered event persistence, and host-bound `ControlToolService` callbacks.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { ExecutionLedgerStore } from '../application/ledger.ts'
import type { ControlToolService } from './tool-service.ts'
import type {
  AgentAdapter,
  AgentHostServices,
  AgentRegistry,
  AgentRuntime,
  AgentSession,
  AttemptObservation,
  AttemptRef,
  CommandReceipt,
  ControlRequest,
  EventPage,
  ExecutionAttempt,
  ExecutionCommand,
  ExecutionError,
  ExecutionGateway,
  RecoveryObservation,
  StartSpec,
  ToolBinding,
} from '../contracts/hosted.ts'

const nowIso = (): string => new Date().toISOString()
const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')

export interface AgentHostConfig {
  readonly nodeId?: string
  readonly nodeIncarnation?: string
  readonly ledger: ExecutionLedgerStore
  readonly registry: AgentRegistry
  readonly toolService: ControlToolService
  resolveRuntime(runtimeId: string, spec: StartSpec): AgentRuntime | undefined
  resolveBinding(ref: AttemptRef, bindingId: string): ToolBinding | undefined
}

/** Node-local AgentHost orchestrating command idempotency, attempt sessions, reconciliation, and event persistence. */
export class AgentHost implements ExecutionGateway {
  private readonly sessions = new Map<string, { session: AgentSession; adapter: AgentAdapter; ref: AttemptRef; spec: StartSpec; runtime: AgentRuntime }>()
  private readonly incarnation: string

  constructor(private readonly config: AgentHostConfig) {
    this.incarnation = config.nodeIncarnation ?? `self-${randomUUID().slice(0, 8)}`
  }

  private servicesFor(ref: AttemptRef, binding: ToolBinding): AgentHostServices {
    const { ledger, toolService } = this.config
    return {
      emit: async ({ localEventId, payload, nativeEventId, occurredAt }) => {
        const event = ledger.appendEvent(ref, localEventId, payload, occurredAt ?? nowIso(), nativeEventId)
        const existing = ledger.getAttempt(ref.attemptId)
        if (existing) {
          let observation: AttemptObservation = { ...existing.observation, lastEventSeq: event.seq }
          if (payload.kind === 'attempt.started') {
            observation = { ...observation, state: 'running', conversation: payload.conversation, ownedWork: 'active' }
          } else if (payload.kind === 'attempt.status') {
            observation = { ...payload.observation, lastEventSeq: event.seq }
          } else if (payload.kind === 'attempt.terminal') {
            observation = { ...payload.observation, lastEventSeq: event.seq, state: 'terminal' }
          } else if (payload.kind === 'input.evidence') {
            for (const inputId of payload.receipt.inputIds) {
              ledger.recordInput(ref.scope.ticketId, inputId, 0, payload.receipt.turnId, payload.receipt.evidence, payload.receipt.nativeMessageIds?.[0])
            }
          }
          ledger.updateAttemptObservation(ref.attemptId, observation)
        }
      },
      controlCall: async (request: ControlRequest, signal: AbortSignal) => {
        // Re-anchor identity strictly from the host's bound AttemptRef (never trusting caller-supplied scope).
        const call = request.kind === 'tool'
          ? { callId: request.callId, ...(request.turnId ? { turnId: request.turnId } : {}), kind: 'tool' as const, name: request.name, arguments: request.arguments }
          : { callId: request.callId, ...(request.turnId ? { turnId: request.turnId } : {}), kind: 'approval' as const, category: request.category, description: request.description, details: request.details }
        return toolService.invoke(
          { kind: 'agent-host', ref, bindingId: binding.bindingId, deadline: request.deadline },
          binding,
          call,
          signal,
        )
      },
    }
  }

  async dispatch(command: ExecutionCommand): Promise<CommandReceipt> {
    const digest = digestOf({ kind: command.kind, ordinal: command.ordinal, ref: command.ref, ...('spec' in command ? { spec: command.spec, initialTurn: command.initialTurn } : {}), ...('turn' in command ? { turn: command.turn } : {}), ...('reason' in command ? { reason: command.reason } : {}) })
    const recorded = this.config.ledger.recordCommand(command, digest)
    if (recorded.duplicate || recorded.receipt.state === 'rejected') {
      return recorded.receipt
    }

    if (command.kind === 'start') {
      await this.handleStart(command.ref, command.spec, command.initialTurn)
    } else if (command.kind === 'submit') {
      await this.handleSubmit(command.ref, command.turn)
    } else if (command.kind === 'cancel') {
      await this.handleCancel(command.ref, command.reason, command.deadline)
    }
    return recorded.receipt
  }

  private async handleStart(ref: AttemptRef, spec: StartSpec, initialTurn: Extract<ExecutionCommand, { kind: 'start' }>['initialTurn']): Promise<void> {
    const runtime = this.config.resolveRuntime(spec.target.runtimeId, spec)
    const adapter = runtime ? this.config.registry.get(runtime.providerId, runtime.connection) : undefined
    if (!runtime || !adapter) {
      const error: ExecutionError = { code: 'ADAPTER_UNAVAILABLE', message: `No adapter for provider ${spec.target.providerId}`, phase: 'start', retryable: false }
      const obs: AttemptObservation = { ref, nodeIncarnation: this.incarnation, state: 'terminal', lastEventSeq: 0, ownedWork: 'confirmed-stopped', exit: { kind: 'failure', at: nowIso(), error } }
      this.config.ledger.saveAttempt({ ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: 'missing', observation: obs }, spec)
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: obs })
      return
    }

    const provider = adapter.describe()
    const obs: AttemptObservation = { ref, nodeIncarnation: this.incarnation, state: 'starting', lastEventSeq: 0, ownedWork: 'active' }
    const attempt: ExecutionAttempt = { ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: provider.adapterVersion, observation: obs }
    this.config.ledger.saveAttempt(attempt, spec)

    const binding = this.config.resolveBinding(ref, spec.tools.bindingId) ?? spec.tools
    const services = this.servicesFor(ref, binding)
    try {
      const session = await adapter.open({ ref, runtime, workspace: spec.workspace, spec }, services, AbortSignal.timeout(spec.budget.maxTurnMs))
      this.sessions.set(ref.attemptId, { session, adapter, ref, spec, runtime })
      // Submit initialTurn exactly once after open succeeds (assuming cancel didn't race while opening).
      if (!this.config.ledger.isCurrentAttempt(ref)) {
        await session.cancel('Superseded while opening', new Date(Date.now() + 5000).toISOString())
        return
      }
      const inputReceipt = await session.submit(initialTurn, AbortSignal.timeout(spec.budget.maxTurnMs))
      for (const input of initialTurn.inputs) {
        this.config.ledger.recordInput(ref.scope.ticketId, input.id, input.ticketSeq, initialTurn.id, inputReceipt.evidence, inputReceipt.nativeMessageIds?.[0])
      }
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'input.evidence', receipt: inputReceipt })
    } catch (error) {
      const err: ExecutionError = { code: 'START_FAILED', message: error instanceof Error ? error.message : String(error), phase: 'start', retryable: true }
      const failedObs: AttemptObservation = { ...obs, state: 'terminal', ownedWork: 'confirmed-stopped', exit: { kind: 'failure', at: nowIso(), error: err } }
      this.config.ledger.updateAttemptObservation(ref.attemptId, failedObs)
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: failedObs })
    }
  }

  private async handleSubmit(ref: AttemptRef, turn: Extract<ExecutionCommand, { kind: 'submit' }>['turn']): Promise<void> {
    const active = this.sessions.get(ref.attemptId)
    if (!active) {
      const error: ExecutionError = { code: 'SESSION_NOT_OPEN', message: `No active AgentSession for attempt ${ref.attemptId}`, phase: 'input', retryable: true }
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'warning', error })
      return
    }
    const receipt = await active.session.submit(turn, AbortSignal.timeout(active.spec.budget.maxTurnMs))
    for (const input of turn.inputs) {
      this.config.ledger.recordInput(ref.scope.ticketId, input.id, input.ticketSeq, turn.id, receipt.evidence, receipt.nativeMessageIds?.[0])
    }
    this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'input.evidence', receipt })
  }

  private async handleCancel(ref: AttemptRef, reason: string, deadline: string): Promise<void> {
    this.config.toolService.revokeAttempt(ref.attemptId)
    const active = this.sessions.get(ref.attemptId)
    if (!active) return
    const obs = await active.session.cancel(reason, deadline)
    await active.session.close()
    this.sessions.delete(ref.attemptId)
    const terminalObs: AttemptObservation = { ...obs, state: 'terminal', exit: obs.exit ?? { kind: 'cancelled', at: nowIso(), error: { code: 'CANCELLED', message: reason, phase: 'stop', retryable: false } } }
    this.config.ledger.updateAttemptObservation(ref.attemptId, terminalObs)
    this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: terminalObs })
  }

  async inspect(ref: AttemptRef): Promise<AttemptObservation> {
    const active = this.sessions.get(ref.attemptId)
    if (active) return active.session.inspect()
    const stored = this.config.ledger.getAttempt(ref.attemptId)
    if (stored) return stored.observation
    return { ref, nodeIncarnation: this.incarnation, state: 'unknown', lastEventSeq: 0, ownedWork: 'unknown' }
  }

  async readEvents(ref: AttemptRef, afterSeq: number, limit: number): Promise<EventPage> {
    return this.config.ledger.readEvents(ref, afterSeq, limit)
  }

  /** Strictly read-only recovery reconciliation: never spawns, submits, or invokes tools. */
  async reconcile(ref: AttemptRef): Promise<RecoveryObservation> {
    const active = this.sessions.get(ref.attemptId)
    if (active) {
      const obs = await active.session.inspect()
      if (obs.state === 'starting' || obs.state === 'running' || obs.state === 'idle' || obs.state === 'stopping') {
        return { ref, disposition: 'still-running', observation: obs, evidence: ['live-session-handle'] }
      }
      if (active.adapter.inspectRecovery) {
        return active.adapter.inspectRecovery({ ref, runtime: active.runtime, workspace: active.spec.workspace, spec: active.spec }, obs, AbortSignal.timeout(5000))
      }
      return { ref, disposition: obs.conversation?.nativeThreadId ? 'native-resumable' : 'terminal', observation: obs, evidence: ['closed-session'] }
    }
    const stored = this.config.ledger.getAttempt(ref.attemptId)
    if (!stored) {
      return {
        ref,
        disposition: 'unknown',
        observation: { ref, nodeIncarnation: this.incarnation, state: 'unknown', lastEventSeq: 0, ownedWork: 'unknown' },
        evidence: ['no-ledger-record'],
      }
    }
    if (stored.observation.state === 'starting' || stored.observation.state === 'running' || stored.observation.state === 'idle') {
      // Persisted as active, but no live handle in this process -> interrupted / orphaned across host restart.
      const disposition = stored.observation.conversation?.nativeThreadId ? 'native-resumable' : 'needs-context-rebuild'
      return { ref, disposition, observation: { ...stored.observation, ownedWork: 'unknown' }, evidence: ['no-live-process-in-current-incarnation'] }
    }
    return {
      ref,
      disposition: stored.observation.conversation?.nativeThreadId && stored.observation.exit?.kind !== 'cancelled' ? 'native-resumable' : 'terminal',
      observation: stored.observation,
      evidence: ['ledger-observation'],
    }
  }

  async readTranscript(ref: AttemptRef, cursor?: string) {
    type Entry = Awaited<ReturnType<ExecutionGateway['readTranscript']>>['entries'][number]
    const page = this.config.ledger.readEvents(ref, 0, 500)
    const entries: Entry[] = []
    for (const event of page.events) {
      const { payload } = event
      if (payload.kind === 'progress') {
        const isTool = payload.nativeKind === 'command_execution'
          || payload.nativeKind === 'mcp_tool_call'
          || payload.nativeKind === 'file_change'
          || payload.nativeKind === 'web_search'
        entries.push({ id: event.eventId, at: event.occurredAt, role: isTool ? 'tool' : 'assistant', text: payload.text })
      } else if (payload.kind === 'result.candidate') {
        const text = payload.content.map(c =>
          c.kind === 'text' ? c.text : c.kind === 'image' ? `[image:${c.path}]` : `[resource:${c.uri}]`
        ).join('\n')
        entries.push({ id: event.eventId, at: event.occurredAt, role: 'assistant', text, turnId: payload.turnId })
      } else if (payload.kind === 'turn.started') {
        entries.push({ id: event.eventId, at: event.occurredAt, role: 'system', text: `Turn started: ${payload.turnId}`, turnId: payload.turnId })
      } else if (payload.kind === 'turn.ended') {
        entries.push({ id: event.eventId, at: event.occurredAt, role: 'system', text: `Turn ${payload.status}${payload.error ? `: ${payload.error.message}` : ''}`, turnId: payload.turnId })
      } else if (payload.kind === 'warning') {
        entries.push({ id: event.eventId, at: event.occurredAt, role: 'system', text: `Warning (${payload.error.code}): ${payload.error.message}` })
      }
    }
    const offset = cursor ? Math.max(0, Number(cursor) || 0) : 0
    const pageSize = 50
    const slice = entries.slice(offset, offset + pageSize)
    return { entries: slice, ...(offset + pageSize < entries.length ? { nextCursor: String(offset + pageSize) } : {}) }
  }

  async shutdown(): Promise<void> {
    const entries = [...this.sessions.entries()]
    await Promise.allSettled(entries.map(async ([attemptId, entry]) => {
      this.config.toolService.revokeAttempt(attemptId)
      const deadline = new Date(Date.now() + 5000).toISOString()
      const obs = await entry.session.cancel('dsh-superagent stopped', deadline)
      await entry.session.close()
      this.config.ledger.updateAttemptObservation(attemptId, { ...obs, state: 'terminal' })
      this.sessions.delete(attemptId)
    }))
  }
}

/** In-process ExecutionGateway implementation backed by a local AgentHost instance. */
export class LocalExecutionGateway implements ExecutionGateway {
  constructor(private readonly host: AgentHost) {}
  dispatch(command: ExecutionCommand) { return this.host.dispatch(command) }
  inspect(ref: AttemptRef) { return this.host.inspect(ref) }
  readEvents(ref: AttemptRef, afterSeq: number, limit: number) { return this.host.readEvents(ref, afterSeq, limit) }
  reconcile(ref: AttemptRef) { return this.host.reconcile(ref) }
  readTranscript(ref: AttemptRef, cursor?: string) { return this.host.readTranscript(ref, cursor) }
}
