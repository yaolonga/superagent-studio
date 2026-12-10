/**
 * Node-local `AgentHost` and `LocalExecutionGateway`:
 * implements durable command idempotency, attempt session management, read-only reconciliation,
 * ordered event persistence, and host-bound `ControlToolService` callbacks.
 */
import { randomUUID } from 'node:crypto'
import { canonicalDigest } from '../providers/shared/canonical-digest.ts'
import { validateTurnImages } from '../providers/shared/turn-prompt.ts'
import { negotiateCapabilities } from '../application/target-resolver.ts'
import type { ExecutionLedgerStore } from '../application/ledger.ts'
import { mergeToolTranscriptEntry, settleRunningToolEntries, sliceTranscriptPage } from '../application/transcript-page.ts'
import type { TranscriptEntry, TranscriptPage, TranscriptToolMeta } from '../contracts/index.ts'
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
  CommandRecord,
  ControlRequest,
  EventPage,
  ExecutionAttempt,
  ExecutionCommand,
  ExecutionError,
  ExecutionEvent,
  ExecutionGateway,
  ExecutionTurn,
  RecoveryObservation,
  StartSpec,
  ToolBinding,
} from '../contracts/hosted.ts'

const nowIso = (): string => new Date().toISOString()
const digestOf = canonicalDigest

/** Parses legacy plain-text Codex progress rows stored prior to structured `payload.tool` enrichment. */
function parseLegacyToolProgress(nativeKind: string | undefined, text: string): TranscriptToolMeta | undefined {
  if (nativeKind === 'command_execution' || text.startsWith('Running command: ') || text.startsWith('Command ')) {
    if (text.startsWith('Running command: ')) {
      const cmd = text.slice('Running command: '.length).trim()
      return { category: 'command', name: 'Shell', summary: cmd, detail: cmd, status: 'running' }
    }
    const match = /^Command\s+([a-zA-Z_-]+)(?:\s+\(exit\s+(-?\d+)\))?:\s*(.+)$/s.exec(text)
    if (match) {
      const statusText = match[1]!
      const exitCode = match[2] !== undefined ? Number(match[2]) : undefined
      const cmd = match[3]!.trim()
      const failed = statusText === 'failed' || statusText === 'error' || (exitCode !== undefined && exitCode !== 0)
      return {
        category: 'command',
        name: 'Shell',
        summary: cmd,
        detail: cmd,
        status: failed ? 'error' : 'done',
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
    }
    return { category: 'command', name: 'Shell', summary: text, detail: text, status: 'done' }
  }
  if (nativeKind === 'mcp_tool_call' || text.startsWith('Calling MCP ') || text.startsWith('MCP ')) {
    if (text.startsWith('Calling MCP ')) {
      const name = text.slice('Calling MCP '.length).trim()
      return { category: 'mcp', name, summary: name, status: 'running' }
    }
    const match = /^MCP\s+(\S+)\s+([a-zA-Z_-]+)(?::\s*(.+))?$/s.exec(text)
    if (match) {
      const name = match[1]!
      const statusText = match[2]!
      const output = match[3]?.trim()
      const failed = statusText === 'failed' || statusText === 'error' || Boolean(output && !text.includes('completed'))
      return { category: 'mcp', name, summary: name, ...(output ? { output } : {}), status: failed ? 'error' : 'done' }
    }
    return { category: 'mcp', name: 'MCP', summary: text, status: 'done' }
  }
  if (nativeKind === 'file_change' || text.startsWith('Files changed: ')) {
    const summary = text.replace(/^Files changed:\s*/, '').trim()
    return { category: 'file', name: 'Files', summary, detail: summary, status: 'done' }
  }
  if (nativeKind === 'web_search' || text.startsWith('Web search: ')) {
    const summary = text.replace(/^Web search:\s*/, '').trim()
    return { category: 'search', name: 'Web Search', summary, detail: summary, status: 'done' }
  }
  return undefined
}

function extractTurnInputText(inputs: ExecutionTurn['inputs'], fallbackAssignment?: string): string {
  const parts: string[] = []
  for (const input of inputs) {
    if (input.id.startsWith('context-')) continue
    for (const block of input.content) {
      if (block.kind !== 'text') continue
      const raw = block.text.trim()
      if (!raw) continue
      if (raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          if (typeof parsed.text === 'string' && parsed.text.trim()) {
            parts.push(parsed.text.trim())
            continue
          }
        } catch {
          // Plain text that starts with `{` falls through verbatim.
        }
      }
      parts.push(raw)
    }
  }
  const combined = parts.join('\n\n').trim()
  if (combined) return combined
  return fallbackAssignment?.trim() ?? ''
}

