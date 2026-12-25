/** Durable control-plane outbox for remote start commands whose RPC result may be lost. */
import { randomUUID } from 'node:crypto'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import type { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
import { matchesCommandReceipt, sameAttemptRef } from '@superagent-studio/contracts/hosted'
import type { Store } from '../../../app/store.ts'
import type { EngineForExecutor } from '@superagent-studio/core'
import type {
  CommandRecord,
  AttemptRef,
  CommandReceipt,
  ExecutionCommand,
  ExecutionError,
  ExecutionGateway,
} from '@superagent-studio/contracts/hosted'

/** A lost reply can be superseded by the first verified event from this Attempt. */
export function confirmObservedStart(
  store: Pick<Store, 'tickets' | 'atomic' | 'execution'>,
  engine: Pick<EngineForExecutor, 'inputsDelivered'>,
  ref: AttemptRef,
): void {
  const { ticketId, assignmentId } = ref.scope
  const record = store.execution.getCommandRecord(`start:${ref.attemptId}`)
  const command = record?.command
  if (!record || command?.kind !== 'start' || !sameAttemptRef(command.ref, ref)
    || !['accepted', 'executing', 'unknown'].includes(record.status)) return
  store.atomic(() => {
    const ticket = store.tickets.get(ticketId)
    const ids = command.initialTurn.inputs.map(input => input.id).filter(id => ticket?.undelivered.includes(id))
    if (ids.length) engine.inputsDelivered(ticketId, assignmentId, ids)
    store.execution.settleCommand(command.commandId)
  })
}

/** Raised when a remote start command was durably accepted but its final result is unknown. */
export class RemoteStartDispatchError extends Error {
  constructor(
    message: string,
    readonly executionError: ExecutionError,
    readonly ownershipUnknown: boolean,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'RemoteStartDispatchError'
  }
}

export function pendingRemoteStart(
  ledger: ExecutionLedgerStore,
  assignmentId: string,
  attemptId?: string,
): CommandRecord | undefined {
  if (attemptId) {
    const current = ledger.pendingStart(attemptId)
    return current?.command?.ref.scope.assignmentId === assignmentId && current.command.ref.attemptId === attemptId ? current : undefined
  }
  return ledger.listRecoverableCommands()
    .filter(record => record.kind === 'start'
      && record.command?.ref.scope.assignmentId === assignmentId)
    .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt))[0]
}

function commandDigest(command: Extract<ExecutionCommand, { kind: 'start' }>): string {
  return canonicalDigest({
    kind: command.kind,
    ordinal: command.ordinal,
    ref: command.ref,
    spec: command.spec,
    initialTurn: command.initialTurn,
  })
}

function failureFromThrown(error: unknown): ExecutionError {
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : undefined
  const candidate = value?.executionError ?? value?.data
  if (candidate && typeof candidate === 'object') {
    const structured = candidate as Partial<ExecutionError>
    if (typeof structured.code === 'string' && typeof structured.message === 'string'
      && typeof structured.phase === 'string' && typeof structured.retryable === 'boolean') {
      return structured as ExecutionError
    }
  }
  return {
    code: 'REMOTE_DISPATCH_UNKNOWN',
    message: error instanceof Error ? error.message : String(error),
    phase: 'start',
    // A thrown gateway RPC is transport-ambiguous; retrying this persisted command ID is idempotent.
    retryable: true,
  }
}

function failAttempt(ledger: ExecutionLedgerStore, command: Extract<ExecutionCommand, { kind: 'start' }>, error: ExecutionError): void {
  const current = ledger.getAttempt(command.ref.attemptId)
  const observation = {
    ...(current?.observation ?? {
      ref: command.ref,
      nodeIncarnation: command.spec.target.nodeId ?? 'remote',
      state: 'terminal' as const,
      lastEventSeq: 0,
      ownedWork: 'confirmed-stopped' as const,
    }),
    ref: command.ref,
    state: 'terminal' as const,
    ownedWork: 'confirmed-stopped' as const,
    exit: { kind: 'failure' as const, at: new Date().toISOString(), error },
  }
  const event = ledger.appendEvent(command.ref, randomUUID(), { kind: 'attempt.terminal', observation })
  ledger.updateAttemptObservation(command.ref.attemptId, { ...observation, lastEventSeq: event.seq })
}

