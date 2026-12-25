/**
 * Node-local `AgentHost` and `LocalExecutionGateway`:
 * implements durable command idempotency, attempt session management, read-only reconciliation,
 * ordered event persistence, and host-bound `ControlToolService` callbacks.
 */
import { randomUUID } from 'node:crypto'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import { validateTurnImages } from './providers/shared/turn-prompt.ts'
import { negotiateCapabilities } from '@superagent-studio/contracts/eligibility'
import type { ExecutionLedgerStore } from './ledger.ts'
import {
  commandFailure,
  preparationFailure,
  recordCommandFailure,
  recordPreparationFailure,
  type CommandFailureContext,
} from './command-failure.ts'
import { projectHostedTranscript } from './transcript.ts'
import type { TranscriptPage } from '@superagent-studio/contracts'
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
  ToolService,
} from '@superagent-studio/contracts/hosted'

const nowIso = (): string => new Date().toISOString()
const digestOf = canonicalDigest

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
  readonly toolService: ToolService
  readonly verifyConfigRevision?: boolean
  readonly prepareCommand?: (command: ExecutionCommand) => Promise<ExecutionCommand>
  readonly onAttemptFinished?: (attemptId: string) => void
  canRecoverCommand?(command: ExecutionCommand): Promise<{ ok: true } | { ok: false; code?: string; reason: string }> | { ok: true } | { ok: false; code?: string; reason: string }
  resolveRuntime(runtimeId: string, spec: StartSpec): AgentRuntime | undefined | Promise<AgentRuntime | undefined>
  resolveBinding(ref: AttemptRef, bindingId: string): ToolBinding | undefined
}

/** Node-local AgentHost orchestrating command idempotency, attempt sessions, reconciliation, and event persistence. */
export class AgentHost implements ExecutionGateway {
  private readonly sessions = new Map<string, { session: AgentSession; adapter: AgentAdapter; ref: AttemptRef; spec: StartSpec; runtime: AgentRuntime; services: AgentHostServices; turn?: ExecutionTurn }>()
  private readonly activeCommands = new Set<string>()
  private readonly inFlightCommands = new Set<Promise<void>>()
  private readonly inFlightRecoveries = new Set<Promise<unknown>>()
  private readonly shutdownAbort = new AbortController()
  private readonly incarnation: string
  private closed = false

  constructor(private readonly config: AgentHostConfig) {
    this.incarnation = config.nodeIncarnation ?? `self-${randomUUID().slice(0, 8)}`
  }

  runningCount(): number {
    const reserved = this.config.ledger.nodeRunningCount()
    if (reserved !== undefined) return reserved
    let count = 0
    for (const active of this.sessions.values()) if (active.turn) count++
    return count
  }

  private commandFailureContext(): CommandFailureContext {
    return {
      ledger: this.config.ledger,
      nodeIncarnation: this.incarnation,
      getSession: attemptId => this.sessions.get(attemptId)?.session,
      cancelSession: async (attemptId, reason) => {
        const entry = this.sessions.get(attemptId)
        if (!entry) return undefined
        this.config.toolService.revokeAttempt(attemptId)
        this.config.onAttemptFinished?.(attemptId)
        return entry.session.cancel(reason, new Date(Date.now() + 5000).toISOString())
      },
      closeSession: async attemptId => {
        const entry = this.sessions.get(attemptId)
        if (!entry) return
        this.sessions.delete(attemptId)
        this.config.onAttemptFinished?.(attemptId)
        await entry.session.close()
      },
    }
  }

