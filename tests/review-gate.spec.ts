import { describe, expect, it, vi } from 'vitest'
import { canApproveClosedReport, canReviewReport, Engine, MemoryRepositories, UserError, ticketStage } from '../src/core/index.ts'
import type { Assessor, Executor, Outbox, Policy, SourceScope, Trigger } from '../src/core/index.ts'
import { ticketExecution } from '../src/executor/dsh.ts'
import { resultRelay } from '../src/app/notices.ts'
import { SettingsSchema } from '../src/policy.ts'

function setup(reviewGate = true) {
  const repo = new MemoryRepositories()
  const delivered: string[] = []
  const started: string[] = []
  const sent: string[] = []
  const executor: Executor = {
    start(_ticket, assignment) { started.push(assignment.id) },
    deliver(ticket) { delivered.push(ticket.id) },
    stop() {},
  }
  const assessor: Assessor = { request() {} }
  const outbox: Outbox = {
    send(msg) { sent.push(msg.id) },
    status(id) { return sent.includes(id) ? 'pending' : undefined },
    withdraw() {},
  }
  const scope: SourceScope = { scope: () => ({ listened: true, observed: false }) }
  const policy = (): Policy => ({
    version: 'v1',
    paused: false,
    evalTimeoutMs: 60_000,
    reviewGate,
    gate: () => ({
      admissible: true,
      strength: 'explicit',
      basis: { source: 'github', via: 'addressed', addressed: 'mention' },
    }),
    revalidate: () => true,
    admitsInferred: () => true,
  })
  let tick = 0
  const engine = new Engine({
    repo,
    scope,
    policy,
    assessor,
    executor,
    outbox,
    now: () => new Date(Date.parse('2026-12-01T00:00:00Z') + ++tick * 1000).toISOString(),
  })

  const trigger: Trigger = {
    id: 't1',
    source: 'github',
    threads: [{ source: 'github', id: '1' }],
    actor: { source: 'github', id: 'alice' },
    human: true,
    addressed: 'mention',
    at: '2026-12-01T00:00:00Z',
    text: '@bot fix bug',
    channel: { source: 'github', thread: 'github:1', address: { number: '1' } },
    meta: {},
  }
  engine.receive(trigger)
  engine.evaluateDue()
  const decision = engine.decide('t1', {
    kind: 'accept',
    title: 'Fix bug',
    scope: 'Fix the login bug',
    reason: 'explicit request',
    name: 'fix-bug',
  })
  const ticketId = decision.ticketId!
  const ticket = repo.tickets.get(ticketId)!
  engine.assignmentStarted(ticketId, ticket.assignments[0]!.id)
  return { engine, repo, ticketId, delivered, started, sent }
}