export interface AgentHostConfig {
  readonly nodeId?: string
  readonly nodeIncarnation?: string
  readonly ledger: ExecutionLedgerStore
  readonly registry: AgentRegistry
  readonly toolService: ControlToolService
  readonly verifyConfigRevision?: boolean
  canRecoverCommand?(command: ExecutionCommand): Promise<{ ok: true } | { ok: false; code?: string; reason: string }> | { ok: true } | { ok: false; code?: string; reason: string }
  resolveRuntime(runtimeId: string, spec: StartSpec): AgentRuntime | undefined
  resolveBinding(ref: AttemptRef, bindingId: string): ToolBinding | undefined
}

/** Node-local AgentHost orchestrating command idempotency, attempt sessions, reconciliation, and event persistence. */
export class AgentHost implements ExecutionGateway {
  private readonly sessions = new Map<string, { session: AgentSession; adapter: AgentAdapter; ref: AttemptRef; spec: StartSpec; runtime: AgentRuntime }>()
  private readonly activeCommands = new Set<string>()
  private readonly inFlightRecoveries = new Set<Promise<unknown>>()
  private readonly shutdownAbort = new AbortController()
  private readonly incarnation: string
  private closed = false

  constructor(private readonly config: AgentHostConfig) {
    this.incarnation = config.nodeIncarnation ?? `self-${randomUUID().slice(0, 8)}`
  }

