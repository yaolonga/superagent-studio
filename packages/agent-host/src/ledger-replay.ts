/** Narrow reads of the durable execution stream. Full transcripts still use the original event log. */
import type { DatabaseSync } from 'node:sqlite'
import type { AttemptRef, ExecutionEvent, ExecutionEventPayload, InputReceipt } from '@superagent-studio/contracts/hosted'

// Start at the sparse index and look up individual events by UNIQUE(attempt_id, seq).
// Without a fixed join order SQLite can instead walk every progress event of the Attempt.
const indexedStream = {
  from: `FROM execution_event_replay_v1 AS i CROSS JOIN execution_event AS e
    ON e.attempt_id = i.attempt_id AND e.seq = i.seq WHERE i.attempt_id = ?`,
  seq: 'i.seq',
}
const originalStream = {
  from: `FROM (SELECT *, payload_json ->> '$.kind' AS kind FROM execution_event) AS e
    WHERE e.attempt_id = ? AND e.seq > 0`,
  seq: 'e.seq',
}

export function eventFromRow(ref: AttemptRef, row: Record<string, unknown>): ExecutionEvent {
  return {
    version: 1, eventId: String(row.event_id), ref, seq: Number(row.seq),
    occurredAt: String(row.occurred_at), recordedAt: String(row.recorded_at),
    ...(row.native_event_id ? { nativeEventId: String(row.native_event_id) } : {}),
    payload: JSON.parse(String(row.payload_json)) as ExecutionEventPayload,
  }
}

/** Derived index of an append-only stream. Original events remain the only source of receipt data. */
export class LedgerReplay {
  constructor(private readonly db: DatabaseSync) {}

  private stream(ref: AttemptRef) {
    try {
      this.index(ref)
      return indexedStream
    } catch (error) {
      // A failed cache write must never turn a missing receipt into a partial replay.
      // Fall back to the original Attempt; a failure reading that stream still propagates.
      if ((error as { code?: string })?.code !== 'ERR_SQLITE_ERROR') throw error
      return originalStream
    }
  }

  private index(ref: AttemptRef): void {
    // Build only for an Attempt actually being recovered, never scan closed tickets on upgrade.
    // The last row checkpoints the examined prefix even if it was progress. One INSERT commits
    // all matching references and that watermark together. Older writers just append to the log.
    this.db.exec(`CREATE TABLE IF NOT EXISTS execution_event_replay_v1 (
      attempt_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
      PRIMARY KEY(attempt_id, seq)
    ) WITHOUT ROWID`)
    const id = ref.attemptId
    const bounds = this.db.prepare(`SELECT
      (SELECT MAX(seq) FROM execution_event_replay_v1 WHERE attempt_id = ?) AS seen,
      (SELECT MAX(seq) FROM execution_event WHERE attempt_id = ?) AS tail`).get(id, id)!
    const seen = Number(bounds.seen ?? 0), tail = Number(bounds.tail ?? 0)
    if (seen >= tail) return
    this.db.prepare(`INSERT INTO execution_event_replay_v1 (attempt_id, seq, kind)
      SELECT attempt_id, seq, payload_json ->> '$.kind' FROM execution_event
      WHERE attempt_id = ? AND seq > ? AND seq <= ? AND (seq = ? OR payload_json ->> '$.kind' IN
        ('input.evidence', 'turn.started', 'user.input', 'turn.ended', 'result.candidate'))`).run(id, seen, tail, tail)
  }