describe('Review Gate', () => {
  it.each(['merged', 'closed'] as const)('keeps pending evidence reviewable after a PR is %s and sends it only after approval', outcome => {
    const { engine, repo, ticketId, sent } = setup()
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    const reportVersion = engine.report(ticketId, { state: 'ready', summary: 'ready', artifactIds: ['screen'] }).review!.reportVersion!
    engine.threadClosed(pr, outcome, '2026-12-01T00:05:00Z')
    const held = repo.tickets.get(ticketId)!
    expect(held.follows?.[0]?.closed?.outcome).toBe(outcome)
    expect(held.ended).toBeUndefined()
    expect(canReviewReport(held)).toBe(true)
    expect(() => engine.reply({ purpose: 'result', text: 'early', ticketId, reportVersion })).toThrow(/review/i)
    expect(engine.reviewTicket(ticketId, 'approve', undefined, reportVersion).ended?.outcome).toBe(outcome)
    engine.reply({ purpose: 'result', text: 'reviewed', ticketId, reportVersion })
    expect(sent).toHaveLength(2)
  })

  it('waits for the first ready report when the PR merges before the worker reports', () => {
    const { engine, ticketId, repo } = setup()
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    engine.threadClosed(pr, 'merged', '2026-12-01T00:05:00Z')
    expect(repo.tickets.get(ticketId)!.ended).toBeUndefined()
    const ready = engine.report(ticketId, { state: 'ready', summary: 'done' })
    expect(ready.review?.state).toBe('pending')
    expect(engine.reviewTicket(ticketId, 'approve').ended?.outcome).toBe('merged')
  })

  it('holds a rejected text report through merge and a late read until the worker submits a new version', () => {
    const { engine, ticketId, repo, sent } = setup()
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    const first = engine.report(ticketId, { state: 'ready', summary: 'text only' }).review!.reportVersion!
    const rejected = engine.reviewTicket(ticketId, 'reject', 'include tests', first)
    expect(canReviewReport(rejected)).toBe(false)
    expect(ticketStage(rejected)).toEqual({ stage: 'working' })
    for (const reportVersion of [first, undefined]) {
      expect(() => engine.reviewTicket(ticketId, 'approve', undefined, reportVersion)).toThrow(/review/i)
      expect(() => engine.reviewTicket(ticketId, 'reject', 'again', reportVersion)).toThrow(/review/i)
      expect(() => engine.reply({ purpose: 'result', text: 'early', ticketId, reportVersion })).toThrow(/review/i)
    }
    expect(sent).toHaveLength(0)
    engine.threadClosed(pr, 'merged', '2026-12-01T00:05:00Z')
    expect(repo.tickets.get(ticketId)!.undelivered).toEqual(rejected.undelivered)
    const current = repo.tickets.get(ticketId)!
    current.inputs.push({ kind: 'trigger', id: 'late', triggerId: 't1', readAt: null, at: current.updatedAt })
    repo.tickets.save(current)
    engine.inputsRead(ticketId, ['late'])
    expect(repo.tickets.get(ticketId)!.ended).toBeUndefined()
    const second = engine.report(ticketId, { state: 'ready', summary: 'tests added' }).review!.reportVersion!
    expect(second).not.toBe(first)
    expect(() => engine.reviewTicket(ticketId, 'approve', undefined, first)).toThrow(/changed/)
    expect(engine.reviewTicket(ticketId, 'approve', undefined, second).ended?.outcome).toBe('merged')
    expect(engine.reply({ purpose: 'result', text: 'done', ticketId, reportVersion: second }).status).toBe('pending')
  })

  it.each(['merged', 'closed'] as const)('permits a single manual approval of a historical %s report, without reopening work', outcome => {
    const { engine, ticketId, repo, started, delivered, sent } = setup()
    const old = engine.report(ticketId, { state: 'ready', summary: 'earlier release', artifactIds: ['proof'] })
    const reportVersion = old.review!.reportVersion!
    old.ended = { by: 'executor', outcome, at: old.updatedAt }
    old.assignments[0]!.state = 'ended'
    repo.tickets.save(old)
    expect(canApproveClosedReport(old)).toBe(true)
    expect(() => engine.reviewTicket(ticketId, 'approve', undefined, reportVersion)).toThrow(/ended/)
    expect(() => engine.approveClosedReport(ticketId, 'obsolete')).toThrow(/changed/)
    const restored = engine.approveClosedReport(ticketId, reportVersion)
    expect(restored.ended).toEqual(old.ended)
    expect(restored.assignments).toEqual(old.assignments)
    expect(restored.reportReviews).toMatchObject([{ state: 'approved', reportVersion }])
    expect(started).toHaveLength(1)
    expect(delivered).toHaveLength(0)
    expect(() => engine.approveClosedReport(ticketId, reportVersion)).toThrow(/review/i)
    engine.reply({ purpose: 'result', text: 'verified', ticketId, reportVersion })
    expect(sent).toHaveLength(2)
  })

  it('does not use recovery to approve stopped tickets or a different report', () => {
    const { engine, ticketId, repo } = setup()
    const ready = engine.report(ticketId, { state: 'ready', summary: 'waiting' })
    const version = ready.review!.reportVersion!
    engine.stopTicket(ticketId)
    expect(() => engine.approveClosedReport(ticketId, version)).toThrow(/review/i)
    ready.ended = { by: 'executor', outcome: 'merged', at: ready.updatedAt }
    ready.review!.reportVersion = 'unrelated'
    repo.tickets.save(ready)
    expect(() => engine.approveClosedReport(ticketId, version)).toThrow(/review/i)
  })

  it('holds a ready report at pending review, rejects with worker feedback, and completes on approve', () => {
    const { engine, repo, ticketId, delivered } = setup(true)

    // 1. Worker reports ready -> held at pending review, ticket stays open.
    const afterReady = engine.report(ticketId, { state: 'ready', summary: 'Implemented fix' })
    expect(afterReady.ended).toBeUndefined()
    expect(afterReady.review?.state).toBe('pending')
    expect(ticketStage(afterReady)).toEqual({ stage: 'working' })

    // 2. Result reply is refused while review is pending.
    expect(() => engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toThrow(UserError)
    expect(() => engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toThrow(/review/i)

    // 3. Reject without note is refused; reject with note delivers rework feedback to worker.
    expect(() => engine.reviewTicket(ticketId, 'reject', '   ')).toThrow(/note/i)
    const afterReject = engine.reviewTicket(ticketId, 'reject', 'Add unit tests for edge case')
    expect(afterReject.review?.state).toBe('rejected')
    expect(afterReject.review?.note).toBe('Add unit tests for edge case')
    expect(afterReject.inputs.at(-1)).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Add unit tests for edge case'),
    })
    expect(delivered).toContain(ticketId)

    // 4. Worker reports ready again -> pending review again, and resultRelay flags review_pending.
    const readyAgain = engine.report(ticketId, { state: 'ready', summary: 'Added tests' })
    expect(readyAgain.review?.state).toBe('pending')
    expect(JSON.parse(resultRelay(readyAgain, 'ready', 'Added tests').text)).toMatchObject({ review_pending: true })

    // 5. Approve -> ends ticket as completed and allows result reply.
    const approved = engine.reviewTicket(ticketId, 'approve', 'Verified tests')
    expect(approved.review?.state).toBe('approved')
    expect(approved.ended?.outcome).toBe('completed')
    expect(engine.reply({ purpose: 'result', ticketId, reportVersion: approved.review?.reportVersion, text: 'Fixed and tested.' }).status).toBe('pending')
    expect(repo.tickets.get(ticketId)?.ended?.outcome).toBe('completed')
  })

  it('transitions a PR-backed ticket to person/review upon approval without ending it early', () => {
    const { engine, ticketId } = setup(true)
    engine.bindThread(ticketId, { source: 'github', id: '42' }, true)

    const afterReady = engine.report(ticketId, { state: 'ready', summary: 'Opened PR #42' })
    expect(afterReady.review?.state).toBe('pending')
    expect(ticketStage(afterReady)).toEqual({ stage: 'working' })

    const approved = engine.reviewTicket(ticketId, 'approve')
    expect(approved.ended).toBeUndefined()
    expect(approved.review?.state).toBe('approved')
    expect(ticketStage(approved)).toEqual({ stage: 'person', action: 'review' })
    expect(engine.reply({ purpose: 'result', ticketId, reportVersion: approved.review?.reportVersion, text: 'PR #42 is ready for review.' }).status).toBe('pending')
  })

  it('delivers the same wording for different text reports but only once per version', () => {
    const { engine, ticketId, sent } = setup()
    engine.bindThread(ticketId, { source: 'github', id: '42' }, true)
    const submit = () => {
      const version = engine.report(ticketId, { state: 'ready', summary: 'fixed' }).review!.reportVersion!
      engine.reviewTicket(ticketId, 'approve', undefined, version)
      return version
    }
    const reply = (reportVersion?: string, text = 'Fixed') => engine.reply({ purpose: 'result', ticketId, reportVersion, text })
    const first = submit()
    const original = reply(first)
    expect(reply(first, 'Longer explanation')).toMatchObject({ reused: true, id: original.id })
    const second = submit()
    expect(() => reply()).toThrow(new UserError('reviewVersionStale'))
    expect(() => reply(first)).toThrow(new UserError('reviewVersionStale'))
    expect(reply(second).id).not.toBe(original.id)
    expect(sent).toHaveLength(2)
  })

  it('gates answers to ready reports, invalidates replaced answers, and never copies evidence to the answer channel', () => {
    const { engine, ticketId, sent } = setup()
    engine.bindThread(ticketId, { source: 'github', id: '42' }, true)
    const answer = (reportVersion?: string, text = 'Fixed') => engine.reply({ purpose: 'answer', triggerId: 't1', reportVersion, text })
    const first = engine.report(ticketId, { state: 'ready', summary: 'v1', answers: 't1' }).review!.reportVersion!
    expect(() => answer()).toThrow(new UserError('reviewPending'))
    expect(() => answer(first)).toThrow(new UserError('reviewPending'))
    engine.reviewTicket(ticketId, 'reject', 'rework', first)
    expect(() => answer(first)).toThrow(new UserError('reviewRejected'))
    const second = engine.report(ticketId, { state: 'ready', summary: 'v2' }).review!.reportVersion!
    engine.reviewTicket(ticketId, 'approve', undefined, second)
    expect(() => answer(first)).toThrow(new UserError('reviewVersionStale'))
    expect(() => answer(second)).toThrow(new UserError('reviewVersionStale'))
    expect(() => answer()).toThrow(new UserError('noAnswer'))
    const third = engine.report(ticketId, { state: 'ready', summary: 'v3', answers: 't1', artifactIds: ['proof'] }).review!.reportVersion!
    engine.reviewTicket(ticketId, 'approve', undefined, third)
    expect(() => answer(first)).toThrow(new UserError('reviewVersionStale'))
    expect(() => answer()).toThrow(new UserError('reviewVersionStale'))
    const reply = answer(third)
    expect(answer(third, 'new wording')).toMatchObject({ id: reply.id, reused: true })
    expect(sent).toHaveLength(1)
    engine.reply({ purpose: 'result', ticketId, reportVersion: third, text: 'Fixed' })
    expect(sent).toHaveLength(3)
  })

  it('keeps independent answers available during a review and supports old unversioned ready reports', () => {
    const { engine, ticketId, repo } = setup()
    engine.report(ticketId, { state: 'progress', summary: 'Yes', answers: 't1' })
    const pending = engine.report(ticketId, { state: 'ready', summary: 'v1' })
    expect(engine.reply({ purpose: 'answer', triggerId: 't1', text: 'Yes' }).reused).toBe(false)
    const legacy = repo.tickets.get(ticketId)!
    delete legacy.assignments[0]!.report!.version
    delete legacy.review!.reportVersion
    repo.tickets.save(legacy)
    engine.reviewTicket(ticketId, 'approve')
    expect(() => engine.reply({ purpose: 'result', ticketId, text: 'Done', reportVersion: pending.review?.reportVersion })).toThrow(/changed/)
    expect(engine.reply({ purpose: 'result', ticketId, text: 'Done' }).reused).toBe(false)
    expect(engine.reply({ purpose: 'result', ticketId, text: 'Done' }).reused).toBe(true)
  })

  it('persists structured acceptanceCriteria on the ticket and renders them into worker execution', () => {
    const { engine, repo } = setup(true)
    const t2: Trigger = {
      id: 't2',
      source: 'github',
      threads: [{ source: 'github', id: '2' }],
      actor: { source: 'github', id: 'alice' },
      human: true,
      addressed: 'mention',
      at: '2026-12-01T00:05:00Z',
      text: '@bot add login',
      channel: { source: 'github', thread: 'github:2', address: { number: '2' } },
      meta: {},
    }
    engine.receive(t2)
    engine.evaluateDue()
    const criteria = ['Add /login route', 'Cover invalid password with unit test']
    const decision = engine.decide('t2', {
      kind: 'accept',
      title: 'Add login',
      scope: 'Add login route and tests',
      reason: 'explicit request',
      name: 'add-login',
      acceptanceCriteria: criteria,
    })
    const ticket = repo.tickets.get(decision.ticketId!)!
    expect(ticket.acceptanceCriteria).toEqual(criteria)
    const exec = ticketExecution(ticket, {
      kind: 'accept',
      title: 'Add login',
      scope: 'Add login route and tests',
      reason: 'explicit',
      name: 'add-login',
      acceptanceCriteria: criteria,
    }, SettingsSchema.parse({}), '/tmp/state')
    expect(exec.assignment).toContain('Acceptance criteria:')
    expect(exec.assignment).toContain('- Add /login route')
    expect(exec.assignment).toContain('- Cover invalid password with unit test')
  })
})


it('refuses an old review and binds result and attachment receipts to the accepted report', () => {
  const { engine, ticketId, sent } = setup()
  const first = engine.report(ticketId, { state: 'ready', summary: 'first', artifactIds: ['artifact-one'] })
  const second = engine.report(ticketId, { state: 'ready', summary: 'second', artifactIds: ['artifact-two'], commitSha: 'a'.repeat(40) })
  expect(() => engine.reviewTicket(ticketId, 'approve', undefined, first.review?.reportVersion)).toThrow(/changed/)
  expect(() => engine.reviewTicket(ticketId, 'approve')).toThrow(/changed/)
  const reportVersion = second.review?.reportVersion
  expect(engine.reviewTicket(ticketId, 'approve', undefined, reportVersion).review).toMatchObject({ state: 'approved', reportVersion })
  expect(() => engine.reply({ purpose: 'result', text: 'obsolete', ticketId, reportVersion: first.review?.reportVersion })).toThrow(/changed/)
  const before = sent.length
  const result = engine.reply({ purpose: 'result', text: 'Done', ticketId, reportVersion })
  expect(sent.length - before).toBe(2)
  expect(engine.reply({ purpose: 'result', text: 'Same outcome', ticketId, reportVersion }).id).toBe(result.id)
})
