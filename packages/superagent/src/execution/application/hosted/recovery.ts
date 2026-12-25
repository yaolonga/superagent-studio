/**
 * Startup reconciliation for hosted ticket runs: syncs observed input reads, reconciles
 * recovered active or orphaned attempts, and resumes or settles interrupted assignments.
 */
import { awaitsInputRead, latestAssignment, liveTicket, runningAssignment, waitsForPerson, type Assignment, type EngineForExecutor, type Ticket } from '@superagent-studio/core'
import type { Deployment } from '../../../deployment.ts'
import type { Effects } from '../../../app/effects.ts'
import type { Store } from '../../../app/store.ts'
import { attemptReference, sameAttemptRef, type ExecutionAttempt, type ExecutionGateway, type RecoveryObservation } from '@superagent-studio/contracts/hosted'
import { executionMatchesDeployment } from '../repository-origin.ts'
import { capacityWait } from './capacity.ts'
import { syncObservedInputsRead, type HostedWatcherDeps } from './watcher.ts'
import { currentHostedReport, failHostedAssignment, hostedHandedOff, settleHostedOutcome } from './outcome.ts'

export interface HostedRecoveryContext {
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report' | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'execution' | 'atomic'>
  readonly effects: Pick<Effects, 'enqueue'> & Partial<Pick<Effects, 'pending'>>
  readonly deployment?: Pick<Deployment, 'provider' | 'repository' | 'gitea'>
  readonly gateway: ExecutionGateway
  readonly sessions: HostedWatcherDeps['sessions']
  readonly runningTickets: Set<string>
  readonly cancellingTickets: Set<string>
  closing(): boolean
  start(ticket: Ticket, assignment: Assignment): void
  restoreRetry?(attempt: ExecutionAttempt): boolean
  startWatcher(attempt: ExecutionAttempt, assignmentId: string, startAfterSeq: number, expectedTurnId?: string, recovering?: boolean): void
  syncRecoveredActiveAttempt(ticketId: string, assignmentId: string, attempt: ExecutionAttempt): void
  onError?(ticketId: string, error: unknown): void
}

/** The Ticket's first read per input is durable. An observation cursor alone cannot prove a domain write committed. */
export function recoverInputReads(ctx: Pick<HostedRecoveryContext, 'store' | 'engine'>, ticketId: string): Ticket | undefined {
  const { tickets, execution } = ctx.store
  let ticket = tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return
  const assignment = runningAssignment(ticket)
  if (!assignment) return ticket
  const unread = (current: Ticket) => current.inputs.filter(input => input.kind === 'trigger' && awaitsInputRead(input, assignment.id)).map(input => input.id)
  let ids = unread(ticket)
  if (!ids.length) return ticket
  for (const ref of execution.recordedAttempts(ticketId, assignment.id)) {
    const events = execution.replay.inputEvents(ref, ids)
    if (!events.length) continue
    syncObservedInputsRead(ctx, ticketId, events, true)
    // The Engine may have completed a previously merged ticket or consumed the last missing input.
    ticket = tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignment.id) return ticket
    ids = unread(ticket)
    if (!ids.length) break
  }
  return ticket
}

/** Reconciles all open hosted tickets after host restart. */
export async function resumeHostedTickets(ctx: HostedRecoveryContext): Promise<void> {
  ctx.store.execution.markPendingControlCallsUnknown()
  ctx.store.execution.markExecutingCommandsUnknown()
  const recoveries: Array<{ ticketId: string; work: Promise<void> }> = []
  for (const ticket of ctx.store.tickets.open()) {
    const currentTicket = recoverInputReads(ctx, ticket.id)
    if (!currentTicket || !liveTicket(currentTicket)) continue
    const assignment = runningAssignment(currentTicket)
    if (!assignment) {
      recoveries.push({ ticketId: currentTicket.id, work: reconcilePendingAssignment(ctx, currentTicket) })
      continue
    }
    const currentAttemptId = ctx.store.execution.getRunByAssignment(assignment.id)?.currentAttemptId
    if (currentAttemptId && ctx.effects.pending?.('hosted-stop-check', currentAttemptId)) continue
    if (currentAttemptId && ctx.effects.pending?.('hosted-cancel', currentAttemptId)) {
      ctx.cancellingTickets.add(currentTicket.id)
      continue
    }
    recoveries.push({ ticketId: currentTicket.id, work: reconcileRunningAssignment(ctx, currentTicket, assignment) })
  }
  await Promise.all(recoveries.map(async ({ ticketId, work }) => {
    try { await work } catch (error) { ctx.onError?.(ticketId, error) }
  }))
}

