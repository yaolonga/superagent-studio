/** Repository mutations are scoped by the host, never by repository/owner supplied in model text. */
import { latestAssignment, liveTicket, runningAssignment, type Ticket } from '@superagent-studio/core'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { currentWorkspaceAttempt } from '../../execution/application/workspace-identity.ts'
import { executionMatchesDeployment } from '../../execution/application/repository-origin.ts'
import type { SourceContext } from '../../sources/host.ts'
import { ForgeChangeError } from '../../sources/repo/change-port.ts'
import { repoOriginOf, sameRepoOrigin } from '../../sources/repo/identity.ts'
import type { Store } from '../store.ts'

export interface DeliveryScope {
  ticketId: string
  assignmentId: string
  turnId?: string
  ref?: AttemptRef
  isCurrent?: () => boolean
}
export type DeliveryStore = Pick<Store, 'tickets' | 'triggers' | 'execution' | 'deliveries' | 'atomic'>
export type DeliveryIdentity = ReturnType<typeof deliveryIdentity>
export const deliveryIdentity = (context: SourceContext) => ({ origin: repoOriginOf(context.deployment), actor: context.deployment.github.login })

export function authorizeDelivery(store: DeliveryStore, context: SourceContext, scope: DeliveryScope,
  signal: AbortSignal, authorizationIssue: (ticket: Ticket) => string | undefined, identity?: DeliveryIdentity): Ticket {
  signal.throwIfAborted()
  const ticket = store.tickets.get(scope.ticketId)
  if (!ticket || !liveTicket(ticket)) throw new ForgeChangeError('TICKET_ENDED', 'The Ticket has ended')
  const issue = authorizationIssue(ticket)
  if (issue) throw new ForgeChangeError('MANDATE_INVALID', issue)
  const assignment = runningAssignment(ticket)
  if (assignment?.id !== scope.assignmentId || latestAssignment(ticket)?.id !== scope.assignmentId) {
    throw new ForgeChangeError('ASSIGNMENT_ENDED', 'This Assignment is no longer running')
  }
  if (!executionMatchesDeployment(ticket, store.triggers.get(ticket.origin.triggerId), context.deployment)) {
    throw new ForgeChangeError('REPOSITORY_MISMATCH', 'The Ticket belongs to a different or unidentified repository')
  }
  if (identity && (!sameRepoOrigin(identity.origin, repoOriginOf(context.deployment)) || identity.actor !== context.deployment.github.login)) {
    throw new ForgeChangeError('REPOSITORY_MISMATCH', 'The Profile repository or delivery account changed during the request')
  }
  if (scope.ref) {
    if (scope.ref.scope.ticketId !== ticket.id || scope.ref.scope.assignmentId !== assignment.id || !currentWorkspaceAttempt(store.execution, scope.ref)) {
      throw new ForgeChangeError('ATTEMPT_INVALID', 'This Attempt or fence is cancelled, terminal or superseded')
    }
    if (scope.turnId && store.execution.verifiedTurnInputs(scope.ref, scope.turnId) === undefined) {
      throw new ForgeChangeError('ATTEMPT_INVALID', 'The dispatched turn has been superseded')
    }
  } else {
    if (store.execution.getRunByAssignment(assignment.id) || ticket.executionRoute?.kind === 'hosted-agent') {
      throw new ForgeChangeError('ATTEMPT_REQUIRED', 'Hosted delivery requires a verified Attempt and fence')
    }
    if (!scope.isCurrent) throw new ForgeChangeError('ATTEMPT_REQUIRED', 'Embedded delivery requires a bound worker Session')
    if (scope.turnId !== undefined && assignment.turnId !== scope.turnId) throw new ForgeChangeError('ASSIGNMENT_ENDED', 'The worker turn has changed')
  }
  if (scope.isCurrent && !scope.isCurrent()) throw new ForgeChangeError('ATTEMPT_INVALID', 'The control request expired or lost ownership')
  return ticket
}
