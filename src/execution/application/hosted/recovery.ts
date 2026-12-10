/**
 * Startup reconciliation for hosted ticket runs: syncs observed input reads, reconciles
 * recovered active or orphaned attempts, and resumes or settles interrupted assignments.
 */
import { latestAssignment, latestReport, liveTicket, runningAssignment, type Assignment, type EngineForExecutor, type Ticket } from '../../../core/index.ts'
import type { Deployment } from '../../../deployment.ts'
import type { Effects } from '../../../app/effects.ts'
import type { Store } from '../../../app/store.ts'
import type { ExecutionAttempt, ExecutionGateway } from '../../contracts/hosted.ts'
import { executionMatchesDeployment } from '../repository-origin.ts'
import { settleHostedOutcome, syncObservedInputsRead, type HostedWatcherDeps } from './watcher.ts'

export interface HostedRecoveryContext {
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report' | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'execution' | 'atomic'>
  readonly effects: Pick<Effects, 'enqueue'>
  readonly deployment?: Pick<Deployment, 'provider' | 'repository' | 'gitea'>
  readonly gateway: ExecutionGateway
  readonly sessions: HostedWatcherDeps['sessions']
  readonly runningTickets: Set<string>
  readonly cancellingTickets: Set<string>
  closing(): boolean
  start(ticket: Ticket, assignment: Assignment): void
  startWatcher(attempt: ExecutionAttempt, assignmentId: string, startAfterSeq: number, expectedTurnId?: string, recovering?: boolean): void
  activeWorkspaceAttempt(ticketId: string): ExecutionAttempt | undefined
  unconfirmedWorkspaceAttempt(ticketId: string): ExecutionAttempt | undefined
  syncRecoveredActiveAttempt(ticketId: string, assignmentId: string, attempt: ExecutionAttempt): void
}

/** Reconciles all open hosted tickets after host restart. */
export function resumeHostedTickets(ctx: HostedRecoveryContext): void {
  ctx.store.execution.markPendingControlCallsUnknown()
  ctx.store.execution.markExecutingCommandsUnknown()
  for (const ticket of ctx.store.tickets.open()) {
    for (const att of ctx.store.execution.listAttemptsForTicket(ticket.id)) {
      const events = ctx.store.execution.readAllEvents(att)
      const hasNativeConsumed = events.some(e => e.payload.kind === 'input.evidence' && e.payload.receipt.evidence === 'consumed')
      const allowCompletedFallback = !hasNativeConsumed && events.some(e => e.payload.kind === 'turn.ended' && e.payload.status === 'completed')
      syncObservedInputsRead(ctx, ticket.id, events, allowCompletedFallback)
    }
    const currentTicket = ctx.store.tickets.get(ticket.id)
    if (!currentTicket || !liveTicket(currentTicket)) continue
    const assignment = runningAssignment(currentTicket)
    if (!assignment) {
      reconcilePendingAssignment(ctx, currentTicket)
      continue
    }
    reconcileRunningAssignment(ctx, currentTicket, assignment)
  }
}

function reconcilePendingAssignment(ctx: HostedRecoveryContext, currentTicket: Ticket): void {
  const latest = latestAssignment(currentTicket)
  const pendingRun = latest ? ctx.store.execution.getRunByAssignment(latest.id) : undefined
  if (!latest || latest.state !== 'pending' || !pendingRun) return
  const activeAttempt = (pendingRun.currentAttemptId ? ctx.store.execution.getAttempt(pendingRun.currentAttemptId) : undefined)
    ?? ctx.activeWorkspaceAttempt(currentTicket.id)
  if (activeAttempt) {
    void ctx.gateway.reconcile(activeAttempt).then(rec => {
      if (ctx.closing()) return
      if (rec.disposition === 'still-running') {
        ctx.syncRecoveredActiveAttempt(currentTicket.id, latest.id, activeAttempt)
        return
      }
      if (rec.disposition === 'orphaned' || rec.observation.ownedWork === 'unknown') {
        ctx.engine.report(currentTicket.id, {
          state: 'failed',
          summary: 'Hosted worker process was orphaned across host restart (ownedWork: unknown); workspace is locked against concurrent writers.',
        })
        return
      }
      if (!ctx.unconfirmedWorkspaceAttempt(currentTicket.id)) ctx.start(currentTicket, latest)
    }).catch(() => {})
  } else if (!ctx.unconfirmedWorkspaceAttempt(currentTicket.id)) {
    ctx.start(currentTicket, latest)
  }
}