  private servicesFor(ref: AttemptRef, binding: ToolBinding, nodeConfigRevision?: string): AgentHostServices {
    const { ledger, toolService } = this.config
    return {
      emit: async ({ localEventId, payload, nativeEventId, occurredAt }) => {
        if (this.closed) return
        if (nodeConfigRevision && (payload.kind === 'attempt.status' || payload.kind === 'attempt.terminal')) {
          payload = { ...payload, observation: { ...payload.observation, nodeConfigRevision } }
        }
        const event = ledger.appendEvent(ref, localEventId, payload, occurredAt ?? nowIso(), nativeEventId)
        const existing = ledger.getAttempt(ref.attemptId)
        if (existing) {
          let observation: AttemptObservation = { ...existing.observation, lastEventSeq: event.seq }
          if (payload.kind === 'attempt.started') {
            observation = { ...observation, state: 'running', conversation: payload.conversation, ownedWork: 'active' }
          } else if (payload.kind === 'turn.started') {
            observation = { ...observation, state: 'running', ownedWork: 'active' }
          } else if (payload.kind === 'attempt.status' || payload.kind === 'attempt.terminal') {
            observation = { ...payload.observation, lastEventSeq: event.seq }
            if (payload.kind === 'attempt.terminal') observation.state = 'terminal'
            if (observation.state === 'terminal') this.config.onAttemptFinished?.(ref.attemptId)
            if (observation.state === 'terminal' || (observation.state === 'idle' && observation.ownedWork === 'confirmed-stopped')) {
              const active = this.sessions.get(ref.attemptId)
              if (active) delete active.turn
            }
          } else if (payload.kind === 'turn.ended') {
            const active = this.sessions.get(ref.attemptId)
            if (active?.turn?.id === payload.turnId) delete active.turn
          } else if (payload.kind === 'input.evidence') {
            for (const inputId of payload.receipt.inputIds) {
              ledger.recordInput(ref, inputId, 0, payload.receipt.turnId, payload.receipt.evidence, payload.receipt.nativeMessageIds?.[0])
            }
          }
          ledger.updateAttemptObservation(ref.attemptId, observation)
        }
      },
      controlCall: async (request: ControlRequest, signal: AbortSignal) => {
        // A tool call can precede the first streamed model event. Bind it to the actual submitted turn.
        const turn = this.sessions.get(ref.attemptId)?.turn
        if (!turn || (request.turnId && request.turnId !== turn.id)) {
          return { callId: request.callId, state: 'denied', error: { code: 'STALE_TURN', phase: 'tool', retryable: false, message: 'No matching active turn' } }
        }
        const identity = { callId: request.callId, turnId: turn.id, inputIds: turn.inputs.map(input => input.id) }
        const call = request.kind === 'tool'
          ? { ...identity, kind: 'tool' as const, name: request.name, arguments: request.arguments }
          : { ...identity, kind: 'approval' as const, category: request.category, description: request.description, details: request.details }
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
      let prepared: ExecutionCommand
      try {
        prepared = await this.config.prepareCommand?.(command) ?? command
      } catch (error) {
        const failure = preparationFailure(error, command)
        this.config.ledger.failCommand(command.commandId, failure)
        await recordPreparationFailure(this.commandFailureContext(), command, failure)
        throw error
      }
      if (prepared.kind !== 'cancel' && !this.config.ledger.isCurrentAttempt(prepared.ref)) {
        this.config.ledger.settleCommand(command.commandId)
        return
      }
      if (prepared.kind === 'start') {
        await this.handleStart(prepared.ref, prepared.spec, prepared.initialTurn)
      } else if (prepared.kind === 'submit') {
        await this.handleSubmit(prepared.ref, prepared.turn)
      } else if (prepared.kind === 'cancel') {
        await this.handleCancel(prepared.ref, prepared.reason, prepared.deadline)
      }
      this.config.ledger.settleCommand(command.commandId)
    } catch (error) {
      const active = this.sessions.get(command.ref.attemptId)
      const submitted = command.kind === 'start' ? command.initialTurn : command.kind === 'submit' ? command.turn : undefined
      if (active && submitted && active.turn?.id === submitted.id) delete active.turn
      if (this.config.ledger.getCommandRecord(command.commandId)?.status !== 'failed') {
        const failure = commandFailure(error, command)
        this.config.ledger.failCommand(command.commandId, failure)
        await recordCommandFailure(this.commandFailureContext(), command, failure)
      }
      throw error
    } finally {
      this.activeCommands.delete(command.commandId)
    }
  }

  async dispatch(command: ExecutionCommand): Promise<CommandReceipt> {
    const digest = this.commandDigest(command)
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

  /** Durably accepts a command and runs it in the background; used by remote RPCs to acknowledge before an Agent turn ends. */
  accept(command: ExecutionCommand): CommandReceipt {
    const recorded = this.config.ledger.recordCommand(command, this.commandDigest(command))
    if (recorded.receipt.state === 'rejected') return recorded.receipt
    if (recorded.status === 'accepted' && !this.activeCommands.has(command.commandId)) {
      this.runInBackground(recorded.command ?? command)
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

  private commandDigest(command: ExecutionCommand): string {
    return digestOf({ kind: command.kind, ordinal: command.ordinal, ref: command.ref, ...('spec' in command ? { spec: command.spec, initialTurn: command.initialTurn } : {}), ...('turn' in command ? { turn: command.turn } : {}), ...('reason' in command ? { reason: command.reason } : {}) })
  }

  private runInBackground(command: ExecutionCommand): void {
    let run!: Promise<void>
    run = this.executeRecordedCommand(command).catch(() => {}).finally(() => this.inFlightCommands.delete(run))
    this.inFlightCommands.add(run)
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
        // The embedded host shares SQLite with the controller's remote outbox. Only the
        // controller may forward those commands. A standalone node has no controller Run.
        if (!cmd || this.config.ledger.getRun(cmd.ref.runId)?.target.placement === 'remote') {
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
    const configRevision = nodeConfigObservation(spec)
    // Older embedded commands omitted the local node. Bind the live session to the same identity
    // that saveAttempt obtains from its local Run, without changing the persisted command or receipt.
    if (!ref.scope.nodeId && spec.target.placement === 'local' && spec.target.nodeId === 'self') {
      const run = this.config.ledger.getRun(ref.runId)
      if (run?.target.placement === 'local' && run.scope.nodeId === 'self') {
        ref = { ...ref, scope: { ...ref.scope, nodeId: 'self' } }
      }
    }
    const runtime = await this.config.resolveRuntime(spec.target.runtimeId, spec)
    if (!this.config.ledger.isCurrentAttempt(ref)) return
    if (this.closed) throw new Error('AgentHost stopped before opening the session')
    const adapter = runtime ? this.config.registry.get(runtime.providerId, runtime.connection) : undefined
    if (!runtime || !adapter) {
      const error: ExecutionError = { code: 'ADAPTER_UNAVAILABLE', message: `No adapter for provider ${spec.target.providerId}`, phase: 'start', retryable: false }
      const obs: AttemptObservation = { ref, ...configRevision, nodeIncarnation: this.incarnation, state: 'terminal', lastEventSeq: 0, ownedWork: 'confirmed-stopped', exit: { kind: 'failure', at: nowIso(), error } }
      this.config.ledger.saveAttempt({ ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: 'missing', observation: obs }, spec)
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: obs })
      return
    }

    const provider = adapter.describe()
    const negotiated = negotiateCapabilities(spec.requirements, provider.capabilities ?? spec.negotiated)
    if (!negotiated.ok) {
      const obs: AttemptObservation = { ref, ...configRevision, nodeIncarnation: this.incarnation, state: 'terminal', lastEventSeq: 0, ownedWork: 'confirmed-stopped', exit: { kind: 'failure', at: nowIso(), error: negotiated.error } }
      this.config.ledger.saveAttempt({ ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: provider.adapterVersion, observation: obs }, spec)
      this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: obs })
      return
    }
    const imgCheck = validateTurnImages(initialTurn.inputs, negotiated.negotiated, spec.target.providerId, initialTurn.id)
    if (!imgCheck.ok) {
      const obs: AttemptObservation = { ref, ...configRevision, nodeIncarnation: this.incarnation, state: 'terminal', lastEventSeq: 0, ownedWork: 'confirmed-stopped', exit: { kind: 'failure', at: nowIso(), error: imgCheck.error } }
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

    const obs: AttemptObservation = { ref, nodeIncarnation: this.incarnation, state: 'starting', lastEventSeq: 0, ownedWork: 'active',
      ...configRevision,
    }
    const attempt: ExecutionAttempt = { ...ref, nodeIncarnation: this.incarnation, createdAt: nowIso(), adapterVersion: provider.adapterVersion, observation: obs }
    this.config.ledger.saveAttempt(attempt, spec)

    const binding = this.config.resolveBinding(ref, spec.tools.bindingId) ?? spec.tools
    const services = this.servicesFor(ref, binding, configRevision.nodeConfigRevision)
    if (spec.target.placement === 'remote' && this.config.prepareCommand) {
      await services.emit({ localEventId: randomUUID(), payload: {
        kind: 'attempt.status', observation: { ...obs, workspaceDirectory: spec.workspace.directory },
      } })
    }
    const turnTimeoutSignal = spec.budget.maxTurnMs > 0
      ? AbortSignal.any([AbortSignal.timeout(spec.budget.maxTurnMs), this.shutdownAbort.signal])
      : this.shutdownAbort.signal
    const session = await adapter.open({ ref, runtime, workspace: spec.workspace, spec }, services, turnTimeoutSignal)
    if (this.closed || !this.config.ledger.isCurrentAttempt(ref)) {
      const stopReason = this.closed ? 'AgentHost stopped' : 'Superseded while opening'
      const cancelledObs = await session.cancel(stopReason, new Date(Date.now() + 5000).toISOString()).catch(() => undefined)
      await session.close().catch(() => {})
      if (!this.closed) {
        const obsNow: AttemptObservation = cancelledObs ?? {
          ...obs,
          state: 'terminal',
          ownedWork: 'unknown',
          exit: { kind: 'cancelled', at: nowIso(), error: { code: 'CANCELLED', message: stopReason, phase: 'stop', retryable: false } },
        }
        const terminal = { ...obsNow, ...configRevision, state: 'terminal' as const }
        this.config.ledger.updateAttemptObservation(ref.attemptId, terminal)
        this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: terminal })
      }
      return
    }
    this.sessions.set(ref.attemptId, { session, adapter, ref, spec, runtime, services, turn: initialTurn })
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
      this.config.ledger.recordInput(ref, input.id, input.ticketSeq, initialTurn.id, inputReceipt.evidence, inputReceipt.nativeMessageIds?.[0])
    }
    this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'input.evidence', receipt: inputReceipt })
  }

  private async handleSubmit(ref: AttemptRef, turn: Extract<ExecutionCommand, { kind: 'submit' }>['turn']): Promise<void> {
    const active = this.sessions.get(ref.attemptId)
    if (!active) {
      const failure: ExecutionError = {
        code: 'SESSION_NOT_OPEN',
        message: `No active AgentSession for attempt ${ref.attemptId}`,
        phase: 'input',
        retryable: true,
      }
      throw Object.assign(new Error(failure.message), { executionError: failure })
    }
    const imgCheck = validateTurnImages(turn.inputs, active.spec.negotiated, active.spec.target.providerId, turn.id)
    if (!imgCheck.ok) {
      throw new Error(imgCheck.error.message)
    }
    const existing = this.config.ledger.getAttempt(ref.attemptId)
    if (!existing || !this.config.ledger.isCurrentAttempt(ref)) {
      throw new Error(`Attempt ${ref.attemptId} is no longer current`)
    }
    // Persist an active marker before the provider can spawn or resume its process. If
    // AgentHost exits before the first provider event arrives, recovery must not mistake
    // this turn for a confirmed-idle session and start a second writer in the workspace.
    await active.services.emit({
      localEventId: randomUUID(),
      payload: { kind: 'attempt.status', observation: { ...existing.observation, ref, state: 'starting', ownedWork: 'active' } },
    })
    const userText = extractTurnInputText(turn.inputs)
    if (userText) {
      this.config.ledger.appendEvent(ref, randomUUID(), {
        kind: 'user.input',
        turnId: turn.id,
        text: userText,
        inputIds: turn.inputs.map(i => i.id),
      })
    }
    const submitSignal = active.spec.budget.maxTurnMs > 0
      ? AbortSignal.any([AbortSignal.timeout(active.spec.budget.maxTurnMs), this.shutdownAbort.signal])
      : this.shutdownAbort.signal
    active.turn = turn
    const receipt = await active.session.submit(turn, submitSignal)
    for (const input of turn.inputs) {
      this.config.ledger.recordInput(ref, input.id, input.ticketSeq, turn.id, receipt.evidence, receipt.nativeMessageIds?.[0])
    }
    this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'input.evidence', receipt })
  }

  private async handleCancel(ref: AttemptRef, reason: string, deadline: string): Promise<void> {
    this.config.toolService.revokeAttempt(ref.attemptId)
    this.config.onAttemptFinished?.(ref.attemptId)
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
    const terminalObs: AttemptObservation = { ...obs, ...nodeConfigObservation(active.spec), state: 'terminal',
      exit: obs.exit ?? { kind: 'cancelled', at: nowIso(), error: { code: 'CANCELLED', message: reason, phase: 'stop', retryable: false } } }
    this.config.ledger.updateAttemptObservation(ref.attemptId, terminalObs)
    this.config.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation: terminalObs })
  }

  async inspect(ref: AttemptRef): Promise<AttemptObservation> {
    const active = this.sessions.get(ref.attemptId)
    if (active) {
      const observation = await active.session.inspect()
      // Adapters report process state. Only the ledger knows the sequence assigned to their events.
      return { ...observation, ...nodeConfigObservation(active.spec), lastEventSeq: this.config.ledger.latestEventSeq(ref.attemptId) }
    }
    const stored = this.config.ledger.getAttempt(ref.attemptId)
    if (stored) return { ...stored.observation, lastEventSeq: this.config.ledger.latestEventSeq(ref.attemptId) }
    return { ref, nodeIncarnation: this.incarnation, state: 'unknown', lastEventSeq: 0, ownedWork: 'unknown' }
  }

  async readEvents(ref: AttemptRef, afterSeq: number, limit: number): Promise<EventPage> {
    return this.config.ledger.readEvents(ref, afterSeq, limit)
  }

  /** Strictly read-only recovery reconciliation: never spawns, submits, or invokes tools. */
  async reconcile(ref: AttemptRef): Promise<RecoveryObservation> {
    const active = this.sessions.get(ref.attemptId)
    if (active) {
      const obs = await this.inspect(ref)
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
    const observation = { ...stored.observation, lastEventSeq: this.config.ledger.latestEventSeq(ref.attemptId) }
    if (observation.state === 'starting' || observation.state === 'running' || observation.state === 'stopping' || observation.ownedWork === 'unknown') {
      // Persisted as active or unconfirmed without a live handle in this process -> cannot confirm old writer stopped.
      return {
        ref,
        disposition: 'orphaned',
        observation: { ...observation, ownedWork: 'unknown' },
        evidence: ['no-live-process-in-current-incarnation'],
      }
    }
    if (observation.state === 'idle' && observation.ownedWork === 'confirmed-stopped') {
      const disposition = observation.conversation?.nativeThreadId ? 'native-resumable' : 'needs-context-rebuild'
      return { ref, disposition, observation, evidence: ['idle-ledger-observation'] }
    }
    return {
      ref,
      disposition: !stored.cancelled && observation.conversation?.nativeThreadId && observation.exit?.kind !== 'cancelled'
        ? 'native-resumable' : 'terminal',
      observation,
      evidence: ['ledger-observation'],
    }
  }

  async readTranscript(ref: AttemptRef, cursor?: string): Promise<TranscriptPage> {
    const events = this.config.ledger.readAllEvents(ref)
    const obs = this.config.ledger.getAttempt(ref.attemptId)?.observation
    return projectHostedTranscript(events, obs, cursor)
  }

  async shutdown(): Promise<void> {
    this.closed = true
    this.shutdownAbort.abort()
    await Promise.allSettled([...this.inFlightRecoveries, ...this.inFlightCommands])
    const entries = [...this.sessions.entries()]
    await Promise.allSettled(entries.map(async ([attemptId, entry]) => {
      this.config.toolService.revokeAttempt(attemptId)
      this.config.onAttemptFinished?.(attemptId)
      const deadline = new Date(Date.now() + 5000).toISOString()
      const obs = await entry.session.cancel('AgentHost stopped', deadline)
      await entry.session.close()
      const terminal = { ...obs, ...nodeConfigObservation(entry.spec), ref: entry.ref, nodeIncarnation: this.incarnation, state: 'terminal' as const }
      const event = this.config.ledger.appendEvent(entry.ref, randomUUID(), { kind: 'attempt.terminal', observation: terminal })
      this.config.ledger.updateAttemptObservation(attemptId, { ...terminal, lastEventSeq: event.seq })
      this.sessions.delete(attemptId)
    }))
  }
}

function nodeConfigObservation(spec: StartSpec): Partial<Pick<AttemptObservation, 'nodeConfigRevision' | 'workspaceHeadBranch' | 'workspaceBaseBranch'>> {
  return { ...(spec.nodeRuntimeConfig ? { nodeConfigRevision: spec.nodeRuntimeConfig.revision } : {}),
    ...(spec.workspace.headBranch ? { workspaceHeadBranch: spec.workspace.headBranch } : {}),
    ...(spec.workspace.baseBranch ? { workspaceBaseBranch: spec.workspace.baseBranch } : {}) }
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
