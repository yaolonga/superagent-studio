import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Engine, type Ticket } from '@superagent-studio/core'
import type { AttemptRef, EvidenceLevel, ExecutionEvent, ExecutionEventPayload } from '@superagent-studio/contracts/hosted'
import { Store, SCHEMA_VERSION } from '../src/app/store.ts'
import { RouteQueue } from '../src/app/tools/route-queue.ts'
import { recoverInputReads, resumeHostedTickets, type HostedRecoveryContext } from '../src/execution/application/hosted/recovery.ts'
import { syncObservedInputsRead } from '../src/execution/application/hosted/watcher.ts'
import { readAttemptTranscriptPage } from '../src/execution/application/hosted/transcript-reader.ts'

const at = '2026-01-01T01:00:00.000Z'
const later = '2026-01-01T02:00:00.000Z'
let dir: string
let path: string
let store: Store
let engine: Engine

function project(file: string) {
  const store = new Store(file)
  const engine = new Engine({ repo: store, policy: () => ({ reviewGate: true }) } as never)
  return { store, engine }
}

function open() {
  ;({ store, engine } = project(path))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hosted-replay-'))
  path = join(dir, 'store.sqlite')
  open()
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function seed(id = 'ticket', ids = ['input'], db = store): Ticket {
  const ticket: Ticket = {
    id, title: id, decisionId: 'decision', createdAt: at, updatedAt: at, channels: [], undelivered: [],
    mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'listed' }, actor: { source: 'github', id: 'user' }, scope: 'repo' },
    origin: { triggerId: 'origin', triggerIds: ['origin'] }, assignments: [{ id: id + '-active', state: 'running', createdAt: at }],
    inputs: ids.map(input => ({ id: input, kind: 'trigger', triggerId: input, at, readAt: null })),
  }
  db.tickets.save(ticket)
  return ticket
}

function attempt(ticket: Ticket, fence = 1, assignmentId = ticket.assignments.at(-1)!.id, db = store) {
  const ref: AttemptRef = {
    scope: { profileId: 'profile', ticketId: ticket.id, assignmentId, nodeId: 'self' },
    runId: 'run-' + assignmentId, attemptId: assignmentId + '-' + fence, attemptNumber: fence, fence,
  }
  db.execution.saveRun({ runId: ref.runId, scope: ref.scope, createdAt: at, configDigest: 'cfg',
    target: { id: 'local', placement: 'local', nodeId: 'self', providerId: 'codex', runtimeId: 'test', configRevision: '1' } })
  db.execution.saveAttempt({ ...ref, createdAt: at, nodeIncarnation: 'local', adapterVersion: '1',
    observation: { ref, nodeIncarnation: 'local', state: 'running', ownedWork: 'active', lastEventSeq: 0 } })
  let seq = 0
  const append = (payload: ExecutionEventPayload, time = at) => db.execution.appendEvent(ref, ref.attemptId + ':' + ++seq, payload, time)
  const receipt = (turnId: string, evidence: EvidenceLevel, inputIds: string[], time = at) =>
    append({ kind: 'input.evidence', receipt: { turnId, inputIds, evidence, at: time } })
  return { ref, append, receipt }
}

