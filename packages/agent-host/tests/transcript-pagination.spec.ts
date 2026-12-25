import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionLedgerStore } from '../src/ledger.ts'
import { LedgerTranscript } from '../src/ledger-transcript.ts'
import { projectHostedTranscript } from '../src/transcript.ts'
import type { AttemptRef, ExecutionEventPayload, ExecutionRun, ExecutionAttempt, AttemptObservation } from '@superagent-studio/contracts/hosted'

const at = '2026-01-01T00:00:00.000Z'

function fixture() {
  const db = new DatabaseSync(':memory:')
  const ledger = new ExecutionLedgerStore(db)
  const ref: AttemptRef = { scope: { profileId: 'p', ticketId: 't', assignmentId: 'a', nodeId: 'n' }, runId: 'r', attemptId: 'a1', attemptNumber: 1, fence: 1 }
  const target = { id: 'codex', placement: 'local' as const, nodeId: 'n', providerId: 'codex', runtimeId: 'codex', configRevision: 'r1' }
  ledger.saveRun({ runId: ref.runId, scope: ref.scope, target, createdAt: at, configDigest: 'd' } satisfies ExecutionRun)
  const observation: AttemptObservation = { ref, nodeIncarnation: 'n1', state: 'running', lastEventSeq: 0, ownedWork: 'active' }
  ledger.saveAttempt({ ...ref, nodeIncarnation: 'n1', adapterVersion: '1', createdAt: at, observation } satisfies ExecutionAttempt)
  const emit = (payload: ExecutionEventPayload) => ledger.appendEvent(ref, 'e-' + (ledger.latestEventSeq(ref.attemptId) + 1), payload, at)
  return { db, ledger, ref, observation, emit }
}

async function allPages(ledger: ExecutionLedgerStore, ref: AttemptRef) {
  const entries = [] as Awaited<ReturnType<ExecutionLedgerStore['readTranscript']>>['entries']
  let cursor: string | undefined
  do {
    const page = await ledger.readTranscript(ref, cursor)
    entries.unshift(...page.entries)
    cursor = page.nextCursor
  } while (cursor)
  return entries
}

