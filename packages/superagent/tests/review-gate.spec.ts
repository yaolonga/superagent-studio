import { describe, expect, it, vi } from 'vitest'
import { canApproveClosedReport, canDeliverResult, canReviewReport, legacyCoveredInputIds, reportFreshness, UserError, ticketStage } from '@superagent-studio/core'
import type { Trigger } from '@superagent-studio/core'
import { ticketExecution } from '../src/executor/dsh.ts'
import { resultRelay } from '../src/app/notices.ts'
import { panelStage } from '../src/app/views/tickets.ts'
import { SettingsSchema } from '../src/policy.ts'
import { setup } from './fixtures/review-gate.ts'

describe('Review Gate', () => {
  it('carries proven legacy coverage forward without treating a later follow-up as part of that report', () => {
    const { engine, ticketId, repo, current, followUp } = setup()
    const initial = engine.report(ticketId, { state: 'ready', summary: 'legacy result' })
    const ticket = current()
    const assignment = ticket.assignments[0]!
    const originalAt = initial.assignments[0]!.report!.at
    const originalTime = Date.parse(originalAt)
    const before = (ms: number) => new Date(originalTime - ms).toISOString()
    const legacyReport = { state: 'ready' as const, summary: 'legacy result', at: originalAt }
    assignment.createdAt = before(8_000)
    assignment.startedAt = before(7_000)
    assignment.report = legacyReport
    assignment.readyReports = [structuredClone(legacyReport)]
    assignment.deliveredAt = before(2_000)
    ticket.inputs.push({ kind: 'trigger', id: 'legacy-input', triggerId: 'legacy-change', human: true,
      at: before(5_000), deliveredAt: before(3_000), deliveredTo: assignment.id, readAt: before(1_000) })
    repo.tickets.save(ticket)

    const { inputId: laterInputId } = followUp('later-change')
    const withFollowUp = current()
    const later = withFollowUp.inputs.find(input => input.id === laterInputId)!
    if (later.kind === 'trigger') delete later.disposition
    repo.tickets.save(withFollowUp)
    const migrated = legacyCoveredInputIds(withFollowUp)
    expect(migrated).toContain('legacy-input')
    expect(migrated).not.toContain(laterInputId)
    expect(reportFreshness(withFollowUp)).toBe('pending')

    const next = engine.report(ticketId, { state: 'ready', summary: 'updated result', processedTriggerIds: ['later-change'] })
    const ready = next.assignments[0]!.report!
    expect(ready.coveredInputIds).toEqual(['legacy-input', laterInputId])
    expect(next.assignments[0]!.readyReports?.[0]?.at).toBe(originalAt)
    expect(reportFreshness(next)).toBe('current')
    const amended = engine.report(ticketId, { state: 'ready', summary: 'amended wording' })
    expect(amended.assignments[0]!.report!.coveredInputIds).toEqual(['legacy-input', laterInputId])
  })

  it('does not infer legacy coverage across Assignment boundaries or tied timestamps', () => {
    const { engine, ticketId, repo, current } = setup()
    const initial = engine.report(ticketId, { state: 'ready', summary: 'old result' })
    const ticket = current()
    const prior = ticket.assignments[0]!
    const reportAt = Date.parse(initial.assignments[0]!.report!.at)
    const at = (ms: number) => new Date(reportAt + ms).toISOString()
    const legacyReport = { state: 'ready' as const, summary: 'old result', at: at(0) }
    prior.report = legacyReport
    prior.readyReports = [structuredClone(legacyReport)]
    prior.endedAt = at(1_000)
    prior.state = 'ended'
    const nextAssignment = { id: 'new-assignment', state: 'running' as const, createdAt: at(2_000), startedAt: at(2_001) }
    ticket.assignments.push(nextAssignment)
    ticket.inputs.push(
      { kind: 'trigger', id: 'stale-read', triggerId: 'stale', human: true, at: at(-2_000), readAt: at(-500), deliveredTo: nextAssignment.id },
      { kind: 'trigger', id: 'same-time', triggerId: 'same-time', human: true, at: at(0), readAt: at(0), deliveredTo: prior.id },
      { kind: 'trigger', id: 'untouched', triggerId: 'untouched', human: true, at: at(-1_000) },
      { kind: 'trigger', id: 'waiting', triggerId: 'waiting', human: true, at: at(-1_000), deliveredAt: at(-500) },
    )
    ticket.undelivered.push('waiting')
    repo.tickets.save(ticket)

    expect(legacyCoveredInputIds(current())).toEqual([])
  })

  it('replays only unresolved changes and keeps a previous report from covering a newly accepted input', () => {
    const { engine, ticketId, current, followUp } = setup()
    const done = followUp('done')
    engine.report(ticketId, { state: 'ready', summary: 'v1', processedTriggerIds: ['done'] })
    const more = followUp('more')
    engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: 'more', text: 'On it' })
    engine.assignmentInterrupted(ticketId, more.assignmentId)
    const next = current().assignments.at(-1)!.id
    expect(current().undelivered).toContain(more.inputId)
    expect(current().undelivered).not.toContain(done.inputId)
    engine.assignmentStarted(ticketId, next)
    engine.inputsDelivered(ticketId, next, current().undelivered)
    const early = engine.report(ticketId, { state: 'ready', summary: 'v2' })
    expect(early.assignments.at(-1)!.report!.coveredInputIds).toEqual([done.inputId])
    expect(reportFreshness(early)).toBe('superseded')
    engine.inputsRead(ticketId, [more.inputId], undefined, { assignmentId: next, turnId: 'new' })
    const final = engine.report(ticketId, { state: 'ready', summary: 'v3' })
    expect(final.assignments.at(-1)!.report!.coveredInputIds).toEqual([done.inputId, more.inputId])
    expect(reportFreshness(final)).toBe('current')
  })

  it('keeps a released input and its withheld result separate from new work after reopening', () => {
    const { engine, ticketId, current, repo, followUp } = setup(false)
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    const original = engine.report(ticketId, { state: 'ready', summary: 'v1' }).assignments[0]!.report!
    const prior = followUp('release', false)
    engine.threadClosed(pr, 'merged', current().updatedAt)
    expect(current().ended?.outcome).toBe('merged')
    expect(current().assignments[0]!.withheldReportVersion).toBe(original.version)
    expect(repo.threads.get('github:1')?.pending).toEqual(['release'])
    engine.receive({ ...repo.triggers.get('t1')!, id: 'resume', text: 'Another change' })
    const next = current().assignments.at(-1)!.id
    expect(next).not.toBe(prior.assignmentId)
    engine.assignmentStarted(ticketId, next)
    engine.inputsDelivered(ticketId, next, current().undelivered)
    const resumed = current().inputs.find(input => input.kind === 'trigger' && input.triggerId === 'resume')!
    engine.inputsRead(ticketId, [resumed.id], undefined, { assignmentId: next, turnId: 'reopened' })
    expect(() => engine.report(ticketId, { state: 'ready', summary: 'wrong', processedTriggerIds: ['release'] })).toThrow(new UserError('inputNotDecidable'))
    expect(reportFreshness(current())).toBe('pending')
    const done = engine.report(ticketId, { state: 'ready', summary: 'v2', processedTriggerIds: ['resume'] })
    expect(done.ended?.outcome).toBe('merged')
    expect(done.assignments.at(-1)!.report!.coveredInputIds).toEqual([resumed.id])
    expect(done.inputs.find(input => input.id === prior.inputId)).toMatchObject({ disposition: 'released' })
    expect(() => engine.reply({ ticketId, purpose: 'result', text: 'v1', reportVersion: original.version })).toThrow(new UserError('reviewVersionStale'))
  })

  it('holds a ready version across delivery, idle and a closed PR until an explicit unaffected disposition', () => {
    const { engine, ticketId, current, followUp } = setup()
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    const ready = engine.report(ticketId, { state: 'ready', summary: 'v1', answers: 't1' })
    const reportVersion = ready.review!.reportVersion!
    expect(panelStage(current(), false)).toEqual({ stage: 'working' })
    expect(panelStage(current(), true)).toEqual({ stage: 'person', action: 'review' })
    const { assignmentId } = followUp('thanks')
    expect(panelStage(current(), true)).toEqual({ stage: 'working' })
    engine.turnEnded(ticketId, assignmentId)
    engine.threadClosed(pr, 'merged', '2026-12-01T01:00:00Z')
    expect(current().ended).toBeUndefined()
    expect(canReviewReport(current())).toBe(false)
    expect(reportFreshness(current())).toBe('pending')
    expect(() => engine.reviewTicket(ticketId, 'approve', undefined, reportVersion)).toThrow(new UserError('reportInputsChanged'))
    expect(() => engine.reply({ ticketId, purpose: 'answer', triggerId: 't1', reportVersion, text: 'obsolete' })).toThrow(new UserError('reportInputsChanged'))
    engine.unaffected(ticketId, assignmentId, 'thanks', 'No new work')
    engine.assignmentInterrupted(ticketId, assignmentId)
    expect(current().assignments).toHaveLength(1)
    expect(canReviewReport(current())).toBe(true)
    expect(panelStage(current(), true)).toEqual({ stage: 'person', action: 'review' })
    expect(engine.reviewTicket(ticketId, 'approve', undefined, reportVersion).ended?.outcome).toBe('merged')
  })

  it.each(['unaffected', 'answer'] as const)('restores a held report after idle when the follow-up has an independent disposition (%s)', action => {
    const { engine, ticketId, current, followUp } = setup(false)
    engine.bindThread(ticketId, { source: 'github', id: '42' }, true)
    const original = engine.report(ticketId, { state: 'ready', summary: 'v1' }).assignments[0]!.report!
    const { assignmentId } = followUp('question')
    engine.turnEnded(ticketId, assignmentId)
    engine.report(ticketId, { state: 'waiting', idle: true, summary: 'idle' })
    expect(ticketStage(current())).toEqual({ stage: 'idle' })
    expect(canDeliverResult(current())).toBe(false)
    if (action === 'unaffected') engine.unaffected(ticketId, assignmentId, 'question', 'No new work')
    else engine.report(ticketId, { state: 'progress', answers: 'question', summary: 'Independent answer' })
    expect(current().assignments[0]!.report).toEqual(original)
    expect(canDeliverResult(current())).toBe(true)
    expect(canReviewReport(current())).toBe(true)
  })

  it('requires a new report if a held follow-up is taken up after idle', () => {
    const { engine, ticketId, current, followUp } = setup(false)
    engine.bindThread(ticketId, { source: 'github', id: '42' }, true)
    const original = engine.report(ticketId, { state: 'ready', summary: 'v1' }).assignments[0]!.report!
    const { assignmentId, inputId } = followUp('change')
    engine.report(ticketId, { state: 'waiting', idle: true, summary: 'idle' })
    engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: 'change', text: 'On it' })
    expect(() => engine.unaffected(ticketId, assignmentId, 'change', 'skip')).toThrow(new UserError('inputNotDecidable'))
    expect(canDeliverResult(current())).toBe(false)
    const fresh = engine.report(ticketId, { state: 'ready', summary: 'v2' })
    expect(fresh.assignments[0]!.report!.coveredInputIds).toEqual([inputId])
    expect(fresh.assignments[0]!.report!.version).not.toBe(original.version)
    expect(canDeliverResult(fresh)).toBe(true)
  })

  it('keeps the original review pending when a held report is restored after the PR has closed', () => {
    const { engine, ticketId, current, followUp } = setup()
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    const review = engine.report(ticketId, { state: 'ready', summary: 'v1' }).review!
    const { assignmentId } = followUp('question')
    engine.report(ticketId, { state: 'waiting', idle: true, summary: 'idle' })
    engine.threadClosed(pr, 'merged', '2026-12-01T01:00:00Z')
    expect(current().review).toEqual(review)
    expect(canReviewReport(current())).toBe(false)
    engine.unaffected(ticketId, assignmentId, 'question', 'No change requested')
    expect(current().ended).toBeUndefined()
    expect(current().review).toEqual(review)
    expect(canDeliverResult(current())).toBe(false)
    expect(engine.reviewTicket(ticketId, 'approve', undefined, review.reportVersion).ended?.outcome).toBe('merged')
  })

  it.each([false, true])('returns an unread input to Eval at merge and permanently withholds the idle result (gate=%s)', gate => {
    const { engine, ticketId, current, followUp, repo } = setup(gate)
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    const original = engine.report(ticketId, { state: 'ready', summary: 'v1' }).assignments[0]!.report!
    if (gate) engine.reviewTicket(ticketId, 'approve', undefined, original.version)
    followUp('unread', false)
    engine.report(ticketId, { state: 'waiting', idle: true, summary: 'idle' })
    expect(() => engine.handback(ticketId, 'unread', 'skip')).toThrow(new UserError('inputNotDecidable'))
    engine.threadClosed(pr, 'merged', '2026-12-01T01:00:00Z')
    expect(current().ended?.outcome).toBe('merged')
    expect(repo.threads.get('github:1')?.pending).toEqual(['unread'])
    expect(current().assignments[0]!.withheldReportVersion).toBe(original.version)
    expect(canDeliverResult(current())).toBe(false)
    for (const reportVersion of [original.version, undefined]) {
      expect(() => engine.reply({ ticketId, purpose: 'result', text: 'v1', reportVersion })).toThrow(UserError)
    }
  })

  it('does not let an acknowledgement, a stale assignment or an unverified worker snapshot stand in for reading', () => {
    const { engine, ticketId, current, followUp } = setup()
    const first = engine.report(ticketId, { state: 'ready', summary: 'v1' }).review!.reportVersion!
    const { assignmentId, inputId } = followUp('change', false)
    engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: 'change', text: 'On it' })
    engine.inputsRead(ticketId, [inputId], undefined, { assignmentId: 'old', turnId: 'old-turn' })
    expect(() => engine.report(ticketId, { state: 'ready', summary: 'wrong', coveredInputIds: [inputId], processedTriggerIds: ['change'] }))
      .toThrow(new UserError('inputNotDecidable'))
    expect(() => engine.report(ticketId, { state: 'ready', summary: 'wrong', assignmentId: 'old' })).toThrow(new UserError('assignmentEnded'))
    expect(current().review?.reportVersion).toBe(first)
    engine.inputsRead(ticketId, [inputId], undefined, { assignmentId, turnId: 'turn-change' })
    expect(reportFreshness(current())).toBe('superseded')
    expect(() => engine.handback(ticketId, 'change', 'not mine')).toThrow(new UserError('inputNotDecidable'))
    expect(() => engine.unaffected(ticketId, assignmentId, 'change', 'thanks')).toThrow(new UserError('inputNotDecidable'))
    expect(() => engine.report(ticketId, { state: 'progress', summary: 'skip', answers: 'change' })).toThrow(new UserError('inputNotDecidable'))
    const next = engine.report(ticketId, { state: 'ready', summary: 'v2' })
    expect(next.assignments.at(-1)?.report).toMatchObject({ assignmentId, turnId: 'turn-change', coveredInputIds: [inputId], originTriggerIds: ['t1'] })
    expect(() => engine.handback(ticketId, 'change', 'not mine')).toThrow(new UserError('inputNotDecidable'))
    expect(() => engine.reviewTicket(ticketId, 'approve', undefined, first)).toThrow(new UserError('reviewVersionStale'))
    expect(engine.reviewTicket(ticketId, 'approve', undefined, next.review!.reportVersion).ended?.outcome).toBe('completed')
  })

  it('keeps a result available for an independent answer and releases a different request to Eval', () => {
    const { engine, ticketId, current, followUp, repo } = setup()
    const ready = engine.report(ticketId, { state: 'ready', summary: 'v1' })
    followUp('question')
    followUp('other')
    engine.report(ticketId, { state: 'progress', summary: 'The file is in src', answers: 'question' })
    expect(current().assignments[0]!.report).toEqual(ready.assignments[0]!.report)
    expect(reportFreshness(current())).toBe('pending')
    expect(engine.reply({ purpose: 'answer', ticketId, triggerId: 'question', text: 'The file is in src' }).reused).toBe(false)
    expect(repo.triggers.disposition('question')?.acked).toEqual([ticketId])
    expect(engine.handback(ticketId, 'other', 'A different task')).toBe(true)
    expect(repo.threads.get('github:1')?.pending).toEqual(['other'])
    expect(canReviewReport(current())).toBe(true)
    expect(engine.reviewTicket(ticketId, 'approve', undefined, ready.review!.reportVersion).ended?.outcome).toBe('completed')
  })

  it('holds an unreviewed result through merge after a read even with the review gate off', () => {
    const { engine, ticketId, current, followUp } = setup(false)
    const pr = { source: 'github', id: '42' }
    engine.bindThread(ticketId, pr, true)
    engine.report(ticketId, { state: 'ready', summary: 'v1' })
    const { assignmentId } = followUp('follow')
    engine.turnEnded(ticketId, assignmentId)
    engine.threadClosed(pr, 'merged', '2026-12-01T01:00:00Z')
    expect(current().ended).toBeUndefined()
    engine.unaffected(ticketId, assignmentId, 'follow', 'No change')
    expect(current().ended?.outcome).toBe('merged')
  })

  it('does not hold review for bot or context inputs and replays unresolved follow-ups on a replacement assignment', () => {
    const { engine, ticketId, current, followUp } = setup()
    engine.report(ticketId, { state: 'ready', summary: 'v1' })
    const side = { source: 'github', id: 'side' }
    engine.followForContext(ticketId, side)
    followUp('side', true, { threads: [side] })
    followUp('bot', true, { human: false })
    expect(canReviewReport(current())).toBe(true)
    const { inputId, assignmentId } = followUp('change')
    engine.assignmentInterrupted(ticketId, assignmentId)
    const next = current().assignments.at(-1)!.id
    expect(next).not.toBe(assignmentId)
    expect(current().undelivered).toContain(inputId)
    engine.assignmentStarted(ticketId, next)
    engine.inputsDelivered(ticketId, next, current().undelivered)
    engine.inputsRead(ticketId, [inputId], undefined, { assignmentId, turnId: 'old' })
    expect(() => engine.report(ticketId, { state: 'ready', summary: 'wrong', processedTriggerIds: ['change'] })).toThrow(new UserError('inputNotDecidable'))
    engine.inputsRead(ticketId, [inputId], undefined, { assignmentId: next, turnId: 'retry' })
    expect(canReviewReport(engine.report(ticketId, { state: 'ready', summary: 'done', processedTriggerIds: ['change'] }))).toBe(true)
  })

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
    expect(restored.reportReviews).toMatchObject([{ state: 'approved', reviewer: 'panel', reportVersion }])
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
    const afterReject = engine.reviewTicketFromPanel(ticketId, 'reject', 'Add unit tests for edge case', afterReady.review?.reportVersion)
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
    expect(approved.reportReviews).toMatchObject([
      { state: 'rejected', reviewer: 'panel', reportVersion: afterReady.review?.reportVersion, at: afterReject.review?.at },
      { state: 'approved', reviewer: 'main', reportVersion: readyAgain.review?.reportVersion, at: approved.review?.at },
    ])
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
