/** Controller-side evidence for a remote Attempt. No provider prose or tool arguments enter the Watchdog context. */
import { randomUUID } from 'node:crypto'
import type { Store } from '../../../app/store.ts'
import { key } from '@superagent-studio/core'
import { KV } from '../../../kv.ts'
import { sameAttemptRef, type AttemptObservation, type AttemptRef, type ExecutionEvent } from '@superagent-studio/contracts/hosted'

type Records = Pick<Store, 'get' | 'set' | 'atomic'>
export interface HostedObservation {
  /** The AgentHost assigns monotonic sequence numbers within this Attempt. Native event IDs are untrusted text. */
  seq: number
  at: string
  type: ExecutionEvent['payload']['kind']
  tool?: string
  status?: string
  exitCode?: number
  digest?: string
}

export function hostedObservations(store: Pick<Store, 'get'>, attemptId: string): HostedObservation[] {
  return store.get(KV.hosted.observations(attemptId)) ?? []
}

/** Project a validated event page in memory. Its cursor becomes durable only with the corresponding outcome. */
export function projectRemoteEvents(previous: AttemptObservation, events: readonly ExecutionEvent[]): AttemptObservation {
  let observation = previous
  for (const { seq, occurredAt, payload } of events) {
    if (seq <= observation.lastEventSeq) continue
    switch (payload.kind) {
      case 'attempt.started':
        observation = { ...observation, state: 'running', conversation: payload.conversation, lastEventSeq: seq }
        break
      case 'attempt.status': case 'attempt.terminal': {
        // The AgentHost binds the directory once. A later adapter status can arrive in the same page before it is saved.
        const { workspaceDirectory, workspaceHeadBranch, workspaceBaseBranch } = observation
        observation = { ...payload.observation, lastEventSeq: seq, ...(workspaceDirectory ? { workspaceDirectory } : {}),
          ...(workspaceHeadBranch ? { workspaceHeadBranch } : {}), ...(workspaceBaseBranch ? { workspaceBaseBranch } : {}) }
        break
      }
      case 'turn.started': {
        const { exit: _exit, ...active } = observation
        observation = { ...active, state: 'running', ownedWork: 'active', lastEventSeq: seq }
        break
      }
      case 'turn.ended':
        observation = { ...observation, state: 'idle', lastEventSeq: seq, ...(payload.status === 'failed'
          ? { exit: { kind: 'failure', at: occurredAt, error: payload.error } as const } : {}) }
        break
    }
  }
  const throughSeq = events.at(-1)?.seq
  return throughSeq !== undefined && throughSeq > observation.lastEventSeq ? { ...observation, lastEventSeq: throughSeq } : observation
}

function summarize(ref: AttemptRef, event: ExecutionEvent): HostedObservation | undefined {
  if (event.version !== 1 || !sameAttemptRef(ref, event.ref) || !Number.isSafeInteger(event.seq) || event.seq <= 0) return
  const at = typeof event.occurredAt === 'string' ? Date.parse(event.occurredAt) : NaN
  if (!Number.isFinite(at)) return
  const { payload } = event
  const item: HostedObservation = { seq: event.seq, at: new Date(at).toISOString(), type: payload.kind }
  switch (payload.kind) {
    case 'attempt.started': case 'turn.started': case 'input.evidence': case 'user.input': case 'result.candidate':
    case 'artifact': case 'usage': case 'control.pending': case 'control.settled': case 'warning': return item
    case 'turn.ended':
      if (['completed', 'failed', 'interrupted'].includes(payload.status)) item.status = payload.status
      return item
    case 'attempt.terminal': case 'attempt.status': {
      const state = payload.observation?.state
      if (['starting', 'running', 'idle', 'stopping', 'terminal', 'unknown'].includes(state)) item.status = state
      return item
    }
    case 'progress': {
      const tool = payload.tool
      if (!tool || !['command', 'mcp', 'file', 'search', 'tool'].includes(tool.category)) return item
      item.tool = tool.category
      if (['running', 'done', 'error'].includes(tool.status)) item.status = tool.status
      if (Number.isSafeInteger(tool.exitCode)) item.exitCode = tool.exitCode
      if (typeof tool.summary === 'string' && tool.summary) item.digest = key(ref.attemptId, tool.category, tool.summary)
      return item
    }
    default: return undefined
  }
}

