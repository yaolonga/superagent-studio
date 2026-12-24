import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { health, invalidatePanelToken, panelToken, removePersistedPanelToken } from '../src/server/infra/dsh-client.js'
import { isProfileUp } from '../src/shared/types.js'

describe('插件工单巡检摘要', () => {
  const summary = {
    intervalMinutes: 10, lastPatrolAt: '2026-12-10T08:00:00+08:00', activeIncidents: 2, pendingEffects: 4,
    oldestPendingAt: '2026-12-09T23:00:00Z',
  }
  const inspect = (watchdog: unknown) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ headers: {} }).mockResolvedValueOnce({
      ok: true, json: async () => ({ watchdog, health: { runtime: { state: 'ready' } } }),
    }))
    return health(3100, { token: 'fixture', log: 'mock' })
  }
  afterEach(() => { vi.unstubAllGlobals() })

  it('只保留约定字段并统一时间格式，摘要中的业务内容不进入概览', async () => {
    const state = await inspect({ ...summary, ticket: '业务正文', reason: '内部错误', records: [{ internal: true }] })
    expect(state.watchdog).toEqual({
      ...summary, lastPatrolAt: '2026-12-10T00:00:00.000Z', oldestPendingAt: '2026-12-09T23:00:00.000Z',
    })
  })

  it('保留关闭开关、空时间和真实零值', async () => {
    const disabled = { intervalMinutes: 0, lastPatrolAt: null, activeIncidents: 0, pendingEffects: 0, oldestPendingAt: null }
    expect((await inspect(disabled)).watchdog).toEqual(disabled)
  })

  it.each([
    undefined, null, {}, { ...summary, intervalMinutes: 1441 }, { ...summary, intervalMinutes: 0.5 },
    { ...summary, lastPatrolAt: '2026-02-30T00:00:00Z' },
    { ...summary, lastPatrolAt: '不是时间' }, { ...summary, oldestPendingAt: '1999' },
    { ...summary, activeIncidents: -2 }, { ...summary, pendingEffects: '1' },
  ])('摘要缺失或字段异常时沿用主循环健康数据 %#', async value => {
    const state = await inspect(value)
    expect(state.state).toBe('ready')
    expect(state).not.toHaveProperty('watchdog')
  })
})

describe('panelToken persistence and profile state classification', () => {
  it('refreshes only the restarted port after its banner is appended to the same log', () => {
    const logs = mkdtempSync(join(tmpdir(), 'studio-banner-'))
    try {
      const log = join(logs, 'dsh-superagent-demo.log')
      writeFileSync(log, 'http://127.0.0.1:3210/?token=first\nhttp://127.0.0.1:3211/?token=other\n')
      expect(panelToken(3210, logs)?.token).toBe('first')
      const other = panelToken(3211, logs)
      expect(other?.token).toBe('other')
      appendFileSync(log, 'http://127.0.0.1:3210/?token=next\n')
      invalidatePanelToken(3210)
      expect(panelToken(3210, logs)?.token).toBe('next')
      expect(panelToken(3211, logs)).toBe(other)
    } finally {
      rmSync(logs, { recursive: true, force: true })
    }
  })

  it('persists panel tokens outside bundle logs and falls back when logs are removed', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-token-test-'))
    const logsDir = join(root, 'artifacts')
    const tokensFile = join(root, 'panel-tokens.json')
    try {
      const logFile = join(logsDir, 'dsh-superagent-demo-1.log')
      mkdirSync(logsDir, { recursive: true })
      writeFileSync(logFile, 'ready at http://127.0.0.1:43999/?token=tok_abc_123\n', 'utf8')

      const fromLog = panelToken(43999, logsDir, tokensFile)
      expect(fromLog?.token).toBe('tok_abc_123')
      expect(fromLog?.host).toBe('127.0.0.1')

      // Delete logs directory completely (simulating bundle upgrade)
      rmSync(logsDir, { recursive: true, force: true })
      const persisted = panelToken(43999, logsDir, tokensFile)
      expect(persisted?.token).toBe('tok_abc_123')
      expect(persisted?.host).toBe('127.0.0.1')

      // Removal clears persisted record
      removePersistedPanelToken(43999, tokensFile)
      const afterRemove = panelToken(43999, logsDir, tokensFile)
      expect(afterRemove).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('classifies running vs stopped states accurately', () => {
    expect(isProfileUp('ready')).toBe(true)
    expect(isProfileUp('paused')).toBe(true)
    expect(isProfileUp('starting')).toBe(true)
    expect(isProfileUp('running')).toBe(true)
    expect(isProfileUp('http 401')).toBe(true)
    expect(isProfileUp('stopped')).toBe(false)
    expect(isProfileUp('down')).toBe(false)
    expect(isProfileUp('unknown')).toBe(false)
    expect(isProfileUp(undefined)).toBe(false)
  })
})