/** Replays the exact persisted command id and payload after ambiguous transport failure. */
export async function dispatchRemoteStart(
  ledger: ExecutionLedgerStore,
  gateway: Pick<ExecutionGateway, 'dispatch'>,
  command: Extract<ExecutionCommand, { kind: 'start' }>,
): Promise<CommandReceipt> {
  const digest = commandDigest(command)
  let record = ledger.getCommandRecord(command.commandId)
  if (!record) {
    const result = ledger.recordCommand(command, digest)
    if (result.receipt.state === 'rejected') {
      ledger.failCommand(command.commandId, result.receipt.error)
      failAttempt(ledger, command, result.receipt.error)
      throw new RemoteStartDispatchError(result.receipt.error.message, result.receipt.error, false, false)
    }
    record = ledger.getCommandRecord(command.commandId)
  }

  if (!record || !record.command || record.requestDigest !== digest) {
    const error: ExecutionError = {
      code: 'REMOTE_START_COMMAND_CONFLICT',
      message: `Stored remote start command ${command.commandId} is missing or differs from the requested payload`,
      phase: 'recover',
      retryable: false,
    }
    throw new RemoteStartDispatchError(error.message, error, false, false)
  }
  if (record.status === 'settled') return record.receipt
  if (record.status === 'failed' || record.status === 'rejected') {
    const error = record.error
      ?? (record.receipt.state === 'rejected' ? record.receipt.error : undefined)
      ?? { code: 'REMOTE_START_COMMAND_FAILED', message: `Remote start command ${command.commandId} is already ${record.status}`, phase: 'recover' as const, retryable: false }
    throw new RemoteStartDispatchError(error.message, error, false, false)
  }
  if (record.status === 'accepted') ledger.markCommandExecuting(command.commandId)

  const settledOrCancelled = () => {
    const current = ledger.getCommandRecord(command.commandId)
    if (current?.status === 'failed' && current.error) {
      throw new RemoteStartDispatchError(current.error.message, current.error, false, false)
    }
    return current?.status === 'settled' ? current.receipt : undefined
  }

  try {
    const receipt = await gateway.dispatch(record.command)
    const observed = settledOrCancelled()
    if (observed) return observed
    if (!matchesCommandReceipt(receipt, command.commandId, command.ref)) {
      throw new Error('Remote acknowledgement does not match the start command')
    }
    if (receipt.state === 'rejected') {
      if (receipt.error.code === 'NODE_CAPACITY_EXHAUSTED' && receipt.error.phase === 'start' && receipt.error.retryable) {
        // A later refusal does not establish what happened to an earlier, unacknowledged send.
        throw new RemoteStartDispatchError(receipt.error.message, receipt.error, record.status !== 'accepted', true)
      }
      // A lost RPC response says nothing about whether the node has already claimed the workspace.
      if (['NODE_UNAVAILABLE', 'REQUEST_TIMEOUT', 'INTERNAL_ERROR'].includes(receipt.error.code)) {
        ledger.markCommandUnknown(command.commandId, receipt.error)
        throw new RemoteStartDispatchError(receipt.error.message, receipt.error, true, true)
      }
      ledger.failCommand(command.commandId, receipt.error)
      if (record.status === 'unknown') {
        // Rejection of a replay cannot prove that the earlier request never reached the worker.
        const attempt = ledger.getAttempt(command.ref.attemptId)
        if (attempt) ledger.updateAttemptObservation(command.ref.attemptId, {
          ...attempt.observation, state: 'unknown', ownedWork: 'unknown',
        })
      } else failAttempt(ledger, command, receipt.error)
      throw new RemoteStartDispatchError(receipt.error.message, receipt.error, false, false)
    }
    ledger.settleCommand(command.commandId)
    return receipt
  } catch (error) {
    if (error instanceof RemoteStartDispatchError) throw error
    const observed = settledOrCancelled()
    if (observed) return observed
    const failure = failureFromThrown(error)
    ledger.markCommandUnknown(command.commandId, failure)
    throw new RemoteStartDispatchError(failure.message, failure, true, failure.retryable)
  }
}