/** Call only after validating the page and rechecking current ownership. Replayed pages never move the window back. */
export function recordHostedObservations(store: Records, ref: AttemptRef, events: readonly ExecutionEvent[]): void {
  if (!events.length) return
  const history = hostedObservations(store, ref.attemptId)
  const cursor = history.at(-1)?.seq ?? 0
  for (const event of events) {
    if (event.seq <= (history.at(-1)?.seq ?? 0)) continue
    const summary = summarize(ref, event)
    if (summary) history.push(summary)
  }
  if ((history.at(-1)?.seq ?? 0) > cursor) store.set(KV.hosted.observations(ref.attemptId), history.slice(-8))
}

export const REMOTE_READ_RETRIES_BEFORE_NOTICE = 3
const ESCALATIONS_MS = [0, 60_000, 5 * 60_000, 15 * 60_000]
export interface RemoteOutage {
  id: string
  since: string
  /** Persist only the failures needed to reach the notification threshold. */
  failures: number
  /** Highest successfully queued level, -1 before the first successful enqueue. */
  level: number
  queuedAt?: string
  recoveredAt?: string
  recoveryQueuedAt?: string
  recoveryAttempts?: number
  recoveryFailedAt?: string
}

const awaitingRecovery = (record: RemoteOutage): boolean => !!record.recoveredAt
  && record.failures >= REMOTE_READ_RETRIES_BEFORE_NOTICE && !record.recoveryQueuedAt && !record.recoveryFailedAt

export interface PendingRecovery {
  attemptId: string
  ticketId: string
  assignmentId: string
  outageId: string
  due: number
}
const RECOVERY_DELAYS = [2000, 10_000, 60_000]

/** One timer for the controller's pending notifications. It has no worker, execution or gateway capabilities. */
export class RecoveryNotices {
  private timer?: ReturnType<typeof setTimeout>
  constructor(private readonly store: Records, private readonly relay: (id: string, text: string) => void,
    private readonly diagnostic: (error: unknown) => void, private readonly closing: () => boolean) {}

  /** Persist the observation and the intent to notify in one commit, before the last watcher can finish. */
  record(ref: AttemptRef, records: RemoteOutage[]): void {
    const recovered = records.at(-1)!
    this.store.atomic(() => {
      this.store.set(KV.hosted.outages(ref.attemptId), records)
      if (!awaitingRecovery(recovered)) return
      const { ticketId, assignmentId } = ref.scope
      this.store.set(KV.hosted.pendingRecoveries, [...this.pending(), {
        ticketId, assignmentId, attemptId: ref.attemptId, outageId: recovered.id, due: Date.now(),
      }])
    })
    if (awaitingRecovery(recovered)) this.flush()
  }

  dispose(): void { clearTimeout(this.timer); this.timer = undefined }
  private pending(): PendingRecovery[] { return this.store.get(KV.hosted.pendingRecoveries) ?? [] }

  /** Resume even when there are no open tickets. Failed enqueues consume only their persisted retry budget. */
  flush(): void {
    this.dispose()
    if (this.closing()) return
    let delay: number | undefined
    try {
      const pending = this.pending(), now = Date.now()
      const waiting = pending.filter(item => item.due > now)
      if (waiting.length !== pending.length) this.store.atomic(() => {
        for (const item of pending) {
          if (item.due > now) continue
          const retry = this.send(item, now)
          if (retry) waiting.push(retry)
        }
        this.store.set(KV.hosted.pendingRecoveries, waiting)
      })
      if (waiting.length) delay = Math.max(0, waiting.reduce((next, item) => Math.min(next, item.due), Infinity) - Date.now())
    } catch (error) {
      this.diagnostic(error)
      // No transaction committed. Keep the durable due date and retry database access at a low rate.
      delay = 60_000
    }
    if (delay === undefined || this.closing()) return
    this.timer = setTimeout(() => this.flush(), delay)
    this.timer.unref?.()
  }

