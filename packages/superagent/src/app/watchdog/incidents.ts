/** A patrol records observations and queues alerts in the same transaction. No domain commands run here. */
import { randomUUID } from 'node:crypto'
import { key } from '@superagent-studio/core'
import { KV } from '../../kv.ts'
import type { Store } from '../store.ts'

export type FindingKind = 'stalled_worker' | 'coverage_stalled' | 'review_overdue' | 'attention_overdue' | 'delivery_failing'
  | 'input_waiting' | 'input_unread' | 'input_unresolved' | 'launch_waiting' | 'worker_failed'
  | 'assessment_waiting' | 'reply_waiting' | 'artifact_waiting' | 'cancellation_waiting' | 'writer_unconfirmed'
  | 'master_stopped' | 'master_stalled'

export interface WatchdogFinding {
  key: string
  ticketId?: string
  threadKey?: string
  attentionId?: string
  assignmentId?: string
  nodeId?: string
  attemptId?: string
  evidenceId?: string
  kind: FindingKind
  detail: string
}

export interface Incident extends WatchdogFinding {
  id: string
  firstSeenAt: string
  lastSeenAt: string
  level: number
  nextCheckAt: string
  /** A closed condition can be withdrawn, stopped or superseded as well as successfully delivered. */
  closedAt?: string
  resolution?: string
}

export interface WatchdogState {
  lastPatrolAt: string
  active: Incident[]
  recent: Incident[]
}

const levels = [0, 30 * 60_000, 2 * 3_600_000]

function resolution(store: Store, incident: Incident): string {
  if (incident.kind === 'master_stopped' || incident.kind === 'master_stalled') return 'main session recovered'
  if (incident.kind === 'assessment_waiting') return 'assessment no longer awaiting delivery'
  if ((incident.kind === 'cancellation_waiting' || incident.kind === 'writer_unconfirmed') && incident.attemptId) {
    const observed = store.execution.getAttempt(incident.attemptId)?.observation
    if (observed?.ownedWork === 'confirmed-stopped' && (observed.state === 'terminal' || observed.state === 'idle')) return 'original worker confirmed stopped'
    return incident.kind === 'writer_unconfirmed' ? 'worker observation changed or cancellation check queued' : 'cancellation check no longer queued'
  }
  if ((incident.kind === 'artifact_waiting' || incident.kind === 'reply_waiting') && incident.evidenceId) {
    const receipt = store.receipts.get(incident.evidenceId)
    return receipt?.dropped?.reason ?? receipt?.status ?? 'withdrawn'
  }
  const ticket = incident.ticketId && store.tickets.get(incident.ticketId)
  if (!ticket) return 'record unavailable'
  if (ticket.ended) return `ticket ${ticket.ended.outcome}`
  if (incident.assignmentId && incident.assignmentId !== ticket.assignments.at(-1)?.id) return 'assignment replaced'
  if (incident.kind === 'input_waiting' && !ticket.undelivered.length) return 'input queue drained'
  return 'condition no longer observed'
}

function alert(incident: Incident) {
  const { id, level, ticketId, threadKey, attentionId, kind, detail, nodeId, attemptId, evidenceId } = incident
  return { incident_id: id, level, kind, detail, node_id: nodeId, attempt_id: attemptId, evidence_id: evidenceId,
    ticket_id: ticketId, attention_id: attentionId, read: ticketId ? `ticket/${ticketId}` : threadKey ? `thread/${threadKey}` : undefined }
}

/** A new occurrence gets its own ID. A change to a different incident never re-pages this one. */
export function recordPatrol(store: Store, findings: WatchdogFinding[], now: number, interval: number,
  relay: (id: string, text: string) => void): WatchdogState {
  const at = new Date(now).toISOString()
  const previous = store.get(KV.watchdog.incidents)
  const prior = new Map(previous?.active.map(item => [item.key, item]))
  const due: Incident[] = []
  const active = findings.map(finding => {
    const old = prior.get(finding.key)
    prior.delete(finding.key)
    const firstSeenAt = old?.firstSeenAt ?? at
    const elapsed = now - Date.parse(firstSeenAt)
    const level = Math.max(old?.level ?? 0, levels.findLastIndex(delay => elapsed >= delay))
    const nextLevel = levels[level + 1]
    const next = Math.min(now + interval, nextLevel === undefined ? now + interval : Date.parse(firstSeenAt) + nextLevel)
    const incident: Incident = { ...finding, id: old?.id ?? randomUUID(), firstSeenAt, lastSeenAt: at, level,
      nextCheckAt: new Date(next).toISOString() }
    if (!old || level > old.level) due.push(incident)
    return incident
  })
  const closed = [...prior.values()].map(item => ({ ...item, closedAt: at, resolution: resolution(store, item) }))
  const state = { lastPatrolAt: at, active, recent: [...closed, ...previous?.recent ?? []].slice(0, 100) }
  store.set(KV.watchdog.incidents, state)
  // Do not relay master-session failures back to the stopped/stalled master Session itself.
  const relayable = due.filter(item => item.kind !== 'master_stopped' && item.kind !== 'master_stalled')
  // Keep the main Session's context bounded even if many tickets are waiting on one node.
  relayable.sort((a, b) => (a.nodeId ?? '').localeCompare(b.nodeId ?? '') || a.id.localeCompare(b.id))
  for (let i = 0; i < relayable.length; i += 20) {
    const batch = relayable.slice(i, i + 20)
    relay(key('watchdog', ...batch.map(item => `${item.id}:${item.level}`)), JSON.stringify({
      kind: 'watchdog_patrol', at, findings: batch.map(alert),
      note: 'Inspect the current evidence with orchestrator_read. A pending receipt or unavailable node does not prove failure. This notice grants no permission to retry, approve, change targets or send messages.',
    }))
  }
  return state
}
