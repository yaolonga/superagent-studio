import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'
import type { Ticket } from '@superagent-studio/core'
import { DEFAULT_THRESHOLDS, Watchdog, patrolFindings } from '../src/app/watchdog.ts'

const BASE = Date.parse('2026-12-02T00:00:00Z')
const iso = (offsetMs: number) => new Date(BASE + offsetMs).toISOString()
let store: Store, directory: string, file: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'watchdog-'))
  file = join(directory, 'db.sqlite')
  store = new Store(file)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function makeTicket(id: string, overrides: Partial<Ticket> = {}): Ticket {
  return {
    id,
    title: `Ticket ${id}`,
    decisionId: 'd1',
    mandate: {
      strength: 'explicit',
      policyVersion: 'v1',
      basis: { via: 'addressed', addressed: 'mention' },
      actor: { source: 'github', id: 'alice' },
      scope: 'test',
    },
    channels: [],
    assignments: [{ id: 'a1', state: 'running', createdAt: iso(0), startedAt: iso(0) }],
    inputs: [],
    undelivered: [],
    createdAt: iso(0),
    updatedAt: iso(0),
    origin: { triggerId: 't1', triggerIds: ['t1'] },
    ...overrides,
  }
}

describe('Watchdog', () => {
  it('tracks a stale checklist through progress heartbeats and idle as one incident until the checklist changes', () => {
    const ticket = makeTicket('checks', { coverage: { assignmentId: 'a1', updatedAt: iso(0), items: [
      { key: 'one', status: 'pending', requirement: 'Private request' },
      { key: 'two', status: 'blocked', requirement: 'Private blocker', evidence: 'private diagnostics' },
    ] } })
    let clock = BASE + DEFAULT_THRESHOLDS.stalledMs - 1
    const relay = vi.fn(), watch = new Watchdog({ store, paused: () => false, relay, now: () => clock })
    const pulse = (state: 'progress' | 'waiting') => {
      ticket.assignments[0]!.report = { state, summary: 'working', at: new Date(clock).toISOString() }
      ticket.updatedAt = new Date(clock).toISOString()
      store.tickets.save(ticket)
      return watch.tick(true)
    }
    expect(pulse('progress')).toEqual([])
    clock++
    expect(pulse('progress')).toMatchObject([{ kind: 'coverage_stalled', detail: expect.stringMatching(/1 pending, 1 blocked/) }])
    const first = watch.status!.active[0]!
    expect(relay.mock.calls[0]![1]).toContain('ticket/checks/coverage')
    expect(relay.mock.calls[0]![1]).not.toMatch(/private/i)
    clock += 60_000
    expect(pulse('waiting')).toMatchObject([{ kind: 'coverage_stalled' }])
    expect(watch.status!.active[0]!.id).toBe(first.id)
    expect(relay).toHaveBeenCalledTimes(1)
    ticket.coverage!.updatedAt = new Date(clock).toISOString()
    ticket.coverage!.items[0]!.status = 'done'
    expect(pulse('progress')).toEqual([])
    expect(watch.status!.recent[0]!.id).toBe(first.id)
    clock += DEFAULT_THRESHOLDS.stalledMs
    expect(pulse('waiting')).toMatchObject([{ kind: 'coverage_stalled' }])
    expect(watch.status!.active[0]!.id).not.toBe(first.id)
    expect(relay).toHaveBeenCalledTimes(2)
  })

  it('prioritizes decisions, failed workers and pending inputs over checklist age and gives a replacement a fresh window', () => {
    const ticket = makeTicket('t', { coverage: { assignmentId: 'a1', updatedAt: iso(0), items: [
      { key: 'one', status: 'pending', requirement: 'Verify changes' },
    ] } })
    const now = BASE + 60 * 60_000
    const report = (state: 'blocked' | 'failed' | 'waiting' | 'ready') => ({ ...ticket, assignments: [
      { ...ticket.assignments[0]!, report: { state, summary: 'update', at: iso(0) } },
    ] })
    expect(patrolFindings([report('blocked'), report('ready'), { ...ticket, attention: { id: 'q', at: iso(0), question: 'Details?' } },
      { ...ticket, assignments: [{ id: 'a2', state: 'running', createdAt: iso(59 * 60_000) }] }], now)).toEqual([])
    expect(patrolFindings([report('failed'), { ...ticket, review: { state: 'pending', at: iso(0) } },
      { ...ticket, inputs: [{ kind: 'text', id: 'i', text: 'work', at: iso(0) }], undelivered: ['i'] }], now)
      .map(row => row.kind)).toEqual(['worker_failed', 'review_overdue', 'input_waiting'])
    const idle = report('waiting')
    expect(patrolFindings([idle], now)).toMatchObject([{ kind: 'coverage_stalled' }])
    idle.coverage!.items[0]!.status = 'withdrawn'
    expect(patrolFindings([idle], now)).toEqual([])
  })

  it('escalates on schedule even when ordinary patrols are four hours apart', () => {
    let clock = BASE + 3_600_000
    store.tickets.save(makeTicket('stalled'))
    const relay = vi.fn()
    const patrol = new Watchdog({ store, now: () => clock, paused: () => false, relay, intervalMs: 4 * 3_600_000 })
    patrol.tick()
    clock += 30 * 60_000 - 1
    expect(patrol.tick()).toEqual([])
    clock++
    patrol.tick()
    expect(patrol.status?.active[0]?.level).toBe(1)
    clock += 90 * 60_000
    patrol.tick()
    expect(patrol.status?.active[0]?.level).toBe(2)
    expect(relay).toHaveBeenCalledTimes(3)
  })

  it('does not postpone the unread deadline when another message reaches the worker', () => {
    const ticket = makeTicket('unread', { inputs: [0, 9].map(minute => ({ kind: 'trigger', id: `i${minute}`,
      triggerId: `tr${minute}`, at: iso(0), human: true, deliveredTo: 'a1', deliveredAt: iso(minute * 60_000), readAt: null })) })
    ticket.assignments[0]!.deliveredAt = iso(9 * 60_000)
    expect(patrolFindings([ticket], BASE + 10 * 60_000)).toMatchObject([{ kind: 'input_unread', evidenceId: 'i0' }])
  })

  it('tracks accepted but unfinished work through idle without alerting for ordinary waits or an open question', () => {
    const ticket = makeTicket('follow', { inputs: [{ kind: 'trigger', id: 'i', triggerId: 'b', human: true, at: iso(0),
      deliveredTo: 'a1', readAt: iso(0), disposition: 'accepted', dispositionAt: iso(1_000) }] })
    ticket.assignments[0]!.report = { state: 'waiting', summary: 'idle', at: iso(2_000) }
    const due = BASE + 2_000 + DEFAULT_THRESHOLDS.stalledMs
    expect(patrolFindings([ticket], due - 1)).toEqual([])
    expect(patrolFindings([ticket], due)).toMatchObject([{ kind: 'stalled_worker', evidenceId: 'i' }])
    expect(patrolFindings([{ ...ticket, inputs: [] }, { ...ticket, attention: { id: 'q', question: 'Which?' } }], due)).toEqual([])
  })

  it('detects stalled workers, overdue reviews, overdue attention, and delivery failures', () => {
    const nowMs = BASE + 3 * 60 * 60_000
    const tickets: Ticket[] = [
      makeTicket('stalled', { assignments: [{ id: 'a1', state: 'running', createdAt: iso(0), startedAt: iso(0) }] }),
      makeTicket('fresh', { assignments: [{ id: 'a1', state: 'running', createdAt: iso(0), startedAt: new Date(nowMs - 5 * 60_000).toISOString() }] }),
      makeTicket('review-old', {
        assignments: [{ id: 'a1', state: 'running', createdAt: iso(0), report: { state: 'ready', summary: 'done', at: iso(0) } }],
        review: { state: 'pending', at: iso(0) },
      }),
      makeTicket('attention-old', { attention: { id: 'att1', question: 'Which port?' }, updatedAt: iso(0) }),
      makeTicket('delivery-old', { delivery: { error: 'Timeout', at: iso(0) } }),
      makeTicket('ended', { ended: { at: iso(0), by: 'executor', outcome: 'completed' } }),
    ]

    const findings = patrolFindings(tickets, nowMs, DEFAULT_THRESHOLDS)
    expect(findings.map(f => [f.ticketId, f.kind])).toEqual([
      ['stalled', 'stalled_worker'],
      ['review-old', 'review_overdue'],
      ['attention-old', 'attention_overdue'],
      ['delivery-old', 'delivery_failing'],
    ])
    expect(findings.find(f => f.ticketId === 'attention-old')).toMatchObject({
      key: 'attention_overdue:attention-old:att1', attentionId: 'att1',
    })
  })

  it('checks an older second question while preserving delivery and attention priority over reviews', () => {
    const nowMs = BASE + 3 * 60 * 60_000
    const first = { id: 'new', question: 'New question?', at: iso(nowMs - BASE - 60_000) }
    const second = { id: 'old', question: 'Old question?', at: iso(0) }
    const ticket = makeTicket('questions', { attention: first, attentions: [first, second], review: { state: 'pending', at: iso(0) } })
    expect(patrolFindings([ticket], nowMs)).toEqual([expect.objectContaining({
      key: 'attention_overdue:questions:old', ticketId: 'questions', attentionId: 'old', kind: 'attention_overdue',
    })])
    expect(patrolFindings([{ ...ticket, delivery: { error: 'Timeout', at: iso(0) } }], nowMs).map(f => f.kind))
      .toEqual(['delivery_failing'])
    expect(patrolFindings([{ ...ticket, attentions: [first] }], nowMs).map(f => f.kind)).toEqual(['review_overdue'])
  })

  it('gives overdue questions independent signatures and does not wake again when their order changes', () => {
    const questions = [{ id: 'q1', question: 'First?', at: iso(0) }, { id: 'q2', question: 'Second?', at: iso(0) }]
    let ticket = makeTicket('questions', { attention: questions[0], attentions: questions })
    const relays: string[] = []
    const watchdog = new Watchdog({
      store, paused: () => false,
      relay: (_id, text) => relays.push(text), now: () => BASE + 3 * 60 * 60_000,
    })
    store.tickets.save(ticket)
    expect(watchdog.tick(true).map(f => f.key)).toEqual(['attention_overdue:questions:q1', 'attention_overdue:questions:q2'])
    expect(JSON.parse(relays[0]!).findings).toEqual(expect.arrayContaining(questions.map(question => expect.objectContaining({
      ticket_id: 'questions', attention_id: question.id, kind: 'attention_overdue', read: 'ticket/questions',
    }))))
    ticket = { ...ticket, attention: questions[1], attentions: questions.slice().reverse() }
    store.tickets.save(ticket)
    expect(watchdog.tick(true)).toHaveLength(2)
    expect(relays).toHaveLength(1)
    ticket = { ...ticket, attentions: [questions[1]!] }
    store.tickets.save(ticket)
    expect(watchdog.tick(true).map(f => f.attentionId)).toEqual(['q2'])
    expect(relays).toHaveLength(1)
    expect(watchdog.status?.recent[0]).toMatchObject({ attentionId: 'q1', closedAt: expect.any(String) })
  })

  it('keeps the same escalation silent and skips while paused', () => {
    let nowMs = BASE + 60 * 60_000
    let isPaused = false
    store.tickets.save(makeTicket('t1'))
    const relays: { id: string; text: string }[] = []

    const watchdog = new Watchdog({
      store,
      paused: () => isPaused,
      relay: (id, text) => relays.push({ id, text }),
      intervalMs: 10 * 60_000,
      now: () => nowMs,
    })

    // Paused -> skips without waking.
    isPaused = true
    expect(watchdog.tick()).toEqual([])
    expect(relays).toHaveLength(0)

    // Unpaused -> relays once.
    isPaused = false
    expect(watchdog.tick()).toHaveLength(1)
    expect(relays).toHaveLength(1)
    expect(JSON.parse(relays[0]!.text)).toMatchObject({ kind: 'watchdog_patrol' })

    // Within interval -> skips.
    nowMs += 5 * 60_000
    expect(watchdog.tick()).toEqual([])

    // Past interval, same findings -> silent (zero token waste).
    nowMs += 10 * 60_000
    expect(watchdog.tick()).toHaveLength(1)
    expect(relays).toHaveLength(1)

    // Findings clear -> resets signature; new finding later -> relays again.
    store.tickets.save(makeTicket('t1', { ended: { outcome: 'stopped', at: iso(1), by: 'human' } }))
    nowMs += 10 * 60_000
    expect(watchdog.tick()).toEqual([])
    expect(relays).toHaveLength(1)

    store.tickets.save(makeTicket('t2'))
    nowMs += 10 * 60_000
    expect(watchdog.tick()).toHaveLength(1)
    expect(relays).toHaveLength(2)

    // Disabling via intervalMs = 0 skips automatic ticks.
    const disabled = new Watchdog({
      store,
      paused: () => false,
      relay: (id, text) => relays.push({ id, text }),
      intervalMs: () => 0,
      now: () => nowMs,
    })
    expect(disabled.tick()).toEqual([])
    expect(relays).toHaveLength(2)
  })

  it('tracks delivery since, waiting-woken workers, woken blocked/failed grace, and attention created time', () => {
    const nowMs = BASE + 3 * 60 * 60_000
    const recentIso = new Date(nowMs - 2 * 60_000).toISOString()
    const oldIso = iso(0)

    const tickets: Ticket[] = [
      // Delivery failed repeatedly: `at` is recent, `since` is old -> must report delivery_failing.
      makeTicket('delivery-retried', {
        delivery: { error: 'ECONNREFUSED', at: recentIso, since: oldIso },
      }),
      // Waiting report, then new input delivered long ago -> woken worker stalled -> must report stalled_worker.
      makeTicket('waiting-woken', {
        assignments: [{
          id: 'a1',
          state: 'running',
          createdAt: oldIso,
          startedAt: oldIso,
          deliveredAt: iso(10 * 60_000),
          report: { state: 'waiting', summary: 'need info', at: oldIso },
        }],
      }),
      // Blocked report was old, human just delivered new input -> must NOT immediately false-alarm stalled_worker.
      makeTicket('blocked-woken-fresh', {
        assignments: [{
          id: 'a1',
          state: 'running',
          createdAt: oldIso,
          startedAt: oldIso,
          deliveredAt: recentIso,
          report: { state: 'blocked', summary: 'blocked earlier', at: oldIso },
        }],
        inputs: [{ id: 'in1', kind: 'trigger', triggerId: 't_human', at: recentIso, note: 'follow up' }],
      }),
      // Attention created long ago, updatedAt bumped recently -> must still report attention_overdue.
      makeTicket('attention-bumped', {
        attention: { id: 'att1', question: 'Which env?', at: oldIso },
        updatedAt: recentIso,
      }),
    ]

    const findings = patrolFindings(tickets, nowMs, DEFAULT_THRESHOLDS)
    expect(findings.map(f => [f.ticketId, f.kind])).toEqual([
      ['delivery-retried', 'delivery_failing'],
      ['waiting-woken', 'stalled_worker'],
      ['attention-bumped', 'attention_overdue'],
    ])
  })

  it('rolls back an alert and its incident together, survives restart and escalates each occurrence once', () => {
    let clock = BASE + 3_600_000
    const effects = new Effects(store, new HealthBoard(), () => clock)
    store.tickets.save(makeTicket('t'))
    let fail = true
    const first = new Watchdog({ store, paused: () => false, now: () => clock, relay: (id, text) => {
      effects.enqueue('relay', id, { text })
      if (fail) throw new Error('commit failed')
    } })
    expect(() => first.tick()).toThrow('commit failed')
    expect(effects.pending('relay')).toBe(false)
    expect(first.status).toBeUndefined()
    fail = false
    first.tick()
    const incident = first.status!.active[0]!
    expect(effects.pending('relay')).toBe(true)
    store.close()
    store = new Store(file)
    const relay = vi.fn()
    const second = new Watchdog({ store, paused: () => false, now: () => clock, relay })
    second.tick()
    expect(relay).not.toHaveBeenCalled()
    clock += 30 * 60_000
    second.tick()
    second.tick(true)
    expect(relay).toHaveBeenCalledTimes(1)
    expect(second.status!.active[0]).toMatchObject({ id: incident.id, level: 1 })
    store.tickets.save(makeTicket('t', { attention: { id: 'q', at: new Date(clock - BASE - 3 * 60 * 60_000).toISOString(), question: '?' } }))
    second.tick(true)
    expect(second.status!.recent[0]?.id).toBe(incident.id)
    store.tickets.save(makeTicket('t'))
    second.tick(true)
    expect(second.status!.active[0]?.id).not.toBe(incident.id)
    // A later attention is a distinct actionable condition with its own incident.
    expect(relay).toHaveBeenCalledTimes(3)
  })

  it('follows overdue candidate delivery and unsent text or artifact after Ticket completion', () => {
    const threadKey = 'chat:1'
    store.threads.save({ key: threadKey, ref: { source: 'chat', id: '1' }, subscriptions: [], correlated: [], pending: [],
      meta: {}, createdAt: iso(0), evaluating: { id: 'ev', triggerIds: ['tr'], threadKey, startedAt: iso(0), deadline: iso(60_000),
        policyVersion: 'v1', basis: { via: 'followup' }, strength: 'explicit', actor: { source: 'chat', id: 'a' } } })
    store.tickets.save(makeTicket('t', { ended: { by: 'executor', at: iso(1), outcome: 'completed' } }))
    const effects = new Effects(store, new HealthBoard(), () => BASE)
    for (const [id, artifact] of [['text', false], ['image', true]] as const) {
      const message = { id, channel: { source: 'chat', thread: 'c', address: {} }, kind: 'reply' as const, text: 'private body',
        ticketId: 't', ...(artifact ? { reportVersion: 'v1', artifact: { id: 'a', reportVersion: 'v1', parentId: 'parent' } } : {}) }
      store.receipts.add(message)
      effects.enqueue('reply', id, {})
    }
    const watchdog = new Watchdog({ store, paused: () => false, now: () => BASE + 11 * 60_000, relay: () => {} })
    expect(watchdog.tick(true).map(item => item.kind).sort()).toEqual(['artifact_waiting', 'assessment_waiting', 'reply_waiting'])
    expect(watchdog.status?.active.every(item => !item.detail.includes('private body'))).toBe(true)
  })
})
