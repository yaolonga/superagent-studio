/** Read-only Store queries for views, tools, and Source polling. */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { Decision, Thread, Ticket, Trigger } from '@superagent-studio/core'
import type { Dropped, Receipt, TimelinePlace } from './store.ts'

export function storeReads(db: DatabaseSync) {
  const values = <T>(sql: string, ...parameters: SQLInputValue[]): T[] => db.prepare(sql).all(...parameters).map(row => JSON.parse(String(row.value)) as T)
  return {
  /** Match the previous stable sort: equal update times keep descending insertion order. */
  ticketPage(open: boolean, offset: number, limit: number, include?: (ticket: Ticket) => boolean) {
    const from = `FROM ticket WHERE open ${open ? '= 1' : 'IS NULL'}`
    const sql = `SELECT value ${from} ORDER BY value ->> '$.updatedAt' DESC, rowid DESC`
    let total = 0
    let items: Ticket[] = []
    if (!include) {
      total = Number(db.prepare(`SELECT COUNT(*) AS n ${from}`).get()!.n)
      items = values<Ticket>(`${sql} LIMIT ? OFFSET ?`, limit, offset)
    } else {
      // Derived stages depend on current review policy. Keep the predicate in Core and
      // stream only the open set, retaining at most one page of matching aggregates.
      for (const row of db.prepare(sql).iterate()) {
        const ticket = JSON.parse(String(row.value)) as Ticket
        if (include(ticket) && total++ >= offset && items.length < limit) items.push(ticket)
      }
    }
    return { items, total, next_offset: offset + limit < total ? offset + limit : null }
  },
  /** Newest first by arrival (`rowid`) order rather than trigger timestamp. */
  recentTriggers: (offset = 0, limit = 50): Trigger[] => db.prepare('SELECT value FROM trigger ORDER BY rowid DESC LIMIT ? OFFSET ?').all(limit, offset).map(row => JSON.parse(String(row.value)) as Trigger),
  /** Per-source trigger counts since `since`, plus the latest arrival timestamp across all time. */
  triggerStats: (since: string): Record<string, { received: number; filtered: number; lastAt: string }> => {
    const result: Record<string, { received: number; filtered: number; lastAt: string }> = {}
    // Seek the next distinct source, then its most recent timestamp, instead of joining every historic message.
    for (const row of db.prepare(`WITH RECURSIVE sources(source) AS (
      SELECT MIN(json_extract(value, '$.source')) FROM trigger UNION ALL
      SELECT (SELECT MIN(json_extract(value, '$.source')) FROM trigger WHERE json_extract(value, '$.source') > s.source)
      FROM sources s WHERE s.source IS NOT NULL
    ) SELECT s.source, (SELECT MAX(at) FROM trigger WHERE json_extract(value, '$.source') = s.source) AS last,
      COUNT(t.id) AS received, COUNT(json_extract(d.value, '$.filtered')) AS filtered
      FROM sources s LEFT JOIN trigger t ON json_extract(t.value, '$.source') = s.source AND t.at >= ?
      LEFT JOIN disposition d ON d.id = t.id WHERE s.source IS NOT NULL GROUP BY s.source`).all(since))
      result[String(row.source)] = { received: Number(row.received ?? 0), filtered: Number(row.filtered ?? 0), lastAt: String(row.last ?? '') }
    return result
  },
  /**
   * Counts triggers arriving at or after `since` that passed source filtering and reached a decision,
   * and how many accept/reopen decisions those same arrivals produced.
   */
  flow: (since: string): { judged: number; accepted: number } => {
    const row = db.prepare(`SELECT
      COUNT(DISTINCT t.id) FILTER (WHERE json_extract(s.value, '$.filtered') IS NULL) AS judged,
      COUNT(DISTINCT d.id) FILTER (WHERE json_extract(d.value, '$.kind') IN ('accept', 'reopen')) AS accepted
      FROM trigger t CROSS JOIN decision_trigger dt ON dt.trigger_id = t.id
      CROSS JOIN decision d ON d.id = dt.decision_id LEFT JOIN disposition s ON s.id = t.id
      WHERE t.at >= ?`).get(since)
    return { judged: Number(row?.judged ?? 0), accepted: Number(row?.accepted ?? 0) }
  },
  triggers: (options: { source?: string; filtered?: boolean }, offset = 0, limit = 50): { items: Trigger[]; more: boolean } => {
    const where = [...(options.source ? ["json_extract(t.value, '$.source') = ?"] : []), ...(options.filtered ? ["json_extract(d.value, '$.filtered') IS NOT NULL"] : [])]
    const rows = db.prepare(`SELECT t.value FROM trigger t LEFT JOIN disposition d ON d.id = t.id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.at DESC LIMIT ? OFFSET ?`).all(...(options.source ? [options.source] : []), limit + 1, offset)
    return { items: rows.slice(0, limit).map(row => JSON.parse(String(row.value)) as Trigger), more: rows.length > limit }
  },
  /** Latest `limit` triggers on a thread returned oldest-first, optionally bounded before (or through) `before`. */
  threadTriggers: (threadKeyValue: string, limit = 50, before?: TimelinePlace, through = false): Trigger[] => {
    const place = before ? `AND (x.at, x.id) ${through ? '<=' : '<'} (?, ?)` : ''
    return values<Trigger>(`SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id WHERE x.thread = ? ${place}
      ORDER BY x.at DESC, x.id DESC LIMIT ?`, threadKeyValue, ...before ? [before.at, before.id] : [], limit).reverse()
  },
  threadPage: (threadKeyValue: string, offset: number, limit: number): Trigger[] => values(`SELECT t.value FROM trigger_thread x
    JOIN trigger t ON t.id = x.id WHERE x.thread = ? ORDER BY x.at DESC, t.rowid DESC LIMIT ? OFFSET ?`, threadKeyValue, limit, offset),
  /** Nearest non-CI triggers on a thread immediately before and after `(at, id)`. */
  neighbours: (threadKeyValue: string, at: string, id: string): { before?: Trigger; after?: Trigger } => {
    const nearest = (side: '<' | '>') => values<Trigger>(`SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id
      WHERE x.thread = ? AND (x.at, x.id) ${side} (?, ?) AND json_extract(t.value, '$.meta.ci') IS NULL
      ORDER BY x.at ${side === '<' ? 'DESC' : 'ASC'}, x.id ${side === '<' ? 'DESC' : 'ASC'} LIMIT 1`, threadKeyValue, at, id)[0]
    const before = nearest('<'), after = nearest('>')
    return { ...before ? { before } : {}, ...after ? { after } : {} }
  },
  /** Oldest trigger on a thread, used to title the thread in listings. */
  firstTrigger: (threadKeyValue: string, humanOnly = false): Trigger | undefined => {
    const row = db.prepare(`SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id WHERE x.thread = ? ${humanOnly ? 'AND x.human = 1' : ''} ORDER BY x.at ASC, t.rowid ASC LIMIT 1`).get(threadKeyValue)
    return row ? JSON.parse(String(row.value)) as Trigger : undefined
  },
  search: (query: string, limit = 20): Trigger[] => {
    const pattern = `%${query.replace(/[\\%_]/g, match => `\\${match}`)}%`
    return db.prepare("SELECT value FROM trigger WHERE id = ? OR json_extract(value, '$.url') LIKE ? ESCAPE '\\' OR json_extract(value, '$.meta.messageId') = ? OR json_extract(value, '$.text') LIKE ? ESCAPE '\\' ORDER BY at DESC LIMIT ?").all(query, `${query.replace(/[\\%_]/g, match => `\\${match}`)}%`, query, pattern, limit).map(row => JSON.parse(String(row.value)) as Trigger)
  },
  recentDecisions: (offset = 0, limit = 50): Decision[] => db.prepare('SELECT value FROM decision ORDER BY rowid DESC LIMIT ? OFFSET ?').all(limit, offset).map(row => JSON.parse(String(row.value)) as Decision),
  /** Decisions matching `kinds` whose triggers arrived at or after `since`, aligned with `flow` window counts. */
  decisions: (options: { kinds: string[]; since: string }, offset: number, limit: number): { items: Decision[]; more: boolean } => {
    const where = [...(options.kinds.length ? [`json_extract(d.value, '$.kind') IN (${options.kinds.map(() => '?').join(',')})`] : []),
      ...(options.since ? ["d.id IN (SELECT x.decision_id FROM trigger t CROSS JOIN decision_trigger x ON x.trigger_id = t.id WHERE t.at >= ?)"] : [])]
    const rows = db.prepare(`SELECT d.value FROM decision d ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY d.rowid DESC LIMIT ? OFFSET ?`)
      .all(...options.kinds, ...(options.since ? [options.since] : []), limit + 1, offset)
    return { items: rows.slice(0, limit).map(row => JSON.parse(String(row.value)) as Decision), more: rows.length > limit }
  },
  /** An unavailable Eval is relevant only if it is still the last decision on its thread, by insertion order. */
  unavailableSince: (since: string): Decision[] => values<Decision>(`SELECT d.value FROM decision d INDEXED BY decision_unavailable_at
    WHERE json_extract(d.value, '$.kind') = 'unavailable' AND d.value ->> '$.at' >= ?
      AND NOT EXISTS (SELECT 1 FROM decision newer WHERE newer.thread = d.thread AND newer.rowid > d.rowid)
      AND d.value ->> '$.dismissed' IS NOT 1
    ORDER BY d.rowid DESC`, since),
  /** Messages whose `reply` effect failed, with consecutive failure count and last error, oldest first. */
  failingReplies: (): (Receipt & { attempts: number; error: string })[] => db.prepare(`SELECT o.value, e.attempts, e.error FROM effect e
    JOIN outbox o ON o.id = e.key WHERE e.kind = 'reply' AND e.attempts > 0 ORDER BY e.seq`).all()
    .map(row => ({ ...JSON.parse(String(row.value)) as Receipt, attempts: Number(row.attempts), error: String(row.error) })),
  droppedReplies: (limit = 20): Dropped[] =>
    values('SELECT value FROM outbox WHERE dropped IS NOT NULL ORDER BY dropped DESC LIMIT ?', limit),
  droppedSince: (since: string): number => Number(db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE dropped >= ?').get(since)?.n ?? 0),
  subscribedThreads: (source?: string): Thread[] => source
    ? values('SELECT value FROM thread WHERE subscribed = ? ORDER BY rowid', source)
    // Force the partial index so SQLite does not scan the entire table in rowid order.
    : values('SELECT value FROM thread INDEXED BY thread_subscribed WHERE subscribed IS NOT NULL ORDER BY rowid'),
  }
}