  private servicesFor(ref: AttemptRef, binding: ToolBinding): AgentHostServices {
    const { ledger, toolService } = this.config
    return {
      emit: async ({ localEventId, payload, nativeEventId, occurredAt }) => {
        if (this.closed) return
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

  async getCommand(commandId: string): Promise<CommandRecord | undefined> {
    return this.config.ledger.getCommandRecord(commandId)
  }

  private async executeRecordedCommand(command: ExecutionCommand): Promise<void> {
    this.activeCommands.add(command.commandId)
    try {
      if (!this.config.ledger.markCommandExecuting(command.commandId)) return
      if (command.kind === 'start') {
        await this.handleStart(command.ref, command.spec, command.initialTurn)
      } else if (command.kind === 'submit') {
        await this.handleSubmit(command.ref, command.turn)
      } else if (command.kind === 'cancel') {
        await this.handleCancel(command.ref, command.reason, command.deadline)
      }
      this.config.ledger.settleCommand(command.commandId)
    } catch (error) {
      this.config.ledger.failCommand(command.commandId, {
        code: 'COMMAND_FAILED',
        message: error instanceof Error ? error.message : String(error),
        phase: command.kind === 'submit' ? 'input' : command.kind === 'cancel' ? 'stop' : 'start',
        retryable: true,
      })
      throw error
    } finally {
      this.activeCommands.delete(command.commandId)
    }
  }

  async dispatch(command: ExecutionCommand): Promise<CommandReceipt> {
    const digest = digestOf({ kind: command.kind, ordinal: command.ordinal, ref: command.ref, ...('spec' in command ? { spec: command.spec, initialTurn: command.initialTurn } : {}), ...('turn' in command ? { turn: command.turn } : {}), ...('reason' in command ? { reason: command.reason } : {}) })
    const recorded = this.config.ledger.recordCommand(command, digest)
    if (recorded.receipt.state === 'rejected') {
      return recorded.receipt
    }
    if (recorded.duplicate) {
      if (recorded.status === 'accepted' && !this.activeCommands.has(command.commandId)) {
        await this.executeRecordedCommand(recorded.command ?? command)
      } else if (recorded.status === 'executing' && !this.activeCommands.has(command.commandId)) {
        this.config.ledger.markCommandUnknown(command.commandId, {
          code: 'COMMAND_INTERRUPTED',
          message: `Command ${command.commandId} was interrupted mid-execution; reconcile before retrying`,
          phase: 'recover',
          retryable: false,
        })
      }
      return recorded.receipt
    }

    await this.executeRecordedCommand(command)
    return recorded.receipt
  }

  /** Recovers interrupted durable commands after a host restart without blindly replaying unknown side effects. */
  async recoverCommands(): Promise<Array<{ commandId: string; outcome: 'recovered' | 'unknown' | 'skipped' }>> {
    const run = (async (): Promise<Array<{ commandId: string; outcome: 'recovered' | 'unknown' | 'skipped' }>> => {
      if (this.closed) return []
      this.config.ledger.markExecutingCommandsUnknown()
      const recoverable = this.config.ledger.listRecoverableCommands()
      const results: Array<{ commandId: string; outcome: 'recovered' | 'unknown' | 'skipped' }> = []
      for (const record of recoverable) {
        if (this.closed) break
        const cmd = record.command
        if (!cmd) {
          results.push({ commandId: record.commandId, outcome: 'skipped' })
          continue
        }
        if (record.status === 'unknown') {
          const stored = this.config.ledger.getAttempt(cmd.ref.attemptId)
          if (!stored && cmd.kind === 'start') {
            const error: ExecutionError = {
              code: 'COMMAND_INTERRUPTED',
              message: `Start command ${record.commandId} was interrupted while executing; workspace state is unconfirmed`,
              phase: 'recover',
              retryable: false,
            }
            const obs: AttemptObservation = {
              ref: cmd.ref,
              nodeIncarnation: this.incarnation,
              state: 'terminal',
              lastEventSeq: 0,
              ownedWork: 'unknown',
              exit: { kind: 'failure', at: nowIso(), error },
            }
            this.config.ledger.saveAttempt({ ...cmd.ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: 'interrupted', observation: obs }, cmd.spec)
            this.config.ledger.appendEvent(cmd.ref, randomUUID(), { kind: 'attempt.terminal', observation: obs })
          }
          results.push({ commandId: record.commandId, outcome: 'unknown' })
          continue
        }
        if (cmd.kind !== 'cancel' && !this.config.ledger.isCurrentAttempt(cmd.ref)) {
          this.config.ledger.failCommand(record.commandId, {
            code: 'ATTEMPT_INVALID',
            message: 'Attempt is cancelled or superseded before accepted command could run',
            phase: 'recover',
            retryable: false,
          })
          results.push({ commandId: record.commandId, outcome: 'skipped' })
          continue
        }
        if (cmd.kind !== 'cancel' && this.config.canRecoverCommand) {
          const verdict = await this.config.canRecoverCommand(cmd)
          if (this.closed) break
          if (!verdict.ok) {
            this.config.ledger.failCommand(record.commandId, {
              code: verdict.code ?? 'COMMAND_RECOVERY_DENIED',
              message: verdict.reason,
              phase: 'recover',
              retryable: true,
            })
            results.push({ commandId: record.commandId, outcome: 'skipped' })
            continue
          }
        }
        try {
          await this.executeRecordedCommand(cmd)
          results.push({ commandId: record.commandId, outcome: 'recovered' })
        } catch {
          results.push({ commandId: record.commandId, outcome: 'unknown' })
        }
      }
      return results
    })()
    this.inFlightRecoveries.add(run)
    try {
      return await run
    } finally {
      this.inFlightRecoveries.delete(run)
    }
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
    const negotiated = negotiateCapabilities(spec.requirements, provider.capabilities ?? spec.negotiated)
    if (!negotiated.ok) {
      const obs: AttemptObservation = { ref, nodeIncarnation: this.incarnation, state: 'terminal', lastEventSeq: 0, ownedWork: 'confirmed-stopped', exit: { kind: 'failure', at: nowIso(), error: negotiated.error } }
      this.config.ledger.saveAttempt({ ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: provider.adapterVersion, observation: obs }, spec)
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: obs })
      return
    }
    const imgCheck = validateTurnImages(initialTurn.inputs, negotiated.negotiated, spec.target.providerId, initialTurn.id)
    if (!imgCheck.ok) {
      const obs: AttemptObservation = { ref, nodeIncarnation: this.incarnation, state: 'terminal', lastEventSeq: 0, ownedWork: 'confirmed-stopped', exit: { kind: 'failure', at: nowIso(), error: imgCheck.error } }
      this.config.ledger.saveAttempt({ ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: provider.adapterVersion, observation: obs }, spec)
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: obs })
      return
    }
    if (this.config.verifyConfigRevision && runtime.configRevision !== spec.target.configRevision) {
      const error: ExecutionError = {
        code: 'CONFIG_MISMATCH',
        message: `Resolved runtime revision ${runtime.configRevision} differs from prepared target revision ${spec.target.configRevision}`,
        phase: 'configuration',
        retryable: true,
      }
      const obs: AttemptObservation = { ref, nodeIncarnation: this.incarnation, state: 'terminal', lastEventSeq: 0, ownedWork: 'confirmed-stopped', exit: { kind: 'failure', at: nowIso(), error } }
      this.config.ledger.saveAttempt({ ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: provider.adapterVersion, observation: obs }, spec)
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: obs })
      return
    }

    const obs: AttemptObservation = { ref, nodeIncarnation: this.incarnation, state: 'starting', lastEventSeq: 0, ownedWork: 'active' }
    const attempt: ExecutionAttempt = { ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: provider.adapterVersion, observation: obs }
    this.config.ledger.saveAttempt(attempt, spec)

    const binding = this.config.resolveBinding(ref, spec.tools.bindingId) ?? spec.tools
    const services = this.servicesFor(ref, binding)
    const turnTimeoutSignal = AbortSignal.any([AbortSignal.timeout(spec.budget.maxTurnMs), this.shutdownAbort.signal])
    try {
      const session = await adapter.open({ ref, runtime, workspace: spec.workspace, spec }, services, turnTimeoutSignal)
      if (this.closed || !this.config.ledger.isCurrentAttempt(ref)) {
        const stopReason = this.closed ? 'dsh-superagent stopped' : 'Superseded while opening'
        const cancelledObs = await session.cancel(stopReason, new Date(Date.now() + 5000).toISOString()).catch(() => undefined)
        await session.close().catch(() => {})
        if (!this.closed) {
          const obsNow: AttemptObservation = cancelledObs ?? {
            ...obs,
            state: 'terminal',
            ownedWork: 'confirmed-stopped',
            exit: { kind: 'cancelled', at: nowIso(), error: { code: 'CANCELLED', message: stopReason, phase: 'stop', retryable: false } },
          }
          this.config.ledger.updateAttemptObservation(ref.attemptId, { ...obsNow, state: 'terminal' })
          this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: { ...obsNow, state: 'terminal' } })
        }
        return
      }
      this.sessions.set(ref.attemptId, { session, adapter, ref, spec, runtime })
      const userText = extractTurnInputText(initialTurn.inputs, spec.brief.assignment)
      if (userText) {
        this.config.ledger.appendEvent(ref, randomUUID(), {
          kind: 'user.input',
          turnId: initialTurn.id,
          text: userText,
          inputIds: initialTurn.inputs.map(i => i.id),
        })
      }
      const inputReceipt = await session.submit(initialTurn, turnTimeoutSignal)
      if (this.closed) return
      for (const input of initialTurn.inputs) {
        this.config.ledger.recordInput(ref.scope.ticketId, input.id, input.ticketSeq, initialTurn.id, inputReceipt.evidence, inputReceipt.nativeMessageIds?.[0])
      }
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'input.evidence', receipt: inputReceipt })
    } catch (error) {
      if (this.closed) return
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
    const imgCheck = validateTurnImages(turn.inputs, active.spec.negotiated, active.spec.target.providerId, turn.id)
    if (!imgCheck.ok) {
      throw new Error(imgCheck.error.message)
    }
    const userText = extractTurnInputText(turn.inputs)
    if (userText) {
      this.config.ledger.appendEvent(ref, randomUUID(), {
        kind: 'user.input',
        turnId: turn.id,
        text: userText,
        inputIds: turn.inputs.map(i => i.id),
      })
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
    if (!active) {
      const stored = this.config.ledger.getAttempt(ref.attemptId)
      if (!stored || stored.observation.state === 'terminal') return
      const cleanIdle = stored.observation.state === 'idle' && stored.observation.ownedWork === 'confirmed-stopped'
      const terminalObs: AttemptObservation = {
        ...stored.observation,
        state: 'terminal',
        ownedWork: cleanIdle ? 'confirmed-stopped' : 'unknown',
        exit: stored.observation.exit ?? { kind: 'cancelled', at: nowIso(), error: { code: 'CANCELLED', message: reason, phase: 'stop', retryable: false } },
      }
      this.config.ledger.updateAttemptObservation(ref.attemptId, terminalObs)
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: terminalObs })
      return
    }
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
    if (stored.observation.state === 'starting' || stored.observation.state === 'running' || stored.observation.state === 'stopping' || stored.observation.ownedWork === 'unknown') {
      // Persisted as active or unconfirmed without a live handle in this process -> cannot confirm old writer stopped.
      return {
        ref,
        disposition: 'orphaned',
        observation: { ...stored.observation, ownedWork: 'unknown' },
        evidence: ['no-live-process-in-current-incarnation'],
      }
    }
    if (stored.observation.state === 'idle' && stored.observation.ownedWork === 'confirmed-stopped') {
      const disposition = stored.observation.conversation?.nativeThreadId ? 'native-resumable' : 'needs-context-rebuild'
      return { ref, disposition, observation: stored.observation, evidence: ['idle-ledger-observation'] }
    }
    return {
      ref,
      disposition: stored.observation.conversation?.nativeThreadId && stored.observation.exit?.kind !== 'cancelled' ? 'native-resumable' : 'terminal',
      observation: stored.observation,
      evidence: ['ledger-observation'],
    }
  }

  async readTranscript(ref: AttemptRef, cursor?: string): Promise<TranscriptPage> {
    const events = this.config.ledger.readAllEvents(ref)
    const obs = this.config.ledger.getAttempt(ref.attemptId)?.observation
    const entries: TranscriptEntry[] = []
    const pendingUsers = new Map<string, TranscriptEntry[]>()
    let currentTurnId: string | undefined

    const flushUsers = (turnId: string | undefined) => {
      if (!turnId) return
      const list = pendingUsers.get(turnId)
      if (!list?.length) return
      entries.push(...list)
      pendingUsers.delete(turnId)
    }

    for (const event of events) {
      const { payload } = event
      if (payload.kind === 'user.input') {
        const entry: TranscriptEntry = {
          id: event.eventId,
          at: event.occurredAt,
          role: 'user',
          kind: 'message',
          text: payload.text,
          turnId: payload.turnId,
        }
        if (currentTurnId === payload.turnId) entries.push(entry)
        else pendingUsers.set(payload.turnId, [...(pendingUsers.get(payload.turnId) ?? []), entry])
      } else if (payload.kind === 'turn.started') {
        currentTurnId = payload.turnId
        entries.push({
          id: event.eventId,
          at: event.occurredAt,
          role: 'system',
          kind: 'turn-start',
          text: `Turn started: ${payload.turnId}`,
          turnId: payload.turnId,
        })
        flushUsers(payload.turnId)
      } else if (payload.kind === 'progress') {
        const turnId = payload.turnId ?? currentTurnId
        flushUsers(turnId)
        if (payload.tool) {
          mergeToolTranscriptEntry(entries, {
            id: event.eventId,
            at: event.occurredAt,
            role: 'tool',
            kind: 'tool',
            text: payload.text,
            ...(turnId ? { turnId } : {}),
            tool: { ...(payload.itemId ? { callId: payload.itemId } : {}), ...payload.tool },
          })
        } else {
          const legacyTool = parseLegacyToolProgress(payload.nativeKind, payload.text)
          if (legacyTool) {
            mergeToolTranscriptEntry(entries, {
              id: event.eventId,
              at: event.occurredAt,
              role: 'tool',
              kind: 'tool',
              text: payload.text,
              ...(turnId ? { turnId } : {}),
              tool: legacyTool,
            })
          } else if (payload.nativeKind === 'reasoning' || payload.nativeKind === 'thinking') {
            if (payload.text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) {
              entries.push({
                id: event.eventId,
                at: event.occurredAt,
                role: 'assistant',
                kind: 'reasoning',
                text: payload.text,
                ...(turnId ? { turnId } : {}),
              })
            }
          } else if (payload.text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) {
            entries.push({
              id: event.eventId,
              at: event.occurredAt,
              role: 'assistant',
              kind: 'message',
              text: payload.text,
              ...(turnId ? { turnId } : {}),
            })
          }
        }
      } else if (payload.kind === 'result.candidate') {
        const text = payload.content.map(c =>
          c.kind === 'text' ? c.text : c.kind === 'image' ? `[image:${c.path}]` : `[resource:${c.uri}]`,
        ).join('\n').trim()
        const lastAssistant = [...entries].reverse().find(e => e.role === 'assistant' && e.kind === 'message' && (!e.turnId || e.turnId === payload.turnId))
        if (text && lastAssistant?.text.trim() !== text) {
          entries.push({ id: event.eventId, at: event.occurredAt, role: 'assistant', kind: 'message', text, turnId: payload.turnId })
        }
      } else if (payload.kind === 'turn.ended') {
        flushUsers(payload.turnId)
        const exitMsg = obs?.exit?.error?.message
        const settledStatus: 'done' | 'error' = payload.status === 'failed'
          ? 'error'
          : payload.status === 'interrupted' && exitMsg !== 'completed' && exitMsg !== 'merged'
            ? 'error'
            : 'done'
        settleRunningToolEntries(entries, settledStatus, payload.turnId)
        entries.push({
          id: event.eventId,
          at: event.occurredAt,
          role: 'system',
          kind: 'turn-end',
          text: `Turn ${payload.status}${payload.error ? `: ${payload.error.message}` : ''}`,
          turnId: payload.turnId,
        })
      } else if (payload.kind === 'warning') {
        entries.push({
          id: event.eventId,
          at: event.occurredAt,
          role: 'system',
          kind: 'warning',
          text: `Warning (${payload.error.code}): ${payload.error.message}`,
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
        })
      }
    }
    for (const remaining of pendingUsers.values()) entries.push(...remaining)
    pendingUsers.clear()
    if (obs && obs.state !== 'running' && obs.state !== 'starting') {
      const exitMsg = obs.exit?.error?.message
      const settledStatus: 'done' | 'error' = obs.exit?.kind === 'failure' || (obs.exit?.kind === 'cancelled' && exitMsg !== 'completed' && exitMsg !== 'merged')
        ? 'error'
        : 'done'
      settleRunningToolEntries(entries, settledStatus)
    }
    return sliceTranscriptPage(entries, cursor)
  }

  async shutdown(): Promise<void> {
    this.closed = true
    this.shutdownAbort.abort()
    await Promise.allSettled([...this.inFlightRecoveries])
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
  getCommand(commandId: string) { return this.host.getCommand(commandId) }
}
