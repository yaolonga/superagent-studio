/** A separate timer inspects current obligations, even when an orchestration pass fails. */
import { canDeliverResult, heldReport, latestAssignment, pendingAttentions, reportFreshness, ticketStage, uncoveredInputs, type Ticket } from '@superagent-studio/core'
import type { HealthEntry } from '../infra/health.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import { recordPatrol, type Incident, type WatchdogFinding, type WatchdogState } from './watchdog/incidents.ts'
import { attemptContact } from './watchdog/evidence.ts'
import { backlog, currentDeliveryWait } from './watchdog/queues.ts'
import { resultRelay } from './notices.ts'
export type { FindingKind, Incident, WatchdogFinding } from './watchdog/incidents.ts'

export interface WatchdogThresholds {
  stalledMs: number
  reviewOverdueMs: number
  attentionOverdueMs: number
  deliveryFailingMs: number
  reportUnansweredMs?: number
}

export const DEFAULT_THRESHOLDS: WatchdogThresholds = {
  stalledMs: 30 * 60_000,
  reviewOverdueMs: 15 * 60_000,
  attentionOverdueMs: 2 * 60 * 60_000,
  deliveryFailingMs: 10 * 60_000,
  reportUnansweredMs: 5 * 60_000,
}

function ageMs(iso: string | undefined, nowMs: number): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : 0
}

function latestTime(...values: (string | undefined)[]): string | undefined {
  let best: string | undefined
  let bestMs = -Infinity
  for (const value of values) {
    if (!value) continue
    const ms = Date.parse(value)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      best = value
    }
  }
  return best
}

const MAX_UNANSWERED_LOOKBACK_MS = 7 * 24 * 60 * 60_000

/**
 * Inspects recently ended (`completed`/`merged`) tickets too, because ordinary tasks (and post-review tasks)
 * without tracked PRs end immediately upon `ready` — before the main Session necessarily replies to the caller.
 */
export function unansweredCompletedFindings(
  store: Store,
  nowMs: number,
  thresholds: WatchdogThresholds = DEFAULT_THRESHOLDS,
): WatchdogFinding[] {
  const reportUnansweredMs = thresholds.reportUnansweredMs ?? DEFAULT_THRESHOLDS.reportUnansweredMs!
  const oldestAllowed = new Date(nowMs - MAX_UNANSWERED_LOOKBACK_MS).toISOString()
  const rows = store.db.prepare(
    `SELECT value FROM ticket
     WHERE value -> '$.ended' IS NOT NULL
       AND value ->> '$.ended.outcome' IN ('completed', 'merged')
       AND value ->> '$.ended.at' >= ?
       AND value ->> '$.assignments[#-1].report.state' = 'ready'
       AND NOT EXISTS (
         SELECT 1 FROM outbox
         WHERE outbox.value ->> '$.ticketId' = ticket.value ->> '$.id'
           AND outbox.value ->> '$.reportVersion' = ticket.value ->> '$.assignments[#-1].report.version'
       )`,
  ).iterate(oldestAllowed) as Iterable<{ value: string }>
  const findings: WatchdogFinding[] = []
  for (const row of rows) {
    let ticket: Ticket
    try {
      ticket = JSON.parse(row.value) as Ticket
    } catch {
      continue
    }
    const assignment = latestAssignment(ticket)
    const report = assignment?.report
    if (!assignment || !report || report.state !== 'ready' || !report.version) continue
    if (!canDeliverResult(ticket)) continue
    if (reportFreshness(ticket) !== 'current') continue
    if (ticket.review?.state === 'pending' || ticket.review?.state === 'rejected') continue
    if (ageMs(report.at, nowMs) < reportUnansweredMs) continue
    findings.push({
      ticketId: ticket.id,
      assignmentId: assignment.id,
      key: `report_unanswered:${ticket.id}:${assignment.id}:${report.version}`,
      evidenceId: report.version,
      kind: 'report_unanswered',
      detail: `Completed ticket's ready report has no outbound reply recorded after ${Math.round(ageMs(report.at, nowMs) / 60_000)}m.`,
    })
  }
  return findings
}