describe('incremental AgentHost transcript projection', () => {
  it('matches full projection and keeps cursor pages complete across tool updates and pending input', async () => {
    const { db, ledger, ref, observation, emit } = fixture()
    try {
      emit({ kind: 'user.input', turnId: 'turn-1', text: 'before start', inputIds: ['i1'] })
      emit({ kind: 'turn.started', turnId: 'turn-1' })
      emit({ kind: 'progress', turnId: 'turn-1', text: 'Running command: echo hi' })
      for (let i = 0; i < 180; i++) emit({ kind: 'progress', turnId: 'turn-1', text: 'progress ' + i, nativeKind: 'agent_message' })
      emit({ kind: 'progress', turnId: 'turn-1', text: 'Command completed (exit 0): echo hi', nativeKind: 'command_execution' })
      emit({ kind: 'progress', turnId: 'turn-1', text: 'answer', nativeKind: 'agent_message' })
      emit({ kind: 'result.candidate', turnId: 'turn-1', content: [{ kind: 'text', text: 'answer' }] })
      emit({ kind: 'turn.ended', turnId: 'turn-1', status: 'completed' })
      const events = ledger.readAllEvents(ref)
      const expected = projectHostedTranscript(events, observation)
      const latest = await ledger.readTranscript(ref)
      expect(latest).toEqual(expected)
      const all = await allPages(ledger, ref)
      expect(all).toHaveLength(185)
      expect(all[0]?.kind).toBe('turn-start')
      expect(all[1]?.text).toBe('before start')
      expect(all[2]?.tool).toMatchObject({ status: 'done', name: 'Shell', exitCode: 0 })
      for (const cursor of ['before:99', 'before:0', 'before:2000', 'before:23.6', 'before:no', '0', '71', '123', '1e999']) {
        expect(await ledger.readTranscript(ref, cursor)).toEqual(projectHostedTranscript(events, observation, cursor))
      }
      for (let i = 0; i < all.length; i += 50) {
        expect(all.slice(i, i + 50)).toEqual(projectHostedTranscript(events, observation, String(i)).entries)
      }

      const prior = await ledger.readTranscript(ref, latest.nextCursor)
      expect(prior.entries.length).toBeGreaterThan(0)
      expect(prior.entries.every(entry => !latest.entries.some(item => item.id === entry.id))).toBe(true)
    } finally { db.close() }
  })

  it('only reads the appended tail after the first page and yields during a large cold build', async () => {
    const { db, ledger, ref, emit } = fixture()
    try {
      emit({ kind: 'turn.started', turnId: 'turn-1' })
      for (let i = 0; i < 4096; i++) emit({ kind: 'progress', turnId: 'turn-1', text: 'message ' + i, nativeKind: 'agent_message' })
      const full = vi.spyOn(ledger, 'readAllEvents')
      const pending = ledger.readTranscript(ref)
      const eventLoop = vi.fn()
      setImmediate(eventLoop)
      const first = await pending
      expect(eventLoop).toHaveBeenCalled()
      expect(first.entries).toHaveLength(50)
      const sql = vi.spyOn(db, 'prepare')
      const second = await ledger.readTranscript(ref)
      expect(second).toEqual(first)
      expect(second.entries).not.toBe(first.entries)
      expect(sql.mock.calls.every(([query]) => !query.includes('SELECT * FROM execution_event'))).toBe(true)
      const before = ledger.latestEventSeq(ref.attemptId)
      // Poison an unrelated old payload to detect accidental scans of past messages.
      db.prepare('UPDATE execution_event SET payload_json = ? WHERE seq=12').run('{')
      emit({ kind: 'progress', turnId: 'turn-1', text: 'new message', nativeKind: 'agent_message' })
      const tail = await ledger.readTranscript(ref)
      expect(ledger.latestEventSeq(ref.attemptId)).toBe(before + 1)
      expect(tail.entries.at(-1)?.text).toBe('new message')
      expect((await ledger.readTranscript(ref, 'before:120')).entries).toHaveLength(50)
      expect(full).not.toHaveBeenCalled()
    } finally { db.close() }
  })

  it('serializes concurrent cold readers for one attempt', async () => {
    const { db, ledger, ref, emit } = fixture()
    try {
      emit({ kind: 'turn.started', turnId: 'turn-1' })
      for (let i = 0; i < 1200; i++) emit({ kind: 'progress', turnId: 'turn-1', text: 'message ' + i, nativeKind: 'agent_message' })
      const before = ledger.readTranscript(ref)
      emit({ kind: 'progress', text: 'new during build' })
      const [a, b, c] = await Promise.all([before, ledger.readTranscript(ref), ledger.readTranscript(ref, 'before:52')])
      expect(a.total).toBe(1201)
      expect(b.total).toBe(1202)
      expect(b.entries.at(-1)?.text).toBe('new during build')
      expect(c.entries[0]?.text).toBe('message 1')
    } finally { db.close() }
  })

  it('revises previous pages on tool completion, interrupted turns, later observations and queued inputs', async () => {
    const { db, ledger, ref, emit, observation } = fixture()
    try {
      const check = async () => {
        const events = ledger.readAllEvents(ref)
        for (const cursor of [undefined, '0', 'before:13']) {
          expect(await ledger.readTranscript(ref, cursor)).toEqual(projectHostedTranscript(events, observation, cursor))
        }
      }
      emit({ kind: 'user.input', text: 'queued b', turnId: 'b' })
      emit({ kind: 'user.input', text: 'queued a', turnId: 'a' })
      emit({ kind: 'user.input', text: 'queued b again', turnId: 'b' })
      await check()
      emit({ kind: 'turn.started', turnId: 'a' })
      emit({ kind: 'progress', text: 'running', itemId: '1', tool: {
        name: 'Shell', summary: 'hi', category: 'command', status: 'running', detail: 'echo hi',
      } })
      emit({ kind: 'progress', text: 'Calling MCP worker.test' })
      emit({ kind: 'progress', text: 'reasoning', nativeKind: 'thinking' })
      emit({ kind: 'progress', text: '   ' })
      emit({ kind: 'progress', text: 'ok' })
      emit({ kind: 'result.candidate', turnId: 'a', content: [{ kind: 'text', text: 'ok' }] })
      await check()
      for (let i = 0; i < 61; i++) emit({ kind: 'progress', text: 'line ' + i })
      emit({ kind: 'progress', text: 'result', itemId: '1', tool: {
        name: 'Tool', summary: '', category: 'tool', status: 'done', output: 'hi',
      } })
      emit({ kind: 'turn.ended', status: 'interrupted', turnId: 'a' })
      emit({ kind: 'turn.started', turnId: 'b' })
      emit({ kind: 'progress', text: 'Calling MCP worker.test' })
      await check()
      observation.state = 'terminal'
      observation.exit = { kind: 'cancelled', at, error: { code: 'CANCELLED', phase: 'stop', retryable: false, message: 'merged' } }
      ledger.updateAttemptObservation(ref.attemptId, observation)
      await check()
      observation.exit.kind = 'failure'
      ledger.updateAttemptObservation(ref.attemptId, observation)
      await check()
    } finally { db.close() }
  })

  it('isolates attempts and discards a failed index rather than caching a partial page', async () => {
    const { db, ledger, ref, emit } = fixture()
    try {
      emit({ kind: 'progress', text: 'first' })
      expect(await ledger.readTranscript({ ...ref, attemptId: 'other' })).toEqual({ entries: [], total: 0 })
      const previous = await ledger.readTranscript(ref)
      previous.entries[0]!.text = 'modified locally'
      expect((await ledger.readTranscript(ref)).entries[0]?.text).toBe('first')
      emit({ kind: 'progress', text: 'second' })
      db.exec(`UPDATE execution_event SET payload_json='{' WHERE seq=2`)
      await expect(ledger.readTranscript(ref)).rejects.toThrow()
      db.prepare('UPDATE execution_event SET payload_json=? WHERE seq=2').run(JSON.stringify({ kind: 'progress', text: 'repaired' }))
      expect((await ledger.readTranscript(ref)).entries.map(entry => entry.text)).toEqual(['first', 'repaired'])
    } finally { db.close() }
  })

  it('coalesces streamed tool updates but preserves fields from earlier events', async () => {
    const { db, ledger, ref, emit, observation } = fixture()
    try {
      emit({ kind: 'progress', itemId: 'stream', text: 'starting', tool: {
        name: 'Shell', category: 'command', summary: 'check', status: 'running', detail: 'original',
      } })
      for (let i = 0; i < 1_200; i++) emit({ kind: 'progress', itemId: 'stream', text: 'step ' + i, tool: {
        name: 'Tool', category: 'tool', summary: '', output: 'value ' + i, status: 'running',
        ...(i === 300 ? { detail: 'updated' } : {}),
      } })
      emit({ kind: 'progress', itemId: 'stream', text: '', tool: {
        name: 'Tool', category: 'tool', summary: '', status: 'error', exitCode: 1,
      } })
      const first = await ledger.readTranscript(ref)
      expect(first).toEqual(projectHostedTranscript(ledger.readAllEvents(ref), observation))
      expect(first.entries[0]?.tool).toMatchObject({ name: 'Shell', summary: 'check', status: 'error',
        output: 'value 1199', detail: 'updated', exitCode: 1 })
      db.exec(`UPDATE execution_event SET payload_json='{' WHERE seq=50`)
      expect((await ledger.readTranscript(ref, '0')).entries).toEqual(first.entries)
    } finally { db.close() }
  })

  it('retains an ID-less completion matched to a running update even after that update is compacted', async () => {
    const { db, ledger, ref, emit, observation } = fixture()
    try {
      emit({ kind: 'progress', itemId: 'retry', text: 'first', tool: {
        name: 'Tool', category: 'tool', summary: '', status: 'error',
      } })
      emit({ kind: 'progress', itemId: 'retry', text: 'retrying', tool: {
        name: 'Shell', category: 'command', summary: 'check', status: 'running',
      } })
      emit({ kind: 'progress', text: 'done', tool: {
        name: 'Shell', category: 'command', summary: 'check', status: 'done', output: 'pass',
      } })
      const result = await ledger.readTranscript(ref)
      expect(result).toEqual(projectHostedTranscript(ledger.readAllEvents(ref), observation))
      expect(result.entries).toHaveLength(1)
      expect(result.entries[0]?.tool).toMatchObject({ callId: 'retry', status: 'done', output: 'pass' })
    } finally { db.close() }
  })

  it('reuses receipt positions only for the exact indexed prefix and releases old attempts', async () => {
    const { db, ledger, ref, emit } = fixture()
    try {
      const reader = new LedgerTranscript(db)
      expect(reader.receiptSeqs(ref.attemptId, ['b'], 0)).toBeUndefined()
      for (const turnId of ['a', 'b', 'a', 'c']) emit({ kind: 'input.evidence', receipt: {
        turnId, inputIds: [turnId], evidence: 'consumed', at,
      } })
      await reader.read(ref)
      expect(reader.receiptSeqs(ref.attemptId, ['b', 'a', 'b'], 4)).toEqual([1, 2, 3])
      expect(reader.receiptSeqs(ref.attemptId, ['a'], 5)).toBeUndefined()
      expect(reader.receiptSeqs(ref.attemptId, ['missing'], 4)).toEqual([])
      for (let i = 0; i < 8; i++) {
        const other = { ...ref, attemptId: 'other-' + i }
        ledger.appendEvent(other, other.attemptId, { kind: 'progress', text: 'other' }, at)
        await reader.read(other)
      }
      expect(reader.receiptSeqs(ref.attemptId, ['b'], 4)).toBeUndefined()
    } finally { db.close() }
  })
})

