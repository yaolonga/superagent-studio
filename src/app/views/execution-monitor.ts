/** Metadata only: never inspect a transcript, contact an AgentHost, or probe providers while polling. */
import { latestAssignment, ticketStage, type Ticket } from '../../core/index.ts'
import { hostedObservations, type HostedObservation } from '../../execution/application/hosted/observations.ts'
import type { ActivityKind, ActivitySignal, MonitorActivity } from '../monitor-activity.ts'
import type { Store } from '../store.ts'
import { currentWriter, type Owner } from '../watchdog/evidence.ts'

export type MonitorWorkerState = 'starting' | 'running' | 'idle' | 'stopping' | 'unknown'
export type MonitorEventKind = ActivityKind | 'dispatch' | 'result' | 'artifact' | 'approval' | 'review' | 'waiting'
export type MonitorPlacement = 'embedded' | 'local' | 'remote'
export interface MonitorEvent extends Omit<ActivitySignal, 'kind'> {
  kind: MonitorEventKind
  title?: string
  providerId?: string
  placement?: MonitorPlacement
  tool?: string
}
export interface MonitorWorker {
  ticketId: string
  title: string
  source: string
  providerId: string
  placement: MonitorPlacement
  nodeId?: string
  nodeName?: string
  state: MonitorWorkerState
  last?: MonitorEvent
}
export interface ExecutionMonitorView {
  capturedAt: string
  paused: boolean
  capacity: { active: number; max: number; queued: number; idle: number; review: number; open: number; evaluating: number }
  workers: MonitorWorker[]
  events: MonitorEvent[]
}
export interface ExecutionMonitorHost {
  store: Store
  owner: Owner
  activity: Pick<MonitorActivity, 'recent'>
  runningTicketIds: () => string[]
}

function hostedEvent(attemptId: string, item: HostedObservation): MonitorEvent | undefined {
  const base = { id: `${attemptId}:${item.seq}`, at: item.at }
  switch (item.type) {
    case 'user.input': return { ...base, kind: 'input' }
    case 'progress': {
      const status = item.status
      return item.tool ? { ...base, kind: 'tool', tool: item.tool,
        ...(status === 'running' || status === 'done' || status === 'error' ? { status } : {}) } : { ...base, kind: 'assistant' }
    }
    case 'result.candidate': return { ...base, kind: 'result' }
    case 'artifact': return { ...base, kind: 'artifact' }
    case 'control.pending': return { ...base, kind: 'approval' }
    case 'warning': return { ...base, kind: 'warning' }
    case 'turn.started': case 'turn.ended': return { ...base, kind: item.status === 'failed' ? 'warning' : 'turn' }
    // A heartbeat, usage update or input receipt isn't another message.
    default: return undefined
  }
}

function executionTarget(ticket: Ticket) {
  const route = ticket.executionRoute
  const placement: MonitorPlacement = route?.kind !== 'hosted-agent' ? 'embedded' : route.nodeId === 'self' ? 'local' : 'remote'
  return { ticketId: ticket.id, title: ticket.title, source: ticket.channels[0]?.source ?? ticket.mandate.actor.source,
    providerId: route?.providerId ?? 'dsh', placement,
    ...(route?.nodeId ? { nodeId: route.nodeId } : {}), ...(route?.nodeName ? { nodeName: route.nodeName } : {}) }
}

/** Event rows carry routing metadata only. Ticket titles stay on the worker card and never enter the activity stream. */
function eventTarget(target: ReturnType<typeof executionTarget>) {
  const { title: _title, ...metadata } = target
  return metadata
}

const rank: Record<MonitorWorkerState, number> = { running: 0, starting: 1, stopping: 2, unknown: 3, idle: 4 }
const newest = (a: MonitorEvent, b: MonitorEvent) => b.at.localeCompare(a.at)

