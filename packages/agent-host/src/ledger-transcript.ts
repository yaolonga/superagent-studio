/** Per-ledger transcript positions. The event log stays authoritative; no schema or write-path changes. */
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import type { AttemptObservation, AttemptRef, ExecutionEvent } from '@superagent-studio/contracts/hosted'
import type { TranscriptEntry, TranscriptPage, TranscriptToolMeta } from '@superagent-studio/contracts'
import { mergeMatchedTool, transcriptWindow } from '@superagent-studio/contracts/transcript-page'
import { eventFromRow } from './ledger-replay.ts'
import { settleObservedTools, transcriptEntry, turnToolStatus } from './transcript.ts'

interface Span { position: number; seq: number; turnId?: string }
type PendingTool = Pick<TranscriptToolMeta, 'name' | 'summary' | 'category'> & { turnId?: string }

/** A streaming tool can emit thousands of updates. Only the last contributing event per field
 * is needed to reproduce mergeToolTranscriptEntry, including generic results without a summary. */
class ToolHistory {
  ended?: 'completed' | 'failed' | 'interrupted'
  private readonly fields: Partial<Record<'status' | 'name' | 'summary' | 'detail' | 'output' | 'exitCode' | 'at' | 'text', number>> = {}
  private hasSummary: boolean

  constructor(readonly turnId: string | undefined, tool: TranscriptToolMeta) {
    this.hasSummary = !!tool.summary
  }

  update(seq: number, entry: TranscriptEntry, tool: TranscriptToolMeta) {
    const generic = tool.name === 'Tool' && tool.category === 'tool'
    this.ended = undefined
    this.fields.status = seq
    if (!generic) this.fields.name = seq
    if (!generic || !this.hasSummary) {
      this.fields.summary = seq
      this.hasSummary = !!tool.summary
    }
    if (tool.detail !== undefined) this.fields.detail = seq
    if (tool.output !== undefined) this.fields.output = seq
    if (tool.exitCode !== undefined) this.fields.exitCode = seq
    if (entry.at) this.fields.at = seq
    if (entry.text) this.fields.text = seq
  }

  updates() {
    return [...new Set(Object.values(this.fields))].sort((a, b) => a - b)
  }

  merge(start: number, read: (seq: number) => ExecutionEvent) {
    const first = transcriptEntry(read(start), this.turnId)!
    let merged = { ...first, tool: first.tool! }
    for (const seq of this.updates()) {
      const incoming = transcriptEntry(read(seq), this.turnId)!
      merged = mergeMatchedTool(merged, { ...incoming, tool: incoming.tool! })
    }
    return merged
  }
}

/** Most progress streams occupy one span per turn. Only the latest page has a bounded body cache. */
class Positions {
  through = 0
  private length = 0
  private readonly spans: Span[] = []
  private turnId?: string
  private readonly users = new Map<string, number[]>()
  private waiting = 0
  private readonly receipts = new Map<string, number[]>()
  private receiptCount = 0
  private readonly assistant = new Map<string, number>()
  private readonly calls = new Map<string, number>()
  private readonly running = new Map<number, PendingTool>()
  private readonly tools = new Map<number, ToolHistory>()
  private latest?: { observation: string; page: string }

  // A cache of positions can grow in fragmented histories too. Don't retain very large projections.
  get weight() {
    return this.spans.length + this.waiting + this.assistant.size + this.calls.size
      + this.running.size + this.tools.size * 2 + this.receiptCount
  }

  receiptSeqs(turnIds: readonly string[]) {
    return [...new Set(turnIds)].flatMap(turn => this.receipts.get(turn) ?? []).sort((a, b) => a - b)
  }

  private push(seq: number) {
    const last = this.spans.at(-1)
    if (!last || last.turnId !== this.turnId || last.seq + this.length - last.position !== seq) {
      this.spans.push({ position: this.length, seq, turnId: this.turnId })
    }
    this.length++
  }

  private flush(turnId?: string) {
    if (!turnId) return
    const users = this.users.get(turnId)
    if (!users) return
    for (const seq of users) this.push(seq)
    this.waiting -= users.length
    this.users.delete(turnId)
  }

