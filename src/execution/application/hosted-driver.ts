/**
 * `HostedAgentDriver`: thin coordinator for external hosted agents (such as local Codex) via `ExecutionGateway`,
 * composing `TargetResolver`, `HostedAttemptWatcher`, and `createHostedReaders`.
 */
import { randomUUID } from 'node:crypto'
import { latestAssignment, latestReport, liveTicket, runningAssignment, type AssessmentOutcome, type Assignment, type EngineForExecutor, type Ticket, type Trigger } from '../../core/index.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Deployment, Machine } from '../../deployment.ts'
import type { Store } from '../../app/store.ts'
import { Later, type Effects } from '../../app/effects.ts'
import { ticketExecution } from './ticket-execution.ts'
import type { DevlogStore } from '../../app/devlog.ts'
import { type Variable } from '../../app/execution-environment.ts'
import { Prompts } from '../../app/prompts.ts'
import type { Sessions } from '../../app/sessions.ts'
import type { HealthEntry } from '../../infra/health.ts'
import { ensureWorkspace } from '../../executor/workspace.ts'
import type { AcceptedOutcome } from './execution-service.ts'
import { withWorkspaceLock } from './cleanup.ts'
import { ExecutionLedgerStore } from './ledger.ts'
import { executionMatchesDeployment, executionRepository } from './repository-origin.ts'
import { DefaultTargetResolver, canonicalDigest, type ResolvedTargetPlan, type TargetResolver } from './target-resolver.ts'
import { validateTurnImages } from '../providers/shared/turn-prompt.ts'
import { buildInitialHostedTurnInputs, buildPromptContextUpdate, formatHostedInputs } from './hosted/inputs.ts'
import { createHostedReaders, readAttemptTranscriptPage } from './hosted/transcript-reader.ts'
import { HostedAttemptWatcher, settleHostedOutcome, syncObservedInputsRead } from './hosted/watcher.ts'
import type { WorkerSlots } from './slots.ts'
import type { ExecutionDriver, ExecutionReadPort, LegacyExecutionResourcePort, TranscriptPage } from '../contracts/index.ts'
import type {
  AgentRegistry,
  AttemptRef,
  ExecutionGateway,
  ExecutionRun,
  ExecutionTarget,
  ExecutionTurn,
  StartSpec,
  ToolBinding,
} from '../contracts/hosted.ts'

const nowIso = (): string => new Date().toISOString()
const digestOf = canonicalDigest

export interface HostedAgentDriverHost {
  readonly context: Context
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report' | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'settings' | 'atomic' | 'afterCommit' | 'execution' | 'get' | 'set'> & {
    readonly devlog?: Pick<DevlogStore, 'recall' | 'activeDecisions'>
  }
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly deployment?: Pick<Deployment, 'provider' | 'repository' | 'gitea'>
  readonly lifetime: AbortSignal
  readonly sessions: Pick<Sessions, 'relay' | 'promptVersion' | 'mayRead'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly slots: WorkerSlots
  readonly gateway: ExecutionGateway
  readonly registry?: Pick<AgentRegistry, 'list'>
  readonly targetResolver?: TargetResolver
  readonly toolNamesForTicket: (ticket: Ticket) => string[]
  readonly transientBackoffMs?: number
  resolveAttachments?(ticket: Ticket, trigger: Trigger, text: string, workDir: string, signal?: AbortSignal): Promise<Array<{ kind: 'image' | 'file'; path: string; name: string }>>
  closing(): boolean
  paused(): boolean
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  repliedTo(trigger: Trigger): Trigger | undefined
}

/** ExecutionDriver implementation that supervises hosted external agents through TargetResolver, ExecutionGateway, and HostedAttemptWatcher. */
export class HostedAgentDriver implements ExecutionDriver<Ticket, Assignment, AcceptedOutcome> {
  readonly kind = 'hosted-agent' as const
  readonly reader: ExecutionReadPort
  readonly legacyReader: LegacyExecutionResourcePort
  private readonly runningTickets = new Set<string>()
  private readonly cancellingTickets = new Set<string>()
  private readonly bindingsByAttempt = new Map<string, ToolBinding>()
  private readonly promptRevisions = new Map<string, string>()
  private readonly targetResolver: TargetResolver
  private readonly watcher: HostedAttemptWatcher

