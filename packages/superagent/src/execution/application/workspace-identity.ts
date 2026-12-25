/** Stable Git identity shared by first dispatch and later hosted attempts. No node paths or credentials are derived here. */
import { Engine, type Ticket } from '@superagent-studio/core'
import { sameAttemptRef, type AttemptObservation, type AttemptRef, type WorkspaceBinding } from '@superagent-studio/contracts/hosted'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import type { Store } from '../../app/store.ts'
import { branchName } from '../../sources/repo/changes/common.ts'
export { remoteHeadBranch } from '@superagent-studio/contracts/workspace-branch'

type WorkspaceStore = Pick<Store, 'tickets' | 'execution' | 'atomic'>

/** A workspace update requires a persisted owner, including the Run pointer and the complete Attempt reference. */
export function currentWorkspaceAttempt(ledger: Store['execution'], ref: AttemptRef): boolean {
  const attempt = ledger.getAttempt(ref.attemptId)
  const run = ledger.getRunByAssignment(ref.scope.assignmentId)
  return !!attempt && !!run && run.runId === ref.runId && run.currentAttemptId === ref.attemptId
    && attempt.observation.state !== 'stopping'
    && sameAttemptRef(attempt, ref) && sameAttemptRef(attempt.observation.ref, ref)
    && sameAttemptRef({ ...ref, scope: run.scope }, ref) && ledger.isCurrentAttempt(ref)
}

/** A launch has no Attempt yet. Check its predecessor and both next counters again after staging the turn. */
export function bindLaunchingWorkspace(store: WorkspaceStore, ref: AttemptRef, predecessor: string | undefined,
  workspace: Pick<WorkspaceBinding, 'headBranch' | 'baseBranch' | 'directory'>): Ticket | undefined {
  return Engine.bindWorkspace(store, ref.scope, workspace, execution => {
    const run = store.execution.getRunByAssignment(ref.scope.assignmentId)
    if (!run || run.runId !== ref.runId || run.currentAttemptId !== predecessor || !sameAttemptRef({ ...ref, scope: run.scope }, ref)) return false
    const next = store.execution.nextAttemptNumbers(ref.scope.ticketId)
    return next.attemptNumber === ref.attemptNumber && next.fence === ref.fence && execution.directory === workspace.directory
      && (!execution.headBranch || execution.headBranch === workspace.headBranch)
  })
}

/** Called only for a validated current Attempt observation; never accepts model text as branch identity. */
export function freezeObservedWorkspace(store: WorkspaceStore, ref: AttemptRef, observation: AttemptObservation): void {
  const { workspaceHeadBranch: headBranch, workspaceBaseBranch: baseBranch } = observation
  if (!headBranch || !branchName(headBranch) || (baseBranch && !branchName(baseBranch))) return
  if (!sameAttemptRef(observation.ref, ref) || observation.state === 'terminal' || observation.state === 'stopping') return
  Engine.bindWorkspace(store, ref.scope, { headBranch, baseBranch: baseBranch || undefined }, execution => {
    const expected = execution.headBranch ?? `ticket/${execution.name}-${canonicalDigest(ref.scope.ticketId).slice(0, 24)}`
    return headBranch === expected && currentWorkspaceAttempt(store.execution, ref)
  })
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
