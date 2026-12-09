/**
 * `HostedAgentDriver`: drives external hosted agents (such as local Codex) via `ExecutionGateway`,
 * sharing global capacity slots (`WorkerSlots`), workspace locking/preparation, and domain callbacks
 * without treating `exit 0` or `turn.completed` as Ticket acceptance.
 */
import { createHash, randomUUID } from 'node:crypto'
import { latestAssignment, latestReport, liveTicket, runningAssignment, type AssessmentOutcome, type Assignment, type EngineForExecutor, type Ticket, type TicketInput, type Trigger } from '../../core/index.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Deployment, Machine } from '../../deployment.ts'
import type { Settings } from '../../policy.ts'
import type { Store } from '../../app/store.ts'
import { Later, type Effects } from '../../app/effects.ts'
import { ticketExecution, transient } from '../../executor/dsh.ts'
import type { DevlogStore } from '../../app/devlog.ts'
import { type Variable } from '../../app/execution-environment.ts'
import { Prompts } from '../../app/prompts.ts'
import { resultRelay } from '../../app/notices.ts'
import type { Sessions } from '../../app/sessions.ts'
import type { HealthEntry } from '../../infra/health.ts'
import { ensureWorkspace } from '../../executor/workspace.ts'
import type { AcceptedOutcome } from './execution-service.ts'
import { withWorkspaceLock } from './cleanup.ts'
import { ExecutionLedgerStore } from './ledger.ts'
import { ASSIGNMENT_CHARS, RETRIED, batchOf, capped, inputMessage, inputResource, triggerMessage } from './messages.ts'
import { executionMatchesDeployment, executionRepository } from './repository-origin.ts'
import { DefaultTargetResolver, canonicalDigest, type ResolvedTargetPlan, type TargetResolver } from './target-resolver.ts'
import type { WorkerSlots } from './slots.ts'
import type { ExecutionDriver, ExecutionInspection, ExecutionReadContext, ExecutionReadPort, LegacyExecutionResourcePort, PromptBinding, TranscriptEntry, TranscriptPage } from '../contracts/index.ts'
import type {
  AgentRegistry,
  AttemptRef,
  ConversationRef,
  ExecutionCommand,
  ExecutionEvent,
  ExecutionGateway,
  ExecutionInput,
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

const TRANSIENT_TRIES = 3, DEFAULT_TRANSIENT_BACKOFF_MS = 15_000, SLOT_WAIT_MS = 5000

/** ExecutionDriver implementation that schedules and supervises hosted external agents through an ExecutionGateway. */
export class HostedAgentDriver implements ExecutionDriver<Ticket, Assignment, AcceptedOutcome> {
  readonly kind = 'hosted-agent' as const
  readonly reader: ExecutionReadPort
  readonly legacyReader: LegacyExecutionResourcePort
  private readonly watchers = new Map<string, AbortController>()
  private readonly runningTickets = new Set<string>()
  private readonly cancellingTickets = new Set<string>()
  private readonly bindingsByAttempt = new Map<string, ToolBinding>()
  private readonly promptRevisions = new Map<string, string>()
  private readonly transientTries = new Map<string, number>()
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly modelRetries = new Map<string, { attempt: number; delayMs: number; at: string; error: string }>()
  private readonly targetResolver: TargetResolver

  constructor(private readonly host: HostedAgentDriverHost) {
    this.targetResolver = host.targetResolver ?? new DefaultTargetResolver({ registry: host.registry })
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

    this.reader = {
      inspect: async (_ctx: ExecutionReadContext, ticketId: string): Promise<ExecutionInspection> => {
        const attempts = host.store.execution.listAttemptsForTicket(ticketId).map(a => a.observation)
        const latestRun = host.store.execution.listRunsForTicket(ticketId).at(-1)
        return {
          execution: { kind: 'agent-host', attempts },
          displayRef: { kind: 'execution', id: latestRun?.runId ?? ticketId },
        }
      },
      readTranscript: async (_ctx: ExecutionReadContext, ticketId: string, cursor?: string): Promise<TranscriptPage> => {
        const latestAttempt = host.store.execution.listAttemptsForTicket(ticketId).at(-1)
        if (!latestAttempt) return { entries: [] }
        return this.readAttemptTranscriptPage(ticketId, latestAttempt, cursor)
      },
      readPromptBindings: async (_ctx: ExecutionReadContext, ticketId: string): Promise<PromptBinding[]> => {
        const attempts = host.store.execution.listAttemptsForTicket(ticketId)
        const seen = new Set<string>()
        for (const a of attempts) if (a.startSpec?.brief.prompt.revision) seen.add(a.startSpec.brief.prompt.revision)
        return [...seen].map(revision => ({ revision }))
      },
      readPromptVersion: async (context: ExecutionReadContext, revision: 'current' | string) => {
        if (revision === 'current') {
          const current = host.prompts.current()
          return { revision: String(current.revision), body: current }
        }
        const num = Number(revision)
        if (!Number.isInteger(num) || num < 0) throw new Error('Unknown or inaccessible prompt version')
        const version = num === 0 && host.prompts.current().revision === 0 ? host.prompts.current() : host.prompts.version(num)
        if (context.kind === 'worker') {
          const allowed = (await this.reader.readPromptBindings(context, context.ticketId)).some(b => b.revision === String(num))
          if (!allowed) throw new Error('Unknown or inaccessible prompt version')
        }
        return { revision: String(version.revision), body: version }
      },
    }

    this.legacyReader = {
      readTranscriptIndex: async (context, ticketId) => {
        const page = await this.reader.readTranscript(context, ticketId)
        return page.entries.slice().reverse().map((entry, idx) => JSON.stringify({
          type: entry.role,
          preview: entry.text.replace(/\s+/g, ' ').slice(0, 80),
          chars: entry.text.length,
          read: `ticket/${ticketId}/message/${idx}`,
        })).join('\n')
      },
      readMessage: async (context, ticketId, legacyIndex) => {
        const page = await this.reader.readTranscript(context, ticketId)
        const entry = page.entries[legacyIndex]
        if (!entry) throw new Error('Unknown transcript entry')
        return entry
      },
      readModelRetry: (_context, ticketId) => {
        const retry = ticketId ? this.modelRetries.get(ticketId) : undefined
        return retry ? { model_retry: retry } : {}
      },
      workerSessionRef: () => '',
    }
  }

  getBinding(attemptId: string): ToolBinding | undefined {
    return this.bindingsByAttempt.get(attemptId)
  }

  /** Reads transcript entries for a specific hosted execution attempt belonging to `ticketId`. */
  async readAttemptTranscript(ticketId: string, attemptId: string, cursor?: string): Promise<TranscriptPage> {
    const attempt = this.host.store.execution.listAttemptsForTicket(ticketId).find(a => a.attemptId === attemptId)
    if (!attempt) return { entries: [] }
    return this.readAttemptTranscriptPage(ticketId, attempt, cursor)
  }

  private async readAttemptTranscriptPage(
    ticketId: string,
    attempt: ReturnType<ExecutionLedgerStore['listAttemptsForTicket']>[number],
    cursor?: string,
  ): Promise<TranscriptPage> {
    const page = await this.host.gateway.readTranscript(attempt, cursor)
    if (!page.entries.length) return page

    const turnsWithUser = new Set(
      page.entries.filter(e => e.role === 'user' && e.turnId).map(e => e.turnId!),
    )
    const ticket = this.host.store.tickets.get(ticketId)
    const inputsById = new Map((ticket?.inputs ?? []).map(item => [item.id, item]))
    const turnInputs = new Map<string, { at: string; texts: string[] }>()
    const firstTurnId = page.entries.find(e => e.turnId)?.turnId

    const resolveInputText = (id: string): string | undefined => {
      if (id.startsWith('context-')) return undefined
      if (id.startsWith('resume-')) return attempt.startSpec?.brief.assignment || undefined
      const item = inputsById.get(id)
      if (item) {
        if (item.kind === 'text' || item.kind === 'note') return item.text.trim() || undefined
        if (item.kind === 'trigger') {
          const trigger = this.host.store.triggers.get(item.triggerId)
          const base = trigger?.text.trim()
          if (base) return item.note ? `${base}\n${item.note}` : base
          return item.note?.trim() || undefined
        }
        return undefined
      }
      return this.host.store.triggers.get(id)?.text.trim() || undefined
    }

    const events = this.host.store.execution.readEvents(attempt, 0, 500).events
    for (const ev of events) {
      if (ev.payload.kind !== 'input.evidence') continue
      const { turnId, inputIds, at } = ev.payload.receipt
      if (!turnId || turnsWithUser.has(turnId)) continue
      const slot = turnInputs.get(turnId) ?? { at, texts: [] }
      for (const id of inputIds) {
        const text = resolveInputText(id)
        if (text && !slot.texts.includes(text)) slot.texts.push(text)
      }
      if (!slot.at && at) slot.at = at
      turnInputs.set(turnId, slot)
    }

    if (firstTurnId && !turnsWithUser.has(firstTurnId)) {
      const existing = turnInputs.get(firstTurnId)
      if (!existing || !existing.texts.length) {
        const brief = attempt.startSpec?.brief.assignment?.trim() || attempt.startSpec?.brief.title?.trim()
        if (brief) turnInputs.set(firstTurnId, { at: existing?.at || attempt.createdAt, texts: [brief] })
      }
    }

    if (!turnInputs.size) return page
    const inserted = new Set<string>()
    const enriched: TranscriptEntry[] = []
    const maybePushUser = (turnId: string | undefined, fallbackAt: string) => {
      if (!turnId || turnsWithUser.has(turnId) || inserted.has(turnId)) return
      const info = turnInputs.get(turnId)
      if (!info?.texts.length) return
      inserted.add(turnId)
      enriched.push({
        id: `user-${attempt.attemptId}-${turnId}`,
        at: info.at || fallbackAt,
        role: 'user',
        kind: 'message',
        text: info.texts.join('\n\n'),
        turnId,
      })
    }
    for (const entry of page.entries) {
      if (entry.kind === 'turn-start') {
        enriched.push(entry)
        maybePushUser(entry.turnId, entry.at)
        continue
      }
      maybePushUser(entry.turnId, entry.at)
      enriched.push(entry)
    }
    return { ...page, entries: enriched }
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

  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.clearRetryTimer(assignment.id)
    this.transientTries.delete(assignment.id)
    this.modelRetries.delete(ticket.id)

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
        const controller = this.watchers.get(ticket.id)
        controller?.abort()
        this.watchers.delete(ticket.id)
      })
      return
    }

    this.host.store.afterCommit(() => {
      const controller = this.watchers.get(ticket.id)
      controller?.abort()
      this.watchers.delete(ticket.id)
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
      this.watchers.get(payload.ticketId)?.abort()
      this.watchers.delete(payload.ticketId)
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
        const events = this.host.store.execution.readEvents(att, 0, 500).events
        const allowCompletedFallback = events.some(e => e.payload.kind === 'turn.ended' && e.payload.status === 'completed')
        this.syncObservedInputsRead(ticket.id, events, allowCompletedFallback)
      }
      const currentTicket = this.host.store.tickets.get(ticket.id)
      if (!currentTicket || !liveTicket(currentTicket)) continue
      const assignment = runningAssignment(currentTicket)
      if (!assignment) {
        const latest = latestAssignment(currentTicket)
        if (latest?.state === 'pending' && this.host.store.execution.getRunByAssignment(latest.id)) {
          if (!this.unconfirmedWorkspaceAttempt(currentTicket.id)) this.start(currentTicket, latest)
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
    const ticketIds = [...new Set([...this.runningTickets, ...this.cancellingTickets, ...this.watchers.keys(), ...this.modelRetries.keys()])]
    for (const controller of this.watchers.values()) controller.abort()
    this.watchers.clear()
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.modelRetries.clear()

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
    for (const controller of this.watchers.values()) controller.abort()
    this.watchers.clear()
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.modelRetries.clear()
    this.runningTickets.clear()
  }

  dispose(): void {
    for (const controller of this.watchers.values()) controller.abort()
    this.watchers.clear()
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.modelRetries.clear()
    this.runningTickets.clear()
  }

  private clearRetryTimer(assignmentId: string): void {
    const existing = this.retryTimers.get(assignmentId)
    if (!existing) return
    clearTimeout(existing)
    this.retryTimers.delete(assignmentId)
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

  private async formatInputs(ticket: Ticket, inputs: Ticket['inputs'], signal?: AbortSignal): Promise<ExecutionInput[]> {
    const out: ExecutionInput[] = []
    const workDir = ticket.execution?.directory ?? ''
    for (let i = 0; i < inputs.length; i++) {
      const item = inputs[i]!
      let text = item.kind === 'text' ? item.text : item.kind === 'note' ? `Orchestrator note: ${item.text}` : undefined
      const images: string[] = []
      const attachmentLines: string[] = []
      if (item.kind === 'trigger') {
        const trigger = this.host.store.triggers.get(item.triggerId)
        const parent = trigger ? this.host.repliedTo(trigger) : undefined
        const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(entry => entry.kind === 'trigger' && entry.triggerId === parent.id))
        const card = trigger ? triggerMessage(trigger, await this.host.sourceLink(trigger, signal), item.note, seen ? undefined : parent) : undefined
        text = inputMessage(item, card)
        if (trigger && workDir && this.host.resolveAttachments) {
          const targets = [trigger, ...(parent && !seen ? [parent] : [])]
          for (const entry of targets) {
            try {
              const attached = await this.host.resolveAttachments(ticket, entry, entry.text, workDir, signal)
              for (const att of attached) {
                if (att.kind === 'image') images.push(att.path)
                attachmentLines.push(`- [${att.kind}] ${att.name}: ${att.path}`)
              }
            } catch {
              // Ignore failed attachment downloads cleanly.
            }
          }
        }
      } else if (text === undefined) {
        text = inputMessage(item)
      }
      const bounded = text && text.length > ASSIGNMENT_CHARS
        ? JSON.stringify(capped(text, ASSIGNMENT_CHARS, inputResource(ticket.id, item.id)))
        : (text ?? '')
      const fullText = attachmentLines.length
        ? `${bounded}\n\n## Downloaded Attachments (readable in workspace)\n${attachmentLines.join('\n')}`
        : bounded
      out.push({
        id: item.id,
        ticketSeq: i + 1,
        source: item.kind === 'trigger' ? (item.context ? 'context' : 'followup') : item.kind === 'note' ? 'system-note' : 'request',
        ...(item.kind === 'trigger' ? { triggerId: item.triggerId } : {}),
        content: [
          { kind: 'text', text: fullText },
          ...images.map(path => ({ kind: 'image' as const, path })),
        ],
      })
    }
    return out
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
      const batchTriggers = batchOf(this.host, latest)
      const asTriggerInput = (t: Trigger): TicketInput => ({
        id: t.id,
        kind: 'trigger',
        triggerId: t.id,
        at: t.at,
        ...(t.human ? { human: true as const } : {}),
      })
      const originCards: TicketInput[] = [
        ...(origin ? [asTriggerInput(origin)] : []),
        ...batchTriggers.map(asTriggerInput),
      ]
      const initialTicketInputs = pendingInputs.length
        ? pendingInputs
        : continuity.kind === 'new'
          ? originCards
          : []
      const turnInputs = await this.formatInputs(latest, initialTicketInputs)
      if (!turnInputs.length && continuity.kind === 'resume') {
        const retried = latest.assignments.at(-2)?.endedReason === 'retried'
        turnInputs.push({
          id: `resume-${ref.attemptId}`,
          ticketSeq: latest.inputs.length + 1,
          source: 'system-note',
          content: [{
            kind: 'text',
            text: retried
              ? RETRIED
              : 'The previous turn was interrupted. Continue the assignment from the current worktree, git history, and thread state.',
          }],
        })
      }
      if (continuity.kind === 'new' && this.host.store.devlog) {
        const priors = this.host.store.devlog.recall({ term: `${latest.title} ${latest.execution?.assignment ?? ''}`, limit: 3 }, dir)
        const activeDecisions = this.host.store.devlog.activeDecisions(5)
        if (activeDecisions.length || priors.length) {
          turnInputs.push({
            id: `context-${ref.attemptId}`,
            ticketSeq: (turnInputs.at(-1)?.ticketSeq ?? latest.inputs.length) + 1,
            source: 'system-note',
            content: [{
              kind: 'text',
              text: JSON.stringify({
                ...(activeDecisions.length ? {
                  active_decisions: activeDecisions.map(d => ({
                    seq: d.seq, decision: d.decision, reasoning: d.reasoning, context_slug: d.contextSlug,
                  })),
                } : {}),
                ...(priors.length ? {
                  devlog_priors: priors.map(p => ({
                    slug: p.slug, hook: p.hook, summary: p.summary, ...(p.lesson ? { lesson: p.lesson } : {}),
                  })),
                } : {}),
              }),
            }],
          })
        }
      }
      const initialTurn: ExecutionTurn = {
        id: `turn-${randomUUID().slice(0, 8)}`,
        mode: 'next-turn',
        inputs: turnInputs,
        providedThroughSeq: turnInputs.at(-1)?.ticketSeq ?? 0,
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
      throw new Later('Hosted Codex turn is still running; queued inputs wait for next-turn')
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
      const turnInputs = await this.formatInputs(ticket, pending)
      const currentPrompt = this.host.prompts.current()
      const knownRevision = this.promptRevisions.get(attempt.attemptId) ?? attempt.startSpec?.brief.prompt.revision
      const promptChanged = knownRevision !== undefined && knownRevision !== String(currentPrompt.revision)
      const contextUpdate = promptChanged
        ? (() => {
            const promptBody = this.host.prompts.compose(currentPrompt.config, 'worker', this.host.environment(ticket))
            return {
              prompt: { revision: String(currentPrompt.revision), digest: digestOf(promptBody), content: [{ kind: 'text' as const, text: promptBody }] },
              skills: this.host.prompts.skills(currentPrompt.config).map(([name, content]) => ({
                name, revision: String(currentPrompt.revision), content: [{ kind: 'text' as const, text: content }],
              })),
            }
          })()
        : undefined
      const turn: ExecutionTurn = {
        id: `turn-${randomUUID().slice(0, 8)}`,
        mode: 'next-turn',
        inputs: turnInputs,
        providedThroughSeq: turnInputs.at(-1)?.ticketSeq ?? 0,
        ...(contextUpdate ? { contextUpdate } : {}),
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
      if (contextUpdate) this.promptRevisions.set(attempt.attemptId, String(currentPrompt.revision))
      this.host.engine.inputsDelivered(ticketId, assignment.id, pending.map(i => i.id))
      this.startWatcher(attempt, assignment.id, obs.lastEventSeq, turn.id)
    } catch (error) {
      this.runningTickets.delete(ticketId)
      throw error
    } finally {
      this.host.slots.free(ticketId)
    }
  }

  private syncObservedInputsRead(ticketId: string, events: readonly ExecutionEvent[], includeCompletedTurnObserved = false): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) return
    const unread = new Set(ticket.inputs.filter(i => i.kind === 'trigger' && !i.readAt).map(i => i.id))
    if (!unread.size) return
    const completedTurnIds = includeCompletedTurnObserved
      ? new Set(events.filter(e => e.payload.kind === 'turn.ended' && e.payload.status === 'completed').map(e => (e.payload as { turnId: string }).turnId))
      : undefined
    for (const ev of events) {
      if (ev.payload.kind !== 'input.evidence') continue
      const { evidence, inputIds, at, turnId } = ev.payload.receipt
      const consumed = evidence === 'consumed' || (evidence === 'turn-observed' && Boolean(completedTurnIds?.has(turnId)))
      if (!consumed) continue
      const matched = inputIds.filter(id => unread.has(id))
      if (!matched.length) continue
      for (const id of matched) unread.delete(id)
      this.host.engine.inputsRead(ticketId, matched, at)
    }
  }

  private startWatcher(ref: AttemptRef, assignmentId: string, startAfterSeq: number, expectedTurnId?: string): void {
    const ticketId = ref.scope.ticketId
    this.watchers.get(ticketId)?.abort()
    const controller = new AbortController()
    this.watchers.set(ticketId, controller)
    const signal = AbortSignal.any([this.host.lifetime, controller.signal])

    let afterSeq = startAfterSeq
    let candidateText = ''

    const stillOwnsWatch = (): boolean => {
      if (signal.aborted || this.host.closing()) return false
      if (this.watchers.get(ticketId) !== controller) return false
      if (!this.host.store.execution.isCurrentFence(ref)) return false
      const current = this.host.store.tickets.get(ticketId)
      const latestAsg = current ? latestAssignment(current) : undefined
      return Boolean(current && liveTicket(current) && latestAsg?.id === assignmentId && latestAsg.state !== 'ended')
    }

    void (async () => {
      while (stillOwnsWatch()) {
        const page = await this.host.gateway.readEvents(ref, afterSeq, 100)
        if (!stillOwnsWatch()) break
        afterSeq = page.throughSeq
        let finished = false
        let failedMsg: string | undefined

        this.syncObservedInputsRead(ticketId, page.events)

        for (const ev of page.events) {
          if (ev.payload.kind === 'turn.started' && !expectedTurnId) {
            finished = false
            failedMsg = undefined
            candidateText = ''
          } else if (ev.payload.kind === 'result.candidate') {
            if (!expectedTurnId || ev.payload.turnId === expectedTurnId) {
              candidateText = ev.payload.content.map(c => c.kind === 'text' ? c.text : '').join('\n').trim()
            }
          } else if (ev.payload.kind === 'turn.ended') {
            if (!expectedTurnId || ev.payload.turnId === expectedTurnId) {
              finished = true
              if (ev.payload.status === 'failed') failedMsg = ev.payload.error?.message || 'Hosted execution turn failed'
            }
          } else if (ev.payload.kind === 'attempt.terminal') {
            finished = true
            const exit = ev.payload.observation.exit
            if (exit?.kind === 'failure') {
              failedMsg = exit.error?.message || `Hosted attempt failed (${exit.error?.code ?? 'UNKNOWN'})`
            }
          }
        }

        if (finished) {
          if (!stillOwnsWatch()) break
          this.runningTickets.delete(ticketId)
          this.host.slots.free(ticketId)

          const current = this.host.store.tickets.get(ticketId)
          const latestAsg = current ? latestAssignment(current) : undefined
          if (current && liveTicket(current) && latestAsg?.id === assignmentId && latestAsg.state !== 'ended') {
            const report = latestAsg.report
            const handedOff = report && report.state !== 'progress' && report.state !== 'waiting'
            if (!handedOff && failedMsg && transient(failedMsg)) {
              const tries = (this.transientTries.get(assignmentId) ?? 0) + 1
              const obs = await this.host.gateway.inspect(ref)
              if (!stillOwnsWatch()) break
              if (tries <= TRANSIENT_TRIES && obs.conversation?.nativeThreadId && obs.state === 'idle' && !this.host.closing()) {
                this.transientTries.set(assignmentId, tries)
                this.scheduleTransientRetry(ref, assignmentId, page.throughSeq, failedMsg, tries)
                break
              }
            }
            if (!stillOwnsWatch()) break
            this.transientTries.delete(assignmentId)
            this.modelRetries.delete(ticketId)
            this.host.engine.turnEnded(ticketId, assignmentId)

            if (!handedOff) {
              const state = failedMsg ? 'failed' as const : 'waiting' as const
              const summary = failedMsg || candidateText || latestReport(current)?.summary || 'Hosted execution ended without a status report.'
              this.host.store.atomic(() => {
                const updated = this.host.engine.report(ticketId, { state, summary })
                const relay = resultRelay(updated, state, summary)
                if (relay) this.host.sessions.relay(relay.id, relay.text)
              })
            }
            if (current.undelivered.length) {
              this.host.effects.enqueue('hosted-delivery', ticketId, { ticketId })
            }
          } else {
            this.transientTries.delete(assignmentId)
            this.modelRetries.delete(ticketId)
            this.host.engine.turnEnded(ticketId, assignmentId)
          }
          break
        }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 150)
          timer.unref?.()
        })
      }
      if (this.watchers.get(ticketId) === controller) this.watchers.delete(ticketId)
    })().catch(() => {})
  }

  private scheduleTransientRetry(
    ref: AttemptRef,
    assignmentId: string,
    afterSeq: number,
    failedMsg: string,
    tries: number,
  ): void {
    const ticketId = ref.scope.ticketId
    this.clearRetryTimer(assignmentId)
    const baseMs = this.host.transientBackoffMs ?? DEFAULT_TRANSIENT_BACKOFF_MS
    const schedule = (delayMs: number) => {
      this.modelRetries.set(ticketId, { attempt: tries, delayMs, at: nowIso(), error: failedMsg.slice(0, 200) })
      const timer = setTimeout(() => {
        this.retryTimers.delete(assignmentId)
        if (this.host.closing()) return
        const ticket = this.host.store.tickets.get(ticketId)
        if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) {
          this.modelRetries.delete(ticketId)
          return
        }
        if (this.host.paused()) { schedule(SLOT_WAIT_MS); return }
        try { this.host.slots.reserve(ticketId, 'wake') } catch (failure) {
          if (failure instanceof Later) { schedule(SLOT_WAIT_MS); return }
          this.transientTries.delete(assignmentId)
          this.modelRetries.delete(ticketId)
          this.failTransient(ticketId, assignmentId, String(failure))
          return
        }
        this.modelRetries.delete(ticketId)
        this.runningTickets.add(ticketId)
        const turn: ExecutionTurn = {
          id: `retry-${tries}-${randomUUID().slice(0, 6)}`,
          mode: 'next-turn',
          inputs: [{
            id: `retry:${assignmentId}:${tries}`,
            ticketSeq: ticket.inputs.length + tries,
            source: 'system-note',
            content: [{ kind: 'text', text: `Your last turn failed for a passing reason (${failedMsg.slice(0, 200)}). Continue the assignment where it stopped.` }],
          }],
          providedThroughSeq: ticket.inputs.length + tries,
        }
        void this.host.gateway.dispatch({
          version: 1,
          commandId: `retry:${ref.attemptId}:${tries}`,
          ordinal: this.host.store.execution.nextCommandOrdinal(ref.attemptId),
          ref,
          issuedAt: nowIso(),
          kind: 'submit',
          turn,
        }).then(receipt => {
          if (receipt.state === 'rejected') {
            this.runningTickets.delete(ticketId)
            this.host.slots.free(ticketId)
            this.transientTries.delete(assignmentId)
            this.failTransient(ticketId, assignmentId, receipt.error.message)
            return
          }
          this.startWatcher(ref, assignmentId, afterSeq, turn.id)
        }).catch(err => {
          this.runningTickets.delete(ticketId)
          this.host.slots.free(ticketId)
          this.transientTries.delete(assignmentId)
          this.failTransient(ticketId, assignmentId, err instanceof Error ? err.message : String(err))
        })
      }, delayMs)
      timer.unref?.()
      this.retryTimers.set(assignmentId, timer)
    }
    schedule(baseMs * 2 ** (tries - 1))
  }

  private failTransient(ticketId: string, assignmentId: string, summary: string): void {
    this.host.engine.turnEnded(ticketId, assignmentId)
    const current = this.host.store.tickets.get(ticketId)
    if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignmentId) return
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      const relay = resultRelay(updated, 'failed', summary)
      if (relay) this.host.sessions.relay(relay.id, relay.text)
    })
  }
}
