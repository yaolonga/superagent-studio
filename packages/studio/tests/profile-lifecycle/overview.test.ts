import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { ProfileSummary } from '../../src/shared/types.js'
import { OverviewPage } from '../../src/web/pages/OverviewPage.js'
import { ProfileOverviewPage } from '../../src/web/pages/ProfileOverviewPage.js'

const offline: ProfileSummary = {
  name: 'alpha', alias: null, orphan: false, port: 3100, panelUrl: null, feishu: false, dingtalk: false,
  repo: null, branch: null, allow: null, baseClone: null, model: null, providers: null, plugins: 1, bundles: 1,
  health: { state: 'down' },
}

it('概览显示巡检时间、积压和最早未完成时间，旧版插件不虚构摘要', () => {
  const watchdog = {
    intervalMinutes: 5, lastPatrolAt: '2026-12-10T00:00:00.000Z', activeIncidents: 7, pendingEffects: 13,
    oldestPendingAt: '2026-12-09T23:45:00.000Z',
  }
  const render = (health: ProfileSummary['health']) => renderToStaticMarkup(createElement(ProfileOverviewPage, {
    profile: { ...offline, health }, onServiceAction: vi.fn(), onSyncPlugins: vi.fn(),
  }))
  const page = render({ state: 'ready', watchdog })
  expect(page).toContain('最近工单巡检')
  expect(page).toContain('每 5 分钟')
  expect(page).toContain(new Date(watchdog.lastPatrolAt).toLocaleString())
  expect(page).toContain('7 项')
  expect(page).toContain('13 项')
  expect(page).toContain(new Date(watchdog.oldestPendingAt).toLocaleString())
  expect(render({ state: 'ready' })).not.toContain('最近工单巡检')
  expect(render({ state: 'ready', watchdog: { ...watchdog, intervalMinutes: 0 } })).toContain('已关闭')
})

it.each([
  { desired: 'running', stopUnconfirmed: false, button: '停止' },
  { desired: 'stopped', stopUnconfirmed: true, button: '重试停止' },
  { desired: 'stopped', stopUnconfirmed: false, button: null },
] as const)('HTTP 断开时项目列表和概览根据运行意图及停服证据提供操作 %j', ({ desired, stopUnconfirmed, button }) => {
  const profile = { ...offline, desired, stopUnconfirmed }
  const detail = renderToStaticMarkup(createElement(ProfileOverviewPage, {
    profile, onServiceAction: vi.fn(), onSyncPlugins: vi.fn(),
  }))
  const overview = renderToStaticMarkup(createElement(OverviewPage, {
    overview: { profiles: [profile], models: { model: null, provider: null, providers: [] }, runtime: 'fake', port: 3090 },
    catalog: null, busyProfiles: new Map(), conflicts: [], onNavigate: vi.fn(), onRemoveProfile: vi.fn(), onServiceAction: vi.fn(),
  }))
  if (stopUnconfirmed) expect(detail).toContain('尚未确认服务停止')
  for (const html of [detail, overview]) {
    const stop = html.match(/<button\b([^>]*)>((?:重试)?停止)<\/button>/)
    if (button) {
      expect(stop?.[2]).toBe(button)
      expect(stop?.[1]).not.toContain('disabled')
    } else if (stop) expect(stop[1]).toContain('disabled')
  }
})