/** Pure inspection of open tickets against Watchdog thresholds. */
export function patrolFindings(
  tickets: readonly Ticket[],
  nowMs: number,
  thresholds: WatchdogThresholds = DEFAULT_THRESHOLDS,
  store?: Store,
): WatchdogFinding[] {
  const findings: WatchdogFinding[] = []
  for (const ticket of tickets) {
    if (ticket.ended) continue
    const stage = ticketStage(ticket)
    const assignment = latestAssignment(ticket)
    const identity = { ticketId: ticket.id, assignmentId: assignment?.id }

    if (ticket.delivery) {
      const deliveryAge = ageMs(ticket.delivery.since ?? ticket.delivery.at, nowMs)
      if (deliveryAge >= thresholds.deliveryFailingMs) {
        findings.push({
          key: `delivery_failing:${ticket.id}:${assignment?.id}:${ticket.delivery.since ?? ticket.delivery.at}`,
          ...identity,
          kind: 'delivery_failing',
          detail: `Input delivery failing for ${Math.round(deliveryAge / 60_000)}m. Inspect delivery evidence.`,
        })
        continue
      }
    }

    const wait = store && currentDeliveryWait(store, ticket)
    if (assignment?.state === 'pending' && ageMs(assignment.createdAt, nowMs) >= thresholds.stalledMs) {
      findings.push({ ...identity, key: `launch_waiting:${ticket.id}:${assignment.id}`, kind: 'launch_waiting',
        detail: 'Assignment has not started. Check slots and pending launch acknowledgements.' })
      continue
    }
    if (assignment?.state === 'running' && ticket.undelivered.length) {
      const first = ticket.inputs.find(input => input.id === ticket.undelivered[0])
      const since = wait?.since ?? latestTime(first?.at, assignment.startedAt)
      if (ageMs(since, nowMs) >= thresholds.deliveryFailingMs) {
        findings.push({ ...identity, key: `input_waiting:${ticket.id}:${assignment.id}:${first?.id}:${wait?.attemptId ?? ''}`,
          nodeId: wait?.nodeId, attemptId: wait?.attemptId, evidenceId: first?.id, kind: 'input_waiting',
          detail: wait ? 'Awaiting reconciliation with the original node. Keep the original input and attempt IDs.'
            : 'Input still queued. Check the next turn and worker capacity.' })
        continue
      }
      if (wait) continue
    }
    const pending = uncoveredInputs(ticket)
    const unread = pending.find(input => input.readAt === null && input.deliveredTo === assignment?.id
      && !ticket.undelivered.includes(input.id) && ageMs(input.deliveredAt ?? assignment?.deliveredAt ?? input.at, nowMs) >= thresholds.deliveryFailingMs)
    if (unread) {
      findings.push({ ...identity, key: `input_unread:${ticket.id}:${assignment?.id}:${unread.id}`, evidenceId: unread.id,
        kind: 'input_unread', detail: 'The worker received the input but consumption has not been confirmed.' })
      continue
    }
    const questions = pendingAttentions(ticket)
    let attentionOverdue = false
    for (const attention of questions) {
      const attentionAge = ageMs(attention.at ?? ticket.updatedAt, nowMs)
      if (attentionAge >= thresholds.attentionOverdueMs) {
        findings.push({
          key: `attention_overdue:${ticket.id}:${attention.id}`,
          ticketId: ticket.id,
          attentionId: attention.id,
          kind: 'attention_overdue',
          detail: `Attention question unanswered for ${Math.round(attentionAge / 60_000)}m`,
        })
        attentionOverdue = true
      }
    }
    if (attentionOverdue) continue

    const stale = (assignment?.report?.state === 'ready' || !!heldReport(assignment)) && reportFreshness(ticket) !== 'current'
    const undecided = pending.find(input => input.readAt && input.disposition === 'pending'
      && ageMs(input.readAt, nowMs) >= thresholds.reviewOverdueMs)
    if (undecided) {
      findings.push({ ...identity, key: `input_unresolved:${ticket.id}:${undecided.id}`, evidenceId: undecided.id,
        kind: 'input_unresolved', detail: 'Read follow-up still needs a decision. Verify the current request before reviewing.' })
      continue
    }
    if (stage.stage === 'person' && stage.action === 'failed' && ageMs(assignment?.report?.at, nowMs) >= thresholds.reviewOverdueMs) {
      findings.push({ ...identity, key: `worker_failed:${ticket.id}:${assignment?.id}:${assignment?.report?.at}`,
        kind: 'worker_failed', detail: 'Worker failure remains unresolved. Inspect the current failure and required operator action.' })
      continue
    }
    if (!stale && ticket.review?.state === 'pending' && ageMs(ticket.review.at, nowMs) >= thresholds.reviewOverdueMs) {
      findings.push({
        key: `review_overdue:${ticket.id}:${ticket.review.at}`,
        ticketId: ticket.id,
        kind: 'review_overdue',
        detail: `Pending review gate for ${Math.round(ageMs(ticket.review.at, nowMs) / 60_000)}m`,
      })
      continue
    }

    const report = assignment?.report
    const reportUnansweredMs = thresholds.reportUnansweredMs ?? DEFAULT_THRESHOLDS.reportUnansweredMs!
    if (store && assignment && report?.state === 'ready' && report.version
      && reportFreshness(ticket) === 'current'
      && ticket.review?.state !== 'pending'
      && ticket.review?.state !== 'rejected'
      && !questions.length
      && !ticket.undelivered.length
      && ageMs(report.at, nowMs) >= reportUnansweredMs) {
      const replied = store.db.prepare(
        `SELECT 1 FROM outbox WHERE value ->> '$.ticketId' = ? AND value ->> '$.reportVersion' = ? LIMIT 1`,
      ).get(ticket.id, report.version)
      if (!replied) {
        findings.push({
          ...identity,
          key: `report_unanswered:${ticket.id}:${assignment.id}:${report.version}`,
          evidenceId: report.version,
          kind: 'report_unanswered',
          detail: `Ready report has no outbound reply recorded after ${Math.round(ageMs(report.at, nowMs) / 60_000)}m.`,
        })
        continue
      }
    }

    const accepted = pending.find(input => input.disposition === 'accepted')
    // A self-check is a Ticket obligation, even across an idle turn. Ordinary progress and unrelated inputs do not reset it.
    const coverage = ticket.coverage
    if (coverage && assignment?.state === 'running' && (stage.stage === 'working' || stage.stage === 'idle')
      && (!assignment.report || assignment.report.state === 'progress' || assignment.report.state === 'waiting')
      && ticket.review?.state !== 'pending' && !questions.length && !ticket.undelivered.length) {
      const todo = coverage.items.filter(item => item.status === 'pending').length
      const blocked = coverage.items.filter(item => item.status === 'blocked').length
      if (todo + blocked) {
        // Delivery and classification have their own deadlines. Hold the generic stall as well while ownership is unknown.
        if (pending.some(input => input.disposition !== 'accepted' || input.readAt === null)) continue
        const run = store?.execution.getRunByAssignment(assignment.id)
        const attempt = run?.currentAttemptId ? store?.execution.getAttempt(run.currentAttemptId) : undefined
        if (store && (run || ticket.executionRoute?.kind === 'hosted-agent') && (!attempt || attempt.scope.ticketId !== ticket.id
          || attempt.scope.assignmentId !== assignment.id || attempt.observation.state === 'stopping'
          || !store.execution.isCurrentAttempt(attempt))) continue
        const contact = store && attempt && attemptContact(store, attempt)
        if (contact?.offline) continue
        const since = latestTime(coverage.updatedAt, assignment.startedAt ?? assignment.createdAt, attempt?.createdAt,
          contact?.outage?.recoveredAt, pending.at(-1)?.dispositionAt)
        const elapsed = ageMs(since, nowMs)
        if (elapsed >= thresholds.stalledMs) {
          findings.push({ ...identity, key: `coverage_stalled:${ticket.id}:${assignment.id}:${coverage.updatedAt}`,
            kind: 'coverage_stalled', attemptId: attempt?.attemptId,
            detail: `Worker checklist unchanged for ${Math.floor(elapsed / 60_000)}m (${todo} pending, ${blocked} blocked; ${stage.stage}). `
              + `Read ticket/${ticket.id}/coverage and compare outstanding claims with the request and latest evidence. Check for a missing decision or external wait.` })
        }
        continue
      }
    }
    const waitingWoken = stage.stage === 'idle' && assignment?.state === 'running'
      && (!!accepted || (!!assignment.deliveredAt && (!assignment.report || Date.parse(assignment.deliveredAt) > Date.parse(assignment.report.at))))
    const activeWorking = stage.stage === 'working' && stage.action !== 'queued'
    if ((activeWorking || waitingWoken) && (stale || ticket.review?.state !== 'pending') && !ticket.undelivered.length) {
      const since = latestTime(assignment?.report?.at, assignment?.deliveredAt, accepted?.dispositionAt) ?? assignment?.startedAt ?? ticket.updatedAt
      const elapsed = ageMs(since, nowMs)
      if (elapsed >= thresholds.stalledMs) {
        findings.push({
          key: `stalled_worker:${ticket.id}:${assignment?.id ?? 'none'}`,
          ...identity,
          kind: 'stalled_worker',
          ...(accepted ? { evidenceId: accepted.id } : {}),
          detail: accepted ? `Accepted follow-up without a covering result or new progress for ${Math.round(elapsed / 60_000)}m`
            : `Worker active with no report for ${Math.round(elapsed / 60_000)}m`,
        })
      }
    }
  }
  return findings
}