it('reads only selected turn receipts, including late evidence, without replaying other tickets or attempts', async () => {
  const ticket = seed('one', ['first', 'late', 'foreign'])
  ticket.inputs = ticket.inputs.map(({ id }) => ({ id, at, readAt: null, kind: 'text', text: id }))
  store.tickets.save(ticket)
  const old = attempt(ticket)
  old.receipt('second', 'consumed', ['foreign'])
  const { ref, append, receipt } = attempt(ticket, 2)
  append({ kind: 'turn.started', turnId: 'first' })
  append({ kind: 'user.input', turnId: 'first', text: 'inline' })
  receipt('first', 'consumed', ['first'])
  append({ kind: 'turn.started', turnId: 'second' })
  for (let i = 0; i < 51; i++) append({ kind: 'progress', text: String(i) })
  const readTranscript = vi.fn((attempt: AttemptRef, cursor?: string) => store.execution.readTranscript(attempt, cursor))
  const deps = { store, gateway: { readTranscript } }
  const all = vi.spyOn(store.execution, 'readAllEvents')
  const attempts = vi.spyOn(store.execution, 'listAttemptsForTicket')
  const brief = vi.spyOn(store.execution, 'transcriptBrief')
  const ticketReads = vi.spyOn(store.tickets, 'get')
  expect(await readAttemptTranscriptPage(deps, 'other', ref.attemptId)).toEqual({ entries: [] })
  expect(readTranscript).not.toHaveBeenCalled()
  const page = await readAttemptTranscriptPage(deps, 'one')
  expect(page.entries.filter(e => e.role === 'user')).toEqual([])
  expect(brief).not.toHaveBeenCalled()
  expect(ticketReads).not.toHaveBeenCalled()
  receipt('second', 'turn-observed', ['late'])
  receipt('second', 'consumed', ['late'])
  const latest = await readAttemptTranscriptPage(deps, 'one', ref.attemptId)
  expect(latest.entries.filter(e => e.role === 'user').map(e => e.text)).toEqual(['late'])
  const head = await readAttemptTranscriptPage(deps, 'one', ref.attemptId, latest.nextCursor)
  expect(head.entries.filter(e => e.role === 'user').map(e => e.text)).toEqual(['inline', 'late'])
  expect(all).not.toHaveBeenCalled()
  expect(attempts).not.toHaveBeenCalled()
  expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='execution_event_replay_v1'").get()).toBeUndefined()
})

/** Previous recovery algorithm, including the per-Attempt legacy fallback, as the business oracle. */
function fullReplay(id: string, ctx = { store, engine }) {
  const { store, engine } = ctx
  for (const ref of store.execution.listAttemptsForTicket(id)) {
    const events = store.execution.readAllEvents(ref)
    const native = events.some(e => e.payload.kind === 'input.evidence' && e.payload.receipt.evidence === 'consumed')
    const legacy = !native && events.some(e => e.payload.kind === 'turn.ended' && e.payload.status === 'completed')
    syncObservedInputsRead({ store, engine }, id, events, legacy)
  }
  return store.tickets.get(id)
}

it('matches full replay across pages, attempts and repeated IDs without revisiting resolved or foreign inputs', () => {
  const ticket = seed('mixed', ['legacy', 'native', 'ignored', 'other', 'resolved', 'missing'])
  ticket.assignments.unshift({ id: 'previous', state: 'ended', createdAt: at })
  ticket.inputs = ticket.inputs.map(input => input.id === 'other' ? { ...input, deliveredTo: 'previous' }
    : input.id === 'resolved' ? { ...input, resolvedAt: at } : input)
  store.tickets.save(ticket)
  const old = attempt(ticket, 1, 'previous')
  old.receipt('shared', 'consumed', ['native', 'missing'])
  const first = attempt(ticket, 2)
  first.receipt('shared', 'turn-observed', ['legacy'])
  first.receipt('not-done', 'turn-observed', ['missing'])
  first.append({ kind: 'turn.ended', turnId: 'not-done', status: 'failed' })
  const second = attempt(ticket, 3)
  second.receipt('shared', 'turn-observed', ['ignored'])
  second.append({ kind: 'turn.ended', turnId: 'shared', status: 'completed' })
  store.atomic(() => {
    for (let n = 0; n < 505; n++) {
      first.append({ kind: 'progress', text: 'still working' })
      second.append({ kind: 'progress', text: 'still working' })
    }
  })
  first.append({ kind: 'turn.ended', turnId: 'shared', status: 'completed' })
  second.receipt('turn-2', 'consumed', ['native', 'legacy', 'other', 'resolved'], later)
  second.receipt('duplicate', 'consumed', ['native'])
  const expected = fullReplay(ticket.id)
  store.tickets.save(ticket)
  const full = vi.spyOn(store.execution, 'readAllEvents')
  const reads = vi.spyOn(store.execution.replay, 'inputEvents')
  const actual = recoverInputReads({ store, engine }, ticket.id)
  expect(actual).toEqual(expected)
  expect(actual?.inputs.map(i => i.kind === 'trigger' && [i.readAt, i.readTurnId])).toEqual([
    [at, 'shared'], [later, 'turn-2'], [null, undefined], [null, undefined], [null, undefined], [null, undefined],
  ])
  expect(full).not.toHaveBeenCalled()
  expect(reads.mock.results.map(r => r.value.map((e: ExecutionEvent) => e.payload.kind))).toEqual([
    ['input.evidence', 'input.evidence', 'turn.ended'], ['input.evidence', 'input.evidence'],
  ])
  expect(reads.mock.calls[1]?.[1]).toEqual(['native', 'ignored', 'missing'])
  // No older Assignment and no intervening progress rows enter the projection.
  expect(store.db.prepare('SELECT attempt_id, COUNT(*) AS n FROM execution_event_replay_v1 GROUP BY attempt_id ORDER BY attempt_id').all())
    .toEqual([{ attempt_id: first.ref.attemptId, n: 4 }, { attempt_id: second.ref.attemptId, n: 4 }])
})