if (process.env.AGENT_HOST_TRANSCRIPT_BENCH === '1') {
  it.each([10_000, 100_000, 500_000])('isolated SQLite: %i events', async size => {
    const { db, ledger, ref, observation, emit } = fixture()
    try {
      const insert = db.prepare(`INSERT INTO execution_event(event_id, attempt_id, seq, occurred_at, recorded_at, payload_json)
        VALUES(?, ?, ?, ?, ?, ?)`)
      db.exec('BEGIN')
      for (let seq = 1; seq <= size; seq++) {
        const turnId = 'turn-' + Math.floor((seq - 1) / 200)
        const payload = seq % 200 === 1 ? { kind: 'turn.started', turnId }
          : seq % 200 === 0 ? { kind: 'turn.ended', turnId, status: 'completed' }
          : { kind: 'progress', turnId, text: 'sample progress ' + seq }
        insert.run('item-' + seq, ref.attemptId, seq, at, at, JSON.stringify(payload))
      }
      db.exec('COMMIT')
      const start = performance.now()
      const expected = projectHostedTranscript(ledger.readAllEvents(ref), observation)
      const full = performance.now() - start
      const coldStart = performance.now()
      const cold = await ledger.readTranscript(ref)
      const initial = performance.now() - coldStart
      expect(cold).toEqual(expected)
      const sample = async (cursor?: string) => {
        const measurements = []
        for (let i = 0; i < 7; i++) {
          const at = performance.now()
          const page = await ledger.readTranscript(ref, cursor)
          measurements.push(performance.now() - at)
          expect(page.entries).toHaveLength(50)
        }
        return measurements.sort((a, b) => a - b)[3]
      }
      const unchanged = await sample()
      const history = await sample('before:' + size / 2)
      for (let i = 0; i < 5; i++) emit({ kind: 'progress', text: 'new ' + i })
      const appendAt = performance.now()
      const appended = await ledger.readTranscript(ref)
      const tail = performance.now() - appendAt
      expect(appended.total).toBe(size + 5)
      expect(appended.entries.at(-1)?.text).toBe('new 4')
      console.log(JSON.stringify({ size, full, initial, unchanged, history, tail }))
    } finally { db.close() }
  }, 90_000)
}
