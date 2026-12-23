import { expect, it, vi } from 'vitest'
import type { ProfileSummary } from '@shared/types'
import { activityCoverage, collectTodos, projectActivityScopeKey, readable, startProjectActivityPolling } from '@web/app/activity'
import { projectActivity, readProjectActivity, readProjectEvents } from '@server/services/profile/activity'
import { management, readOverlay } from '@server/infra/dsh-client'

vi.mock('@server/infra/dsh-client', () => ({ management: vi.fn(), readOverlay: vi.fn() }))
const snapshot = {
  flow: { received: 12, triggers: 11, judged: 10, accepted: 5, dropped: 0, evaluating: 1 },
  executor: { running: 2, maxWorkers: 4, queued: 1 },
  person: [{ id: 't/1', action: 'review', title: '检查首页', summary: 'not-for-studio', directory: '/private' }],
  problems: [{ kind: 'source-error', detail: 'not-for-studio' }], watchdogIncidents: [{ id: 'i1' }],
}
const profile = (name: string, state = 'ready') => ({ name, health: { state } } as ProfileSummary)

it('只通过项目配置的端口读取概况，摘要不带会话、路径和原始错误', async () => {
  vi.mocked(readOverlay).mockReturnValue({ port: 4102 })
  const get = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error('raw private error'))
  vi.mocked(management).mockResolvedValue({ get, base: 'http://127.0.0.1:4102', token: '', cookie: '' })
  const data = await readProjectActivity('alpha')
  expect(vi.mocked(readOverlay)).toHaveBeenCalledWith('alpha')
  expect(management).toHaveBeenCalledWith(4102)
  expect(get).toHaveBeenCalledWith('overview')
  expect(data).toEqual({ flow: snapshot.flow, executor: snapshot.executor, incidents: 1, diagnoses: 0,
    person: [{ id: 't/1', action: 'review', title: '检查首页' }], problems: ['source-error'] })
  expect(await readProjectActivity('alpha')).toBeUndefined()
  expect(() => projectActivity({ ...snapshot, executor: { running: -1 } })).toThrow()
  expect(() => projectActivity({ ...snapshot, person: [{}] })).toThrow()
})

it('项目事件只投影已知事件类型、时间与工单 ID，不返回 Agent 原文和工具参数', async () => {
  vi.mocked(readOverlay).mockReturnValue({ port: 4102 })
  const at = '2026-12-20T12:00:00.000Z'
  const event = { kind: 'tool', at, ticketId: 'ticket/1', tool: 'shell', text: 'private prompt', args: { secret: 'hidden' } }
  const get = vi.fn().mockResolvedValue({ events: [event, { ...event, kind: 'not-supported' }, { ...event, at: 'invalid' }] })
  vi.mocked(management).mockResolvedValue({ get, base: 'http://127.0.0.1:4102', token: '', cookie: '' })
  expect(await readProjectEvents('alpha')).toEqual([{ kind: 'tool', at, ticketId: 'ticket/1' }])
  expect(get).toHaveBeenCalledWith('execution/monitor')
})

it('相同工单号跳到各自项目，服务停止后不再显示缓存的待办，读取失败单独提示', () => {
  const profiles = [profile('alpha'), profile('beta'), profile('gamma', 'down'), profile('unknown'), profile('pending')]
  const data = projectActivity(snapshot)
  const summary = new Map([['alpha', data], ['beta', data], ['gamma', data], ['unknown', null]])
  const tasks = collectTodos(profiles, summary, [], new Map(), null)
  expect(tasks.filter(task => task.category === '工单').map(t => t.href)).toEqual(['#/p/alpha/tickets/t%2F1', '#/p/beta/tickets/t%2F1'])
  expect(tasks.some(task => task.project === 'gamma')).toBe(false)
  expect(tasks.find(task => task.project === 'unknown')?.label).toBe('读取失败')
  expect(activityCoverage(profiles, summary)).toBe('1 个项目读取中 · 1 个项目读取失败 · 1 个项目未就绪')
})

it('周期刷新替换 Profile 对象时保留相同的活动读取范围', () => {
  const first = [profile('alpha'), profile('beta')]
  const refreshed = first.map((item) => ({ ...item, health: { ...item.health, running: 2 } }))
  expect(projectActivityScopeKey(first)).toBe(projectActivityScopeKey(refreshed))
  expect(projectActivityScopeKey(refreshed, 'alpha')).toBe(projectActivityScopeKey([refreshed[0]], 'alpha'))
  expect(projectActivityScopeKey([refreshed[0], profile('beta', 'down')])).not.toBe(projectActivityScopeKey(refreshed))
})

it('项目活动按 30 秒刷新且不会重叠尚未完成的读取批次', async () => {
  vi.useFakeTimers()
  let resolveRead: ((value: ReturnType<typeof projectActivity>) => void) | undefined
  const read = vi.fn(() => new Promise<ReturnType<typeof projectActivity>>((resolve) => {
    resolveRead = resolve
  }))
  const onResult = vi.fn()
  const stop = startProjectActivityPolling(['alpha'], read, onResult, () => true)

  try {
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(read).toHaveBeenCalledTimes(1)
    resolveRead?.(projectActivity(snapshot))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    vi.useRealTimers()
  }
})

it.each(['running', 'http 401', 'http 403'])('服务在监听但面板不可读时，不展示缓存工单并提供诊断入口：%s', state => {
  const project = profile('alpha', state)
  const tasks = collectTodos([project], new Map([['alpha', projectActivity(snapshot)]]), [], new Map(), null)
  expect(readable(project)).toBe(false)
  expect(tasks).toMatchObject([{ label: '面板异常', href: '#/p/alpha/health' }])
})