it('pairs a late legacy completion after reopen and skips replay once the Engine committed the read', () => {
  const ticket = seed()
  const { receipt, ref } = attempt(ticket)
  receipt('legacy', 'turn-observed', ['input'])
  store.close()
  open()
  expect(recoverInputReads({ store, engine }, ticket.id)).toEqual(ticket)
  store.close()

  // A previous writer knows nothing about the new index. It must see the old schema and append normally.
  const db = new DatabaseSync(path)
  try {
    expect(db.prepare("SELECT value FROM kv WHERE key = 'schema'").get()?.value).toBe(String(SCHEMA_VERSION))
    expect(db.prepare('SELECT COUNT(*) AS n FROM execution_event WHERE attempt_id = ?').get(ref.attemptId)?.n).toBe(1)
    db.prepare(`INSERT INTO execution_event(event_id, attempt_id, seq, occurred_at, recorded_at, payload_json)
      VALUES ('late', ?, 2, ?, ?, ?)`).run(ref.attemptId, later, later, JSON.stringify({ kind: 'turn.ended', turnId: 'legacy', status: 'completed' }))
  } finally { db.close() }
  open()
  expect(recoverInputReads({ store, engine }, ticket.id)?.inputs[0]).toMatchObject({ readAt: at, readTurnId: 'legacy' })
  const reads = vi.spyOn(store.execution, 'recordedAttempts')
  const expected = store.tickets.get(ticket.id)
  expect(recoverInputReads({ store, engine }, ticket.id)).toEqual(expected)
  expect(reads).not.toHaveBeenCalled()
  expect(store.execution.readAllEvents(ref).map(event => event.seq)).toEqual([1, 2])
})

it('keeps legacy inference disabled even when the only native receipt concerns a different input', () => {
  const ticket = seed()
  const { receipt, append } = attempt(ticket)
  receipt('early', 'turn-observed', ['input'])
  append({ kind: 'turn.ended', turnId: 'early', status: 'completed' })
  receipt('later', 'consumed', ['unrelated'])
  expect(recoverInputReads({ store, engine }, ticket.id)).toEqual(ticket)
  receipt('retry', 'consumed', ['input'], later)
  expect(recoverInputReads({ store, engine }, ticket.id)?.inputs[0]).toMatchObject({ readAt: later, readTurnId: 'retry' })
})

it('does not build an index or infer a read from remote observations without local events', () => {
  const ticket = seed()
  const { ref } = attempt(ticket)
  store.execution.updateAttemptObservation(ref.attemptId, {
    ref, nodeIncarnation: 'remote', lastEventSeq: 100, state: 'idle', ownedWork: 'confirmed-stopped',
  })
  expect(recoverInputReads({ store, engine }, ticket.id)).toEqual(ticket)
  expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'execution_event_replay*'").get()).toBeUndefined()
})