  /** R16: any native receipt disables legacy completion inference for the ENTIRE Attempt, even for another input. */
  inputEvents(ref: AttemptRef, unreadIds: readonly string[]): ExecutionEvent[] {
    if (!unreadIds.length) return []
    const { from, seq } = this.stream(ref)
    const native = this.db.prepare(`SELECT 1 ${from} AND kind = 'input.evidence'
      AND payload_json ->> '$.receipt.evidence' = 'consumed' LIMIT 1`).get(ref.attemptId)
    const rows = this.db.prepare(`SELECT e.* ${from} AND kind = 'input.evidence'
      AND payload_json ->> '$.receipt.evidence' = ? AND EXISTS (
        SELECT 1 FROM json_each(payload_json, '$.receipt.inputIds') WHERE value IN (SELECT value FROM json_each(?))
      ) ORDER BY ${seq}`).all(ref.attemptId, native ? 'consumed' : 'turn-observed', JSON.stringify(unreadIds))
    const events = rows.map(row => eventFromRow(ref, row))
    if (native || !events.length) return events

    // Pre-consumed adapters require both the observation and a completed end for that exact turn.
    const turns = events.flatMap(({ payload }) => payload.kind === 'input.evidence' ? [payload.receipt.turnId] : [])
    const ends = this.db.prepare(`SELECT e.* ${from} AND kind = 'turn.ended'
      AND payload_json ->> '$.status' = 'completed' AND payload_json ->> '$.turnId' IN (SELECT value FROM json_each(?))`)
      .all(ref.attemptId, JSON.stringify(turns))
    return events.concat(ends.map(row => eventFromRow(ref, row))).sort((a, b) => a.seq - b.seq)
  }

  /** The transcript can span millions of progress events. Only hydrate receipts for turns on the requested page. */
  turnReceipts(ref: AttemptRef, turnIds: readonly string[], positions?: readonly number[]): InputReceipt[] {
    if (!turnIds.length || positions?.length === 0) return []
    // Reuse the page reader's complete position index instead of scanning the same Attempt a second time.
    if (positions) {
      const rows = this.db.prepare(`SELECT payload_json -> '$.receipt' AS receipt FROM execution_event
        WHERE attempt_id = ? AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq`)
        .all(ref.attemptId, JSON.stringify(positions))
      return rows.map(row => JSON.parse(String(row.receipt)) as InputReceipt)
    }
    const { from, seq } = this.stream(ref)
    const rows = this.db.prepare(`SELECT payload_json -> '$.receipt' AS receipt ${from}
      AND kind = 'input.evidence' AND payload_json ->> '$.receipt.turnId' IN (SELECT value FROM json_each(?))
      ORDER BY ${seq}`).all(ref.attemptId, JSON.stringify(turnIds))
    return rows.map(row => JSON.parse(String(row.receipt)) as InputReceipt)
  }

  /** Only used if an older ledger has no matching durable start command. */
  userInputIds(ref: AttemptRef): string[] {
    const { from, seq } = this.stream(ref)
    const rows = this.db.prepare(`SELECT payload_json -> '$.inputIds' AS ids ${from}
      AND kind = 'user.input' ORDER BY ${seq}`).all(ref.attemptId)
    return rows.flatMap(row => row.ids ? JSON.parse(String(row.ids)) as string[] : [])
      .filter(id => typeof id === 'string' && id.length > 0)
  }

  lastTurn(ref: AttemptRef): { turnId: string; occurredAt: string } | undefined {
    const { from, seq } = this.stream(ref)
    const row = this.db.prepare(`SELECT occurred_at, payload_json ->> '$.turnId' AS turn_id ${from}
      AND kind IN ('turn.started', 'user.input', 'turn.ended') ORDER BY ${seq} DESC LIMIT 1`).get(ref.attemptId)
    if (row && typeof row.turn_id === 'string') return { turnId: row.turn_id, occurredAt: String(row.occurred_at) }
  }

  latestForTurn<K extends 'turn.ended' | 'result.candidate'>(ref: AttemptRef, turnId: string, kind: K) {
    const { from, seq } = this.stream(ref)
    const row = this.db.prepare(`SELECT payload_json ${from} AND kind = ?
      AND payload_json ->> '$.turnId' = ? ORDER BY ${seq} DESC LIMIT 1`).get(ref.attemptId, kind, turnId)
    if (row) return JSON.parse(String(row.payload_json)) as Extract<ExecutionEventPayload, { kind: K }>
  }
}