const stoppedMessage = 'The previous attempt was stopped. Retry the Ticket to start a new Assignment.'
const orphanedMessage = 'Hosted worker process was orphaned across host restart (ownedWork: unknown). Verify the original worker before retrying.'

function matchesRecovery(attempt: ExecutionAttempt, rec: RecoveryObservation): boolean {
  return sameAttemptRef(rec.ref, attempt) && sameAttemptRef(rec.observation?.ref, attempt)
    && Number.isSafeInteger(rec.observation.lastEventSeq) && rec.observation.lastEventSeq >= 0
}

/** A verified stop ends this Attempt. It never authorizes another launch on this Assignment. */
function recordVerifiedStop(ctx: HostedRecoveryContext, attempt: ExecutionAttempt, rec: RecoveryObservation): boolean {
  const { observation } = rec
  const error = observation.exit?.error
  if (error?.code !== 'STOP_MANUALLY_CONFIRMED') return false
  if (rec.disposition === 'terminal' && observation.state === 'terminal' && observation.ownedWork === 'confirmed-stopped') {
    ctx.store.atomic(() => {
      ctx.store.execution.retireAttempt(attempt, error)
      ctx.store.execution.updateAttemptObservation(attempt.attemptId, observation)
    })
  }
  return true
}

async function reconcilePendingAssignment(ctx: HostedRecoveryContext, currentTicket: Ticket): Promise<void> {
  const latest = latestAssignment(currentTicket)
  const pendingRun = latest ? ctx.store.execution.getRunByAssignment(latest.id) : undefined
  if (!latest || latest.state !== 'pending' || !pendingRun || latest.report?.state === 'failed' || waitsForPerson(currentTicket)) return
  // An older Assignment can block this workspace, but can never run the new Assignment.
  const activeAttempt = pendingRun.currentAttemptId ? ctx.store.execution.getAttempt(pendingRun.currentAttemptId) : undefined
  if (activeAttempt) {
    if (ctx.effects.pending?.('hosted-stop-check', activeAttempt.attemptId)) return
    if (activeAttempt.scope.assignmentId !== latest.id || activeAttempt.runId !== pendingRun.runId) {
      failHostedAssignment(ctx, currentTicket.id, latest.id, 'Attempt does not belong to this Assignment')
      return
    }
    if (ctx.effects.pending?.('hosted-cancel', activeAttempt.attemptId)) {
      ctx.cancellingTickets.add(currentTicket.id)
      return
    }
    if (activeAttempt.nodeIncarnation === 'remote' && capacityWait(ctx.store.execution, activeAttempt)?.kind === 'start') {
      if (!ctx.effects.pending?.('hosted-launch', latest.id)) ctx.start(currentTicket, latest)
      return
    }
    const stillPending = () => {
      const current = ctx.store.tickets.get(currentTicket.id)
      const assignment = current && latestAssignment(current)
      return !ctx.closing() && current && liveTicket(current) && assignment?.id === latest.id && assignment.state === 'pending'
        && ctx.store.execution.getRunByAssignment(latest.id)?.currentAttemptId === pendingRun.currentAttemptId
        && !ctx.effects.pending?.('hosted-cancel', activeAttempt.attemptId)
    }
    try {
      const rec = await ctx.gateway.reconcile(attemptReference(activeAttempt))
      if (!stillPending()) return
      if (!matchesRecovery(activeAttempt, rec)) {
        failHostedAssignment(ctx, currentTicket.id, latest.id, 'Recovery response does not match the original Attempt')
        return
      }
      if (recordVerifiedStop(ctx, activeAttempt, rec) || activeAttempt.cancelled) {
        failHostedAssignment(ctx, currentTicket.id, latest.id, stoppedMessage)
        return
      }
      const startCommand = ctx.store.execution.getCommandRecord(`start:${activeAttempt.attemptId}`)
      const pendingRemoteStart = activeAttempt.nodeIncarnation === 'remote'
        && startCommand?.kind === 'start'
        && ['accepted', 'executing', 'unknown'].includes(startCommand.status)
      if (rec.disposition === 'unknown' && pendingRemoteStart) {
        ctx.start(currentTicket, latest)
        return
      }
      if (rec.disposition === 'unknown' && activeAttempt.nodeIncarnation === 'remote') {
        ctx.syncRecoveredActiveAttempt(currentTicket.id, latest.id, activeAttempt)
        return
      }
      if (rec.disposition === 'orphaned' || rec.observation.ownedWork === 'unknown') {
        ctx.store.execution.updateAttemptObservation(activeAttempt.attemptId, { ...activeAttempt.observation, ownedWork: 'unknown' })
        failHostedAssignment(ctx, currentTicket.id, latest.id, orphanedMessage)
        return
      }
      // The command may have completed before assignmentStarted was committed. Its durable
      // events are authoritative. Replaying a launch here would repeat the original work.
      if (pendingRemoteStart) ctx.store.execution.settleCommand(startCommand.commandId)
      if (rec.disposition === 'still-running' || rec.observation.lastEventSeq > 0) {
        ctx.syncRecoveredActiveAttempt(currentTicket.id, latest.id, activeAttempt)
        return
      }
      failHostedAssignment(ctx, currentTicket.id, latest.id, rec.observation.exit?.error?.message ?? stoppedMessage)
    } catch (error) {
      if (!stillPending()) return
      if (activeAttempt.nodeIncarnation !== 'remote') throw error
      ctx.onError?.(currentTicket.id, error)
      const current = ctx.store.tickets.get(currentTicket.id)
      if (!current || !liveTicket(current) || latestAssignment(current)?.id !== latest.id) return
      const startCommand = ctx.store.execution.getCommandRecord(`start:${activeAttempt.attemptId}`)
      if (startCommand?.kind === 'start' && ['accepted', 'executing', 'unknown'].includes(startCommand.status)) {
        ctx.start(current, latest)
        return
      }
      ctx.syncRecoveredActiveAttempt(current.id, latest.id, activeAttempt)
    }
  } else {
    ctx.start(currentTicket, latest)
  }
}