it('recovers on an interrupted index write and rebuilds after losing the derived table', () => {
  const ticket = seed()
  const { ref, receipt, append } = attempt(ticket)
  receipt('legacy', 'turn-observed', ['input'])
  append({ kind: 'progress', text: 'working' })
  expect(recoverInputReads({ store, engine }, ticket.id)).toEqual(ticket)
  const rows = () => store.db.prepare('SELECT seq FROM execution_event_replay_v1 ORDER BY seq').all().map(r => r.seq)
  expect(rows()).toEqual([1, 2])
  append({ kind: 'turn.ended', turnId: 'legacy', status: 'completed' })
  receipt('actual', 'consumed', ['input'], later)
  store.db.exec(`CREATE TEMP TRIGGER fail_replay BEFORE INSERT ON execution_event_replay_v1
    WHEN NEW.seq = 4 BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END`)
  const result = recoverInputReads({ store, engine }, ticket.id)
  expect(result?.inputs[0]).toMatchObject({ readAt: later, readTurnId: 'actual' })
  expect(rows()).toEqual([1, 2])
  store.db.exec('DROP TRIGGER fail_replay')
  expect(store.execution.replay.inputEvents(ref, ['input']).map(e => e.seq)).toEqual([4])
  expect(rows()).toEqual([1, 2, 3, 4])
  store.db.exec('DROP TABLE execution_event_replay_v1')
  store.tickets.save(ticket)
  expect(recoverInputReads({ store, engine }, ticket.id)).toEqual(result)
  expect(rows()).toEqual([1, 3, 4])
  store.tickets.save(ticket)
  expect(fullReplay(ticket.id)).toEqual(result)
})

it.each(['command', 'legacy', 'stale'] as const)('settles the correct terminal turn without materializing progress: %s', async mode => {
  const ticket = seed('terminal', [])
  ticket.assignments[0]!.deliveredAt = later
  store.tickets.save(ticket)
  const { append, ref } = attempt(ticket)
  if (mode === 'command') {
    store.execution.recordCommand({ version: 1, commandId: 'submit', ref, kind: 'submit', ordinal: 2, issuedAt: at,
      turn: { id: 'wanted', inputs: [], mode: 'next-turn', providedThroughSeq: 0 } }, 'digest')
    store.execution.settleCommand('submit')
  }
  append({ kind: 'turn.ended', turnId: 'wanted', status: 'failed' }, later)
  append({ kind: 'result.candidate', turnId: 'wanted', content: [{ kind: 'text', text: 'superseded' }] }, later)
  append({ kind: 'result.candidate', turnId: 'wanted', content: [{ kind: 'text', text: 'right result' }] }, later)
  append({ kind: 'turn.ended', turnId: 'wanted', status: 'completed' }, later)
  if (mode !== 'legacy') append({ kind: 'user.input', turnId: 'another', text: 'other', inputIds: ['other'] }, at)
  append({ kind: 'result.candidate', turnId: 'another', content: [{ kind: 'text', text: 'wrong turn' }] }, later)
  append({ kind: 'progress', turnId: 'another', text: 'noise' }, later)
  const report = vi.spyOn(engine, 'report').mockReturnValue(ticket)
  const full = vi.spyOn(store.execution, 'readAllEvents')
  const errors = vi.fn()
  const ctx: HostedRecoveryContext = {
    store, engine, sessions: { relay: vi.fn() }, effects: { enqueue: vi.fn() },
    gateway: {
      inspect: vi.fn(), dispatch: vi.fn(), readEvents: vi.fn(), readTranscript: vi.fn(),
      reconcile: async () => ({ ref, disposition: 'terminal', evidence: [],
        observation: { ref, nodeIncarnation: 'local', state: 'terminal', lastEventSeq: 7, ownedWork: 'confirmed-stopped' } }),
    },
    runningTickets: new Set(), cancellingTickets: new Set(), closing: () => false,
    onError: errors, start: vi.fn(), startWatcher: vi.fn(), syncRecoveredActiveAttempt: vi.fn(),
  }
  await resumeHostedTickets(ctx)
  expect(errors).not.toHaveBeenCalled()
  expect(full).not.toHaveBeenCalled()
  expect(report).toHaveBeenCalledWith(ticket.id, mode === 'stale'
    ? { state: 'failed', summary: 'Hosted attempt terminated unexpectedly.' }
    : { state: 'waiting', summary: 'right result' })
  expect(store.execution.replay.userInputIds(ref)).toEqual(mode === 'legacy' ? [] : ['other'])
})

