/** Stable Git identity shared by first dispatch and later hosted attempts. No node paths or credentials are derived here. */
import type { Ticket } from '../../core/index.ts'
import type { ExecutionScope, WorkspaceBinding } from '../contracts/hosted.ts'
import { canonicalDigest } from '../providers/shared/canonical-digest.ts'
import type { Store } from '../../app/store.ts'
import { latestAssignment, liveTicket } from '../../core/index.ts'
import type { AttemptObservation, AttemptRef } from '../contracts/hosted.ts'

export function remoteHeadBranch(scope: Pick<ExecutionScope, 'controllerId' | 'profileId' | 'ticketId'>, name: string): string {
  return `ticket/${canonicalDigest([scope.controllerId ?? '', scope.profileId, scope.ticketId]).slice(0, 16)}/${name}`
}

/** Called only for a validated current Attempt observation; never accepts model text as branch identity. */
export function freezeObservedWorkspace(store: Pick<Store, 'tickets' | 'execution'>, ref: AttemptRef, observation: AttemptObservation): void {
  if (!store.execution.isCurrentAttempt(ref)) return
  const ticket = store.tickets.get(ref.scope.ticketId)
  if (!ticket?.execution || !liveTicket(ticket) || latestAssignment(ticket)?.id !== ref.scope.assignmentId) return
  const { workspaceHeadBranch: headBranch, workspaceBaseBranch: baseBranch } = observation
  const expected = ticket.execution.headBranch ?? `ticket/${ticket.execution.name}-${canonicalDigest(ticket.id).slice(0, 24)}`
  if (!headBranch || headBranch !== expected) return
  const execution = { ...ticket.execution, headBranch,
    ...(!ticket.execution.baseBranch && baseBranch ? { baseBranch } : {}) }
  if (JSON.stringify(execution) !== JSON.stringify(ticket.execution)) store.tickets.save({ ...ticket, execution })
}

/** Empty baseBranch deliberately means the repository default, frozen separately from later Profile settings. */
export function freezeHostedWorkspace(ticket: Ticket, priorWorkspace: WorkspaceBinding | undefined, deploymentBaseBranch?: string): {
  baseBranch?: string; headBranch?: string
} {
  const execution = ticket.execution
  const baseBranch = execution?.baseBranch ?? priorWorkspace?.baseBranch ?? priorWorkspace?.branch ?? deploymentBaseBranch ?? ''
  const headBranch = execution?.headBranch ?? priorWorkspace?.headBranch
  return { baseBranch, ...(headBranch ? { headBranch } : {}) }
}