  // Match mergeToolTranscriptEntry: an explicit ID wins, otherwise the latest matching open tool.
  private progress(seq: number, entry: TranscriptEntry, get: (seq: number) => ExecutionEvent) {
    const tool = entry.tool!
    const { callId, name, summary, category } = tool
    let start = callId ? this.calls.get(callId) : undefined
    if (!callId) {
      for (const [id, open] of this.running) {
        if (open.name === name && open.category === category && (!summary || open.summary === summary)
            && (!start || id > start)) start = id
      }
    }
    if (start === undefined) {
      start = seq
      this.push(seq)
      if (callId) this.calls.set(callId, seq)
      this.tools.set(start, new ToolHistory(entry.turnId, tool))
    } else {
      this.tools.get(start)!.update(seq, entry, tool)
    }
    if (tool.status === 'running') {
      const history = this.tools.get(start)!
      const previous = this.running.get(start)
      const generic = name === 'Tool' && category === 'tool' && start !== seq
        ? previous ?? history.merge(start, get).tool : undefined
      this.running.set(start, {
        turnId: history.turnId,
        name: generic?.name ?? name, category: generic?.category ?? category,
        summary: generic?.summary || summary,
      })
    } else this.running.delete(start)
  }

  add(event: ExecutionEvent, get: (seq: number) => ExecutionEvent) {
    this.through = event.seq
    this.latest = undefined
    const { seq, payload } = event
    if (payload.kind === 'input.evidence') {
      const group = this.receipts.get(payload.receipt.turnId) ?? []
      group.push(seq)
      this.receipts.set(payload.receipt.turnId, group)
      this.receiptCount++
      return
    }
    if (payload.kind === 'user.input' && this.turnId !== payload.turnId) {
      const group = this.users.get(payload.turnId) ?? []
      group.push(seq)
      this.users.set(payload.turnId, group)
      this.waiting++
      return
    }
    if (payload.kind === 'turn.started') {
      this.turnId = payload.turnId
      this.push(seq)
      this.flush(payload.turnId)
      return
    }
    if (payload.kind === 'progress') this.flush(payload.turnId ?? this.turnId)
    if (payload.kind === 'turn.ended') {
      this.flush(payload.turnId)
      for (const [id, open] of this.running) {
        if (payload.turnId && open.turnId && open.turnId !== payload.turnId) continue
        this.tools.get(id)!.ended = payload.status
        this.running.delete(id)
      }
    }
    const entry = transcriptEntry(event, this.turnId)
    if (!entry) return
    if (entry.tool) return this.progress(seq, entry, get)
    if (entry.role === 'assistant' && entry.kind === 'message') {
      const key = entry.turnId ?? ''
      if (payload.kind === 'result.candidate') {
        const last = Math.max(this.assistant.get(key) ?? 0, this.assistant.get('') ?? 0)
        if (last && transcriptEntry(get(last))?.text.trim() === entry.text) return
      }
      this.assistant.set(key, seq)
    }
    this.push(seq)
  }

  /** A cursor is a *display* position, not an event sequence number. */
  private positions(start: number, end: number) {
    const selected: Array<{ seq: number; turnId?: string }> = []
    let lo = 0, hi = this.spans.length
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1
      if (this.spans[mid]!.position <= start) lo = mid
      else hi = mid
    }
    for (let pos = start; pos < Math.min(this.length, end); pos++) {
      if (this.spans[lo + 1]?.position === pos) lo++
      const span = this.spans[lo]!
      selected.push({ seq: span.seq + pos - span.position, turnId: span.turnId })
    }
    // Inputs without a corresponding start are only provisionally at the end of the view.
    if (end > this.length) {
      let pos = this.length
      for (const group of this.users.values()) {
        for (let i = Math.max(0, start - pos); i < group.length && pos + i < end; i++) selected.push({ seq: group[i]! })
        pos += group.length
        if (pos >= end) break
      }
    }
    return selected
  }

  page(obs: AttemptObservation | undefined, cursor: string | undefined, read: (seqs: number[]) => Map<number, ExecutionEvent>) {
    const observation = JSON.stringify([obs?.state, obs?.exit?.kind, obs?.exit?.error?.message])
    if (!cursor && this.latest?.observation === observation) return JSON.parse(this.latest.page) as TranscriptPage
    const { start, end, ...pagination } = transcriptWindow(this.length + this.waiting, cursor)
    const selected = this.positions(start, end)
    const rows = read(selected.flatMap(({ seq }) => [seq, ...(this.tools.get(seq)?.updates() ?? [])]))
    const entries: TranscriptEntry[] = []
    for (const { seq, turnId } of selected) {
      const record = this.tools.get(seq)
      const entry = record ? record.merge(seq, id => rows.get(id)!) : transcriptEntry(rows.get(seq)!, turnId)!
      if (record?.ended) entry.tool!.status = turnToolStatus(record.ended, obs)
      entries.push(entry)
    }
    settleObservedTools(entries, obs)
    const page = { entries, ...pagination }
    if (!cursor) {
      const json = JSON.stringify(page)
      this.latest = json.length <= 128 * 1024 ? { observation, page: json } : undefined
    }
    return page
  }
}

