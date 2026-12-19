import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Ticket } from '@superagent-studio/core'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { Watchdog } from '../src/app/watchdog.ts'
import { SemanticWatchdog, currentDiagnosis } from '../src/app/watchdog/semantic.ts'
import type { Stream } from '../src/app/watchdog/diagnosis.ts'

const base = Date.parse('2026-01-03T00:00:00Z')
const minute = 60_000
const at = (n: number) => new Date(base + n * minute).toISOString()
const owner = { profileId: 'profile', controllerId: 'control' }
const scope = { ...owner, ticketId: 't', assignmentId: 'a', nodeId: 'node' }
const ref = { scope, runId: 'run', attemptId: 'attempt', fence: 1, attemptNumber: 1 }
const model = { provider: 'test', model: 'observer' }
const empty = { active: [], recent: [], lastPatrolAt: at(60) }
const requests: GenerateOptions[] = []
let folder: string, store: Store, clock: number, allowed: boolean
let ticket: Ticket, observer: SemanticWatchdog
const configure = (dailyLimit = 12, enabled = true, watchdogMinutes = 10) => store.saveSettings({ executor: {
  semanticWatchdog: { model, enabled, dailyLimit }, watchdogMinutes,
} })
const open = () => new Store(join(folder, 'db.sqlite'))
const inspect = () => observer.patrol(store.tickets.open(), empty)
const result = () => currentDiagnosis(store, store.tickets.get('t')!, owner)
const verdict = (category: string, ...evidence: string[]) => ({ category, evidence, reason: '依据最近执行情况', suggestion: '核对检查进度' })
const mock = (output: unknown, before?: () => void): Stream => async function* (options): AsyncGenerator<StreamChunk> {
  requests.push(options)
  before?.()
  yield { type: 'text-delta', index: 0, text: typeof output === 'string' ? output : JSON.stringify(output) }
  yield { type: 'usage', usage: { inputTokens: 125, outputTokens: 40, cacheReadTokens: 8 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
function create(stream: Stream = mock(verdict('progress', 'report'))) {
  return new SemanticWatchdog({ store, ...owner, stream, now: () => clock, paused: () => false, authorized: () => allowed,
    report() { throw new Error('unexpected diagnostic error') } })
}
function remote(profileId = owner.profileId) {
  const current = { ...ref, scope: { ...scope, profileId } }
  const target = { id: 'target', nodeId: 'node', placement: 'remote' as const, providerId: 'codex', runtimeId: 'codex', configRevision: '1' }
  store.execution.saveRun({ runId: ref.runId, scope: current.scope, target, createdAt: at(0), configDigest: '1' })
  store.execution.saveAttempt({ ...current, createdAt: at(0), nodeIncarnation: 'one', adapterVersion: '1',
    observation: { ref: current, nodeIncarnation: 'one', state: 'running', ownedWork: 'active', lastEventSeq: 4 } })
}

beforeEach(() => {
  requests.length = 0
  folder = mkdtempSync(join(tmpdir(), 'semantic-'))
  store = open()
  clock = base + 60 * minute
  allowed = true
  ticket = { id: 't', title: '构建', origin: { triggerId: 't0', triggerIds: ['t0'] }, decisionId: 'd', channels: [],
    createdAt: at(0), updatedAt: at(59), mandate: { actor: { source: 'chat', id: 'someone' }, strength: 'explicit',
      policyVersion: 'p', basis: { via: 'addressed', addressed: 'direct' }, scope: '验证构建' }, acceptanceCriteria: ['100 个分片通过'],
    assignments: [{ id: 'a', createdAt: at(0), state: 'running', report: { state: 'progress', at: at(59), summary: '20/100' } }],
    inputs: [], undelivered: [] }
  store.tickets.save(ticket)
  configure()
  observer = create()
})
afterEach(async () => {
  await observer.stop()
  store.close()
  rmSync(folder, { recursive: true, force: true })
  vi.useRealTimers()
})

it('samples even fresh reports on a long build, retaining bounded deltas and cost without waking an agent', async () => {
  const relay = vi.fn()
  let task: Promise<void> | undefined
  const watchdog = new Watchdog({ store, paused: () => false, now: () => clock, relay,
    onPatrol: (tickets, state) => { task = observer.patrol(tickets, state) } })
  expect(watchdog.tick()).toEqual([])
  await task
  expect(requests[0]).toMatchObject({ ...model, tools: [], maxTokens: 600, sessionId: expect.stringMatching(/^watchdog-/) })
  expect(result()).toMatchObject({ category: 'progress', usage: { inputTokens: 125, outputTokens: 40, cacheReadTokens: 8 } })
  expect(relay).not.toHaveBeenCalled()
  ticket.assignments[0]!.report = { state: 'progress', at: at(89), summary: '80/100' }
  store.tickets.save(ticket)
  expect(result()).toBeUndefined()
  clock += 30 * minute
  watchdog.tick()
  await task
  expect(requests[1]?.sessionId).not.toBe(requests[0]?.sessionId)
  expect(JSON.stringify(requests[1]?.messages)).toContain('20/100')
  expect(JSON.stringify(requests[1]?.messages)).toContain('80/100')
  expect(store.tickets.get('t')).toEqual(ticket)
})

it('binds a divergence to the accepted change and observed work, excluding context-only messages and credentials', async () => {
  for (const [id, text] of [['change', '改用 B\nToken=hidden-value'], ['context', 'unrelated-context']] as const) {
    store.triggers.save({ id, actor: ticket.mandate.actor, threads: [{ id: 'x', source: 'chat' }], source: 'chat', human: true,
      at: at(40), text, meta: { password: 'another-secret' } })
    ticket.inputs.push({ id, kind: 'trigger', triggerId: id, human: true, at: at(40), disposition: 'accepted',
      ...(id === 'context' ? { context: true } : {}) })
  }
  ticket.assignments[0]!.report!.summary = '仅验证 A'
  store.tickets.save(ticket)
  observer = create(mock(verdict('diverged', 'change:change', 'report')))
  await inspect()
  expect(result()?.category).toBe('diverged')
  const body = JSON.stringify(requests[0])
  expect(body).toContain('改用 B')
  expect(body).not.toMatch(/hidden-value|unrelated-context|another-secret|someone/)
  expect(store.tickets.get('t')).toEqual(ticket)
})

it('compares repeated failures only on the current Attempt and never retries the worker', async () => {
  remote()
  store.set(KV.hosted.observations('older'), [{ seq: 1, at: at(8), type: 'warning', digest: 'wrong-attempt' }])
  store.set(KV.hosted.observations(ref.attemptId), [3, 4].map(seq => ({ seq, at: at(seq * 10), type: 'progress',
    tool: 'command', status: 'error', exitCode: 1, digest: 'same-command' })))
  observer = create(mock(verdict('stalled', 'event:3', 'event:4')))
  await inspect()
  expect(result()?.category).toBe('stalled')
  expect(JSON.stringify(requests)).not.toContain('wrong-attempt')
  expect(store.execution.getRunByAssignment('a')?.currentAttemptId).toBe(ref.attemptId)
  expect(store.execution.listRecoverableCommands()).toEqual([])
})

it('keeps the latest covered requirement and related original message in the comparison', async () => {
  for (const [id, text] of [['batch', '移动端也需验证'], ['b', '改用 B\n路径 H:\\private\\document.md\n路径 /home/private/report.md']] as const) {
    store.triggers.save({ id, actor: ticket.mandate.actor, threads: [{ id: 'x', source: 'chat' }], source: 'chat', human: true,
      at: at(20), text, meta: {} })
  }
  ticket.origin.triggerIds.push('batch')
  ticket.inputs.push({ id: 'b', kind: 'trigger', triggerId: 'b', human: true, at: at(20), deliveredTo: 'a', readAt: at(21), disposition: 'accepted' })
  ticket.assignments[0]!.readyReports = [{ state: 'ready', summary: 'B', at: at(30), coveredInputIds: ['b'] }]
  ticket.assignments[0]!.report!.summary = '仅验证 A'
  store.tickets.save(ticket)
  observer = create(mock(verdict('diverged', 'change:b', 'report')))
  await inspect()
  expect(result()?.category).toBe('diverged')
  const body = JSON.stringify(requests[0]?.messages)
  expect(body).toContain('改用 B')
  expect(body).toContain('移动端也需验证')
  expect(body).not.toContain('private')
})

it('does not treat a pending message as an accepted change or reuse model context after a settings revision', async () => {
  ticket.inputs.push({ id: 'b', kind: 'trigger', triggerId: 'b', human: true, at: at(20), disposition: 'pending' })
  store.tickets.save(ticket)
  observer = create(mock(verdict('diverged', 'change:b', 'report')))
  await inspect()
  expect(result()?.issue).toBe('invalid')
  ticket.assignments[0]!.report!.summary = '80/100'
  store.tickets.save(ticket)
  configure(11)
  clock += 30 * minute
  await inspect()
  expect(JSON.stringify(requests[1]?.messages)).not.toContain('20/100')
})

it('ignores a status heartbeat but invalidates an inspection on a new tool result', async () => {
  remote()
  const name = KV.hosted.observations('attempt')
  store.set(name, [{ seq: 4, at: at(50), type: 'progress', tool: 'command', status: 'running' }])
  observer = create(mock(verdict('progress', 'event:4'), () => {
    store.set(name, [...store.get(name)!, { seq: 5, at: at(60), type: 'attempt.status', status: 'running' }])
  }))
  await inspect()
  expect(result()?.category).toBe('progress')
  store.set(name, [...store.get(name)!, { seq: 6, at: at(61), type: 'progress', tool: 'command', status: 'done' }])
  expect(result()).toBeUndefined()
  clock += 30 * minute
  observer = create(mock(verdict('progress', 'event:6'), () => {
    store.set(name, [...store.get(name)!, { seq: 7, at: at(90), type: 'artifact' }])
  }))
  await inspect()
  expect(store.get(KV.watchdog.diagnostic('t'))?.result).toBeUndefined()
})

it('diagnoses overdue human input as waiting, with no external delivery', async () => {
  ticket.attention = { id: 'q', at: at(-100), question: '选哪个分支？' }
  store.tickets.save(ticket)
  const patrol = new Watchdog({ store, now: () => clock, paused: () => false, relay: vi.fn() })
  patrol.tick()
  observer = create(mock(verdict('waiting', 'question:q')))
  await observer.patrol([ticket], patrol.status!)
  expect(result()?.category).toBe('waiting')
  expect(store.receipts.forTicket('t')).toEqual([])
})

it('keeps worker claims separate from verified facts and rejects a claim alone as proof of progress', async () => {
  ticket.coverage = { assignmentId: 'a', updatedAt: at(40), items: [{ key: 'private-key-id', criterion: 1, status: 'done',
    requirement: '验证分片\npassword=private-secret', evidence: '检查通过\n报告 /private/record\nhttps://private.example/test' }] }
  store.tickets.save(ticket)
  observer = create(mock(verdict('progress', 'coverage:1')))
  await inspect()
  expect(result()?.issue).toBe('invalid')
  expect(requests[0]?.system).toContain('unverified worker claims')
  const body = JSON.stringify(requests[0]?.messages)
  for (const part of ['coverage:1', 'worker-claim', '验证分片', '检查通过']) expect(body).toContain(part)
  expect(body).not.toContain('private')
  ticket.coverage.items[0]!.status = 'pending'
  store.tickets.save(ticket)
  expect(result()).toBeUndefined()
})

it.each([8, 9])('skips an oversized or incomplete checklist of %i claims before spending budget', async count => {
  ticket.coverage = { assignmentId: 'a', updatedAt: at(40), items: Array.from({ length: count }, (_, i) => ({
    key: `c${i}`, status: 'pending' as const, requirement: count === 8 ? '检查'.repeat(70) : '测试', evidence: count === 8 ? '证据'.repeat(90) : '',
  })) }
  store.tickets.save(ticket)
  await inspect()
  expect(result()).toMatchObject({ category: 'insufficient', issue: 'incomplete' })
  expect(requests).toHaveLength(0)
  expect(store.get(KV.watchdog.starts)).toBeUndefined()
})

it('does not spend a call or diagnose a disconnected worker as stalled', async () => {
  remote()
  ticket.coverage = { assignmentId: 'a', updatedAt: at(0), items: [{ key: 'one', requirement: 'Verify', status: 'pending' }] }
  store.tickets.save(ticket)
  const patrol = new Watchdog({ store, paused: () => false, now: () => clock, relay: vi.fn() })
  store.set(KV.hosted.outages('attempt'), [{ id: 'outage', since: at(30), level: 1, failures: 3 }])
  expect(patrol.tick(true)).toEqual([])
  await inspect()
  expect(result()).toMatchObject({ category: 'insufficient', issue: 'offline' })
  expect(requests).toHaveLength(0)
  expect(store.get(KV.watchdog.starts)).toBeUndefined()
  store.set(KV.hosted.outages('attempt'), [{ id: 'outage', since: at(30), level: 1, failures: 3, recoveredAt: at(61) }])
  expect(result()).toBeUndefined()
  clock += 2 * minute
  expect(patrol.tick(true)).toEqual([])
  clock += 30 * minute
  expect(patrol.tick(true)).toMatchObject([{ kind: 'coverage_stalled', attemptId: ref.attemptId }])
})

it('treats an unconfirmed next turn on an idle node as insufficient evidence without spending a call', async () => {
  remote()
  const attempt = store.execution.getAttempt(ref.attemptId)!
  store.execution.updateAttemptObservation(ref.attemptId, { ...attempt.observation, state: 'idle', ownedWork: 'confirmed-stopped' })
  ticket.inputs.push({ id: 'next', kind: 'text', at: at(43), text: 'another turn' })
  ticket.undelivered.push('next')
  store.tickets.save(ticket)
  store.set(KV.hosted.deliveryWait('a'), { ticketId: 't', assignmentId: 'a', nodeId: 'node', attemptId: ref.attemptId,
    since: at(45), at: at(55), reason: 'node unavailable' })
  await inspect()
  expect(requests).toHaveLength(0)
  expect(result()).toMatchObject({ category: 'insufficient', issue: 'offline' })
  store.delete(KV.hosted.deliveryWait('a'))
  expect(result()).toBeUndefined()
})

it('skips unauthorized, foreign, paused by interval, or disabled work', async () => {
  store.saveSettings({})
  await inspect()
  configure(12, true, 0)
  await inspect()
  configure()
  allowed = false
  await inspect()
  allowed = true
  remote('other-profile')
  await inspect()
  expect(requests).toHaveLength(0)
  expect(store.get(KV.watchdog.diagnostic('t'))).toBeUndefined()
})

it('applies one rolling budget and a ticket cooldown across restart and model changes', async () => {
  configure(1)
  await Promise.all([inspect(), inspect()])
  await observer.stop()
  store.close()
  store = open()
  observer = create()
  configure(2)
  clock += 29 * minute
  await inspect()
  expect(requests).toHaveLength(1)
  clock += minute
  await inspect()
  clock += 31 * minute
  await inspect()
  expect(requests).toHaveLength(2)
  clock = base + (60 + 1440) * minute
  await inspect()
  expect(requests).toHaveLength(3)
})

it.each(['change', 'stop', 'assignment', 'cancel', 'policy', 'mandate'])('drops stale output after %s', async kind => {
  remote()
  observer = create(mock(verdict('progress', 'report'), () => {
    if (kind === 'change') ticket.inputs.push({ id: 'new', kind: 'text', at: at(60), text: 'B' })
    if (kind === 'stop') ticket.ended = { at: at(60), outcome: 'stopped', by: 'human' }
    if (kind === 'assignment') ticket.assignments.push({ id: 'b', createdAt: at(60), state: 'running' })
    if (kind === 'cancel') store.execution.markAttemptCancelled(ref, 'stop')
    if (kind === 'policy') configure(8)
    if (kind === 'mandate') allowed = false
    store.tickets.save(ticket)
  }))
  await inspect()
  expect(store.get(KV.watchdog.starts)).toHaveLength(1)
  expect(store.get(KV.watchdog.diagnostic('t'))?.result).toBeUndefined()
})

it.each([JSON.stringify(verdict('progress', 'event:999')), JSON.stringify(verdict('stalled', 'report')),
  JSON.stringify({ ...verdict('progress', 'report'), approve: true }), 'retry()', 'x'.repeat(5000)])('rejects invalid or unsupported output %#', async text => {
  observer = create(mock(text))
  await inspect()
  expect(result()).toMatchObject({ category: 'insufficient', issue: 'invalid' })
  expect(store.tickets.get('t')).toEqual(ticket)
})

it('isolates model failure and bounds a non-cooperative stream on timeout and shutdown', async () => {
  vi.useFakeTimers()
  observer = create(() => { throw new Error('private provider error') })
  await inspect()
  expect(result()?.issue).toBe('unavailable')
  expect(JSON.stringify(result())).not.toContain('private provider error')
  const signals: AbortSignal[] = []
  observer = create(async function* (options) { signals.push(options.signal!); await new Promise(() => {}) })
  clock += 30 * minute
  const task = inspect()
  await vi.advanceTimersByTimeAsync(30_000)
  await task
  expect(result()?.issue).toBe('timeout')
  clock += 30 * minute
  const next = inspect()
  await observer.stop()
  await next
  expect(signals.map(item => item.aborted)).toEqual([true, true])
  expect(result()).toBeUndefined()
})