  constructor(private readonly host: HostedAgentDriverHost) {
    this.targetResolver = host.targetResolver ?? new DefaultTargetResolver({ registry: host.registry })
    this.watcher = new HostedAttemptWatcher({
      get engine() { return host.engine },
      store: host.store,
      effects: host.effects,
      lifetime: host.lifetime,
      sessions: host.sessions,
      slots: host.slots,
      gateway: host.gateway,
      transientBackoffMs: host.transientBackoffMs,
      runningTickets: this.runningTickets,
      closing: () => host.closing(),
      paused: () => host.paused(),
      onError: error => host.context.logger?.warn('hosted-watcher error: %s', String(error)),
    })

    host.effects.handle('hosted-launch', payload => this.launchQueued(payload), {
      limit: () => host.paused() ? 0 : host.slots.launches(),
      retry: [5000, 300_000],
    })
    host.effects.handle('hosted-delivery', payload => this.deliverQueued(payload.ticketId), {
      limit: () => host.paused() ? 0 : 4,
      quiet: true,
    })
    host.effects.handle('hosted-cancel', payload => this.cancelQueued(payload), {
      limit: () => 4,
      retry: [2000, 60_000],
    })

    const readers = createHostedReaders({
      store: host.store,
      prompts: host.prompts,
      gateway: host.gateway,
      readRetry: ticketId => this.watcher.getRetry(ticketId),
    })
    this.reader = readers.reader
    this.legacyReader = readers.legacyReader
  }

  getBinding(attemptId: string): ToolBinding | undefined {
    return this.bindingsByAttempt.get(attemptId)
  }

  /** Reads transcript entries for a specific hosted execution attempt belonging to `ticketId`. */
  async readAttemptTranscript(ticketId: string, attemptId: string, cursor?: string): Promise<TranscriptPage> {
    const attempt = this.host.store.execution.listAttemptsForTicket(ticketId).find(a => a.attemptId === attemptId)
    if (!attempt) return { entries: [] }
    return readAttemptTranscriptPage({ store: this.host.store, gateway: this.host.gateway }, ticketId, attempt, cursor)
  }

  isTicketRunning(ticketId: string): boolean {
    return this.runningTickets.has(ticketId)
  }

