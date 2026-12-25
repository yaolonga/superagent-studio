/** Hosted outcome handling is shared by launch, live observation and restart reconciliation. */
import { latestAssignment, liveTicket, reportFreshness, type Assignment, type EngineForExecutor } from '@superagent-studio/core'
import { resultRelay } from '../../../app/notices.ts'
import type { Sessions } from '../../../app/sessions.ts'
import type { Store } from '../../../app/store.ts'

interface OutcomeHost {
  readonly store: Pick<Store, 'tickets' | 'atomic'>
  readonly engine: Pick<EngineForExecutor, 'turnEnded' | 'report'>
  readonly sessions: Pick<Sessions, 'relay'>
}

/** A newer delivery invalidates a previous handoff. Equal timestamps require explicit turn evidence. */
export function currentHostedReport(assignment: Assignment, turnId?: string) {
  const report = assignment.report
  if (!report || (report.assignmentId && report.assignmentId !== assignment.id)) return undefined
  if (report.state === 'ready' && assignment.followupsResolved) return report
  const activeTurn = turnId ?? assignment.turnId
  if (activeTurn && report.turnId) return report.turnId === activeTurn ? report : undefined
  return assignment.deliveredAt && assignment.deliveredAt >= report.at ? undefined : report
}

export function hostedHandedOff(assignment: Assignment, turnId?: string): boolean {
  const report = currentHostedReport(assignment, turnId)
  return !!report && report.state !== 'progress' && report.state !== 'waiting'
}

/** Never create a fictitious completed turn for a rejected launch. The report and its wakeup commit together. */
export function failHostedAssignment(host: OutcomeHost, ticketId: string, assignmentId: string, summary: string): void {
  settleHostedOutcome(host, ticketId, assignmentId, { state: 'failed', summary }, true, false)
}

export function settleHostedOutcome(
  host: OutcomeHost,
  ticketId: string,
  assignmentId: string,
  outcome?: { state: 'waiting' | 'failed' | 'blocked'; summary: string },
  relayOutcome = true,
  turnEnded = true,
): void {
  host.store.atomic(() => {
    const current = host.store.tickets.get(ticketId)
    const owner = current && latestAssignment(current)
    if (!current || !liveTicket(current) || owner?.id !== assignmentId || owner.state === 'ended') return
    if (turnEnded) host.engine.turnEnded(ticketId, assignmentId)
    if (!outcome) return
    // Until a human follow-up is classified, the previous review is suspended, not discarded.
    if (outcome.state === 'waiting' && owner.report?.state === 'ready' && reportFreshness(current) === 'pending') return
    const updated = host.engine.report(ticketId, outcome)
    if (relayOutcome) {
      const relay = resultRelay(updated, outcome.state, outcome.summary)
      host.sessions.relay(relay.id, relay.text)
    }
  })
}
