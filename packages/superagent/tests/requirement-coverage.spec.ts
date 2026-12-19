import { describe, expect, it } from 'vitest'
import { canDeliverResult, canReviewReport, reportFreshness, UserError, type RequirementCheck } from '@superagent-studio/core'
import { setup } from './fixtures/review-gate.ts'

const criteria = ['修复登录超时', '保留登录后跳转', '增加回归用例']
const done = (item: RequirementCheck): RequirementCheck => ({ ...item, status: 'done', evidence: `验证通过 ${item.key}` })
const withdraw = (item: RequirementCheck, withdrawalTriggerId: string): RequirementCheck => ({
  ...item, status: 'withdrawn', evidence: '用户要求取消', withdrawalTriggerId,
})

describe('Worker requirement coverage', () => {
  it('keeps one assignment, seeds the criteria and refuses omitted, replaced or unverified work', () => {
    const { engine, current, ticketId, started } = setup(true, criteria)
    const seeded = current().coverage!
    expect(started).toEqual([seeded.assignmentId])
    expect(seeded.items.map(item => [item.key, item.criterion, item.requirement, item.status])).toEqual([
      ['criterion-1', 1, criteria[0], 'pending'], ['criterion-2', 2, criteria[1], 'pending'], ['criterion-3', 3, criteria[2], 'pending'],
    ])
    const items = seeded.items.map(done)
    const submit = (coverage: RequirementCheck[], coverageRevision = 1) => engine.report(ticketId, { state: 'ready', summary: 'ready', coverage, coverageRevision })
    for (const changes of [items.slice(1), [...items, items[1]!], [{ ...items[0]!, requirement: '其他任务' }, ...items.slice(1)],
      [{ ...items[0]!, key: 'other' }, ...items.slice(1)], [{ ...items[0]!, criterion: 2 }, ...items.slice(1)]]) {
      expect(() => submit(changes)).toThrow(new UserError('invalidCoverage'))
    }
    expect(() => submit(items, 0)).toThrow(new UserError('staleCoverage'))
    expect(() => submit([{ ...items[0]!, evidence: undefined }, ...items.slice(1)])).toThrow(new UserError('incompleteCoverage'))
    for (const state of ['ready', 'dropped'] as const) {
      expect(() => engine.report(ticketId, { state, summary: 'skip' })).toThrow(new UserError('incompleteCoverage'))
      expect(() => engine.report(ticketId, { state, summary: 'skip', coverage: seeded.items, coverageRevision: 1 })).toThrow(new UserError('incompleteCoverage'))
    }
    expect(current().coverage).toEqual(seeded)
    expect(current().assignments[0]?.report).toBeUndefined()
    const ready = submit(items)
    expect(canReviewReport(ready)).toBe(true)
    expect(canDeliverResult(ready)).toBe(false)
    expect(canDeliverResult(engine.reviewTicket(ticketId, 'approve'))).toBe(true)
  })

  it('holds a merged PR until the worker completes its own checklist even with review disabled', () => {
    const { engine, current, ticketId } = setup(false)
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    const items: RequirementCheck[] = [{ key: 'login', requirement: criteria[0]!, status: 'pending' },
      { key: 'return', requirement: criteria[1]!, status: 'blocked', evidence: '等待测试环境' }]
    const progress = (coverage: RequirementCheck[], coverageRevision: number) => engine.report(ticketId, { state: 'progress', summary: 'working', coverage, coverageRevision })
    const first = progress(items, 0).coverage
    expect(progress([...items].reverse(), 1).coverage).toEqual(first)
    expect(engine.report(ticketId, { state: 'progress', summary: 'heartbeat' }).coverage).toEqual(first)
    engine.threadClosed(pr, 'merged', current().updatedAt)
    expect(current().ended).toBeUndefined()
    expect(canDeliverResult(current())).toBe(false)
    expect(() => engine.report(ticketId, { state: 'ready', summary: 'merged', coverageRevision: 1, coverage: [done(items[0]!), items[1]!] }))
      .toThrow(new UserError('incompleteCoverage'))
    const ready = engine.report(ticketId, { state: 'ready', summary: 'fixed', coverageRevision: 1, coverage: items.map(done) })
    expect(ready.ended?.outcome).toBe('merged')
    expect(canDeliverResult(ready)).toBe(true)
  })

  it('preserves review for an independent question, then freezes each ready snapshot across rework', () => {
    const { engine, ticketId, followUp, current, started } = setup(true, criteria)
    const items = current().coverage!.items.map(done)
    const original = engine.report(ticketId, { state: 'ready', summary: 'v1', coverage: items, coverageRevision: 1 })
    const version = original.review!.reportVersion!
    followUp('question', true, { text: '怎么验证？' })
    const answer = { state: 'progress' as const, summary: '运行登录测试', answers: 'question' }
    expect(() => engine.report(ticketId, { ...answer, coverage: items, coverageRevision: 2 })).toThrow(new UserError('invalidCoverage'))
    expect(engine.report(ticketId, answer).review?.reportVersion).toBe(version)
    expect(canReviewReport(current())).toBe(true)
    engine.reviewTicket(ticketId, 'reject', '补充移动端验证', version)
    const rework = [...items, { key: 'mobile', requirement: '移动端验证', status: 'pending' as const }]
    engine.report(ticketId, { state: 'progress', summary: 'working', coverageRevision: 2, coverage: rework })
    const updated = engine.report(ticketId, { state: 'ready', summary: 'v2', coverageRevision: 3, coverage: rework.map(done) })
    expect(updated.assignments.at(-1)?.readyReports?.map(report => report.coverage?.length)).toEqual([3, 4])
    expect(updated.review?.reportVersion).not.toBe(version)
    followUp('correction')
    expect(reportFreshness(current())).toBe('pending')
    expect(started).toHaveLength(1)
    const progress = engine.report(ticketId, { state: 'progress', summary: 'further work', coverageRevision: 4, coverage: rework })
    expect(progress.review).toBeUndefined()
    expect(canReviewReport(progress)).toBe(false)
    expect(progress.assignments[0]?.readyReports?.[1]?.coverage?.at(-1)?.status).toBe('done')
  })

  it('requires a later, consumed and accepted human change before cancelling a requirement', () => {
    const { engine, ticketId, current, followUp, repo } = setup(true, ['任务 A'])
    const item = current().coverage!.items[0]!
    const progress = (id: string, coverageRevision = 1) => engine.report(ticketId, {
      state: 'progress', summary: 'changed', coverage: [withdraw(item, id)], coverageRevision,
    })
    const { assignmentId, inputId } = followUp('change', false, { text: '取消 A' })
    for (const id of ['t1', 'forged', 'change']) expect(() => progress(id)).toThrow(new UserError('invalidWithdrawal'))
    engine.inputsRead(ticketId, [inputId], undefined, { assignmentId, turnId: 'change' })
    expect(() => progress('change')).toThrow(new UserError('invalidWithdrawal'))
    engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: 'change', text: '收到' })
    const ticket = current(), input = ticket.inputs.find(i => i.id === inputId)!
    if (input.kind !== 'trigger') throw new Error('expected follow-up')
    input.context = true
    repo.tickets.save(ticket)
    expect(() => progress('change')).toThrow(new UserError('invalidWithdrawal'))
    delete input.context
    repo.tickets.save(ticket)
    expect(progress('change').coverage?.items[0]?.status).toBe('withdrawn')
    followUp('restore', true, { text: '继续做 A' })
    engine.report(ticketId, { state: 'progress', summary: '继续做', coverageRevision: 2, coverage: [item] })
    expect(() => progress('change', 3)).toThrow(new UserError('invalidWithdrawal'))
  })

  it('keeps a consumed withdrawal across attempts without admitting stale assignment reports', () => {
    const { engine, current, ticketId, followUp } = setup(true, ['任务 A', '任务 B'])
    const [first, second] = current().coverage!.items
    const { assignmentId } = followUp('cancel-b', true, { text: '只做 A' })
    const coverage = [done(first!), withdraw(second!, 'cancel-b')]
    const ready = engine.report(ticketId, { state: 'ready', summary: 'A 完成', coverageRevision: 1, coverage, processedTriggerIds: ['cancel-b'] })
    expect(canReviewReport(ready)).toBe(true)
    engine.reviewTicket(ticketId, 'reject', '复核 A', ready.review?.reportVersion)
    engine.report(ticketId, { state: 'progress', summary: '复核中' })
    engine.assignmentInterrupted(ticketId, assignmentId)
    const next = current().assignments.at(-1)!.id
    expect(next).not.toBe(assignmentId)
    engine.assignmentStarted(ticketId, next)
    const report = { state: 'ready' as const, summary: '已复核', coverageRevision: 2, coverage }
    expect(() => engine.report(ticketId, { ...report, assignmentId })).toThrow(new UserError('assignmentEnded'))
    const restored = engine.report(ticketId, { ...report, assignmentId: next })
    expect(restored.coverage).toMatchObject({ revision: 2, assignmentId: next, items: coverage })
    expect(canReviewReport(restored)).toBe(true)
  })
})