async function reconcileRunningAssignment(ctx: HostedRecoveryContext, currentTicket: Ticket, assignment: Assignment): Promise<void> {
  const run = ctx.store.execution.getRunByAssignment(assignment.id)
  if (!run) return
  const attempt = run.currentAttemptId ? ctx.store.execution.getAttempt(run.currentAttemptId) : undefined
  if (!attempt) {
    ctx.start(currentTicket, assignment)
    return
  }
  if (run.target.placement === 'remote') {
    const wait = capacityWait(ctx.store.execution, attempt)
    if (wait) {
      if (wait.previousTurn) ctx.runningTickets.add(currentTicket.id)
      if (wait.kind === 'start') {
        if (!ctx.effects.pending?.('hosted-launch', assignment.id)) ctx.start(currentTicket, assignment)
      } else if (!ctx.effects.pending?.('hosted-delivery', currentTicket.id)) {
        ctx.effects.enqueue('hosted-delivery', currentTicket.id, { ticketId: currentTicket.id })
      }
      return
    }
    if (ctx.restoreRetry?.(attempt)) return
  }
  if (run.target.placement === 'remote' && ctx.store.execution.pendingSubmit(attempt.attemptId)) {
    // Re-send only the frozen command. Reconciliation against the preceding idle turn can
    // otherwise consume its result or start a second writer before the lost receipt arrives.
    ctx.runningTickets.add(currentTicket.id)
    ctx.effects.enqueue('hosted-delivery', currentTicket.id, { ticketId: currentTicket.id })
    return
  }
  const current = () => {
    const ticket = ctx.store.tickets.get(currentTicket.id)
    return !ctx.closing() && !!ticket && liveTicket(ticket) && runningAssignment(ticket)?.id === assignment.id
      && ctx.store.execution.getRunByAssignment(assignment.id)?.currentAttemptId === run.currentAttemptId
      && !ctx.cancellingTickets.has(currentTicket.id) && !ctx.effects.pending?.('hosted-cancel', attempt.attemptId)
  }
  const keepRemoteAttemptObserved = () => {
    if (!current()) return
    ctx.runningTickets.add(currentTicket.id)
    ctx.startWatcher(attempt, assignment.id, attempt.observation.lastEventSeq, undefined, true)
  }
  try {
    const rec = await ctx.gateway.reconcile(attemptReference(attempt))
    if (!current()) return
    if (!matchesRecovery(attempt, rec)) {
      failHostedAssignment(ctx, currentTicket.id, assignment.id, 'Recovery response does not match the original Attempt')
      return
    }
    if (recordVerifiedStop(ctx, attempt, rec)) {
      if (currentHostedReport(assignment)?.state !== 'failed') settleHostedOutcome(ctx, currentTicket.id, assignment.id, { state: 'failed', summary: stoppedMessage })
      return
    }
    if (rec.disposition === 'unknown' && attempt.nodeIncarnation === 'remote') {
      // The node may not have reconnected yet. Unreachable is not evidence of an orphan or failure.
      const startCommand = ctx.store.execution.getCommandRecord(`start:${attempt.attemptId}`)
      if (startCommand?.kind === 'start' && ['accepted', 'executing', 'unknown'].includes(startCommand.status)) {
        ctx.start(currentTicket, assignment)
        return
      }
      keepRemoteAttemptObserved()
      return
    }
    if (rec.disposition === 'still-running' && rec.observation.ownedWork !== 'unknown') {
      ctx.runningTickets.add(currentTicket.id)
      const cursor = attempt.nodeIncarnation === 'remote' ? attempt.observation.lastEventSeq : 0
      ctx.startWatcher(attempt, assignment.id, cursor, undefined, true)
      return
    }
    if (rec.disposition === 'orphaned' || rec.observation.ownedWork === 'unknown') {
      if (rec.observation.state === 'terminal' && rec.observation.ownedWork === 'unknown') {
        ctx.store.execution.updateAttemptObservation(attempt.attemptId, rec.observation)
        if (currentHostedReport(assignment)?.state !== 'failed') {
          settleHostedOutcome(ctx, currentTicket.id, assignment.id, { state: 'failed', summary: rec.observation.exit?.error?.message ?? orphanedMessage })
        }
      } else if (attempt.observation.state !== 'terminal') {
        ctx.store.execution.updateAttemptObservation(attempt.attemptId, { ...attempt.observation, ownedWork: 'unknown' })
        ctx.cancellingTickets.add(currentTicket.id)
        ctx.effects.enqueue('hosted-cancel', attempt.attemptId, {
          ticketId: currentTicket.id,
          assignmentId: assignment.id,
          attemptId: attempt.attemptId,
          reason: 'Hosted worker process was orphaned across host restart',
          commandId: `cancel:${attempt.attemptId}`,
        })
      } else if (currentHostedReport(assignment)?.state !== 'failed') {
        failHostedAssignment(ctx, currentTicket.id, assignment.id, orphanedMessage)
      }
      return
    }
    if (rec.observation.state === 'terminal' && rec.observation.exit?.kind === 'failure') {
      if (attempt.nodeIncarnation === 'remote' && rec.observation.lastEventSeq > attempt.observation.lastEventSeq) keepRemoteAttemptObserved()
      else settleTerminalAttempt(ctx, currentTicket, assignment, attempt, rec)
      return
    }
    if (rec.disposition === 'native-resumable' || rec.disposition === 'needs-context-rebuild') {
      const origin = ctx.store.triggers.get(currentTicket.origin.triggerId)
      if (!executionMatchesDeployment(currentTicket, origin, ctx.deployment)) {
        failHostedAssignment(ctx, currentTicket.id, assignment.id, 'Ticket repository is unknown or differs from this Profile')
        return
      }
      if (attempt.nodeIncarnation === 'remote' && rec.observation.lastEventSeq > attempt.observation.lastEventSeq) {
        // The node finished or advanced the turn while the controller was down. Replay its
        // durable event tail before deciding whether to resume the Assignment; the old
        // `waiting` report may predate inputs already delivered to that unseen turn.
        keepRemoteAttemptObserved()
        return
      }
      // The domain either starts a replacement assignment, forwards pending input, or keeps a settled ticket idle.
      ctx.engine.assignmentInterrupted(currentTicket.id, assignment.id)
      return
    }
    if (rec.disposition === 'terminal') {
      if (attempt.nodeIncarnation === 'remote' && rec.observation.exit?.kind !== 'cancelled'
        && rec.observation.lastEventSeq > attempt.observation.lastEventSeq) {
        keepRemoteAttemptObserved()
        return
      }
      settleTerminalAttempt(ctx, currentTicket, assignment, attempt, rec)
    }
  } catch (error) {
    // Reconcile transport failures must not leave a running Ticket without supervision.
    // The watcher retries the event stream and reports a prolonged outage; a second
    // reconcile timer could reattach after the watcher settles and replay old events.
    if (attempt.nodeIncarnation === 'remote') {
      if (!ctx.closing()) ctx.onError?.(currentTicket.id, error)
      keepRemoteAttemptObserved()
    }
    else throw error
  }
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
  const ledger = ctx.store.execution
  let turnId = ledger.latestDispatchedTurn(attempt)?.id
  if (turnId === undefined) {
    const last = ledger.replay.lastTurn(attempt)
    if (last && (!latestAsg.deliveredAt || last.occurredAt >= latestAsg.deliveredAt)) turnId = last.turnId
  }
  if (hostedHandedOff(latestAsg, turnId)) {
    ctx.engine.turnEnded(currentTicket.id, assignment.id)
    return
  }
  const lastTurnEnded = turnId === undefined ? undefined : ledger.replay.latestForTurn(attempt, turnId, 'turn.ended')
  if (lastTurnEnded?.status === 'failed' || rec.observation.exit?.kind === 'failure') {
    const summary = (lastTurnEnded?.status === 'failed' ? lastTurnEnded.error?.message : undefined)
      || rec.observation.exit?.error?.message
      || 'Hosted execution ended with failure.'
    settleHostedOutcome(ctx, currentTicket.id, assignment.id, { state: 'failed', summary })
    return
  }
  if (lastTurnEnded?.status === 'completed') {
    const candidate = ledger.replay.latestForTurn(attempt, lastTurnEnded.turnId, 'result.candidate')
    const candidateText = candidate?.content.map(c => c.kind === 'text' ? c.text : '').join('\n').trim() ?? ''
    const summary = candidateText || currentHostedReport(latestAsg, lastTurnEnded.turnId)?.summary || 'Hosted execution ended without a status report.'
    settleHostedOutcome(ctx, currentTicket.id, assignment.id, { state: 'waiting', summary }, Boolean(candidateText))
    return
  }
  if (rec.observation.exit?.kind === 'cancelled') {
    const origin = ctx.store.triggers.get(currentTicket.origin.triggerId)
    if (!executionMatchesDeployment(currentTicket, origin, ctx.deployment)) {
      failHostedAssignment(ctx, currentTicket.id, assignment.id, 'Ticket repository is unknown or differs from this Profile')
      return
    }
    ctx.engine.assignmentInterrupted(currentTicket.id, assignment.id)
    return
  }
  settleHostedOutcome(ctx, currentTicket.id, assignment.id, {
    state: 'failed',
    summary: rec.observation.exit?.error?.message || 'Hosted attempt terminated unexpectedly.',
  })
}
