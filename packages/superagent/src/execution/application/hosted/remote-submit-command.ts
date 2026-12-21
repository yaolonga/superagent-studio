/** Durable controller outbox for follow-up turns on an already open remote session. */
import type { Store } from '../../../app/store.ts'
import { KV } from '../../../kv.ts'
import { matchesCommandReceipt, sameAttemptRef, type AttemptRef, type ExecutionCommand, type ExecutionError, type ExecutionGateway } from '@superagent-studio/contracts/hosted'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import { structuredExecutionError } from '@superagent-studio/agent-host/transient-error'

export type SubmitCommand = Extract<ExecutionCommand, { kind: 'submit' }>

/** Persist remote-unavailable waiting separately from Ticket delivery failures; inputs remain queued. */
export function markRemoteDeliveryWait(
  store: Pick<Store, 'get' | 'set'>,
  ref: AttemptRef,
  reason: string,
  at = new Date().toISOString(),
): void {
  const { ticketId, assignmentId, nodeId } = ref.scope
  if (!nodeId || nodeId === 'self') return
  const key = KV.hosted.deliveryWait(assignmentId)
  const previous = store.get(key)
  store.set(key, {
    ticketId,
    assignmentId,
    attemptId: ref.attemptId,
    nodeId,
    since: previous?.attemptId === ref.attemptId ? previous.since : at,
    at,
    reason: reason.slice(0, 300),
  })
}

/** Clear only a matching attempt, so an old reconnect cannot erase a newer outage marker. */
export function clearRemoteDeliveryWait(
  store: Pick<Store, 'get' | 'delete'>,
  assignmentId: string,
  attemptId?: string,
): void {
  const key = KV.hosted.deliveryWait(assignmentId)
  const current = store.get(key)
  if (current && (!attemptId || current.attemptId === attemptId)) store.delete(key)
}

/** Freeze the last settled cursor before sending anything. No observer advances it until acknowledgement. */
export function stageRemoteSubmit(
  store: Pick<Store, 'execution' | 'atomic'>,
  command: SubmitCommand,
  afterSeq: number,
): ExecutionError | undefined {
  const { ref, turn, ordinal, kind } = command
  const ledger = store.execution
  return store.atomic(() => {
    const current = ledger.getAttempt(ref.attemptId)
    if (!current || !sameAttemptRef(current, ref) || ledger.pendingSubmit(ref.attemptId) || !ledger.isCurrentAttempt(ref)) {
      return { code: 'ATTEMPT_INVALID', phase: 'input', retryable: false, message: 'Attempt is busy, cancelled or superseded' }
    }
    const { receipt } = ledger.recordCommand(command, canonicalDigest({ kind, ordinal, ref, turn }))
    if (receipt.state === 'rejected') return receipt.error
    ledger.updateAttemptObservation(ref.attemptId, {
      ...current.observation, ref, state: 'starting', ownedWork: 'active', lastEventSeq: Math.max(current.observation.lastEventSeq, afterSeq),
    })
    return undefined
  })
}

/** An interrupted RPC is ambiguous even when represented as a rejected receipt by the gateway. */
export async function sendRemoteSubmit(
  gateway: Pick<ExecutionGateway, 'dispatch'>,
  command: SubmitCommand,
): Promise<{ state: 'accepted' } | { state: 'unknown' | 'rejected'; error: ExecutionError }> {
  try {
    const receipt = await gateway.dispatch(command)
    if (!matchesCommandReceipt(receipt, command.commandId, command.ref)) {
      throw new Error('Remote acknowledgement does not match the submitted command')
    }
    if (receipt.state !== 'rejected') return { state: 'accepted' }
    const { error } = receipt
    return { state: ['REQUEST_TIMEOUT', 'NODE_UNAVAILABLE', 'INTERNAL_ERROR'].includes(error.code) ? 'unknown' : 'rejected', error }
  } catch (error) {
    return { state: 'unknown', error: structuredExecutionError(error) ?? {
      code: 'REMOTE_DISPATCH_UNKNOWN', phase: 'input', retryable: true,
      message: error instanceof Error ? error.message : String(error),
    } }
  }
}
