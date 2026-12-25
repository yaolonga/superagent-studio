/** Paged worktree inventory. Only materialize ticket aggregates on the requested page. */
import type { DatabaseSync } from 'node:sqlite'
import type { Ticket } from '@superagent-studio/core'
import type { AttemptObservation, ExecutionTarget } from '@superagent-studio/contracts/hosted'

export interface WorkspaceQuery {
  offset?: number
  limit?: number
  driver?: string
  ticketId?: string
  attemptId?: string
  expanded?: string
}

// One driver per workspace, determined by the latest Run, not by an older selected session.
const inventory = `FROM ticket t LEFT JOIN execution_run r ON r.rowid = (
  SELECT rowid FROM execution_run WHERE ticket_id = t.id ORDER BY created_at DESC, rowid DESC LIMIT 1
) WHERE t.value ->> '$.execution.directory' <> ''`
const driver = `COALESCE('hosted-agent:' || (r.target_json ->> '$.placement') || ':' || (r.target_json ->> '$.providerId'), 'embedded-dsh:local:dsh')`
const order = `ORDER BY t.open DESC, t.value ->> '$.updatedAt' DESC, t.id DESC`

export function workspacePage(db: DatabaseSync, query: WorkspaceQuery) {
  const { ticketId, limit = 20 } = query
  const counts = db.prepare(`SELECT ${driver} AS driver, COUNT(*) AS n ${inventory} GROUP BY driver ORDER BY driver`).all()
    .map(row => ({ key: String(row.driver), count: Number(row.n) }))
  const total = counts.reduce((n, item) => query.driver && item.key !== query.driver ? n : n + item.count, 0)
  const from = query.driver ? `${inventory} AND ${driver} = ?` : inventory
  const params = query.driver ? [query.driver] : []
  const page = db.prepare(`SELECT t.id, t.value, r.target_json, r.current_attempt_id,
    (SELECT COUNT(*) FROM execution_attempt WHERE ticket_id = t.id) AS session_count
    ${from} ${order} LIMIT ? OFFSET ?`)
  let offset = Math.min(query.offset ?? 0, Math.max(0, Math.floor((total - 1) / limit) * limit))
  let rows = page.all(...params, limit, offset)
  if (ticketId && !rows.some(row => row.id === ticketId)) {
    // Bookmarks can point far beyond the first page. Never substitute a different category.
    const anchor = db.prepare(`SELECT t.open, t.value ->> '$.updatedAt' AS stamp ${from} AND t.id = ?`).get(...params, ticketId)
    if (anchor) {
      const rank = db.prepare(`SELECT COUNT(*) AS n ${from}
        AND (t.open IS NOT NULL, t.value ->> '$.updatedAt', t.id) > (?, ?, ?)`)
        .get(...params, Number(anchor.open ?? 0), String(anchor.stamp), ticketId)!
      offset = Math.floor(Number(rank.n) / limit) * limit
      rows = page.all(...params, limit, offset)
    }
  }
  const items = rows.map(row => ({
    ticket: JSON.parse(String(row.value)) as Ticket,
    target: row.target_json ? JSON.parse(String(row.target_json)) as ExecutionTarget : undefined,
    currentAttemptId: row.current_attempt_id ? String(row.current_attempt_id) : undefined,
    sessionCount: Number(row.session_count),
  }))
  const ids = items.filter(item => item.target).map(item => item.ticket.id)
  return { items, counts, attempts: workspaceAttempts(db, ids, query), total, offset, limit }
}

interface WorkspaceAttempt {
  id: string
  assignmentId: string
  attemptNumber: number
  createdAt: string
  observation: AttemptObservation
  target?: ExecutionTarget
  directory?: string
}

/** Latest per visible ticket, plus one expanded history and the exact bookmarked attempt.
 * Resolve locations from the historical target. Never load entire StartSpecs (prompts, attachments). */
function workspaceAttempts(db: DatabaseSync, ids: string[], query: WorkspaceQuery) {
  const result = new Map<string, WorkspaceAttempt[]>()
  if (!ids.length) return result
  const expanded = query.expanded && ids.includes(query.expanded) ? query.expanded : null
  const selected = query.ticketId && ids.includes(query.ticketId) ? query.ticketId : null
  const rows = db.prepare(`SELECT a.ticket_id, a.assignment_id, a.attempt_id, a.attempt_number, a.created_at, a.observation_json,
      COALESCE(a.start_spec_json -> '$.target', r.target_json) AS target, a.start_spec_json ->> '$.workspace.directory' AS directory
    FROM execution_attempt a LEFT JOIN execution_run r ON r.run_id = a.run_id AND r.ticket_id = a.ticket_id
    WHERE a.rowid IN (
      SELECT (SELECT rowid FROM execution_attempt WHERE ticket_id = p.value ORDER BY fence DESC, rowid DESC LIMIT 1) FROM json_each(?) p
      UNION ALL SELECT rowid FROM execution_attempt WHERE ticket_id = ?
      UNION ALL SELECT rowid FROM execution_attempt WHERE ticket_id = ? AND attempt_id = ?
    ) ORDER BY a.ticket_id, a.fence DESC, a.rowid DESC`)
    .iterate(JSON.stringify(ids), expanded, selected, query.attemptId ?? null)
  for (const row of rows) {
    const id = String(row.ticket_id)
    const attempts = result.get(id) ?? []
    attempts.push({ id: String(row.attempt_id), assignmentId: String(row.assignment_id),
      attemptNumber: Number(row.attempt_number), createdAt: String(row.created_at),
      observation: JSON.parse(String(row.observation_json)) as AttemptObservation,
      target: row.target ? JSON.parse(String(row.target)) as ExecutionTarget : undefined,
      directory: row.directory == null ? undefined : String(row.directory),
    })
    result.set(id, attempts)
  }
  return result
}
