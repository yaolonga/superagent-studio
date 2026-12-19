/** Read the controller's durable backlog, including work before admission and after a Ticket ends. */
import { latestAssignment, type Ticket } from '@superagent-studio/core'
import { KV } from '../../kv.ts'
import type { Store } from '../store.ts'
import type { WatchdogFinding } from './incidents.ts'

/** A replacement attempt cannot inherit the previous writer's connectivity problem. */
export function currentDeliveryWait(store: Store, ticket: Ticket) {
  const assignment = latestAssignment(ticket)
  if (ticket.ended || !ticket.undelivered.length || assignment?.state !== 'running') return
  const wait = store.get(KV.hosted.deliveryWait(assignment.id))
  if (!wait || wait.ticketId !== ticket.id || wait.assignmentId !== assignment.id) return
  const run = store.execution.getRunByAssignment(assignment.id)
  if (run?.currentAttemptId !== wait.attemptId || run.target.nodeId !== wait.nodeId || run.scope.ticketId !== ticket.id) return
  return wait
}

export function backlog(store: Store, now: number, overdueMs: number): WatchdogFinding[] {
  const findings: WatchdogFinding[] = []
  for (const thread of store.threads.active()) {
    const evaluation = thread.evaluating
    if (!evaluation || evaluation.pausedAt || evaluation.delivered || !(now - Date.parse(evaluation.startedAt) >= overdueMs)) continue
    findings.push({ key: `assessment_waiting:${evaluation.id}`, threadKey: thread.key, kind: 'assessment_waiting',
      evidenceId: evaluation.id, detail: 'Candidate has not reached assessment. Inspect the assessment queue.' })
  }
  // Pending receipt and effect are created together. Do not scan retained historical messages or expose their text.
  const cutoff = new Date(now - overdueMs).toISOString()
  const rows = store.db.prepare(`SELECT id, outbox.value ->> '$.ticketId' AS ticket, outbox.value ->> '$.artifact.id' AS artifact
    FROM outbox LEFT JOIN effect ON effect.kind = 'reply' AND effect.key = outbox.id
    WHERE outbox.pending IS NOT NULL AND (effect.since <= ? OR effect.since IS NULL)`).all(cutoff)
  for (const row of rows) {
    const kind = row.artifact ? 'artifact_waiting' : 'reply_waiting'
    findings.push({ key: `${kind}:${row.id}`, ...(row.ticket ? { ticketId: String(row.ticket) } : {}), evidenceId: String(row.id), kind,
      detail: `${row.artifact ? 'Attachment' : 'Message'} still awaits a channel receipt. Check delivery before resending.` })
  }
  for (const row of store.db.prepare(`SELECT DISTINCT key, value ->> '$.ticketId' AS ticket, value ->> '$.assignmentId' AS assignment
    FROM effect WHERE (kind = 'hosted-cancel' AND since <= ?) OR kind = 'hosted-stop-check'`).all(cutoff)) {
    findings.push({ key: `cancellation_waiting:${row.key}`, ticketId: String(row.ticket), assignmentId: String(row.assignment),
      attemptId: String(row.key), kind: 'cancellation_waiting', detail: 'Cancellation is unconfirmed. Verify the original writer before assigning more work.' })
  }
  // A lost writer can outlive its ticket and has no cancel effect when the original host lost its ledger.
  for (const row of store.db.prepare(`SELECT attempt_id, ticket_id, assignment_id, node_id FROM execution_attempt AS a
    WHERE observation_json ->> '$.ownedWork' = 'unknown'
      AND NOT EXISTS (SELECT 1 FROM effect WHERE key = a.attempt_id AND kind IN ('hosted-cancel', 'hosted-stop-check'))`).all()) {
    findings.push({ key: `writer_unconfirmed:${row.attempt_id}`, ticketId: String(row.ticket_id), assignmentId: String(row.assignment_id),
      attemptId: String(row.attempt_id), ...(row.node_id ? { nodeId: String(row.node_id) } : {}), kind: 'writer_unconfirmed',
      detail: 'The original worker may still be writing. Verify its state before reusing or cleaning the workspace.' })
  }
  return findings
}