export interface WatchdogHost {
  readonly store: Store
  readonly health?: HealthEntry
  readonly onPatrol?: (tickets: Ticket[], state: WatchdogState) => void
  readonly onAlert?: (incident: Incident) => void
  readonly checkMaster?: (nowMs: number, stallMs: number) => WatchdogFinding[]
  paused(): boolean
  relay(id: string, text: string): void
  readonly intervalMs?: number | (() => number)
  readonly thresholds?: WatchdogThresholds
  readonly now?: () => number
}

/** Scheduling is local. The incident lifecycle and relay IDs survive a restart. */
export class Watchdog {
  private lastRunAt?: number
  private activeIncidents = 0
  /** Only the committed master keys are needed between patrols, not the full incident history. */
  private masterKeys?: Set<string>
  private nextCheckAt?: number
  private timer?: ReturnType<typeof setInterval>
  private readonly intervalMs: () => number
  private readonly now: () => number

  constructor(private readonly host: WatchdogHost) {
    const raw = host.intervalMs ?? 10 * 60_000
    this.intervalMs = typeof raw === 'function' ? raw : () => raw
    this.now = host.now ?? (() => Date.now())
  }

  start(): void {
    if (this.timer !== undefined) return
    const check = () => {
      try {
        const nowMs = this.now()
        const master = this.host.checkMaster?.(nowMs, (this.host.thresholds ?? DEFAULT_THRESHOLDS).deliveryFailingMs) ?? []
        const previous = this.masterKeys ??= new Set(this.status?.active
          .filter(item => item.kind === 'master_stopped' || item.kind === 'master_stalled').map(item => item.key))
        const changed = master.length !== previous.size || master.some(item => !previous.has(item.key))
        this.run(changed, nowMs, master)
      }
      catch {
        this.host.health?.set({ state: 'error', at: new Date(this.now()).toISOString(), detail: 'Watchdog patrol failed. Retrying.' })
      }
    }
    this.timer = setInterval(check, 10_000)
    check()
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined }
  get status() { return this.host.store.get(KV.watchdog.incidents) }

