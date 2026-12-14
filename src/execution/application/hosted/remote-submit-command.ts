/** Durable controller outbox for follow-up turns on an already open remote session. */
import type { Store } from '../../../app/store.ts'
import { matchesCommandReceipt, sameAttemptRef, type ExecutionCommand, type ExecutionError, type ExecutionGateway } from '../../contracts/hosted.ts'
import { canonicalDigest } from '../../providers/shared/canonical-digest.ts'
import { structuredExecutionError } from '../transient-error.ts'

export type SubmitCommand = Extract<ExecutionCommand, { kind: 'submit' }>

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