  private send(item: PendingRecovery, now: number): PendingRecovery | undefined {
    const { attemptId, ticketId, assignmentId, outageId } = item
    const records = this.store.get(KV.hosted.outages(attemptId)) ?? []
    const outage = records.find(record => record.id === outageId)
    if (!outage || !awaitingRecovery(outage)) return
    const at = new Date(now).toISOString()
    const attempt = outage.recoveryAttempts ?? 0
    outage.recoveryAttempts = attempt + 1
    let retry: PendingRecovery | undefined
    try {
      // Roll back a partially enqueued relay before committing its retry marker.
      this.store.atomic(() => this.relay(`hosted-remote:${attemptId}:${outageId}:reconnected`, JSON.stringify({
        kind: 'hosted_execution_reconnected', outage_id: outageId, ticket_id: ticketId, assignment_id: assignmentId,
        attempt_id: attemptId, since: outage.since, recovered_at: outage.recoveredAt,
        detail: '远端执行节点已在记录时间恢复连接。此通知仅供核对历史状态，不代表任务仍在执行。',
      })))
      outage.recoveryQueuedAt = at
    } catch (error) {
      this.diagnostic(error)
      const delay = RECOVERY_DELAYS[attempt]
      if (delay === undefined) outage.recoveryFailedAt = at
      else retry = { ...item, due: now + delay }
    }
    this.store.set(KV.hosted.outages(attemptId), records)
    return retry
  }
}

/** Each period of lost contact has a distinct durable ID. Never infer the AgentHost stopped from a read error. */
export class RemoteContact {
  private records: RemoteOutage[]

  constructor(private readonly store: Records, private readonly ref: AttemptRef,
    private readonly relay: (id: string, text: string) => void, private readonly diagnostic: (error: unknown) => void,
    private readonly recoveries: RecoveryNotices) {
    this.records = store.get(KV.hosted.outages(ref.attemptId)) ?? []
  }

  get failures(): number {
    const last = this.records.at(-1)
    return last && !last.recoveredAt ? last.failures : 0
  }

  unavailable(): void {
    const now = Date.now(), at = new Date(now).toISOString()
    // A retry may have updated a previous outage while the current Attempt was still active.
    this.records = this.store.get(KV.hosted.outages(this.ref.attemptId)) ?? []
    if (!this.failures) {
      // Bound closed history without evicting a failed recovery notification.
      const older = this.records.slice(0, -7).filter(awaitingRecovery)
      this.save([...older, ...this.records.slice(-7), { id: randomUUID(), since: at, failures: 1, level: -1 }])
    } else if (this.failures < REMOTE_READ_RETRIES_BEFORE_NOTICE) {
      this.update(this.records.at(-1)!, { failures: this.failures + 1 })
    }
    const outage = this.records.at(-1)!
    if (outage.failures < REMOTE_READ_RETRIES_BEFORE_NOTICE) return
    const elapsed = Math.max(0, now - Date.parse(outage.since))
    // After a long restart send the current severity once, not every obsolete reminder.
    const level = ESCALATIONS_MS.findLastIndex(threshold => elapsed >= threshold)
    if (level <= outage.level) return
    this.enqueue(outage, `unavailable:${level}`, { level, queuedAt: at }, {
      kind: 'hosted_execution_unavailable', level, unavailable_minutes: Math.floor(elapsed / 60_000),
      detail: `远端执行节点已连续不可达 ${Math.floor(elapsed / 60_000)} 分钟，执行结果仍未知。系统会继续重连并对账，不会盲目启动新的写入任务。`,
    })
  }

  connected(): void {
    if (!this.failures) return
    const records = this.store.get(KV.hosted.outages(this.ref.attemptId)) ?? []
    const outage = records.at(-1)
    if (!outage || outage.recoveredAt) return
    outage.recoveredAt = new Date().toISOString()
    this.recoveries.record(this.ref, records)
    this.records = records
  }

  private enqueue(outage: RemoteOutage, suffix: string, changes: Partial<RemoteOutage>, payload: Record<string, unknown>): void {
    const { attemptId, scope } = this.ref
    const records = this.records.map(item => item.id === outage.id ? { ...item, ...changes } : item)
    try {
      this.store.atomic(() => {
        this.relay(`hosted-remote:${attemptId}:${outage.id}:${suffix}`, JSON.stringify({ ...payload, outage_id: outage.id,
          ticket_id: scope.ticketId, assignment_id: scope.assignmentId, attempt_id: attemptId, since: outage.since }))
        this.store.set(KV.hosted.outages(attemptId), records)
      })
      this.records = records
    } catch (error) { this.diagnostic(error) }
  }

  private update(outage: RemoteOutage, changes: Partial<RemoteOutage>): void {
    this.save(this.records.map(item => item.id === outage.id ? { ...item, ...changes } : item))
  }
  private save(records: RemoteOutage[]): void {
    this.store.set(KV.hosted.outages(this.ref.attemptId), records)
    this.records = records
  }
}