  /** A live process heartbeat plus a count of durable obligations. Never expose queue payloads or incident details. */
  get summary() {
    const row = this.host.store.db.prepare('SELECT COUNT(*) AS total, MIN(since) AS oldest FROM effect').get()
    return { lastPatrolAt: this.lastRunAt === undefined ? null : new Date(this.lastRunAt).toISOString(),
      activeIncidents: this.activeIncidents, pendingEffects: Number(row?.total ?? 0),
      oldestPendingAt: typeof row?.oldest === 'string' ? row.oldest : null }
  }

  tick(force = false): WatchdogFinding[] {
    return this.run(force, this.now())
  }

  private run(force: boolean, nowMs: number, sampledMaster?: WatchdogFinding[]): WatchdogFinding[] {
    if (this.host.paused()) return []
    const interval = this.intervalMs()
    if (interval <= 0 && !force) return []
    if (!force && this.lastRunAt !== undefined && nowMs >= this.lastRunAt && nowMs - this.lastRunAt < interval
      && nowMs < (this.nextCheckAt ?? Infinity)) return []
    const { store, thresholds = DEFAULT_THRESHOLDS } = this.host
    const tickets = store.tickets.open()
    const masterFindings = sampledMaster ?? this.host.checkMaster?.(nowMs, thresholds.deliveryFailingMs) ?? []
    const findings = [
      ...masterFindings,
      ...patrolFindings(tickets, nowMs, thresholds, store),
      ...unansweredCompletedFindings(store, nowMs, thresholds),
      ...backlog(store, nowMs, thresholds.deliveryFailingMs),
    ]
    const alerts: Incident[] = []
    const requeueReport = (incident: Incident): string | undefined => {
      if (!incident.ticketId || !incident.evidenceId) return undefined
      const ticket = store.tickets.get(incident.ticketId)
      const assignment = ticket && latestAssignment(ticket)
      const report = assignment?.report
      if (!ticket || !report || report.state !== 'ready' || report.version !== incident.evidenceId) return undefined
      if (!canDeliverResult(ticket) || reportFreshness(ticket) !== 'current') return undefined
      if (ticket.review?.state === 'pending' || ticket.review?.state === 'rejected') return undefined
      if (ticket.ended && ticket.ended.outcome !== 'completed' && ticket.ended.outcome !== 'merged') return undefined
      const base = JSON.parse(resultRelay(ticket, 'ready', report.summary).text) as Record<string, unknown>
      return JSON.stringify({
        ...base,
        watchdog_recovered: true,
        watchdog_level: incident.level,
        note: 'Recovered by Watchdog: this ready report has no outbound reply recorded yet. Read ticket/<id>/result and reply with the exact report_version if appropriate.',
      })
    }
    const state = store.atomic(() => recordPatrol(
      store,
      findings,
      nowMs,
      interval,
      (id, text) => this.host.relay(id, text),
      { requeueReport, onAlert: incident => alerts.push(incident) },
    ))
    this.lastRunAt = nowMs
    this.masterKeys = new Set(masterFindings.map(item => item.key))
    this.activeIncidents = state.active.length
    this.nextCheckAt = state.active.reduce((due, item) => Math.min(due, Date.parse(item.nextCheckAt)), Infinity)
    this.host.health?.set({ state: 'ready', detail: `${findings.length} active incident(s)`, at: state.lastPatrolAt })
    for (const incident of alerts) {
      try {
        this.host.onAlert?.(incident)
      } catch {
        /* isolate external alert delivery failures from Watchdog scheduling */
      }
    }
    this.host.onPatrol?.(tickets, state)
    return findings
  }
}