function reconcileRunningAssignment(ctx: HostedRecoveryContext, currentTicket: Ticket, assignment: Assignment): void {
  const run = ctx.store.execution.getRunByAssignment(assignment.id)
  if (!run) return
  const attempt = run.currentAttemptId ? ctx.store.execution.getAttempt(run.currentAttemptId)
    : ctx.store.execution.listAttemptsForTicket(currentTicket.id).at(-1)
  if (!attempt) {
    ctx.start(currentTicket, assignment)
    return
  }
  const current = () => {
    const ticket = ctx.store.tickets.get(currentTicket.id)
    return !ctx.closing() && !!ticket && liveTicket(ticket) && runningAssignment(ticket)?.id === assignment.id
      && ctx.store.execution.getRunByAssignment(assignment.id)?.currentAttemptId === run.currentAttemptId
  }
  const retryRecovery = () => {
    if (!current()) return
    setTimeout(() => { if (current()) reconcileRunningAssignment(ctx, currentTicket, assignment) }, 2000).unref?.()
  }
  void ctx.gateway.reconcile(attempt).then(rec => {
    if (!current()) return
    if (rec.disposition === 'unknown' && attempt.nodeIncarnation === 'remote') {
      // The node may not have reconnected yet. Unreachable is not evidence of an orphan or failure.
      retryRecovery()
      return
    }
    if (rec.disposition === 'still-running') {
      ctx.runningTickets.add(currentTicket.id)
      ctx.startWatcher(attempt, assignment.id, 0, undefined, true)
      return
    }
    if (rec.disposition === 'orphaned' || rec.observation.ownedWork === 'unknown') {
      ctx.engine.assignmentInterrupted(currentTicket.id, assignment.id)
      if (attempt.observation.state !== 'terminal') {
        ctx.cancellingTickets.add(currentTicket.id)
        ctx.effects.enqueue('hosted-cancel', attempt.attemptId, {
          ticketId: currentTicket.id,
          assignmentId: assignment.id,
          attemptId: attempt.attemptId,
          reason: 'Hosted worker process was orphaned across host restart',
          commandId: `cancel:${attempt.attemptId}`,
        })
      } else {
        const latestNow = ctx.store.tickets.get(currentTicket.id)
        if (latestNow && liveTicket(latestNow)) {
          ctx.engine.report(currentTicket.id, {
            state: 'failed',
            summary: 'Hosted worker process was orphaned across host restart (ownedWork: unknown); workspace is locked against concurrent writers.',
          })
        }
      }
      return
    }
    if (rec.disposition === 'native-resumable' || rec.disposition === 'needs-context-rebuild') {
      const origin = ctx.store.triggers.get(currentTicket.origin.triggerId)
      if (!executionMatchesDeployment(currentTicket, origin, ctx.deployment)) {
        ctx.engine.report(currentTicket.id, { state: 'failed', summary: 'Ticket repository is unknown or differs from this Profile' })
        return
      }
      ctx.engine.assignmentInterrupted(currentTicket.id, assignment.id)
      ctx.start(currentTicket, assignment)
      return
    }
    if (rec.disposition === 'terminal') {
      settleTerminalAttempt(ctx, currentTicket, assignment, attempt, rec)
    }
  }).catch(() => { if (attempt.nodeIncarnation === 'remote') retryRecovery() })
}

function settleTerminalAttempt(
  ctx: HostedRecoveryContext,
  currentTicket: Ticket,
  assignment: Assignment,
  attempt: ExecutionAttempt,
  rec: Awaited<ReturnType<ExecutionGateway['reconcile']>>,
): void {
  const latestTicket = ctx.store.tickets.get(currentTicket.id)
  const latestAsg = latestTicket && latestAssignment(latestTicket)
  if (!latestTicket || !liveTicket(latestTicket) || latestAsg?.id !== assignment.id || latestAsg.state === 'ended') return
  const report = latestAsg.report
  const handedOff = report && report.state !== 'progress' && report.state !== 'waiting'
  if (handedOff) {
    ctx.engine.turnEnded(currentTicket.id, assignment.id)
    return
  }
  const events = ctx.store.execution.readAllEvents(attempt)
  const lastTurnEnded = [...events].reverse().find(e => e.payload.kind === 'turn.ended')?.payload as
    | { kind: 'turn.ended'; turnId: string; status: 'completed' | 'failed' | 'interrupted'; error?: { message?: string } }
    | undefined
  if (lastTurnEnded?.status === 'failed' || rec.observation.exit?.kind === 'failure') {
    const summary = (lastTurnEnded?.status === 'failed' ? lastTurnEnded.error?.message : undefined)
      || rec.observation.exit?.error?.message
      || 'Hosted execution ended with failure.'
    settleHostedOutcome(ctx, currentTicket.id, assignment.id, { state: 'failed', summary })
    return
  }
  if (lastTurnEnded?.status === 'completed') {
    const candidate = [...events].reverse().find(e => e.payload.kind === 'result.candidate' && e.payload.turnId === lastTurnEnded.turnId)
    const candidateText = candidate?.payload.kind === 'result.candidate'
      ? candidate.payload.content.map(c => c.kind === 'text' ? c.text : '').join('\n').trim()
      : ''
    const summary = candidateText || latestReport(latestTicket)?.summary || 'Hosted execution ended without a status report.'
    settleHostedOutcome(ctx, currentTicket.id, assignment.id, { state: 'waiting', summary }, Boolean(candidateText))
    return
  }
  if (rec.observation.exit?.kind === 'cancelled') {
    const origin = ctx.store.triggers.get(currentTicket.origin.triggerId)
    if (!executionMatchesDeployment(currentTicket, origin, ctx.deployment)) {
      ctx.engine.report(currentTicket.id, { state: 'failed', summary: 'Ticket repository is unknown or differs from this Profile' })
      return
    }
    ctx.engine.assignmentInterrupted(currentTicket.id, assignment.id)
    ctx.start(currentTicket, assignment)
    return
  }
  settleHostedOutcome(ctx, currentTicket.id, assignment.id, {
    state: 'failed',
    summary: rec.observation.exit?.error?.message || 'Hosted attempt terminated unexpectedly.',
  })
}