/** Opt-in benchmark: isolated Profile files and deterministic event sizes, no DSH processes or model calls. */
function workload(index: number) {
  const ctx = project(join(dir, 'profile-' + index + '.sqlite'))
  const db = ctx.store
  const ticket = seed('same-ticket', ['last'], db)
  const { receipt, append } = attempt(ticket, 1, 'same-ticket-active', db)
  const text = 'x'.repeat(512)
  db.atomic(() => {
    for (let i = 0; i < 10; i++) {
      const turnId = 'profile-' + index + '-turn-' + i
      receipt(turnId, 'consumed', [i === 9 ? 'last' : 'old-' + i])
      for (let n = 0; n < 198; n++) append({ kind: 'progress', turnId, text: text + n })
      append({ kind: 'turn.ended', turnId, status: 'completed' })
    }
    for (let i = 0; i < 8; i++) {
      const id = 'message-' + i
      db.triggers.save({ id, source: 'github', at, actor: ticket.mandate.actor, threads: [{ source: 'github', id }],
        text: 'fixture', human: true, meta: {} })
    }
  })
  const queue = new RouteQueue(db, () => {})
  async function dispatch(shared: boolean) {
    let active = 0, peak = 0
    const signal = new AbortController().signal
    await Promise.all(Array.from({ length: 8 }, (_, i) => queue.run({ triggerId: 'message-' + i, accept: true,
      ticketId: shared ? ticket.id : undefined }, signal, async () => {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 2))
      active--
    })))
    return peak
  }
  return { ctx, ticket, dispatch, append, receipt }
}

async function timed<T>(work: () => T | Promise<T>) {
  const cpu = process.cpuUsage()
  const start = performance.now()
  const value = await work()
  const elapsed = performance.now() - start
  const { system, user } = process.cpuUsage(cpu)
  return { value, metrics: { ms: elapsed, cpuMs: (system + user) / 1000, rssMiB: process.memoryUsage.rss() / 2 ** 20 } }
}

if (process.env.SUPERAGENT_REPLAY_BENCH === '1') {
  it.each([1, 5, 20])('profiles: %i (2,000 events and eight routing decisions each)', async size => {
    const projects: ReturnType<typeof workload>[] = []
    try {
      for (let i = 0; i < size; i++) projects.push(workload(i))
      const idleRssMiB = process.memoryUsage.rss() / 2 ** 20
      const restore = () => projects.forEach(({ ctx, ticket }) => ctx.store.tickets.save(ticket))
      const replay = () => projects.map(({ ctx, ticket }) => recoverInputReads(ctx, ticket.id))
      const baseline = () => projects.map(({ ctx, ticket }) => fullReplay(ticket.id, ctx))
      const initial = await timed(replay)
      const stages = ['full', 'incremental', 'settled', 'independent', 'shared'] as const
      const samples: Array<Record<typeof stages[number], typeof initial.metrics>> = []
      for (let i = 0; i < 7; i++) {
        restore()
        const full = await timed(baseline)
        restore()
        const incremental = await timed(replay)
        const settled = await timed(replay)
        expect(incremental.value).toEqual(full.value)
        expect(settled.value).toEqual(full.value)
        expect(initial.value).toEqual(full.value)
        const independent = await timed(() => Promise.all(projects.map(p => p.dispatch(false))))
        const shared = await timed(() => Promise.all(projects.map(p => p.dispatch(true))))
        expect(independent.value).toEqual(Array(size).fill(4))
        expect(shared.value).toEqual(Array(size).fill(1))
        samples.push({ full: full.metrics, incremental: incremental.metrics, settled: settled.metrics,
          independent: independent.metrics, shared: shared.metrics })
      }
      const median = (values: number[]) => Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!.toFixed(3))
      const metrics = Object.fromEntries(stages.map(stage => [stage, {
        ms: median(samples.map(s => s[stage].ms)), cpuMs: median(samples.map(s => s[stage].cpuMs)),
        rssMiB: median(samples.map(s => s[stage].rssMiB)),
      }]))
      for (const p of projects) {
        p.ticket = p.ctx.store.tickets.get(p.ticket.id)!
        p.ticket.inputs.push({ kind: 'trigger', id: 'tail', triggerId: 'tail', at: later, readAt: null })
        p.ctx.store.atomic(() => {
          for (let i = 0; i < 19; i++) p.append({ kind: 'progress', text: 'later-' + i })
          p.receipt('next', 'consumed', ['tail'], later)
        })
      }
      restore()
      const tail = await timed(replay)
      restore()
      expect(tail.value).toEqual(baseline())
      console.log(JSON.stringify({ size, idleRssMiB, firstReplay: initial.metrics, ...metrics, tail: tail.metrics }))
    } finally { projects.forEach(p => p.ctx.store.close()) }
  }, 60_000)
}
