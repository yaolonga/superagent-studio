import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { canDeliverResult } from '@superagent-studio/core'
import { HealthBoard } from '../src/infra/health.ts'
import { MasterSessionMonitor } from '../src/app/master-health.ts'
import { Store } from '../src/app/store.ts'
import { Watchdog, type Incident } from '../src/app/watchdog.ts'

const dirs: string[] = []
function makeStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-master-wd-'))
  dirs.push(dir)
  return new Store(join(dir, 'orchestrator.sqlite'))
}

function fakeAgent(id: string, status: AgentStatus = 'idle'): Agent & { status: AgentStatus } {
  return {
    id: id as SessionId,
    status,
    inbox: { nextTurn: [], nextStep: [] },
  } as unknown as Agent & { status: AgentStatus }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('MasterSessionMonitor and Watchdog integration', () => {
  it('stays ready while master Session is healthy idle or actively streaming', () => {
    let clock = Date.parse('2026-12-18T10:00:00Z')
    const board = new HealthBoard()
    const health = board.claim('master')
    const master = fakeAgent('orchestrator-test', 'idle')
    const monitor = new MasterSessionMonitor({
      masterId: 'orchestrator-test',
      health,
      getAgent: id => (id === 'orchestrator-test' ? master : undefined),
      closing: () => false,
      now: () => clock,
      stallThresholdMs: 10 * 60_000,
    })

    monitor.markInitialized()
    expect(health.get()?.state).toBe('ready')
    expect(monitor.findings(clock)).toEqual([])

    // Running with periodic stream chunks stays healthy
    master.status = 'running'
    monitor.onStatus(master, 'running')
    clock += 6 * 60_000
    monitor.onStreamActivity(master)
    clock += 6 * 60_000
    expect(monitor.findings(clock)).toEqual([])
    expect(health.get()?.state).toBe('ready')
  })

  it('detects unexpected master disposal immediately and records master_stopped without self-relay', () => {
    let clock = Date.parse('2026-12-18T10:00:00Z')
    const store = makeStore()
    try {
      const board = new HealthBoard()
      const health = board.claim('master')
      let live: (Agent & { status: AgentStatus }) | undefined = fakeAgent('orchestrator-test', 'idle')
      const monitor = new MasterSessionMonitor({
        masterId: 'orchestrator-test',
        health,
        getAgent: id => (id === 'orchestrator-test' ? live : undefined),
        closing: () => false,
        now: () => clock,
      })
      monitor.markInitialized()

      const relays: Array<{ id: string; text: string }> = []
      const watchdog = new Watchdog({
        store,
        health: board.claim('watchdog'),
        checkMaster: (nowMs, stallMs) => monitor.findings(nowMs, stallMs),
        paused: () => false,
        relay: (id, text) => relays.push({ id, text }),
        now: () => clock,
      })

      const disposed = live
      live = undefined
      monitor.onDisposed(disposed)

      expect(health.get()?.state).toBe('error')
      expect(health.get()?.detail).toContain('主 Session 已停止')

      const findings = watchdog.tick(true)
      expect(findings).toHaveLength(1)
      expect(findings[0]).toMatchObject({ kind: 'master_stopped' })
      expect(watchdog.status?.active).toHaveLength(1)
      // Must NOT relay master_stopped to the stopped master Session itself
      expect(relays).toHaveLength(0)

      // Recovery closes incident and restores health
      clock += 30_000
      live = fakeAgent('orchestrator-test', 'idle')
      monitor.markRecovered()
      expect(health.get()?.state).toBe('ready')
      expect(watchdog.tick(true)).toEqual([])
      expect(watchdog.status?.active).toEqual([])
      expect(watchdog.status?.recent[0]?.resolution).toBe('main session recovered')
    } finally {
      store.close()
    }
  })

  it('retains master_stopped error after LLM timeout drops agent back to idle, and clears on a later clean turn', () => {
    let clock = Date.parse('2026-12-18T10:00:00Z')
    const board = new HealthBoard()
    const health = board.claim('master')
    const master = fakeAgent('orchestrator-test', 'running')
    const monitor = new MasterSessionMonitor({
      masterId: 'orchestrator-test',
      health,
      getAgent: id => (id === 'orchestrator-test' ? master : undefined),
      closing: () => false,
      now: () => clock,
    })
    monitor.markInitialized()

    monitor.onError(master, 4, 2, new Error('Request timed out after 120000ms'))
    // Same turn closes and flips agent to idle — error must NOT be wiped!
    monitor.onSessionEvent('orchestrator-test', { type: 'turn/end', data: { turn: 4 } })
    master.status = 'idle'
    monitor.onStatus(master, 'idle')

    expect(health.get()?.state).toBe('error')
    expect(health.get()?.detail).toContain('Request timed out')
    expect(monitor.findings(clock)).toMatchObject([{ kind: 'master_stopped' }])

    // Later turn #5 completes cleanly -> clears error automatically
    clock += 60_000
    master.status = 'running'
    monitor.onStatus(master, 'running')
    monitor.onSessionEvent('orchestrator-test', { type: 'assistant/message', data: { turn: 5 } })
    master.status = 'idle'
    monitor.onStatus(master, 'idle')

    expect(health.get()?.state).toBe('ready')
    expect(monitor.findings(clock)).toEqual([])
  })

  it('flags master_stalled when master stays running with no activity past threshold', () => {
    let clock = Date.parse('2026-12-18T10:00:00Z')
    const board = new HealthBoard()
    const health = board.claim('master')
    const master = fakeAgent('orchestrator-test', 'running')
    const monitor = new MasterSessionMonitor({
      masterId: 'orchestrator-test',
      health,
      getAgent: id => (id === 'orchestrator-test' ? master : undefined),
      closing: () => false,
      now: () => clock,
      stallThresholdMs: 10 * 60_000,
    })
    monitor.markInitialized()

    clock += 6 * 60_000
    expect(monitor.findings(clock)).toEqual([])
    expect(monitor.findings(clock, 5 * 60_000)).toMatchObject([{ kind: 'master_stalled' }])
    expect(health.get()?.state).toBe('error')
    clock += 5 * 60_000
    const findings = monitor.findings(clock)
    expect(findings).toHaveLength(1)
    expect(findings[0]?.kind).toBe('master_stalled')
    expect(health.get()?.state).toBe('error')
    expect(health.get()?.detail).toContain('无响应')
  })

  it('holds report_unanswered while master is errored, emits external alerts, auto-requeues on recovery, and closes once replied', () => {
    let clock = Date.parse('2026-12-24T15:51:36Z')
    const store = makeStore()
    try {
      const board = new HealthBoard()
      const health = board.claim('master')
      const master = fakeAgent('orchestrator-test', 'idle')
      const monitor = new MasterSessionMonitor({
        masterId: 'orchestrator-test',
        health,
        getAgent: id => (id === 'orchestrator-test' ? master : undefined),
        closing: () => false,
        now: () => clock,
      })
      monitor.markInitialized()

      store.tickets.save({
        id: 't-unanswered',
        title: '新增「流光」主题',
        decisionId: 'd-1',
        origin: { triggerId: 'trg-1', triggerIds: ['trg-1'] },
        mandate: { strength: 'explicit', policyVersion: 'pv1', basis: { source: 'studio', scope: {}, row: 'dispatch', sender: 'Studio', via: 'addressed', addressed: 'direct' }, actor: { source: 'studio', id: 'studio-owner' }, scope: '主题' },
        channels: [{ source: 'studio', thread: 'studio:c1:d1', address: { dispatchId: 'd1', conversationId: 'c1', projectId: 'proj-a' } }],
        assignments: [{
          id: 'a-1',
          state: 'running',
          createdAt: new Date(clock - 10 * 60_000).toISOString(),
          startedAt: new Date(clock - 9 * 60_000).toISOString(),
          report: {
            state: 'ready',
            summary: 'PR #11 ready for review',
            at: new Date(clock).toISOString(),
            version: 'rep-ver-11',
            assignmentId: 'a-1',
            coveredInputIds: [],
            originTriggerIds: ['trg-1'],
          },
        }],
        inputs: [],
        undelivered: [],
        createdAt: new Date(clock - 10 * 60_000).toISOString(),
        updatedAt: new Date(clock).toISOString(),
      })

      const relays: Array<{ id: string; text: string }> = []
      const alerts: Incident[] = []
      const watchdog = new Watchdog({
        store,
        health: board.claim('watchdog'),
        checkMaster: (nowMs, stallMs) => monitor.findings(nowMs, stallMs),
        onAlert: incident => alerts.push(incident),
        paused: () => false,
        relay: (id, text) => relays.push({ id, text }),
        now: () => clock,
      })

      // Master hits CONTEXT_WINDOW_EXCEEDED right when the report becomes overdue
      monitor.onError(master, 14, 2, new Error('CONTEXT_WINDOW_EXCEEDED'))
      clock += 6 * 60_000
      const duringError = watchdog.tick(true)
      expect(duringError.map(f => f.kind)).toEqual(expect.arrayContaining(['master_stopped', 'report_unanswered']))
      // External alert fired for master_stopped, while nothing is relayed into the broken master Session
      expect(alerts.some(a => a.kind === 'master_stopped')).toBe(true)
      expect(relays).toHaveLength(0)

      // Master recovers -> Watchdog immediately auto-requeues the missing worker_report
      clock += 60_000
      monitor.markRecovered()
      watchdog.tick(true)
      expect(relays).toHaveLength(1)
      expect(relays[0]!.id).toBe('report-requeue:t-unanswered:a-1:rep-ver-11:0')
      const requeued = JSON.parse(relays[0]!.text)
      expect(requeued).toMatchObject({
        kind: 'worker_report',
        state: 'ready',
        report_version: 'rep-ver-11',
        watchdog_recovered: true,
        watchdog_level: 0,
      })

      // Duplicate tick within same level does not re-send
      clock += 60_000
      watchdog.tick(true)
      expect(relays).toHaveLength(1)

      // Once outbox records a reply with matching reportVersion, incident closes with 'report replied'
      store.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?)').run(
        'reply-11',
        JSON.stringify({ id: 'reply-11', ticketId: 't-unanswered', reportVersion: 'rep-ver-11', kind: 'reply', status: 'sent' }),
      )
      clock += 60_000
      expect(watchdog.tick(true)).toEqual([])
      expect(watchdog.status?.active).toEqual([])
      expect(watchdog.status?.recent.find(i => i.kind === 'report_unanswered')?.resolution).toBe('report replied')
    } finally {
      store.close()
    }
  })

  it('detects and auto-requeues unanswered ready reports even after ticket ended completed (ordinary and post-review)', () => {
    let clock = Date.parse('2026-12-24T16:00:00Z')
    const store = makeStore()
    try {
      const saveEndedReadyTicket = (id: string, approvedReview: boolean) => {
        const ticket = {
          id,
          title: `Task ${id}`,
          decisionId: `d-${id}`,
          origin: { triggerId: `trg-${id}`, triggerIds: [`trg-${id}`] },
          mandate: { strength: 'explicit' as const, policyVersion: 'pv1', basis: { source: 'studio', scope: {}, row: 'dispatch', sender: 'Studio', via: 'addressed' as const, addressed: 'direct' as const }, actor: { source: 'studio', id: 'studio-owner' }, scope: 'task' },
          channels: [{ source: 'studio', thread: `studio:c1:${id}`, address: { dispatchId: id, conversationId: 'c1', projectId: 'proj-a' } }],
          assignments: [{
            id: `a-${id}`,
            state: 'ended' as const,
            createdAt: new Date(clock - 15 * 60_000).toISOString(),
            startedAt: new Date(clock - 14 * 60_000).toISOString(),
            endedAt: new Date(clock - 10 * 60_000).toISOString(),
            report: {
              state: 'ready' as const,
              summary: `Completed ${id}`,
              at: new Date(clock - 10 * 60_000).toISOString(),
              version: `ver-${id}`,
              assignmentId: `a-${id}`,
              coveredInputIds: [],
              originTriggerIds: [`trg-${id}`],
            },
          }],
          ...(approvedReview ? { review: { state: 'approved' as const, at: new Date(clock - 9 * 60_000).toISOString(), reportVersion: `ver-${id}` } } : {}),
          ended: { by: 'executor' as const, outcome: 'completed' as const, at: new Date(clock - 9 * 60_000).toISOString() },
          inputs: [],
          undelivered: [],
          createdAt: new Date(clock - 15 * 60_000).toISOString(),
          updatedAt: new Date(clock - 9 * 60_000).toISOString(),
        }
        expect(canDeliverResult(ticket)).toBe(true)
        store.tickets.save(ticket)
      }

      saveEndedReadyTicket('t-ordinary', false)
      saveEndedReadyTicket('t-reviewed', true)

      // More than a full page of newer replies must not hide an older obligation.
      clock += 60_000
      store.atomic(() => {
        const record = store.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?)')
        for (let n = 0; n < 201; n++) {
          const id = `t-replied-${n}`
          saveEndedReadyTicket(id, false)
          record.run(id, JSON.stringify({ ticketId: id, reportVersion: `ver-${id}`, kind: 'reply', status: 'sent' }))
        }
        record.run('older', JSON.stringify({ ticketId: 't-ordinary', reportVersion: 'previous', status: 'sent' }))
      })

      const relays: Array<{ id: string; text: string }> = []
      const watchdog = new Watchdog({
        store,
        health: new HealthBoard().claim('watchdog'),
        paused: () => false,
        relay: (id, text) => relays.push({ id, text }),
        now: () => clock,
      })

      const findings = watchdog.tick(true)
      expect(findings.filter(f => f.kind === 'report_unanswered').map(f => f.ticketId).sort()).toEqual(['t-ordinary', 't-reviewed'])
      expect(relays.map(r => r.id).sort()).toEqual([
        'report-requeue:t-ordinary:a-t-ordinary:ver-t-ordinary:0',
        'report-requeue:t-reviewed:a-t-reviewed:ver-t-reviewed:0',
      ])

      // Reply written for both closes both incidents with 'report replied'
      for (const id of ['t-ordinary', 't-reviewed']) {
        store.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?)').run(
          `reply-${id}`,
          JSON.stringify({ id: `reply-${id}`, ticketId: id, reportVersion: `ver-${id}`, kind: 'reply', status: 'sent' }),
        )
      }
      clock += 60_000
      expect(watchdog.tick(true)).toEqual([])
      expect(watchdog.status?.active).toEqual([])
      expect(watchdog.status?.recent.filter(i => i.kind === 'report_unanswered').every(i => i.resolution === 'report replied')).toBe(true)
    } finally {
      store.close()
    }
  })
})
