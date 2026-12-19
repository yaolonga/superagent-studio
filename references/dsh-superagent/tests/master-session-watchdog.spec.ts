import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { HealthBoard } from '../src/infra/health.ts'
import { MasterSessionMonitor } from '../src/app/master-health.ts'
import { Store } from '../src/app/store.ts'
import { Watchdog } from '../src/app/watchdog.ts'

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
      paused: () => false,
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
        paused: () => false,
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
      paused: () => false,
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
      paused: () => false,
      now: () => clock,
      stallThresholdMs: 10 * 60_000,
    })
    monitor.markInitialized()

    clock += 11 * 60_000
    const findings = monitor.findings(clock)
    expect(findings).toHaveLength(1)
    expect(findings[0]?.kind).toBe('master_stalled')
    expect(health.get()?.state).toBe('error')
    expect(health.get()?.detail).toContain('无响应')
  })
})
