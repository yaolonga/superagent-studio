/** Keep an unadmitted command intact. A busy previous turn still owns the workspace. */
import type { AttemptRef, CommandRecord, ExecutionError } from '@superagent-studio/contracts/hosted'
import { sameAttemptRef } from '@superagent-studio/contracts/hosted'
import type { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
import { Later } from '../../../app/effects.ts'
import type { Store } from '../../../app/store.ts'
import { clearRemoteDeliveryWait } from './remote-submit-command.ts'

export function waitingForCapacity(command?: CommandRecord): boolean {
  return command?.status === 'accepted' && (command.error?.code === 'NODE_CAPACITY_EXHAUSTED'
    || (command.kind === 'submit' && command.error?.code === 'ATTEMPT_BUSY'))
}

export function capacityWait(ledger: ExecutionLedgerStore, ref: AttemptRef) {
  const start = ledger.pendingStart(ref.attemptId)
  const record = waitingForCapacity(start) ? start : ledger.pendingSubmit(ref.attemptId)
  if (!waitingForCapacity(record) || !record?.command || !sameAttemptRef(record.command.ref, ref)) return
  return { nodeId: ref.scope.nodeId, since: record.recordedAt, kind: record.kind,
    ...(record.error?.code === 'ATTEMPT_BUSY' ? { previousTurn: true } : {}) }
}

export function deferForCapacity(store: Pick<Store, 'execution' | 'atomic' | 'get' | 'delete'>,
  ref: AttemptRef, commandId: string, error: ExecutionError, running: Set<string>): void {
  const ledger = store.execution
  const previousTurn = error.code === 'ATTEMPT_BUSY'
  const deferred = store.atomic(() => {
    const attempt = ledger.getAttempt(ref.attemptId)
    if (!attempt || !sameAttemptRef(attempt, ref) || !ledger.isCurrentAttempt(ref)
      || !ledger.deferCommandForCapacity(commandId, error)) return false
    if (!previousTurn) ledger.updateAttemptObservation(ref.attemptId, { ...attempt.observation, state: 'idle', ownedWork: 'confirmed-stopped' })
    clearRemoteDeliveryWait(store, ref.scope.assignmentId, ref.attemptId)
    return true
  })
  if (!deferred) return
  if (!previousTurn) running.delete(ref.scope.ticketId)
  // Vary retries across Profiles without charging provider failures or blocking later usable nodes.
  const age = Date.now() - Date.parse(ledger.getCommandRecord(commandId)!.recordedAt)
  const interval = age > 60_000 ? 10_000 : 3_000
  throw new Later(previousTurn ? 'Waiting for the previous turn' : 'Waiting for a shared node slot', interval + Math.floor(Math.random() * interval))
}

/** Reinstate writer protection synchronously before any replay can reach the network. */
export function protectReplay(ledger: ExecutionLedgerStore, ref: AttemptRef, commandId: string): void {
  if (!waitingForCapacity(ledger.getCommandRecord(commandId))) return
  const attempt = ledger.getAttempt(ref.attemptId)
  if (!attempt || !sameAttemptRef(attempt, ref) || !ledger.isCurrentAttempt(ref)) throw new Error('Attempt no longer current')
  ledger.updateAttemptObservation(ref.attemptId, { ...attempt.observation, state: 'starting', ownedWork: 'active' })
}