const BATCH = 512
const MAX_ATTEMPTS = 8
const MAX_POSITIONS = 100_000

/** Per connection. A cold attempt is indexed in short batches; concurrent readers share one build. */
export class LedgerTranscript {
  private readonly idle = new Map<string, Positions>()
  private readonly pending = new Map<string, Promise<TranscriptPage>>()

  constructor(private readonly db: DatabaseSync) {}

  /** A missing/in-progress position index is not proof that a turn has no receipts. */
  receiptSeqs(attemptId: string, turnIds: readonly string[], tail: number): number[] | undefined {
    const index = this.idle.get(attemptId)
    if (index?.through === tail) return index.receiptSeqs(turnIds)
  }

  async read(ref: AttemptRef, cursor?: string): Promise<TranscriptPage> {
    const id = ref.attemptId
    while (this.pending.has(id)) await this.pending.get(id)
    const work = this.project(ref, cursor)
    this.pending.set(id, work)
    try { return await work } finally { this.pending.delete(id) }
  }

  private async project(ref: AttemptRef, cursor?: string): Promise<TranscriptPage> {
    const id = ref.attemptId
    // Read a fixed prefix even if a busy Worker keeps appending while we yield.
    const row = this.db.prepare(`SELECT
      (SELECT MAX(seq) FROM execution_event WHERE attempt_id = ?) AS tail,
      (SELECT observation_json FROM execution_attempt WHERE attempt_id = ?) AS observation`).get(id, id)!
    const tail = Number(row.tail ?? 0)
    const observation = row.observation ? JSON.parse(String(row.observation)) as AttemptObservation : undefined
    let index = this.idle.get(id)
    this.idle.delete(id)
    if (!index || index.through > tail) index = new Positions()
    if (index.through < tail) {
      const batch = this.db.prepare(`SELECT * FROM execution_event WHERE attempt_id = ? AND seq > ? AND seq <= ?
        ORDER BY seq LIMIT ?`)
      const prior = this.db.prepare('SELECT * FROM execution_event WHERE attempt_id = ? AND seq = ?')
      const get = (seq: number) => eventFromRow(ref, prior.get(id, seq)!)
      while (index.through < tail) {
        const rows = batch.all(id, index.through, tail, BATCH)
        if (!rows.length) throw new Error('Transcript event stream changed while reading')
        for (const event of rows) index.add(eventFromRow(ref, event), get)
        if (index.through < tail) await yieldLoop()
      }
    }
    const page = index.page(observation, cursor, seqs => {
      if (!seqs.length) return new Map()
      const rows = this.db.prepare(`SELECT * FROM execution_event WHERE attempt_id = ?
        AND seq IN (SELECT value FROM json_each(?))`).all(id, JSON.stringify(seqs))
      return new Map(rows.map(row => [Number(row.seq), eventFromRow(ref, row)]))
    })
    if (index.weight <= MAX_POSITIONS) {
      this.idle.set(id, index)
      let size = [...this.idle.values()].reduce((n, i) => n + i.weight, 0)
      while (this.idle.size > MAX_ATTEMPTS || size > MAX_POSITIONS) {
        const oldest = this.idle.keys().next().value!
        size -= this.idle.get(oldest)!.weight
        this.idle.delete(oldest)
      }
    }
    return page
  }
}
