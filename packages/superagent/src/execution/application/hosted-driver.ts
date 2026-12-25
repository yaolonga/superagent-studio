/**
 * `HostedAgentDriver`: thin coordinator for external hosted agents (such as local Codex) via `ExecutionGateway`,
 * composing `TargetResolver`, `HostedAttemptWatcher`, and `createHostedReaders`.
 */
import { randomUUID } from 'node:crypto'
import { latestAssignment, liveTicket, runningAssignment, waitsForPerson, type AssessmentOutcome, type Assignment, type EngineForExecutor, type Ticket, type Trigger } from '@superagent-studio/core'
import type { Context } from '@deepseek-ai/cordis'
import type { Deployment, Machine } from '../../deployment.ts'
import type { Store } from '../../app/store.ts'
import { Later, type EffectPayloads, type Effects } from '../../app/effects.ts'
import { KV } from '../../kv.ts'
import { ticketExecution } from './ticket-execution.ts'
import { InboundAttachmentsError, type AttachmentResolver } from './attachments.ts'
import { bindLaunchingWorkspace, freezeHostedWorkspace, remoteHeadBranch } from './workspace-identity.ts'
import type { DevlogStore } from '../../app/devlog.ts'
import { type Variable } from '../../app/execution-environment.ts'
import type { Prompts } from '../../app/prompts.ts'
import type { Sessions } from '../../app/sessions.ts'
import type { HealthEntry } from '../../infra/health.ts'
import { ensureWorkspace } from '../../executor/workspace.ts'
import type { AcceptedOutcome } from './execution-service.ts'
import { withWorkspaceLock } from './cleanup.ts'
import { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
import { executionMatchesDeployment, executionRepository } from './repository-origin.ts'
import { resolveBaseBranch } from '../../infra/base-branch.ts'
import { DefaultTargetResolver, canonicalDigest, hostedDestination, type ResolvedTargetPlan, type TargetResolver } from './target-resolver.ts'
import { validateTurnImages } from '@superagent-studio/agent-host/providers/shared/turn-prompt'
import { buildInitialHostedTurnInputs, buildPromptContextUpdate, composeHostedContext, formatHostedInputs, pendingHostedInputs, sequenceHostedInputs } from './hosted/inputs.ts'
import { createHostedReaders, readAttemptTranscriptPage } from './hosted/transcript-reader.ts'
import { deferForCapacity, protectReplay, waitingForCapacity } from './hosted/capacity.ts'
import { resumeHostedTickets } from './hosted/recovery.ts'
import { needsWorkspaceCheck, reconcileWorkspaceWriters } from './hosted/workspace-recovery.ts'
import { HostedAttemptWatcher } from './hosted/watcher.ts'
import { currentHostedReport, failHostedAssignment, settleHostedOutcome } from './hosted/outcome.ts'
import { confirmObservedStart, dispatchRemoteStart, pendingRemoteStart, RemoteStartDispatchError } from './hosted/remote-start-command.ts'
import { clearRemoteDeliveryWait, markRemoteDeliveryWait, sendRemoteSubmit, stageRemoteSubmit, type SubmitCommand } from './hosted/remote-submit-command.ts'
import { attemptReference, matchesCommandReceipt, sameAttemptRef } from '@superagent-studio/contracts/hosted'
import { permanent, structuredExecutionError } from '@superagent-studio/agent-host/transient-error'
import type { WorkerSlots } from './slots.ts'
import type { ExecutionDriver, ExecutionReadPort, LegacyExecutionResourcePort, TranscriptPage } from '@superagent-studio/contracts'
import type {
  AgentRegistry,
  AttemptRef,
  ExecutionGateway,
  ExecutionRun,
  ExecutionCommand,
  AttemptObservation,
  ExecutionTarget,
  ExecutionTurn,
  StartSpec,
  ToolBinding,
  ToolSchemaDescriptor,
} from '@superagent-studio/contracts/hosted'

const nowIso = (): string => new Date().toISOString()
const digestOf = canonicalDigest

/** Raised when a stale hosted worker cannot be confirmed stopped before starting a replacement. */
class StopUnconfirmedError extends Error {
  constructor(message: string, readonly observation: AttemptObservation) {
    super(message)
    this.name = 'StopUnconfirmedError'
  }
}

export interface HostedAgentDriverHost {
  authorizationIssue?(ticket: Ticket): string | undefined
  readonly context: Context
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report' | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'settings' | 'atomic' | 'afterCommit' | 'execution' | 'get' | 'set' | 'delete'> & {
    readonly devlog?: Pick<DevlogStore, 'recall' | 'activeDecisions'>
  }
  readonly effects: Pick<Effects, 'enqueue' | 'handle'> & Partial<Pick<Effects, 'pending'>>
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir' | 'profileId'>
  /** Stable control-plane identity persisted with each new Run. */
  readonly controllerId?: string
  readonly deployment?: Pick<Deployment, 'provider' | 'repository' | 'gitea' | 'baseBranch'> & { github?: Pick<Deployment['github'], 'login' | 'noreply'> }
  readonly lifetime: AbortSignal
  readonly sessions: Pick<Sessions, 'relay' | 'promptVersion' | 'mayRead'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly slots: WorkerSlots
  readonly gateway: ExecutionGateway
  readonly registry?: Pick<AgentRegistry, 'list'>
  readonly targetResolver?: TargetResolver
  readonly toolNamesForTicket: (ticket: Ticket, remote?: boolean) => string[]
  readonly toolSchemasForTicket?: (ticket: Ticket, remote?: boolean) => ToolSchemaDescriptor[]
  readonly transientBackoffMs?: number
  resolveAttachments?: AttachmentResolver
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
      onStartObserved: ref => {
        if (host.store.execution.getAttempt(ref.attemptId)?.nodeIncarnation === 'remote') confirmObservedStart(host.store, host.engine, ref)
      },
      onError: error => host.context.logger?.warn('hosted-watcher error: %s', String(error)),
    })

    host.effects.handle('hosted-launch', payload => this.launchQueued(payload), {
      // An ambiguous remote start retains its slot. Its durable replay must still run at full capacity.
      limit: () => host.paused() ? 0 : Math.max(1, host.slots.launches()),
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
    host.effects.handle('hosted-stop-check', payload => this.verifyStopped(payload), { limit: () => 2, retry: [60_000, 60_000] })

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
    const ledger = this.host.store.execution
    const attempt = ledger.getAttempt(attemptId)
    if (!attempt?.startSpec || !ledger.isCurrentAttempt(attempt)) return undefined
    const { scope, startSpec } = attempt
    if (this.cancellingTickets.has(scope.ticketId) || this.host.effects.pending?.('hosted-cancel', attemptId)
      || ledger.getRunByAssignment(scope.assignmentId)?.currentAttemptId !== attemptId) return undefined
    const ticket = this.host.store.tickets.get(scope.ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== scope.assignmentId || latestAssignment(ticket)?.state === 'ended') return undefined
    if (this.host.authorizationIssue?.(ticket)) return undefined
    // The persisted start spec is the original upper bound. The tool service also rechecks current permissions per call.
    return startSpec.tools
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
    const remote = ticket.executionRoute?.kind === 'hosted-agent' && ticket.executionRoute.nodeId !== 'self'
    const baseBranch = resolveBaseBranch(this.host.deployment?.baseBranch)
    const headBranch = remote
      ? remoteHeadBranch({ controllerId: this.host.controllerId, profileId: this.host.machine.profileId ?? '', ticketId: ticket.id }, execution.name)
      : undefined
    const gitIdentity = this.host.deployment?.github?.login && this.host.deployment.github.noreply
      ? { name: this.host.deployment.github.login, email: this.host.deployment.github.noreply }
      : undefined
    return { ...ticket, execution: { ...execution, ...(repositoryOrigin ? { repositoryOrigin } : {}),
      baseBranch: baseBranch ?? '', ...(headBranch ? { headBranch } : {}), ...(gitIdentity ? { gitIdentity } : {}) } }
  }

  /**
   * Builds the scope for a newly-created Run/Attempt. Legacy local callers may
   * omit profileId and therefore retain an empty scope value; remote dispatch
   * must identify its configured Profile before a command is queued.
   *
   * Identity values are copied from the active configuration and resolved target.
   * Legacy local callers may omit the Profile or controller identity; remote
   * execution requires all three owner fields and never infers them from defaults.
   */
  private scopeFor(ticketId: string, assignmentId: string, target: ExecutionTarget): ExecutionRun['scope'] {
    const profileId = this.host.machine.profileId?.trim() ?? ''
    const controllerId = this.host.controllerId?.trim() ?? ''
    const nodeId = target.nodeId.trim()
    if (target.placement === 'remote') {
      if (!profileId) throw new Error('REMOTE_PROFILE_ID_REQUIRED: machine.profileId must be configured before remote dispatch')
      if (!controllerId) throw new Error('REMOTE_CONTROLLER_ID_REQUIRED: a stable controller identity is required before remote dispatch')
      if (!nodeId || nodeId === 'self') throw new Error('REMOTE_NODE_ID_REQUIRED: a concrete remote node identity is required before dispatch')
    }
    return {
      profileId,
      ticketId,
      assignmentId,
      ...(controllerId ? { controllerId } : {}),
      ...(nodeId ? { nodeId } : {}),
    }
  }

  start(ticket: Ticket, assignment: Assignment): void {
    const ledger: ExecutionLedgerStore = this.host.store.execution
    if (!ledger.getRunByAssignment(assignment.id)) {
      const priorRun = ledger.listRunsForTicket(ticket.id).at(-1)
      const priorTarget = priorRun?.conversation?.nativeThreadId ? priorRun.target : undefined
      const resolved = this.resolvePlan(ticket, priorTarget)
      if (!resolved.ok) {
        if (liveTicket(ticket)) {
          failHostedAssignment(this.host, ticket.id, assignment.id, resolved.error.message)
        }
        return
      }
      let scope: ExecutionRun['scope']
      try {
        scope = this.scopeFor(ticket.id, assignment.id, resolved.plan.target)
      } catch (error) {
        if (liveTicket(ticket)) failHostedAssignment(this.host, ticket.id, assignment.id, error instanceof Error ? error.message : String(error))
        return
      }
      ledger.saveRun({
        runId: `run-${randomUUID().slice(0, 12)}`,
        scope,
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

  private syncRecoveredActiveAttempt(ticketId: string, assignmentId: string, attempt: AttemptRef): void {
    const ticket = this.host.store.tickets.get(ticketId)
    const asg = ticket?.assignments.find(a => a.id === assignmentId)
    if (ticket && asg?.state === 'pending') {
      this.host.engine.assignmentStarted(ticketId, assignmentId)
      const events = this.host.store.execution.readAllEvents(attempt)
      const userInputIds = events.flatMap(e => e.payload.kind === 'user.input' ? e.payload.inputIds : [])
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      const command = this.host.store.execution.getCommandRecord(`start:${attempt.attemptId}`)?.command
      const candidateIds = command?.kind === 'start' && sameAttemptRef(command.ref, attempt)
        ? command.initialTurn.inputs.map(input => input.id) : userInputIds
      const deliveredIds = candidateIds.filter(id => ticket.undelivered.includes(id))
      if (deliveredIds.length) {
        this.host.engine.inputsDelivered(ticketId, assignmentId, deliveredIds)
      }
    }
    this.runningTickets.add(ticketId)
    this.watcher.watch(attemptReference(attempt), assignmentId, 0, undefined, true)
  }

  private cancelPendingCommands(attempt: AttemptRef, reason: string): void {
    const ledger = this.host.store.execution
    const start = ledger.getCommandRecord(`start:${attempt.attemptId}`)
    for (const record of [start, ledger.pendingSubmit(attempt.attemptId)]) {
      if (record?.command && sameAttemptRef(record.command.ref, attempt) && ['accepted', 'executing', 'unknown'].includes(record.status)) {
        ledger.failCommand(record.commandId, { code: 'ATTEMPT_CANCELLED', phase: 'stop', message: reason, retryable: false })
      }
    }
  }

  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    clearRemoteDeliveryWait(this.host.store, assignment.id)
    this.watcher.clearAssignmentRetry(assignment.id)
    this.watcher.clearTicketRetryDiagnostic(ticket.id)

    const run = this.host.store.execution.getRunByAssignment(assignment.id)
    // A queued Assignment can be stopped while checking a prior writer. It cannot cancel that writer on its own behalf.
    const attempt = run?.currentAttemptId ? this.host.store.execution.getAttempt(run.currentAttemptId)
      : this.host.store.execution.listAttemptsForTicket(ticket.id).findLast(item => item.scope.assignmentId === assignment.id)

    if (attempt?.nodeIncarnation === 'remote') {
      const ledger = this.host.store.execution
      if (waitingForCapacity(ledger.pendingStart(attempt.attemptId))) {
        // No node ever accepted this start. There is no remote process to stop or wait for.
        ledger.retireAttempt(attempt, { code: 'ATTEMPT_CANCELLED', phase: 'stop', message: reason, retryable: false })
        ledger.updateAttemptObservation(attempt.attemptId, { ...attempt.observation, state: 'terminal',
          ownedWork: 'confirmed-stopped', exit: { kind: 'cancelled', at: nowIso() } })
        return
      }
      this.cancelPendingCommands(attempt, reason)
    }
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

    if (attempt && needsWorkspaceCheck(attempt)) this.followStop(attempt)
    this.host.store.afterCommit(() => {
      this.watcher.abortTicket(ticket.id)
      this.runningTickets.delete(ticket.id)
      this.host.slots.free(ticket.id)
    })
  }

  private followStop(attempt: AttemptRef): void {
    const { scope, attemptId, fence } = attempt
    this.host.store.atomic(() => {
      // Withdrawing control rights and scheduling the independent workspace check must survive the same crash.
      this.host.store.execution.retireAttempt(attempt, { code: 'ATTEMPT_CANCELLED', phase: 'stop', retryable: false,
        message: 'Cancellation requested. Waiting for proof that the original worker stopped.' })
      this.host.effects.enqueue('hosted-stop-check', attemptId, {
        ticketId: scope.ticketId, assignmentId: scope.assignmentId, attemptId, fence,
      })
    })
  }

  /** Reconcile only. Do not replay a rejected cancel or revive an ended ticket to check the old workspace. */
  private async verifyStopped(payload: EffectPayloads['hosted-stop-check']): Promise<void> {
    const { store, gateway } = this.host
    const attempt = store.execution.getAttempt(payload.attemptId)
    if (!attempt || attempt.scope.ticketId !== payload.ticketId || attempt.scope.assignmentId !== payload.assignmentId
      || attempt.fence !== payload.fence || !needsWorkspaceCheck(attempt)) return
    const run = store.execution.getRun(attempt.runId)
    if (!run || digestOf(run.scope) !== digestOf(attempt.scope) || (run.target.placement === 'remote' && !this.matchesRemoteOwner(run))) {
      throw new Later('Waiting for the original owner to confirm shutdown')
    }
    await reconcileWorkspaceWriters(store, gateway, [attempt], undefined, () => !this.host.closing())
    const latest = store.execution.getAttempt(payload.attemptId)
    if (latest && needsWorkspaceCheck(latest)) throw new Later('Shutdown is still unconfirmed on the original node')
  }

  private async cancelQueued(payload: {
    ticketId: string
    assignmentId: string
    attemptId: string
    reason: string
    commandId: string
  }): Promise<void> {
    const attempt = this.host.store.execution.getAttempt(payload.attemptId)
    const ownsTicketCleanup = () => {
      const latest = this.host.store.execution.listAttemptsForTicket(payload.ticketId).at(-1)
      return !latest || latest.attemptId === payload.attemptId
    }
    let canReleaseSlot = !attempt
    try {
      if (attempt) {
        if (this.host.effects.pending?.('hosted-stop-check', attempt.attemptId)) {
          canReleaseSlot = true
          return
        }
        const obs = attempt.observation.state === 'terminal' && attempt.observation.ownedWork === 'confirmed-stopped'
          ? attempt.observation
          : await this.cancelAndConfirm(attempt, payload.commandId, payload.reason)
        canReleaseSlot = obs.state === 'terminal' && obs.ownedWork === 'confirmed-stopped'
        if (!canReleaseSlot) throw new Error(`Cancellation did not confirm stopped work for ${attempt.attemptId}`)
      }
    } catch (error) {
      const failure = structuredExecutionError(error)
      if (attempt && (error instanceof StopUnconfirmedError || failure?.retryable === false || permanent(error))) {
        this.host.store.atomic(() => {
          const latest = this.host.store.execution.getAttempt(attempt.attemptId)
          if (!latest || !sameAttemptRef(latest, attempt)) return
          // Late rejections cannot undo a confirmed stop or fence a replacement writer.
          if (latest.observation.ownedWork === 'confirmed-stopped' && (latest.observation.state === 'terminal' || !ownsTicketCleanup())) return
          this.host.store.execution.updateAttemptObservation(attempt.attemptId, error instanceof StopUnconfirmedError
            ? error.observation : { ...latest.observation, ownedWork: 'unknown' })
          this.followStop(attempt)
          const detail = failure ? `${failure.code}: ${failure.message}` : String(error)
          this.host.sessions.relay(`hosted-cancel:${payload.attemptId}:unconfirmed`, JSON.stringify({
            kind: 'hosted_cancellation_unconfirmed', ticket_id: payload.ticketId, attempt_id: payload.attemptId,
            detail, note: '需要核对原节点的占用或修复授权。系统将继续查询停止状态，在确认前保留工作区保护。',
          }))
          const current = this.host.store.tickets.get(payload.ticketId)
          if (ownsTicketCleanup() && current && liveTicket(current) && latestAssignment(current)?.id === payload.assignmentId) {
            this.host.engine.report(payload.ticketId, {
              state: 'failed',
              summary: `${payload.reason}; cancellation could not confirm worker processes stopped for ${payload.attemptId}: ${detail}`,
            })
          }
        })
        canReleaseSlot = true
      } else {
        this.host.sessions.relay(`hosted-cancel:${payload.attemptId}:unconfirmed`, JSON.stringify({
          kind: 'hosted_cancellation_unconfirmed',
          ticket_id: payload.ticketId,
          attempt_id: payload.attemptId,
          detail: error instanceof Error ? error.message : String(error),
          note: '系统会保留取消任务和工作区保护，并继续重试；确认停止前不会启动另一个写入任务。',
        }))
        throw error
      }
    } finally {
      // A pending durable cancel keeps the ticket and workspace fenced until stop is confirmed.
      if (canReleaseSlot && ownsTicketCleanup()) {
        this.watcher.abortTicket(payload.ticketId)
        this.cancellingTickets.delete(payload.ticketId)
        this.runningTickets.delete(payload.ticketId)
        this.host.slots.free(payload.ticketId)
      }
    }
  }

  private async cancelAndConfirm(
    attempt: AttemptRef,
    commandId: string,
    reason: string,
  ): Promise<AttemptObservation> {
    const receipt = await this.host.gateway.dispatch({
      version: 1,
      commandId,
      ordinal: 9999,
      ref: attemptReference(attempt),
      issuedAt: nowIso(),
      kind: 'cancel',
      reason,
      deadline: new Date(Date.now() + 10_000).toISOString(),
    })
    if (!matchesCommandReceipt(receipt, commandId, attempt)) {
      throw new Error('Cancellation acknowledgement does not match the requested command')
    }
    if (receipt.state === 'rejected' && receipt.error.code !== 'ATTEMPT_CANCELLED' && receipt.error.code !== 'STALE_FENCE') {
      throw Object.assign(new Error(receipt.error.message), { executionError: receipt.error })
    }

    const deadline = Date.now() + 10_000
    let last: AttemptObservation | undefined
    while (Date.now() < deadline) {
      last = await this.host.gateway.inspect(attemptReference(attempt))
      if (!sameAttemptRef(attempt, last.ref)) throw new Error('Cancellation observation does not match the requested attempt')
      if (last.state === 'terminal' && last.ownedWork === 'confirmed-stopped') {
        this.host.store.execution.updateAttemptObservation(attempt.attemptId, last)
        return last
      }
      if (last.state === 'terminal' && last.ownedWork === 'unknown') {
        throw new StopUnconfirmedError(`remote state is terminal but ownedWork remains unknown (${attempt.attemptId})`, last)
      }
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 250)
        timer.unref?.()
      })
    }
    throw new Error(`Timed out waiting for cancellation of ${attempt.attemptId}; last state=${last?.state ?? 'unavailable'}, ownedWork=${last?.ownedWork ?? 'unknown'}`)
  }

  install(): void {}

  async resume(): Promise<void> {
    this.watcher.recoveries.flush()
    await resumeHostedTickets({
      engine: this.host.engine,
      store: this.host.store,
      effects: this.host.effects,
      deployment: this.host.deployment,
      gateway: this.host.gateway,
      sessions: this.host.sessions,
      runningTickets: this.runningTickets,
      cancellingTickets: this.cancellingTickets,
      closing: () => this.host.closing(),
      start: (ticket, assignment) => this.start(ticket, assignment),
      restoreRetry: attempt => this.watcher.restoreRetry(attempt),
      startWatcher: (attempt, assignmentId, startAfterSeq, expectedTurnId, recovering) =>
        this.watcher.watch(attemptReference(attempt), assignmentId, startAfterSeq, expectedTurnId, recovering),
      syncRecoveredActiveAttempt: (ticketId, assignmentId, attempt) => this.syncRecoveredActiveAttempt(ticketId, assignmentId, attempt),
      onError: (ticketId, error) => this.host.context.logger?.error('hosted recovery failed for ticket %s: %s', ticketId, String(error)),
    })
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
      if (assignment) {
        this.watcher.clearAssignmentRetry(assignment.id)
        clearRemoteDeliveryWait(this.host.store, assignment.id)
      }
      const run = assignment ? this.host.store.execution.getRunByAssignment(assignment.id) : undefined
      const attempt = run?.currentAttemptId ? this.host.store.execution.getAttempt(run.currentAttemptId)
        : this.host.store.execution.listAttemptsForTicket(ticketId).at(-1)
      if (attempt?.nodeIncarnation === 'remote') this.cancelPendingCommands(attempt, 'Cancelled all active workers')
      if (!attempt || (attempt.observation.state === 'terminal' && attempt.observation.ownedWork === 'confirmed-stopped')) {
        this.cancellingTickets.delete(ticketId)
        this.runningTickets.delete(ticketId)
        this.host.slots.free(ticketId)
        continue
      }
      this.cancellingTickets.add(ticketId)
      dispatches.push((async () => {
        let confirmed = false
        try {
          const obs = await this.cancelAndConfirm(attempt, `cancel:${attempt.attemptId}`, 'Cancelled all active workers')
          confirmed = obs.state === 'terminal' && obs.ownedWork === 'confirmed-stopped'
          return { ticketId, ownedWork: obs.ownedWork }
        } catch (error) {
          this.host.sessions.relay(`hosted-cancel:${attempt.attemptId}:unconfirmed`, JSON.stringify({
            kind: 'hosted_cancellation_unconfirmed',
            ticket_id: ticketId,
            attempt_id: attempt.attemptId,
            detail: error instanceof Error ? error.message : String(error),
            note: '宿主正在关闭；取消命令已保留到持久队列，确认停止前不会创建新的工作区写入任务。',
          }))
          this.host.effects.enqueue('hosted-cancel', attempt.attemptId, {
            ticketId,
            assignmentId: assignment?.id ?? attempt.scope.assignmentId,
            attemptId: attempt.attemptId,
            reason: 'Cancelled all active workers',
            commandId: `cancel:${attempt.attemptId}`,
          })
          return { ticketId, ownedWork: 'unknown' }
        } finally {
          if (confirmed) {
            this.cancellingTickets.delete(ticketId)
            this.runningTickets.delete(ticketId)
            this.host.slots.free(ticketId)
          }
        }
      })())
    }
    await Promise.allSettled(dispatches)
  }

  async shutdown(): Promise<void> {
    this.dispose()
  }

  dispose(): void {
    this.watcher.recoveries.dispose()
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
    const nodeId = hostedDestination({ settings, ticket, priorTarget })?.nodeId
    const remote = priorTarget ? priorTarget.placement === 'remote' : !!nodeId && nodeId !== 'self'
    const { promptBody: promptText, skills } = composeHostedContext(this.host, ticket, version, remote)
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

  private async launchQueued({ ticketId, assignmentId, replaceAttemptId }: EffectPayloads['hosted-launch']): Promise<void> {
    if (this.host.closing()) return
    if (this.host.paused()) throw new Later('Processing is paused')
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state === 'ended') return
    if (this.host.authorizationIssue?.(ticket)) return
    if (assignment.state === 'pending' && (assignment.report?.state === 'failed' || waitsForPerson(ticket))) return
    const origin = this.host.store.triggers.get(ticket.origin.triggerId)
    if (!executionMatchesDeployment(ticket, origin, this.host.deployment)) {
      failHostedAssignment(this.host, ticketId, assignmentId, 'Ticket repository is unknown or differs from this Profile')
      return
    }
    if (this.cancellingTickets.has(ticketId)) {
      throw new Later('Previous cancellation is still settling')
    }
    const ledger: ExecutionLedgerStore = this.host.store.execution
    const savedRun = ledger.getRunByAssignment(assignmentId)
    if (savedRun?.target.placement === 'remote') {
      if (!this.matchesRemoteOwner(savedRun)) {
        failHostedAssignment(this.host, ticketId, assignmentId,
          `REMOTE_SCOPE_IDENTITY_INCOMPLETE: refusing remote execution with missing or changed Profile/controller/node ownership (run ${savedRun.runId})`)
        return
      }
      if (savedRun.currentAttemptId && ledger.pendingSubmit(savedRun.currentAttemptId)) {
        throw new Later('Waiting for remote input acknowledgement')
      }
    }
    const attempts = ledger.listAttemptsForTicket(ticketId)
    const currentAttempt = attempts.find(a => a.attemptId === savedRun?.currentAttemptId)
    if (currentAttempt?.observation.exit?.error?.code === 'STOP_MANUALLY_CONFIRMED'
      || (currentAttempt?.cancelled && currentAttempt.observation.ownedWork === 'confirmed-stopped')) {
      if (currentHostedReport(assignment)?.state !== 'failed') {
        failHostedAssignment(this.host, ticketId, assignmentId, 'The previous attempt was stopped. Retry the Ticket to start a new Assignment.')
      }
      return
    }
    if (attempts.some(a => this.host.effects.pending?.('hosted-cancel', a.attemptId))) {
      throw new Later('Previous workspace cancellation is still settling')
    }
    const replay = pendingRemoteStart(ledger, assignmentId, savedRun?.currentAttemptId)
    // A queued launch can outlive its acknowledgement or even a completed turn. Only an explicit
    // retry/wake of the current Attempt can create another one. Ambiguous starts keep their own ID.
    if (!replay && replaceAttemptId !== savedRun?.currentAttemptId && currentAttempt?.observation.ownedWork !== 'unknown') return
    const writers = attempts.filter(a => needsWorkspaceCheck(a)
      && !(a.attemptId === replay?.attemptId && a.observation.state !== 'terminal' && a.observation.ownedWork === 'active'))
    if (writers.length) {
      const current = () => {
        const fresh = this.host.store.tickets.get(ticketId)
        const owner = fresh && latestAssignment(fresh)
        return !this.host.closing() && !!fresh && liveTicket(fresh) && owner?.id === assignmentId && owner.state !== 'ended' && !this.host.authorizationIssue?.(fresh)
          && !this.cancellingTickets.has(ticketId) && !attempts.some(a => this.host.effects.pending?.('hosted-cancel', a.attemptId))
          && ledger.getRunByAssignment(assignmentId)?.currentAttemptId === savedRun?.currentAttemptId
          && ledger.listAttemptsForTicket(ticketId).at(-1)?.attemptId === attempts.at(-1)?.attemptId
      }
      const decision = await reconcileWorkspaceWriters(this.host.store, this.host.gateway, writers, savedRun?.currentAttemptId, current)
      if (!current() || decision.kind === 'stale') return
      if (this.host.paused()) throw new Later('Processing is paused')
      if (decision.kind === 'blocked') {
        failHostedAssignment(this.host, ticketId, assignmentId, decision.message)
        return
      }
      if (decision.kind === 'reattach') {
        this.syncRecoveredActiveAttempt(ticketId, assignmentId, decision.attempt)
        return
      }
    }
    const pendingStart = replay && ledger.getCommandRecord(replay.commandId)
    if (pendingStart && pendingStart.command?.kind === 'start' && ['accepted', 'unknown'].includes(pendingStart.status)) {
      try {
        this.scopeFor(ticketId, assignmentId, pendingStart.command.spec.target)
      } catch (error) {
        failHostedAssignment(this.host, ticketId, assignmentId, error instanceof Error ? error.message : String(error))
        return
      }
      await this.dispatchRemoteStartCommand(ticket, assignmentId, pendingStart.command)
      return
    }
    if (savedRun?.currentAttemptId && replaceAttemptId !== savedRun.currentAttemptId) return
    if (this.host.slots.launches() <= 0 && !this.runningTickets.has(ticketId)) throw new Later('No worker slot is free')
    const dir = ticket.execution?.directory
    if (!dir) {
      failHostedAssignment(this.host, ticketId, assignmentId, 'Ticket has no execution directory')
      return
    }
    const fromPerson = ticket.inputs.some(i => i.kind === 'text' || (i.kind === 'trigger' && i.human && !i.context))
    this.host.slots.reserve(ticketId, fromPerson ? 'person' : 'launch')
    this.runningTickets.add(ticketId)

    try {
      const remoteStart = savedRun?.target.placement === 'remote'
      if (!remoteStart) {
        await withWorkspaceLock(dir, () => ensureWorkspace({
          context: this.host.context,
          store: this.host.store,
          lifetime: this.host.lifetime,
          environment: t => this.host.environment(t),
        }, ticket))
      }

      if (this.host.closing()) return
      const latest = this.host.store.tickets.get(ticketId)
      if (!latest || !liveTicket(latest) || latestAssignment(latest)?.id !== assignmentId) {
        this.runningTickets.delete(ticketId)
        this.host.slots.free(ticketId)
        return
      }
      if (this.host.paused()) throw new Later('Processing is paused')

      let run: ExecutionRun | undefined = ledger.getRunByAssignment(assignmentId)
      const priorRun = ledger.listRunsForTicket(ticketId).at(-1)
      const existingConversation = run?.conversation ?? priorRun?.conversation
      const pinnedTarget = run?.target ?? (existingConversation?.nativeThreadId ? priorRun?.target : undefined)
      const resolved = this.resolvePlan(latest, pinnedTarget)
      if (!resolved.ok) {
        this.runningTickets.delete(ticketId)
        failHostedAssignment(this.host, ticketId, assignmentId, resolved.error.message)
        return
      }
      const { plan, promptRevision, promptText, promptDigest, skills } = resolved
      let newScope: ExecutionRun['scope'] | undefined
      try {
        newScope = this.scopeFor(ticketId, assignmentId, plan.target)
      } catch (error) {
        this.runningTickets.delete(ticketId)
        failHostedAssignment(this.host, ticketId, assignmentId, error instanceof Error ? error.message : String(error))
        return
      }
      if (!run) {
        run = {
          runId: `run-${randomUUID().slice(0, 12)}`,
          scope: newScope!,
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
        scope: run.scope,
        runId: run.runId,
        attemptId: `att-${randomUUID().slice(0, 12)}`,
        attemptNumber,
        fence,
      }

      const remote = plan.target.placement === 'remote'
      const toolSchemas = this.host.toolSchemasForTicket?.(latest, remote)
      const toolNames = toolSchemas ? toolSchemas.map(s => s.name) : this.host.toolNamesForTicket(latest, remote)
      const binding: ToolBinding = {
        bindingId: `bind-${ref.attemptId}`,
        toolNames,
        schemaRevision: 'v1',
        ...(toolSchemas ? { toolSchemas: toolSchemas.map(s => ({ ...s })) } : {}),
      }
      const rebuild = !!currentAttempt && replaceAttemptId === currentAttempt.attemptId
        && currentAttempt.observation.state === 'idle' && !currentAttempt.observation.conversation?.nativeThreadId
      const continuity: StartSpec['continuity'] = !rebuild && run.conversation?.nativeThreadId
        ? { kind: 'resume', conversation: run.conversation }
        : { kind: 'new', conversationKey: `conv-${ticketId}` }

      const repoOrigin = executionRepository(this.host.deployment)
      const priorWorkspace = ledger.listAttemptsForTicket(ticketId).findLast(attempt => attempt.startSpec?.workspace)?.startSpec?.workspace
      const { baseBranch, headBranch } = freezeHostedWorkspace(latest, priorWorkspace, resolveBaseBranch(this.host.deployment?.baseBranch))
      const gitIdentity = latest.execution?.gitIdentity
      const spec: StartSpec = {
        target: plan.target,
        effectiveConfigDigest: plan.effectiveConfigDigest,
        runtimeOptions: plan.runtimeOptions,
        ...(plan.nodeOptionOverrides ? { nodeOptionOverrides: plan.nodeOptionOverrides } : {}),
        workspace: {
          nodeId: 'self',
          workspaceId: dir,
          directory: dir,
          baseBranch: baseBranch ?? '', ...(baseBranch ? { branch: baseBranch } : {}),
          ...(headBranch ? { headBranch } : {}),
          ...(gitIdentity ? { gitIdentity } : {}),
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

      const pendingInputs = pendingHostedInputs(latest)
      if (rebuild) {
        // A transport receipt is not consumption. Replay unconsumed corrections in delivery order.
        const queued = new Set(pendingInputs.map(input => input.id))
        pendingInputs.unshift(...latest.inputs.filter(input => input.kind === 'trigger' && input.deliveredTo === assignmentId
          && input.readAt === null && !input.disposition && !input.resolvedAt && !queued.has(input.id)))
      }
      const turnInputs = await buildInitialHostedTurnInputs(this.host, {
        ticket: latest,
        attemptId: ref.attemptId,
        workDir: dir,
        origin,
        pendingInputs,
        continuityKind: continuity.kind,
        signal: this.host.lifetime,
      })
      if (this.host.closing()) return
      // Resolving source links and staging attachments can outlive stop/retry. Until saveAttempt, stop has no ref to cancel.
      const current = this.host.store.tickets.get(ticketId)
      const owner = current && latestAssignment(current)
      if (!current || !liveTicket(current) || owner?.id !== assignmentId || owner.state === 'ended' || this.host.authorizationIssue?.(current)
        || this.cancellingTickets.has(ticketId) || !this.runningTickets.has(ticketId)
        || ledger.getRunByAssignment(assignmentId)?.currentAttemptId !== run.currentAttemptId) return
      if (this.host.paused()) throw new Later('Processing is paused')
      const initialTurn: ExecutionTurn = {
        id: `turn-${randomUUID().slice(0, 8)}`,
        mode: 'next-turn',
        inputs: turnInputs,
        providedThroughSeq: sequenceHostedInputs(this.host.store, latest, turnInputs),
      }
      const imgCheck = validateTurnImages(initialTurn.inputs, plan.negotiated, plan.target.providerId, initialTurn.id)
      if (!imgCheck.ok) {
        this.runningTickets.delete(ticketId)
        failHostedAssignment(this.host, ticketId, assignmentId, imgCheck.error.message)
        return
      }

      const bound = bindLaunchingWorkspace(this.host.store, ref, savedRun?.currentAttemptId, spec.workspace)
      if (!bound) {
        throw new Later('Workspace ownership changed while preparing the launch')
      }
      const startCommand = {
        version: 1,
        commandId: `start:${ref.attemptId}`,
        ordinal: ledger.nextCommandOrdinal(ref.attemptId),
        ref,
        issuedAt: nowIso(),
        kind: 'start',
        spec,
        initialTurn,
      } as const

      if (plan.target.placement === 'remote') {
        ledger.saveAttempt({
          ...ref,
          nodeIncarnation: 'remote',
          createdAt: nowIso(),
          adapterVersion: 'remote-pending',
          observation: {
            ref,
            nodeIncarnation: 'remote',
            state: 'starting',
            lastEventSeq: 0,
            ownedWork: 'active',
          },
        }, spec)
        await this.dispatchRemoteStartCommand(bound, assignmentId, startCommand)
        return
      }

      const receipt = await this.host.gateway.dispatch(startCommand)

      if (receipt.state === 'rejected') {
        throw new Error(receipt.error.message)
      }

      const fresh = this.host.store.tickets.get(ticketId)
      const active = fresh && latestAssignment(fresh)
      if (!fresh || !liveTicket(fresh) || active?.id !== assignmentId || active.state === 'ended' || this.host.authorizationIssue?.(fresh)) return
      if (active.state === 'pending') {
        this.host.engine.assignmentStarted(ticketId, assignmentId)
      }
      if (pendingInputs.length) {
        this.host.engine.inputsDelivered(ticketId, assignmentId, pendingInputs.map(i => i.id))
      }
      this.startWatcher(ref, assignmentId, 0, initialTurn.id)
    } catch (error) {
      if (error instanceof RemoteStartDispatchError && error.ownershipUnknown) {
        if (error.retryable) throw error
        return
      }
      this.runningTickets.delete(ticketId)
      if (error instanceof Later) throw error
      if (error instanceof RemoteStartDispatchError && error.retryable) throw error
      if (this.host.closing()) return
      const ticketNow = this.host.store.tickets.get(ticketId)
      if (ticketNow && liveTicket(ticketNow) && latestAssignment(ticketNow)?.id === assignmentId) {
        if (error instanceof InboundAttachmentsError) {
          settleHostedOutcome(this.host, ticketId, assignmentId, { state: 'blocked', summary: error.message }, true, false)
          return
        }
        failHostedAssignment(this.host, ticketId, assignmentId, error instanceof Error ? error.message : String(error))
      }
    } finally {
      this.host.slots.free(ticketId)
    }
  }

  private async dispatchRemoteStartCommand(
    ticket: Ticket,
    assignmentId: string,
    command: Extract<ExecutionCommand, { kind: 'start' }>,
  ): Promise<void> {
    const ticketId = ticket.id
    const stillAuthorized = () => {
      const fresh = this.host.store.tickets.get(ticketId)
      const owner = fresh && latestAssignment(fresh)
      return fresh && liveTicket(fresh) && owner?.id === assignmentId && owner.state !== 'ended' && !this.host.authorizationIssue?.(fresh)
    }
    const canHandle = () => !this.host.closing() && !this.cancellingTickets.has(ticketId) && stillAuthorized()
      && !this.host.effects.pending?.('hosted-cancel', command.ref.attemptId)
      && this.host.store.execution.isCurrentFence(command.ref)
      && this.host.store.execution.getCommandRecord(command.commandId)?.error?.code !== 'ATTEMPT_CANCELLED'
    if (!canHandle()) return
    // A response can be lost even when the watcher receives the entire first turn before the retry fires.
    const observedCompletion = () => {
      const obs = this.host.store.execution.getAttempt(command.ref.attemptId)?.observation
      return !!obs && obs.lastEventSeq > 0 && (obs.state === 'idle' || obs.state === 'terminal')
    }
    if (observedCompletion()) {
      confirmObservedStart(this.host.store, this.host.engine, command.ref)
      return
    }
    const fromPerson = ticket.inputs.some(i => i.kind === 'text' || (i.kind === 'trigger' && i.human && !i.context))
    if (!this.runningTickets.has(ticketId)) {
      this.host.slots.reserve(ticketId, fromPerson ? 'person' : 'launch')
      this.runningTickets.add(ticketId)
    }
    try {
      protectReplay(this.host.store.execution, command.ref, command.commandId)
      await dispatchRemoteStart(this.host.store.execution, this.host.gateway, command)
      if (!canHandle()) return
      const latest = this.host.store.tickets.get(ticketId)
      if (!latest || !liveTicket(latest) || latestAssignment(latest)?.id !== assignmentId || observedCompletion()) return
      if (latestAssignment(latest)?.state === 'pending') this.host.engine.assignmentStarted(ticketId, assignmentId)
      const inputIds = command.initialTurn.inputs.map(input => input.id)
        .filter(id => latest.undelivered.includes(id))
      if (inputIds.length) this.host.engine.inputsDelivered(ticketId, assignmentId, inputIds)
      this.startWatcher(command.ref, assignmentId, 0, command.initialTurn.id)
    } catch (error) {
      if (!(error instanceof RemoteStartDispatchError)) throw error
      if (!canHandle()) return
      if (!error.ownershipUnknown && error.executionError.code === 'NODE_CAPACITY_EXHAUSTED' && error.retryable) {
        return deferForCapacity(this.host.store, command.ref, command.commandId, error.executionError, this.runningTickets)
      }
      if (error.ownershipUnknown && observedCompletion()) {
        confirmObservedStart(this.host.store, this.host.engine, command.ref)
        return
      }
      const latest = this.host.store.tickets.get(ticketId)
      if (error.ownershipUnknown && latest && liveTicket(latest) && latestAssignment(latest)?.id === assignmentId) {
        if (latestAssignment(latest)?.state === 'pending') this.host.engine.assignmentStarted(ticketId, assignmentId)
        this.startWatcher(command.ref, assignmentId, 0, command.initialTurn.id)
        this.host.sessions.relay(`hosted-remote:${command.ref.attemptId}:dispatch-unknown`, JSON.stringify({
          kind: 'hosted_execution_dispatch_unknown',
          ticket_id: ticketId,
          attempt_id: command.ref.attemptId,
          detail: '远端启动命令的响应未能确认。系统会用同一命令编号重试并继续对账，避免重复启动工作区写入任务。',
        }))
        if (error.retryable) throw error
        return
      }
      if (error.retryable) throw error
      this.watcher.abortTicket(ticketId)
      this.runningTickets.delete(ticketId)
      if (latest && liveTicket(latest) && latestAssignment(latest)?.id === assignmentId) {
        failHostedAssignment(this.host, ticketId, assignmentId, error.message)
      }
    } finally {
      this.host.slots.free(ticketId)
    }
  }

  private matchesRemoteOwner(run: ExecutionRun): boolean {
    const { profileId, controllerId, nodeId } = run.scope
    return !!profileId && !!controllerId && !!nodeId && nodeId !== 'self'
      && profileId === this.host.machine.profileId?.trim() && controllerId === this.host.controllerId?.trim()
      && nodeId === run.target.nodeId
  }

  private async forwardSubmit(command: SubmitCommand, current: () => boolean): Promise<void> {
    const { ref, turn, commandId } = command
    const { ticketId, assignmentId } = ref.scope
    const { store, gateway, engine } = this.host
    const ledger = store.execution
    const retry = commandId.startsWith('retry:')
    protectReplay(ledger, ref, commandId)
    const first = ledger.markCommandExecuting(commandId)
    const outcome = await sendRemoteSubmit(gateway, command)
    if (!current() || ledger.pendingSubmit(ref.attemptId)?.commandId !== commandId) return
    const deferred = outcome.state === 'rejected' && ['NODE_CAPACITY_EXHAUSTED', 'ATTEMPT_BUSY'].includes(outcome.error.code)
      && outcome.error.phase === 'input' && outcome.error.retryable
    if (deferred && first) return deferForCapacity(store, ref, commandId, outcome.error, this.runningTickets)
    if (outcome.state === 'unknown' || deferred) {
      store.atomic(() => {
        ledger.markCommandUnknown(commandId, outcome.error)
        markRemoteDeliveryWait(store, ref, '远端尚未确认命令，正在按原编号重试。')
      })
      if (first && retry) {
        this.host.sessions.relay(`hosted-remote:${commandId}:unknown`, JSON.stringify({
          kind: 'hosted_execution_dispatch_unknown', ticket_id: ticketId, attempt_id: ref.attemptId,
          detail: '远端尚未确认本次自动重试，系统将用原命令继续核对。',
        }))
      } else if (first) this.host.sessions.relay(`hosted-remote:${commandId}:unknown`, JSON.stringify({
        kind: 'hosted_execution_dispatch_unknown', ticket_id: ticketId, attempt_id: ref.attemptId,
        detail: '远端尚未确认收到消息，系统将保留原消息并用同一命令编号对账。',
      }))
      throw new Error(`Remote input acknowledgement pending (${outcome.error.code})`)
    }
    if (outcome.state === 'rejected') {
      store.atomic(() => {
        const previous = ledger.getAttempt(ref.attemptId)!.observation
        const ambiguous = ledger.getCommandRecord(commandId)?.status === 'unknown'
        ledger.updateAttemptObservation(ref.attemptId, ambiguous
          ? { ...previous, state: 'unknown', ownedWork: 'unknown' }
          : { ...previous, state: 'idle', ownedWork: 'confirmed-stopped' })
        ledger.failCommand(commandId, outcome.error)
        clearRemoteDeliveryWait(store, assignmentId, ref.attemptId)
        if (retry) {
          this.watcher.clearAssignmentRetry(assignmentId)
          settleHostedOutcome(this.host, ticketId, assignmentId, { state: 'failed', summary: outcome.error.message })
        } else engine.deliveryFailed(ticketId, assignmentId, outcome.error.message)
      })
      this.runningTickets.delete(ticketId)
      return
    }
    const obs = ledger.getAttempt(ref.attemptId)!.observation
    store.atomic(() => {
      const { exit: _exit, ...previous } = obs
      ledger.updateAttemptObservation(ref.attemptId, { ...previous, state: 'starting', ownedWork: 'active' })
      if (!retry) engine.inputsDelivered(ticketId, assignmentId, turn.inputs.map(input => input.id))
      ledger.settleCommand(commandId)
      clearRemoteDeliveryWait(store, assignmentId, ref.attemptId)
    })
    if (turn.contextUpdate) this.promptRevisions.set(ref.attemptId, turn.contextUpdate.prompt.revision)
    this.startWatcher(ref, assignmentId, obs.lastEventSeq, turn.id)
  }

  private async deliverQueued(ticketId: string): Promise<void> {
    if (this.host.closing()) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && runningAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || !assignment) return

    // The node can report idle before the previous turn's last event reaches us. Serialize at the
    // controller as well: a turn needs its own watcher before its input can leave the pending queue.
    const busy = () => this.runningTickets.has(ticketId) || this.cancellingTickets.has(ticketId) || this.watcher.isObserving(ticketId)
    const ledger = this.host.store.execution
    const run = ledger.getRunByAssignment(assignment.id)
    const attempt = run?.currentAttemptId ? ledger.getAttempt(run.currentAttemptId) : undefined
    if (!run || !attempt) return
    const remote = run.target.placement === 'remote'
    const pendingSubmit = remote ? ledger.pendingSubmit(attempt.attemptId)?.command : undefined
    const current = () => {
      const fresh = this.host.store.tickets.get(ticketId)
      return !this.host.closing() && !!fresh && liveTicket(fresh) && runningAssignment(fresh)?.id === assignment.id
        && !this.host.authorizationIssue?.(fresh) && ledger.getRunByAssignment(assignment.id)?.currentAttemptId === attempt.attemptId && ledger.isCurrentFence(attempt)
        && !this.cancellingTickets.has(ticketId) && !this.host.effects.pending?.('hosted-cancel', attempt.attemptId)
    }
    if (!current()) return
    const clearWait = () => clearRemoteDeliveryWait(this.host.store, assignment.id, attempt.attemptId)
    if (!pendingSubmit && !ticket.undelivered.length) return clearWait()
    const origin = this.host.store.triggers.get(ticket.origin.triggerId)
    const validOwner = () => !remote || (this.matchesRemoteOwner(run) && digestOf(run.scope) === digestOf(attempt.scope)
      && executionMatchesDeployment(ticket, origin, this.host.deployment))
    if (!validOwner()) {
      clearWait()
      const message = 'Remote controller, Profile, node or repository no longer matches the original assignment'
      if (pendingSubmit) {
        ledger.failCommand(pendingSubmit.commandId, { code: 'REMOTE_OWNER_CHANGED', phase: 'input', message, retryable: false })
        ledger.updateAttemptObservation(attempt.attemptId, { ...attempt.observation, ownedWork: 'unknown' })
        this.runningTickets.delete(ticketId)
      }
      this.host.engine.deliveryFailed(ticketId, assignment.id, message)
      return
    }
    const existingWait = this.host.store.get(KV.hosted.deliveryWait(assignment.id))
    if (existingWait && existingWait.attemptId !== attempt.attemptId) clearRemoteDeliveryWait(this.host.store, assignment.id)
    if (pendingSubmit?.kind === 'submit') {
      if (this.host.paused() || this.watcher.isObserving(ticketId)) throw new Later('Waiting to reconcile input delivery')
      if (!this.runningTickets.has(ticketId)) this.host.slots.reserve(ticketId, 'wake')
      this.runningTickets.add(ticketId)
      try { await this.forwardSubmit(pendingSubmit, current) } finally { this.host.slots.free(ticketId) }
      return
    }
    if (busy()) throw new Later('Waiting for the previous turn to settle')
    if (remote && waitingForCapacity(ledger.pendingStart(attempt.attemptId))) {
      // A replacement start may still be queued for a running Assignment. The node has no session to inspect yet.
      throw new Later('Waiting for the node to admit the start command')
    }
    if (remote && attempt.observation.ownedWork === 'unknown'
      && ledger.getCommandRecord(`start:${attempt.attemptId}`)?.status === 'failed') {
      clearWait()
      this.host.engine.deliveryFailed(ticketId, assignment.id, 'Remote start could not be confirmed. Verify the original worker and retry the Ticket.')
      return
    }

    // An idle ledger entry can outlive its agent-host process. Only a live session accepts submit.
    let recovery: Awaited<ReturnType<ExecutionGateway['reconcile']>>
    try {
      recovery = await this.host.gateway.reconcile(attemptReference(attempt))
    } catch (error) {
      if (!current()) return
      if (!remote) throw error
      if (!busy() && validOwner()) markRemoteDeliveryWait(this.host.store, attempt, '远端连接异常，等待重新核对原执行会话。')
      throw new Later('Waiting for the remote session to reconnect')
    }
    if (!current()) return
    if (busy()) throw new Later('Waiting for the previous turn to settle')
    const { ref, observation: obs, disposition } = recovery
    if (!validOwner() || !sameAttemptRef(ref, attempt) || !sameAttemptRef(obs?.ref, attempt)
      || !Number.isSafeInteger(obs.lastEventSeq) || obs.lastEventSeq < 0 || obs.exit?.error?.code === 'STOP_MANUALLY_CONFIRMED') {
      clearWait()
      this.host.engine.deliveryFailed(ticketId, assignment.id, 'Cannot continue this execution. Verify the original node and retry the Ticket.')
      return
    }
    if (remote && (disposition === 'unknown' || obs.state === 'unknown')) {
      markRemoteDeliveryWait(this.host.store, attempt, '远端尚未确认原执行会话，消息仍在队列中。')
      throw new Later('Waiting for the remote session to reconnect')
    }
    if (remote && obs.lastEventSeq < attempt.observation.lastEventSeq && disposition !== 'orphaned' && obs.ownedWork !== 'unknown') {
      markRemoteDeliveryWait(this.host.store, attempt, '远端事件序号落后于已确认进度，等待核对原执行会话。')
      throw new Later('Waiting for the original remote event history')
    }
    clearWait()
    if (obs.ownedWork === 'unknown' || disposition === 'orphaned') {
      this.host.engine.deliveryFailed(ticketId, assignment.id, `Attempt ${attempt.attemptId} has unconfirmed workspace work (ownedWork: unknown)`)
      return
    }
    const active = obs.state === 'starting' || obs.state === 'running' || obs.state === 'stopping'
    // A recovered session can be idle while its last turn's result is still in transit. Drain it before submitting.
    if (remote && (active || obs.lastEventSeq > attempt.observation.lastEventSeq)) {
      this.runningTickets.add(ticketId)
      this.watcher.watch(attemptReference(attempt), assignment.id, attempt.observation.lastEventSeq, undefined, true)
      throw new Later('Waiting for the previous remote turn to settle')
    }
    if (active) throw new Later(`Hosted agent turn (${attempt.attemptId}) is still running; queued inputs wait for next-turn`)
    if (disposition === 'native-resumable' || disposition === 'needs-context-rebuild' || obs.state === 'terminal' || !obs.conversation?.nativeThreadId) {
      this.host.effects.enqueue('hosted-launch', assignment.id, { ticketId, assignmentId: assignment.id, replaceAttemptId: attempt.attemptId })
      return
    }

    const pending = pendingHostedInputs(ticket)
    if (!pending.length) return
    const fromPerson = pending.some(item => item.kind === 'text' || (item.kind === 'trigger' && item.human && !item.context))
    this.host.slots.reserve(ticketId, fromPerson ? 'person' : 'wake')
    this.runningTickets.add(ticketId)

    try {
      const turnInputs = await formatHostedInputs(this.host, ticket, pending, this.host.lifetime)
      if (!current() || this.cancellingTickets.has(ticketId)) return
      if (this.host.paused()) throw new Later('Processing is paused')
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
      const promptChange = buildPromptContextUpdate(this.host, ticket, knownRevision, run?.target.placement === 'remote')
      const turn: ExecutionTurn = {
        id: `turn-${randomUUID().slice(0, 8)}`,
        mode: 'next-turn',
        inputs: turnInputs,
        providedThroughSeq: sequenceHostedInputs(this.host.store, ticket, turnInputs),
        ...(promptChange ? { contextUpdate: promptChange.update } : {}),
      }
      const command: SubmitCommand = {
        version: 1,
        commandId: `submit:${attempt.attemptId}:${turn.id}`,
        ordinal: this.host.store.execution.nextCommandOrdinal(attempt.attemptId),
        ref: attemptReference(attempt),
        issuedAt: nowIso(),
        kind: 'submit',
        turn,
      }
      if (remote) {
        const rejected = stageRemoteSubmit(this.host.store, command, obs.lastEventSeq)
        if (rejected) {
          this.runningTickets.delete(ticketId)
          this.host.engine.deliveryFailed(ticketId, assignment.id, rejected.message)
          return
        }
        await this.forwardSubmit(command, current)
        return
      }
      const receipt = await this.host.gateway.dispatch(command)
      if (!current() || this.cancellingTickets.has(ticketId)) return
      if (receipt.state === 'rejected') {
        this.runningTickets.delete(ticketId)
        this.host.engine.deliveryFailed(ticketId, assignment.id, receipt.error.message)
        return
      }
      if (promptChange) this.promptRevisions.set(attempt.attemptId, promptChange.revision)
      this.host.engine.inputsDelivered(ticketId, assignment.id, pending.map(i => i.id))
      this.startWatcher(attempt, assignment.id, obs.lastEventSeq, turn.id)
    } catch (error) {
      if (!remote || !ledger.pendingSubmit(attempt.attemptId)) this.runningTickets.delete(ticketId)
      if (error instanceof InboundAttachmentsError) {
        if (current()) this.host.engine.deliveryFailed(ticketId, assignment.id, error.message)
        return
      }
      throw error
    } finally {
      this.host.slots.free(ticketId)
    }
  }

  private startWatcher(ref: AttemptRef, assignmentId: string, startAfterSeq: number, expectedTurnId?: string): void {
    this.watcher.watch(ref, assignmentId, startAfterSeq, expectedTurnId)
  }
}