  prepare(ticket: Ticket, outcome: AcceptedOutcome): Ticket {
    const execution = ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir)
    const repositoryOrigin = executionRepository(this.host.deployment)
    return { ...ticket, execution: { ...execution, ...(repositoryOrigin ? { repositoryOrigin } : {}) } }
  }

  start(ticket: Ticket, assignment: Assignment): void {
    const ledger: ExecutionLedgerStore = this.host.store.execution
    if (!ledger.getRunByAssignment(assignment.id)) {
      const priorRun = ledger.listRunsForTicket(ticket.id).at(-1)
      const priorTarget = priorRun?.conversation?.nativeThreadId ? priorRun.target : undefined
      const resolved = this.resolvePlan(ticket, priorTarget)
      if (!resolved.ok) {
        if (liveTicket(ticket)) {
          this.host.engine.report(ticket.id, { state: 'failed', summary: resolved.error.message })
        }
        return
      }
      ledger.saveRun({
        runId: `run-${randomUUID().slice(0, 12)}`,
        scope: { profileId: 'default', ticketId: ticket.id, assignmentId: assignment.id },
        target: resolved.plan.target,
        createdAt: nowIso(),
        configDigest: resolved.plan.effectiveConfigDigest,
        ...(priorRun?.conversation ? { conversation: priorRun.conversation } : {}),
      })
    }
    this.host.effects.enqueue('hosted-launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }

  deliver(ticket: Ticket, _assignment: Assignment): void {
    this.host.effects.enqueue('hosted-delivery', ticket.id, { ticketId: ticket.id })
  }

  private unconfirmedWorkspaceAttempt(ticketId: string) {
    return this.host.store.execution.listAttemptsForTicket(ticketId)
      .find(a => a.observation.ownedWork === 'unknown')
  }

  private activeWorkspaceAttempt(ticketId: string) {
    return this.host.store.execution.listAttemptsForTicket(ticketId)
      .find(a => a.observation.state === 'starting' || a.observation.state === 'running' || a.observation.state === 'stopping')
  }

  private syncRecoveredActiveAttempt(ticketId: string, assignmentId: string, attempt: AttemptRef): void {
    const ticket = this.host.store.tickets.get(ticketId)
    const asg = ticket?.assignments.find(a => a.id === assignmentId)
    if (ticket && asg?.state === 'pending') {
      this.host.engine.assignmentStarted(ticketId, assignmentId)
      const events = this.host.store.execution.readAllEvents(attempt)
      const userInputIds = events.flatMap(e => e.payload.kind === 'user.input' ? e.payload.inputIds : [])
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      const candidateIds = userInputIds.length
        ? userInputIds
        : ticket.inputs.filter(i => ticket.undelivered.includes(i.id)).map(i => i.id)
      const deliveredIds = candidateIds.filter(id => ticket.undelivered.includes(id))
      if (deliveredIds.length) {
        this.host.engine.inputsDelivered(ticketId, assignmentId, deliveredIds)
      }
    }
    this.runningTickets.add(ticketId)
    this.startWatcher(attempt, assignmentId, 0)
  }

  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.watcher.clearAssignmentRetry(assignment.id)
    this.watcher.clearTicketRetryDiagnostic(ticket.id)

    const run = this.host.store.execution.getRunByAssignment(assignment.id)
    const attempt = run?.currentAttemptId ? this.host.store.execution.getAttempt(run.currentAttemptId)
      : this.host.store.execution.listAttemptsForTicket(ticket.id).at(-1)

    if (attempt && attempt.observation.state !== 'terminal') {
      this.cancellingTickets.add(ticket.id)
      this.host.effects.enqueue('hosted-cancel', attempt.attemptId, {
        ticketId: ticket.id,
        assignmentId: assignment.id,
        attemptId: attempt.attemptId,
        reason,
        commandId: `cancel:${attempt.attemptId}`,
      })
      this.host.store.afterCommit(() => {
        this.watcher.abortTicket(ticket.id)
      })
      return
    }

    this.host.store.afterCommit(() => {
      this.watcher.abortTicket(ticket.id)
      this.runningTickets.delete(ticket.id)
      this.host.slots.free(ticket.id)
    })
  }

  private async cancelQueued(payload: {
    ticketId: string
    assignmentId: string
    attemptId: string
    reason: string
    commandId: string
  }): Promise<void> {
    const attempt = this.host.store.execution.getAttempt(payload.attemptId)
    if (!attempt) {
      this.cancellingTickets.delete(payload.ticketId)
      this.runningTickets.delete(payload.ticketId)
      this.host.slots.free(payload.ticketId)
      return
    }
    try {
      if (attempt.observation.state !== 'terminal') {
        const receipt = await this.host.gateway.dispatch({
          version: 1,
          commandId: payload.commandId,
          ordinal: 9999,
          ref: attempt,
          issuedAt: nowIso(),
          kind: 'cancel',
          reason: payload.reason,
          deadline: new Date(Date.now() + 10_000).toISOString(),
        })
        if (receipt.state === 'rejected' && receipt.error.code !== 'ATTEMPT_CANCELLED' && receipt.error.code !== 'STALE_FENCE') {
          throw new Error(receipt.error.message)
        }
      }
      const obs = await this.host.gateway.inspect(attempt)
      if (obs.ownedWork === 'unknown') {
        const current = this.host.store.tickets.get(payload.ticketId)
        if (current && liveTicket(current)) {
          this.host.engine.report(payload.ticketId, {
            state: 'failed',
            summary: `Cancellation could not confirm worker processes stopped for ${attempt.attemptId} (ownedWork: unknown): ${payload.reason}.`,
          })
        }
      }
    } finally {
      this.watcher.abortTicket(payload.ticketId)
      this.cancellingTickets.delete(payload.ticketId)
      this.runningTickets.delete(payload.ticketId)
      this.host.slots.free(payload.ticketId)
    }
  }

  install(): void {}

  resume(): void {
    this.host.store.execution.markPendingControlCallsUnknown()
    this.host.store.execution.markExecutingCommandsUnknown()
    for (const ticket of this.host.store.tickets.open()) {
      for (const att of this.host.store.execution.listAttemptsForTicket(ticket.id)) {
        const events = this.host.store.execution.readAllEvents(att)
        const hasNativeConsumed = events.some(e => e.payload.kind === 'input.evidence' && e.payload.receipt.evidence === 'consumed')
        const allowCompletedFallback = !hasNativeConsumed && events.some(e => e.payload.kind === 'turn.ended' && e.payload.status === 'completed')
        syncObservedInputsRead(this.host, ticket.id, events, allowCompletedFallback)
      }
      const currentTicket = this.host.store.tickets.get(ticket.id)
      if (!currentTicket || !liveTicket(currentTicket)) continue
      const assignment = runningAssignment(currentTicket)
      if (!assignment) {
        const latest = latestAssignment(currentTicket)
        const pendingRun = latest ? this.host.store.execution.getRunByAssignment(latest.id) : undefined
        if (latest?.state === 'pending' && pendingRun) {
          const activeAttempt = (pendingRun.currentAttemptId ? this.host.store.execution.getAttempt(pendingRun.currentAttemptId) : undefined)
            ?? this.activeWorkspaceAttempt(currentTicket.id)
          if (activeAttempt) {
            void this.host.gateway.reconcile(activeAttempt).then(rec => {
              if (this.host.closing()) return
              if (rec.disposition === 'still-running') {
                this.syncRecoveredActiveAttempt(currentTicket.id, latest.id, activeAttempt)
                return
              }
              if (rec.disposition === 'orphaned' || rec.observation.ownedWork === 'unknown') {
                this.host.engine.report(currentTicket.id, {
                  state: 'failed',
                  summary: 'Hosted worker process was orphaned across host restart (ownedWork: unknown); workspace is locked against concurrent writers.',
                })
                return
              }
              if (!this.unconfirmedWorkspaceAttempt(currentTicket.id)) this.start(currentTicket, latest)
            }).catch(() => {})
          } else if (!this.unconfirmedWorkspaceAttempt(currentTicket.id)) {
            this.start(currentTicket, latest)
          }
        }
        continue
      }
      const run = this.host.store.execution.getRunByAssignment(assignment.id)
      if (!run) continue
      const attempt = run.currentAttemptId ? this.host.store.execution.getAttempt(run.currentAttemptId)
        : this.host.store.execution.listAttemptsForTicket(currentTicket.id).at(-1)
      if (!attempt) {
        this.start(currentTicket, assignment)
        continue
      }
      void this.host.gateway.reconcile(attempt).then(rec => {
        if (this.host.closing()) return
        if (rec.disposition === 'still-running') {
          this.runningTickets.add(currentTicket.id)
          this.startWatcher(attempt, assignment.id, 0)
          return
        }
        if (rec.disposition === 'orphaned' || rec.observation.ownedWork === 'unknown') {
          this.host.engine.assignmentInterrupted(currentTicket.id, assignment.id)
          if (attempt.observation.state !== 'terminal') {
            this.cancellingTickets.add(currentTicket.id)
            this.host.effects.enqueue('hosted-cancel', attempt.attemptId, {
              ticketId: currentTicket.id,
              assignmentId: assignment.id,
              attemptId: attempt.attemptId,
              reason: 'Hosted worker process was orphaned across host restart',
              commandId: `cancel:${attempt.attemptId}`,
            })
          } else {
            const latestNow = this.host.store.tickets.get(currentTicket.id)
            if (latestNow && liveTicket(latestNow)) {
              this.host.engine.report(currentTicket.id, {
                state: 'failed',
                summary: 'Hosted worker process was orphaned across host restart (ownedWork: unknown); workspace is locked against concurrent writers.',
              })
            }
          }
          return
        }
        if (rec.disposition === 'native-resumable' || rec.disposition === 'needs-context-rebuild') {
          const origin = this.host.store.triggers.get(currentTicket.origin.triggerId)
          if (!executionMatchesDeployment(currentTicket, origin, this.host.deployment)) {
            this.host.engine.report(currentTicket.id, { state: 'failed', summary: 'Ticket repository is unknown or differs from this Profile' })
            return
          }
          this.host.engine.assignmentInterrupted(currentTicket.id, assignment.id)
          this.start(currentTicket, assignment)
          return
        }
        if (rec.disposition === 'terminal') {
          const latestTicket = this.host.store.tickets.get(currentTicket.id)
          const latestAsg = latestTicket && latestAssignment(latestTicket)
          if (!latestTicket || !liveTicket(latestTicket) || latestAsg?.id !== assignment.id || latestAsg.state === 'ended') return
          const report = latestAsg.report
          const handedOff = report && report.state !== 'progress' && report.state !== 'waiting'
          if (handedOff) {
            this.host.engine.turnEnded(currentTicket.id, assignment.id)
            return
          }
          const events = this.host.store.execution.readAllEvents(attempt)
          const lastTurnEnded = [...events].reverse().find(e => e.payload.kind === 'turn.ended')?.payload as
            | { kind: 'turn.ended'; turnId: string; status: 'completed' | 'failed' | 'interrupted'; error?: { message?: string } }
            | undefined
          if (lastTurnEnded?.status === 'failed' || rec.observation.exit?.kind === 'failure') {
            const summary = (lastTurnEnded?.status === 'failed' ? lastTurnEnded.error?.message : undefined)
              || rec.observation.exit?.error?.message
              || 'Hosted execution ended with failure.'
            settleHostedOutcome(this.host, currentTicket.id, assignment.id, { state: 'failed', summary })
            return
          }
          if (lastTurnEnded?.status === 'completed') {
            const candidate = [...events].reverse().find(e => e.payload.kind === 'result.candidate' && e.payload.turnId === lastTurnEnded.turnId)
            const candidateText = candidate?.payload.kind === 'result.candidate'
              ? candidate.payload.content.map(c => c.kind === 'text' ? c.text : '').join('\n').trim()
              : ''
            const summary = candidateText || latestReport(latestTicket)?.summary || 'Hosted execution ended without a status report.'
            settleHostedOutcome(this.host, currentTicket.id, assignment.id, { state: 'waiting', summary })
            return
          }
          if (rec.observation.exit?.kind === 'cancelled') {
            const origin = this.host.store.triggers.get(currentTicket.origin.triggerId)
            if (!executionMatchesDeployment(currentTicket, origin, this.host.deployment)) {
              this.host.engine.report(currentTicket.id, { state: 'failed', summary: 'Ticket repository is unknown or differs from this Profile' })
              return
            }
            this.host.engine.assignmentInterrupted(currentTicket.id, assignment.id)
            this.start(currentTicket, assignment)
            return
          }
          settleHostedOutcome(this.host, currentTicket.id, assignment.id, {
            state: 'failed',
            summary: rec.observation.exit?.error?.message || 'Hosted attempt terminated unexpectedly.',
          })
        }
      }).catch(() => {})
    }
  }

  runningTicketIds(): string[] {
    return [...this.runningTickets]
  }

  activeCount(): number {
    return this.runningTickets.size
  }

  /** Actively cancels all running hosted workers and pending retry timers without waiting for host shutdown. */
  async cancelWorkers(): Promise<void> {
    const ticketIds = [...new Set([...this.runningTickets, ...this.cancellingTickets, ...this.watcher.activeWatchedTicketIds()])]
    this.watcher.clearAll()

    const dispatches: Array<Promise<{ ticketId: string; ownedWork: string }>> = []
    for (const ticketId of ticketIds) {
      const ticket = this.host.store.tickets.get(ticketId)
      const assignment = ticket && runningAssignment(ticket)
      const run = assignment ? this.host.store.execution.getRunByAssignment(assignment.id) : undefined
      const attempt = run?.currentAttemptId ? this.host.store.execution.getAttempt(run.currentAttemptId)
        : this.host.store.execution.listAttemptsForTicket(ticketId).at(-1)
      if (!attempt || attempt.observation.state === 'terminal') {
        this.cancellingTickets.delete(ticketId)
        this.runningTickets.delete(ticketId)
        this.host.slots.free(ticketId)
        continue
      }
      this.cancellingTickets.add(ticketId)
      dispatches.push((async () => {
        try {
          await this.host.gateway.dispatch({
            version: 1,
            commandId: `cancel:${attempt.attemptId}`,
            ordinal: 9999,
            ref: attempt,
            issuedAt: nowIso(),
            kind: 'cancel',
            reason: 'Cancelled all active workers',
            deadline: new Date(Date.now() + 10_000).toISOString(),
          })
          const obs = await this.host.gateway.inspect(attempt)
          return { ticketId, ownedWork: obs.ownedWork }
        } finally {
          this.cancellingTickets.delete(ticketId)
          this.runningTickets.delete(ticketId)
          this.host.slots.free(ticketId)
        }
      })())
    }
    await Promise.allSettled(dispatches)
  }

  async shutdown(): Promise<void> {
    this.watcher.clearAll()
    this.runningTickets.clear()
  }

  dispose(): void {
    this.watcher.clearAll()
    this.runningTickets.clear()
  }

  private resolvePlan(ticket: Ticket, priorTarget?: ExecutionTarget): (
    | { ok: true; plan: ResolvedTargetPlan; promptRevision: string; promptText: string; promptDigest: string; skills: Array<{ name: string; revision: string; content: Array<{ kind: 'text'; text: string }> }> }
    | { ok: false; error: { code: string; message: string } }
  ) {
    const settings = this.host.store.settings()
    const version = this.host.prompts.current()
    const promptRevision = String(version.revision)
    const promptText = this.host.prompts.compose(version.config, 'worker', this.host.environment(ticket))
    const skills = this.host.prompts.skills(version.config).map(([name, content]) => ({
      name,
      revision: promptRevision,
      content: [{ kind: 'text' as const, text: content }],
    }))
    const promptDigest = digestOf(promptText)
    const skillsDigest = digestOf(skills)
    const resolved = this.targetResolver.resolve({
      settings,
      ticket,
      promptRevision,
      promptDigest,
      skillsDigest,
      ...(priorTarget ? { priorTarget } : {}),
    })
    if (!resolved.ok) return { ok: false, error: resolved.error }
    return { ok: true, plan: resolved.plan, promptRevision, promptText, promptDigest, skills }
  }

  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    if (this.host.closing()) return
    if (this.host.paused()) throw new Later('Processing is paused')
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    const origin = this.host.store.triggers.get(ticket.origin.triggerId)
    if (!executionMatchesDeployment(ticket, origin, this.host.deployment)) {
      this.host.engine.report(ticketId, { state: 'failed', summary: 'Ticket repository is unknown or differs from this Profile' })
      return
    }
    const dir = ticket.execution?.directory
    if (!dir) {
      this.host.engine.report(ticketId, { state: 'failed', summary: 'Ticket has no execution directory' })
      return
    }
    if (this.cancellingTickets.has(ticketId)) {
      throw new Later('Previous cancellation is still settling')
    }
    const unconfirmed = this.unconfirmedWorkspaceAttempt(ticketId)
    if (unconfirmed) {
      this.host.engine.report(ticketId, {
        state: 'failed',
        summary: `Previous attempt ${unconfirmed.attemptId} has unconfirmed background work (ownedWork: unknown); refusing concurrent workspace launch.`,
      })
      return
    }
    const existingActive = this.activeWorkspaceAttempt(ticketId)
    if (existingActive) {
      const rec = await this.host.gateway.reconcile(existingActive)
      if (this.host.closing()) return
      if (rec.disposition === 'still-running') {
        if (existingActive.scope.assignmentId === assignmentId) {
          this.syncRecoveredActiveAttempt(ticketId, assignmentId, existingActive)
        } else {
          this.host.engine.report(ticketId, {
            state: 'failed',
            summary: `Active attempt ${existingActive.attemptId} is still running in workspace; refusing concurrent workspace writer.`,
          })
        }
        return
      }
      if (rec.disposition === 'orphaned' || rec.observation.ownedWork === 'unknown') {
        this.host.engine.report(ticketId, {
          state: 'failed',
          summary: `Previous attempt ${existingActive.attemptId} is orphaned with unconfirmed stop status; refusing concurrent workspace launch.`,
        })
        return
      }
    }

    const fromPerson = ticket.inputs.some(i => i.kind === 'text' || (i.kind === 'trigger' && i.human && !i.context))
    this.host.slots.reserve(ticketId, fromPerson ? 'person' : 'launch')
    this.runningTickets.add(ticketId)

    try {
      await withWorkspaceLock(dir, async () => {
        await ensureWorkspace({
          context: this.host.context,
          store: this.host.store,
          lifetime: this.host.lifetime,
          environment: t => this.host.environment(t),
        }, ticket)
      })

      if (this.host.closing()) return
      const latest = this.host.store.tickets.get(ticketId)
      if (!latest || !liveTicket(latest) || latestAssignment(latest)?.id !== assignmentId) {
        this.runningTickets.delete(ticketId)
        this.host.slots.free(ticketId)
        return
      }
      if (this.host.paused()) throw new Later('Processing is paused')

      const ledger: ExecutionLedgerStore = this.host.store.execution
      let run: ExecutionRun | undefined = ledger.getRunByAssignment(assignmentId)
      const priorRun = ledger.listRunsForTicket(ticketId).at(-1)
      const existingConversation = run?.conversation ?? priorRun?.conversation
      const pinnedTarget = existingConversation?.nativeThreadId ? (run?.target ?? priorRun?.target) : undefined
      const resolved = this.resolvePlan(latest, pinnedTarget)
      if (!resolved.ok) {
        this.runningTickets.delete(ticketId)
        this.host.engine.report(ticketId, { state: 'failed', summary: resolved.error.message })
        return
      }
      const { plan, promptRevision, promptText, promptDigest, skills } = resolved
      if (!run) {
        run = {
          runId: `run-${randomUUID().slice(0, 12)}`,
          scope: { profileId: 'default', ticketId, assignmentId },
          target: plan.target,
          createdAt: nowIso(),
          configDigest: plan.effectiveConfigDigest,
          ...(priorRun?.conversation ? { conversation: priorRun.conversation } : {}),
        }
        ledger.saveRun(run)
      } else if (run.configDigest !== plan.effectiveConfigDigest || JSON.stringify(run.target) !== JSON.stringify(plan.target)) {
        ledger.updateRunConfig(run.runId, plan.target, plan.effectiveConfigDigest)
        run = { ...run, target: plan.target, configDigest: plan.effectiveConfigDigest }
      }

      const { attemptNumber, fence } = ledger.nextAttemptNumbers(ticketId)
      const ref: AttemptRef = {
        scope: { profileId: 'default', ticketId, assignmentId },
        runId: run.runId,
        attemptId: `att-${randomUUID().slice(0, 12)}`,
        attemptNumber,
        fence,
      }

      const toolNames = this.host.toolNamesForTicket(latest)
      const binding: ToolBinding = {
        bindingId: `bind-${ref.attemptId}`,
        toolNames,
        schemaRevision: 'v1',
      }
      this.bindingsByAttempt.set(ref.attemptId, binding)
      this.promptRevisions.set(ref.attemptId, promptRevision)

      const continuity: StartSpec['continuity'] = run.conversation?.nativeThreadId
        ? { kind: 'resume', conversation: run.conversation }
        : { kind: 'new', conversationKey: `conv-${ticketId}` }

      const repoOrigin = executionRepository(this.host.deployment)
      const spec: StartSpec = {
        target: plan.target,
        effectiveConfigDigest: plan.effectiveConfigDigest,
        runtimeOptions: plan.runtimeOptions,
        workspace: {
          nodeId: 'self',
          workspaceId: dir,
          directory: dir,
          repository: repoOrigin ? { providerId: repoOrigin.provider, site: repoOrigin.baseUrl ?? 'github.com', repository: repoOrigin.repository } : null,
          verifiedAt: nowIso(),
        },
        brief: {
          title: latest.title,
          assignment: latest.execution?.assignment ?? '',
          acceptanceCriteria: latest.acceptanceCriteria ?? [],
          mandate: {
            digest: digestOf(latest.mandate),
            policyVersion: latest.mandate.policyVersion,
            strength: latest.mandate.strength,
            scope: latest.mandate.scope,
          },
          prompt: { revision: promptRevision, digest: promptDigest, content: [{ kind: 'text', text: promptText }] },
          skills,
        },
        requirements: plan.requirements,
        negotiated: plan.negotiated,
        tools: binding,
        budget: plan.budget,
        continuity,
      }

      const pendingInputs = latest.inputs.filter(i => latest.undelivered.includes(i.id))
      const turnInputs = await buildInitialHostedTurnInputs(this.host, {
        ticket: latest,
        attemptId: ref.attemptId,
        workDir: dir,
        origin,
        pendingInputs,
        continuityKind: continuity.kind,
      })
      if (this.host.closing()) return
      const initialTurn: ExecutionTurn = {
        id: `turn-${randomUUID().slice(0, 8)}`,
        mode: 'next-turn',
        inputs: turnInputs,
        providedThroughSeq: turnInputs.at(-1)?.ticketSeq ?? 0,
      }
      const imgCheck = validateTurnImages(initialTurn.inputs, plan.negotiated, plan.target.providerId, initialTurn.id)
      if (!imgCheck.ok) {
        this.runningTickets.delete(ticketId)
        this.host.engine.report(ticketId, {
          state: 'failed',
          summary: imgCheck.error.message,
        })
        return
      }

      const receipt = await this.host.gateway.dispatch({
        version: 1,
        commandId: `start:${ref.attemptId}`,
        ordinal: ledger.nextCommandOrdinal(ref.attemptId),
        ref,
        issuedAt: nowIso(),
        kind: 'start',
        spec,
        initialTurn,
      })

      if (receipt.state === 'rejected') {
        throw new Error(receipt.error.message)
      }

      if (latest.assignments.find(a => a.id === assignmentId)?.state === 'pending') {
        this.host.engine.assignmentStarted(ticketId, assignmentId)
      }
      if (pendingInputs.length) {
        this.host.engine.inputsDelivered(ticketId, assignmentId, pendingInputs.map(i => i.id))
      }
      this.startWatcher(ref, assignmentId, 0, initialTurn.id)
    } catch (error) {
      this.runningTickets.delete(ticketId)
      if (error instanceof Later) throw error
      if (this.host.closing()) return
      const ticketNow = this.host.store.tickets.get(ticketId)
      if (ticketNow && liveTicket(ticketNow) && latestAssignment(ticketNow)?.id === assignmentId) {
        this.host.engine.report(ticketId, { state: 'failed', summary: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      this.host.slots.free(ticketId)
    }
  }

  private async deliverQueued(ticketId: string): Promise<void> {
    if (this.host.closing()) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && runningAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || !assignment || !ticket.undelivered.length) return

    const run = this.host.store.execution.getRunByAssignment(assignment.id)
    const attempt = run?.currentAttemptId ? this.host.store.execution.getAttempt(run.currentAttemptId) : undefined
    if (!attempt) return

    const obs = await this.host.gateway.inspect(attempt)
    if (obs.state === 'starting' || obs.state === 'running' || obs.state === 'stopping') {
      // Wait for current turn to finish before submitting next-turn resume!
      throw new Later(`Hosted agent turn (${attempt.attemptId}) is still running; queued inputs wait for next-turn`)
    }
    if (obs.ownedWork === 'unknown') {
      this.host.engine.deliveryFailed(ticketId, assignment.id, `Attempt ${attempt.attemptId} has unconfirmed workspace work (ownedWork: unknown)`)
      return
    }
    if (obs.state === 'terminal' || !obs.conversation?.nativeThreadId) {
      this.start(ticket, assignment)
      return
    }

    const pending = ticket.inputs.filter(i => ticket.undelivered.includes(i.id))
    if (!pending.length) return
    const fromPerson = pending.some(item => item.kind === 'text' || (item.kind === 'trigger' && item.human && !item.context))
    this.host.slots.reserve(ticketId, fromPerson ? 'person' : 'wake')
    this.runningTickets.add(ticketId)

    try {
      const turnInputs = await formatHostedInputs(this.host, ticket, pending)
      if (this.host.closing()) return
      const imgCheck = attempt.startSpec
        ? validateTurnImages(turnInputs, attempt.startSpec.negotiated, attempt.startSpec.target.providerId, 'next-turn')
        : { ok: true as const, imagePaths: [] }
      if (!imgCheck.ok) {
        this.runningTickets.delete(ticketId)
        this.host.engine.deliveryFailed(
          ticketId,
          assignment.id,
          imgCheck.error.message,
        )
        return
      }
      const knownRevision = this.promptRevisions.get(attempt.attemptId) ?? attempt.startSpec?.brief.prompt.revision
      const promptChange = buildPromptContextUpdate(this.host, ticket, knownRevision)
      const turn: ExecutionTurn = {
        id: `turn-${randomUUID().slice(0, 8)}`,
        mode: 'next-turn',
        inputs: turnInputs,
        providedThroughSeq: turnInputs.at(-1)?.ticketSeq ?? 0,
        ...(promptChange ? { contextUpdate: promptChange.update } : {}),
      }
      const receipt = await this.host.gateway.dispatch({
        version: 1,
        commandId: `submit:${attempt.attemptId}:${turn.id}`,
        ordinal: this.host.store.execution.nextCommandOrdinal(attempt.attemptId),
        ref: attempt,
        issuedAt: nowIso(),
        kind: 'submit',
        turn,
      })
      if (receipt.state === 'rejected') {
        this.runningTickets.delete(ticketId)
        this.host.engine.deliveryFailed(ticketId, assignment.id, receipt.error.message)
        return
      }
      if (promptChange) this.promptRevisions.set(attempt.attemptId, promptChange.revision)
      this.host.engine.inputsDelivered(ticketId, assignment.id, pending.map(i => i.id))
      this.startWatcher(attempt, assignment.id, obs.lastEventSeq, turn.id)
    } catch (error) {
      this.runningTickets.delete(ticketId)
      throw error
    } finally {
      this.host.slots.free(ticketId)
    }
  }

  private startWatcher(ref: AttemptRef, assignmentId: string, startAfterSeq: number, expectedTurnId?: string): void {
    this.watcher.watch(ref, assignmentId, startAfterSeq, expectedTurnId)
  }
}
