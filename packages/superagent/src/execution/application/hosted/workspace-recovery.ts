/** Check every possible prior writer before taking ownership of a Ticket workspace. */
import type { Store } from '../../../app/store.ts'
import { attemptReference, sameAttemptRef, type ExecutionAttempt, type ExecutionGateway, type RecoveryObservation } from '@superagent-studio/contracts/hosted'

export type WorkspaceDecision =
  | { kind: 'clear' | 'stale' }
  | { kind: 'reattach'; attempt: ExecutionAttempt }
  | { kind: 'blocked'; message: string }

export function needsWorkspaceCheck(attempt: ExecutionAttempt): boolean {
  const { state, ownedWork } = attempt.observation
  return ownedWork !== 'confirmed-stopped' || (state !== 'idle' && state !== 'terminal')
}

/** A remote query is read-only. The response cannot release a different owner, fence or workspace. */
function confirmsStop(previous: ExecutionAttempt, recovery: RecoveryObservation): boolean {
  const { observation, disposition } = recovery
  return sameAttemptRef(previous, recovery.ref) && sameAttemptRef(previous, observation?.ref)
    && Number.isSafeInteger(observation.lastEventSeq) && observation.lastEventSeq >= 0
    && (disposition === 'terminal' || disposition === 'native-resumable')
    && observation.state === 'terminal' && observation.ownedWork === 'confirmed-stopped'
    && (!previous.observation.workspaceDirectory || !observation.workspaceDirectory
      || previous.observation.workspaceDirectory === observation.workspaceDirectory)
}

export async function reconcileWorkspaceWriters(
  store: Pick<Store, 'execution' | 'atomic'>,
  gateway: Pick<ExecutionGateway, 'reconcile'>,
  attempts: ExecutionAttempt[],
  currentAttemptId: string | undefined,
  current: () => boolean,
): Promise<WorkspaceDecision> {
  const ledger = store.execution
  let reattach: ExecutionAttempt | undefined
  let blocked: string | undefined
  for (const prior of attempts) {
    const ref = attemptReference(prior)
    const unconfirmed = `Previous attempt ${ref.attemptId} has unconfirmed background work (ownedWork: unknown). Verify the original node before retrying.`
    let rec: RecoveryObservation
    try {
      rec = await gateway.reconcile(ref)
    } catch {
      if (!current()) return { kind: 'stale' }
      blocked ??= unconfirmed
      continue
    }
    if (!current()) return { kind: 'stale' }
    const latest = ledger.getAttempt(ref.attemptId)
    if (!latest || !sameAttemptRef(latest, ref) || !sameAttemptRef(latest.observation.ref, ref)
      || !sameAttemptRef(rec?.ref, ref) || !sameAttemptRef(rec?.observation?.ref, ref)) {
      blocked ??= unconfirmed
      continue
    }
    if (!needsWorkspaceCheck(latest)) continue
    if (confirmsStop(latest, rec)) {
      store.atomic(() => {
        const previous = latest.observation
        ledger.retireAttempt(ref, { code: 'PREVIOUS_ATTEMPT_STOPPED', phase: 'recover', retryable: false,
          message: 'The original execution host confirmed that the previous worker stopped' })
        ledger.updateAttemptObservation(ref.attemptId, {
          ...previous, ref, state: 'terminal', ownedWork: 'confirmed-stopped',
          lastEventSeq: Math.max(previous.lastEventSeq, rec.observation.lastEventSeq),
          exit: rec.observation.exit ?? previous.exit,
        })
      })
      if (ref.attemptId === currentAttemptId && rec.observation.exit?.error?.code === 'STOP_MANUALLY_CONFIRMED') {
        blocked ??= `Previous attempt ${ref.attemptId} was manually confirmed stopped. Retry the Ticket to create a new Assignment.`
      }
      continue
    }
    if (latest.observation.ownedWork === 'unknown' || rec.observation.ownedWork === 'unknown'
      || rec.disposition === 'unknown' || rec.disposition === 'orphaned') {
      blocked ??= unconfirmed
    } else if (rec.disposition === 'still-running' && ref.attemptId === currentAttemptId && ledger.isCurrentAttempt(ref)) {
      reattach = latest
    } else if (rec.observation.state !== 'idle' || rec.observation.ownedWork !== 'confirmed-stopped'
      || !['needs-context-rebuild', 'native-resumable'].includes(rec.disposition)) {
      blocked ??= `Active attempt ${ref.attemptId} may still be running in the workspace. Refusing a concurrent workspace writer.`
    }
  }
  if (blocked) return { kind: 'blocked', message: blocked }
  return reattach ? { kind: 'reattach', attempt: reattach } : { kind: 'clear' }
}
