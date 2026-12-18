// @vitest-environment jsdom
import { expect, it } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { en, zh } from '../src/client/locales.ts'
import { all, at, click, mount, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const now = () => new Date().toISOString()

it('shows message direction, actual workers, executor placement and recent tool metadata', async () => {
  const atTime = now()
  const hosted: ApiResponse<'GET execution/monitor'>['events'][number] = {
    id: 'attempt-1:12', at: atTime, kind: 'tool', tool: 'command', status: 'running', ticketId: 't1', title: '修复登录回归',
    providerId: 'codex', placement: 'remote',
  }
  const direct: ApiResponse<'GET execution/monitor'>['events'][number] = {
    id: 'live:1', at: atTime, kind: 'direct', source: 'feishu', ticketId: 't1', title: '修复登录回归', providerId: 'codex', placement: 'remote',
  }
  const secretTitle = 'PROMPT_BODY_SHOULD_NOT_RENDER'
  direct.title = secretTitle
  server.monitor = {
    capturedAt: atTime, paused: false, capacity: { active: 1, max: 4, queued: 2, idle: 1, review: 0, open: 3, evaluating: 1 },
    workers: [{ ticketId: 't1', title: '修复登录回归', source: 'feishu', providerId: 'codex', placement: 'remote', nodeId: 'node-01',
      nodeName: 'wsl-worker', state: 'running', last: hosted }], events: [direct, hosted],
  }
  at({ page: 'monitor' })
  await mount()
  expect(text()).toContain(zh.monitorTitle)
  expect(text()).toContain(zh.monitorTopology)
  expect(text()).toContain('1 / 4')
  expect(text()).toContain('3 个开放工单')
  expect(text()).toContain('订阅消息直达 Ticket')
  expect(text()).toContain('Codex')
  expect(text()).toContain('wsl-worker')
  expect(text()).toContain(zh['monitor.tool.running'])
  expect(text()).not.toContain(secretTitle)
  expect(all('.dt-monitor-edge.is-flowing').length).toBeGreaterThan(0)
  expect(server.requests.some(request => request.path === 'execution/monitor' && request.method === 'GET')).toBe(true)
  expect(text()).not.toContain('undefined')
  await click(all('.dt-node-remote')[0]!)
  expect(text()).toContain('清除筛选')
  expect(text()).toContain('修复登录回归')
})

it('labels the quiet state, supports English and lets operators refresh', async () => {
  server.monitor = { capturedAt: now(), paused: true,
    capacity: { active: 0, max: 3, queued: 0, idle: 0, review: 0, open: 0, evaluating: 0 }, workers: [], events: [] }
  at({ page: 'monitor' })
  await mount(en)
  expect(text()).toContain(en.monitorPaused)
  expect(text()).toContain(en.monitorNoWorkers)
  expect(text()).toContain(en.monitorNoEvents)
  const before = server.requests.filter(request => request.path === 'execution/monitor').length
  await click(en.monitorRefresh)
  expect(server.requests.filter(request => request.path === 'execution/monitor').length).toBeGreaterThan(before)
})

it('keeps rendering when a newer event kind reaches the panel', async () => {
  server.monitor = { capturedAt: now(), paused: false,
    capacity: { active: 0, max: 3, queued: 0, idle: 0, review: 0, open: 1, evaluating: 0 }, workers: [],
    events: [{ id: 'future-1', at: now(), kind: 'future.event' as never, ticketId: 't1', providerId: 'codex', placement: 'remote' }],
  }
  at({ page: 'monitor' })
  await mount()
  expect(text()).toContain(zh['monitor.event.warning'])
})
