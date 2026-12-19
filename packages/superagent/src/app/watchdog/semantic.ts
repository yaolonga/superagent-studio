import { latestAssignment, ticketStage, type Ticket } from '@superagent-studio/core'
import { KV } from '../../kv.ts'
import type { Store } from '../store.ts'
import { diagnose, diagnosticPayload, uncertain, type Diagnosis, type Stream } from './diagnosis.ts'
import { collectEvidence, currentWriter, type Owner, type Sample } from './evidence.ts'
import type { WatchdogState } from './incidents.ts'

const MINUTE = 60_000
const DAY = 1440 * MINUTE
const COOLDOWN = 30 * MINUTE

interface Host extends Owner {
  store: Store
  paused(): boolean
  authorized(ticket: Ticket): boolean
  stream: Stream
  now?: () => number
  report(): void
}
export interface Inspection extends Diagnosis {
  at: string
  nextCheckAt: string
  model?: string
  durationMs: number
}
export interface DiagnosticRecord {
  sample: Sample
  settingsVersion?: number
  next: number
  result?: Inspection
  recent: Inspection[]
}

/** Keep observations for audit, but do not present advice from an older request or another writer as current. */
export function currentDiagnosis(store: Store, ticket: Ticket, owner: Owner) {
  if (ticket.ended) return
  const record = store.get(KV.watchdog.diagnostic(ticket.id))
  if (!record?.result || record.settingsVersion !== store.get(KV.settings.revision)
    || record.sample.revision !== currentWriter(store, ticket, owner)?.revision) return
  return record.result
}

/** Single flight, at most one sampled Ticket per patrol. Its failure never changes a Ticket or wakes the main Session. */
export class SemanticWatchdog {
  private readonly now: () => number
  private readonly lifetime = new AbortController()
  private running?: Promise<void>
  constructor(private readonly host: Host) { this.now = host.now ?? Date.now }

  patrol(tickets: Ticket[], state: WatchdogState): Promise<void> {
    if (this.running) return this.running
    this.running = this.inspect(tickets, state).catch(() => this.host.report()).finally(() => { this.running = undefined })
    return this.running
  }

  async stop(): Promise<void> {
    this.lifetime.abort()
    await this.running
  }

  private async inspect(tickets: Ticket[], state: WatchdogState) {
    const { store } = this.host
    if (this.lifetime.signal.aborted || this.host.paused()) return
    const { semanticWatchdog: policy, watchdogMinutes } = store.settings().executor
    if (!policy?.enabled || !policy.model || !watchdogMinutes) return
    const now = this.now(), settingsVersion = store.get(KV.settings.revision)
    const alarms = new Set(state.active.map(item => item.ticketId))
    const due = tickets.flatMap(ticket => {
      const assignment = latestAssignment(ticket)
      if (ticket.ended || assignment?.state !== 'running') return []
      const since = Date.parse(assignment.startedAt ?? assignment.createdAt)
      const alarm = alarms.has(ticket.id)
      if (!alarm && (!(now - since >= COOLDOWN) || ticketStage(ticket).stage !== 'working' || ticket.review?.state === 'pending')) return []
      const record = store.get(KV.watchdog.diagnostic(ticket.id))
      if (record && record.next > now) return []
      // Ageing lets a long-running worker with frequent progress reports eventually overtake other alarms.
      return [{ id: ticket.id, priority: (record?.next ?? since + COOLDOWN) - (alarm ? 2 * COOLDOWN : 0) }]
    }).sort((a, b) => a.priority - b.priority)
    for (const candidate of due) {
      const ticket = store.tickets.get(candidate.id)
      if (!ticket || !this.host.authorized(ticket)) continue
      const name = KV.watchdog.diagnostic(ticket.id), old = store.get(name)
      const incident = state.active.filter(item => item.ticketId === ticket.id)
      const snapshot = collectEvidence(store, ticket, this.host, incident, old?.settingsVersion === settingsVersion ? old?.sample : undefined)
      if (!snapshot) continue
      const { sample, facts, offline, incomplete } = snapshot
      const at = new Date(now).toISOString()
      const payload = offline || incomplete ? undefined : diagnosticPayload(facts, at)
      const record: DiagnosticRecord = { sample, settingsVersion, next: now + COOLDOWN, recent: [] }
      if (old?.sample.owner === sample.owner) record.recent = [...old.result ? [old.result] : [], ...old.recent].slice(0, 7)
      // Account for an in-flight call even if the host crashes before the provider responds.
      const reserved = store.atomic(() => {
        if ((store.get(name)?.next ?? 0) > now) return false
        if (payload) {
          const starts = (store.get(KV.watchdog.starts) ?? []).filter(at => at > now - DAY)
          if (starts.length >= policy.dailyLimit) return false
          store.set(KV.watchdog.starts, [...starts, now])
        }
        store.set(name, record)
        return true
      })
      if (!reserved) continue
      const answer = !payload ? uncertain(offline ? 'offline' : 'incomplete') : await this.bounded(signal =>
        diagnose(this.host.stream, policy.model!, facts, payload, signal))
      if (this.lifetime.signal.aborted || this.host.paused() || store.get(KV.settings.revision) !== settingsVersion) return
      const current = store.tickets.get(ticket.id)
      if (!current || !this.host.authorized(current) || currentWriter(store, current, this.host)?.revision !== sample.revision) return
      const done = this.now()
      record.result = { ...answer, at, nextCheckAt: new Date(record.next).toISOString(), durationMs: Math.max(0, done - now),
        ...(payload ? { model: `${policy.model.provider}/${policy.model.model}` } : {}) }
      store.set(name, record)
      return
    }
  }

  private async bounded(request: (signal: AbortSignal) => Promise<Diagnosis>): Promise<Diagnosis> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal])
    try {
      const aborted = new Promise<Diagnosis>(resolve => signal.addEventListener('abort', () => resolve(uncertain('timeout')), { once: true }))
      return await Promise.race([request(signal), aborted])
    } finally { clearTimeout(timer); controller.abort() }
  }
}