export function executionMonitor({ store, owner, activity, runningTicketIds }: ExecutionMonitorHost): ExecutionMonitorView {
  const settings = store.settings()
  const active = new Set(runningTicketIds())
  const tickets = store.tickets.open()
  const targets = new Map(tickets.map(ticket => [ticket.id, executionTarget(ticket)]))
  const workers: MonitorWorker[] = []
  const events: MonitorEvent[] = []
  const capturedAt = new Date().toISOString()
  const cutoff = Date.parse(capturedAt) - 30 * 60_000
  let queued = 0, idle = 0, review = 0
  for (const signal of activity.recent()) {
    const target = signal.ticketId ? targets.get(signal.ticketId) : undefined
    events.push({ ...(target ? eventTarget(target) : {}), ...signal })
  }
  for (const ticket of tickets) {
    const stage = ticketStage(ticket)
    if (stage.stage === 'working' && stage.action === 'queued') queued++
    if (stage.stage === 'idle') idle++
    if (ticket.review?.state === 'pending' || (stage.stage === 'person' && stage.action === 'review')) review++
    const assignment = latestAssignment(ticket)
    if (!assignment) continue
    const target = targets.get(ticket.id)!
    const mark = (at: string | undefined, kind: MonitorEventKind) => {
      if (at) events.push({ ...eventTarget(target), id: `${assignment.id}:${kind}:${at}`, at, kind })
    }
    mark(assignment.startedAt, 'dispatch')
    const report = assignment.report
    if (report) {
      if (report.state === 'ready') mark(report.at, 'result')
      if (report.state === 'progress') mark(report.at, 'assistant')
      if (report.state === 'waiting') mark(report.at, 'waiting')
      if (report.state === 'blocked' || report.state === 'failed') mark(report.at, 'warning')
    }
    if (ticket.review) mark(ticket.review.at, 'review')
    if (assignment.state === 'ended') continue
    const busy = active.has(ticket.id)
    if (!busy && (assignment.state === 'pending' || stage.stage === 'person' || report?.state === 'ready')) continue
    // Working includes reviews, and an open Assignment alone is not proof of a running turn.
    let state: MonitorWorkerState = busy ? 'running' : stage.stage === 'idle' ? 'idle' : 'unknown'
    const run = store.execution.getRunByAssignment(assignment.id)
    const hosted = target.placement !== 'embedded' || (!ticket.executionRoute && !!run)
    if (hosted) {
      const writer = currentWriter(store, ticket, owner)
      const attempt = writer?.attempt
      if (!attempt) {
        state = busy && !run?.currentAttemptId ? 'starting' : 'unknown'
      } else {
        const { observation, attemptId } = attempt
        target.placement = run!.target.placement
        target.providerId = run!.target.providerId
        target.nodeId = run!.target.nodeId
        if (writer.offline || observation.state === 'terminal') state = 'unknown'
        else if (observation.state !== 'running' || busy) state = observation.state
        // Remote watcher records are already reduced to event type, category, status and digest. The local ledger can expose
        // a longer tail, so read it by its own cursor instead of the remote observation cursor.
        const records = target.placement === 'remote' ? hostedObservations(store, attempt.attemptId) : localActivity(store, attempt)
        for (const record of records) {
          const event = hostedEvent(attemptId, record)
          if (event) events.push({ ...eventTarget(target), ...event })
        }
      }
    }
    workers.push({ ...target, state })
  }
  const recent = events.filter(event => Date.parse(event.at) >= cutoff && event.at <= capturedAt).reverse().sort(newest)
  const last = new Map<string, MonitorEvent>()
  for (const event of recent) if (event.ticketId && !last.has(event.ticketId)) last.set(event.ticketId, event)
  for (const worker of workers) {
    const event = last.get(worker.ticketId)
    if (event) worker.last = event
  }
  workers.sort((a, b) => rank[a.state] - rank[b.state] || (b.last?.at ?? '').localeCompare(a.last?.at ?? ''))
  return { capturedAt, paused: settings.paused,
    capacity: { active: active.size, max: settings.executor.maxWorkers, queued, idle, review, open: tickets.length,
      evaluating: store.threads.active().filter(thread => thread.evaluating).length }, workers, events: recent.slice(0, 48) }
}

/** Read the local ledger tail by the ledger cursor, which can be ahead of the watcher's observation. */
function localActivity(store: Store, ref: import('../../execution/contracts/hosted.ts').AttemptRef): HostedObservation[] {
  const ledger = store.execution
  const after = Math.max(0, ledger.latestEventSeq(ref.attemptId) - 12)
  return ledger.readEvents(ref, after, 12).events.map(({ seq, occurredAt: at, payload }) => ({ seq, at, type: payload.kind,
    ...(payload.kind === 'progress' && payload.tool ? { tool: payload.tool.category, status: payload.tool.status } : {}),
    ...(payload.kind === 'turn.ended' ? { status: payload.status } : {}) }))
}
