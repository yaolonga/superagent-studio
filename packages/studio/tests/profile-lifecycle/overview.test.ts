import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { ProfileSummary } from '../../src/shared/types.js'
import { ProjectsPage } from '../../src/web/pages/ProjectsPage.js'
import { ProfileOverviewPage } from '../../src/web/pages/ProfileOverviewPage.js'
import { PanelUnavailable } from '../../src/web/app/PanelUnavailable.js'

const offline: ProfileSummary = {
  name: 'alpha', alias: null, orphan: false, port: 3100, panelUrl: null, feishu: false, dingtalk: false,
  repo: null, branch: null, allow: null, baseClone: null, model: null, providers: null, plugins: 1, bundles: 1,
  health: { state: 'down' },
}

it('面板登录过期时提供刷新与诊断，避免重复启动服务', () => {
  const profile = { ...offline, health: { state: 'http 401' } }
  const page = renderToStaticMarkup(createElement(PanelUnavailable, { profile, onStart: vi.fn(), onRefresh: vi.fn(), onViewLogs: vi.fn() }))
  expect(page).toContain('面板认证失败')
  expect(page).toContain('刷新服务状态')
  expect(page).toContain('#/p/alpha/health')
  expect(page).not.toContain('启动项目服务')
})

it('运行诊断显示巡检时间、积压和最早未完成时间，旧版插件不虚构摘要', () => {
  const watchdog = {
    intervalMinutes: 5, lastPatrolAt: '2026-12-10T00:00:00.000Z', activeIncidents: 7, pendingEffects: 13,
    oldestPendingAt: '2026-12-09T23:45:00.000Z',
  }
  const render = (health: ProfileSummary['health']) => renderToStaticMarkup(createElement(ProfileOverviewPage, {
    diagnostics: true, profile: { ...offline, health }, onServiceAction: vi.fn(),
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
    diagnostics: false, profile, onServiceAction: vi.fn(),
  }))
  const overview = renderToStaticMarkup(createElement(ProjectsPage, {
    overview: { profiles: [profile], models: { model: null, provider: null, providers: [] }, runtime: 'fake', port: 3090 },
    busyProfiles: new Map(), onRemoveProfile: vi.fn(), onServiceAction: vi.fn(),
  }))
  expect(overview).not.toContain('主会话</button>')
  expect(overview).not.toContain('打开 DSH 运行面板')
  if (stopUnconfirmed) expect(detail).toContain('尚未确认服务停止')
  for (const html of [detail, overview]) {
    const stop = html.match(/<button\b([^>]*)>(?:<svg\b[\s\S]*?<\/svg>)?<span>((?:重试)?停止)<\/span><\/button>/)
    if (button) {
      expect(stop?.[2]).toBe(button)
      expect(stop?.[1]).not.toContain('disabled')
    } else {
      expect(stop).toBeNull()
    }
  }
})
