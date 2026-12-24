import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { Sidebar } from '@web/components/Sidebar'
import { ServiceActions } from '@web/components/ServiceActions'
import { activeGlobalSection, menuForRoute, parseHash, projectHref, routeBreadcrumbs, routeTitle } from '@web/app/navigation'
import { hrefFromPanel, isPanelListParent, panelView } from '@web/app/panel-navigation'
import { panelParent, readStudioPanelEvent, readStudioPanelRequest, STUDIO_PANEL_HASH } from '@superagent-studio/contracts/studio-panel'
import type { ProfileSummary } from '@shared/types'

function sidebarParts(hash: string) {
  const route = parseHash(hash)
  const html = renderToStaticMarkup(createElement(Sidebar, { route, overview: null, collapsed: false, onNavigate: vi.fn() }))
  const [afterRail = ''] = html.split('class="studio-section-rail"').slice(1)
  const [rail = '', rest = ''] = afterRail.split('</nav>')
  const context = rest.split('class="studio-context"')[1] ?? ''
  return { rail, context }
}

function menu(hash: string) {
  return sidebarParts(hash).context
}

describe('分区导航', () => {
  it('最外层全局图标轨在全局与项目内保持稳定，二级栏展示当前分区或分组项目菜单', () => {
    const home = sidebarParts('#/g/overview')
    expect(home.rail).toContain('工作台')
    expect(home.rail).toContain('资源')
    expect(home.context).toContain('全部待办')
    expect(home.context).not.toMatch(/全部项目|新建项目|工作流模板|模型|服务器配置/)
    expect(menu('#/g/projects')).toContain('跨项目监控')
    expect(menu('#/g/projects')).toContain('当前项目')
    expect(menu('#/g/projects')).toContain('aria-pressed="true">全部项目')
    expect(menu('#/g/projects')).not.toContain('>新建项目<')
    expect(menu('#/g/projects')).not.toContain('全部待办')
    expect(menu('#/g/execution-hub')).toContain('技能')
    expect(menu('#/g/updates')).toContain('服务器配置')

    const project = sidebarParts('#/p/example/tickets/t1')
    expect(project.rail).toContain('工作台')
    expect(project.rail).toContain('项目')
    expect(project.rail).toContain('资源')
    expect(project.rail).toContain('管理')
    expect(activeGlobalSection(parseHash('#/p/example/tickets/t1')).id).toBe('projects')
    expect(project.context).toMatch(/aria-pressed="true"[^>]*>当前项目/)
    expect(project.context).toContain('aria-pressed="false">全部项目')
    expect(project.context).toContain('DSH运行面板')
    expect(project.context).not.toContain('>全局流转<')
    expect(project.context).toContain('编排概况')
    expect(project.context).toContain('运行日志')
    expect(project.context).toContain('运行时设置')
    expect(project.context).toContain('Studio 档案')
    expect(parseHash('#/p/example/monitor')).toEqual({ kind: 'p', name: 'example', page: 'monitor' })
    expect(project.context.indexOf('主会话')).toBeLessThan(project.context.indexOf('工作区'))
    expect(project.context.indexOf('工作区')).toBeLessThan(project.context.indexOf('DSH运行面板'))
    expect(project.context.match(/\/workspaces"/g)).toHaveLength(1)

    const liveSidebar = renderToStaticMarkup(createElement(Sidebar, {
      route: parseHash('#/p/example/overview'),
      overview: {
        runtime: 'wsl',
        port: 3091,
        models: { provider: null, model: null, providers: [] },
        profiles: [{
          name: 'example', alias: null, orphan: false, panelUrl: null, feishu: false, dingtalk: false,
          repo: null, branch: null, allow: null, baseClone: null, model: null, providers: null,
          plugins: 1, bundles: 1, health: { state: 'ready', running: 2 },
        }],
      },
      collapsed: false,
      onNavigate: vi.fn(),
    }))
    expect(liveSidebar).toContain('studio-nav-live')
    expect(liveSidebar).toContain('2 个任务正在执行中')

    const idleSidebar = renderToStaticMarkup(createElement(Sidebar, {
      route: parseHash('#/p/example/overview'),
      overview: {
        runtime: 'wsl',
        port: 3091,
        models: { provider: null, model: null, providers: [] },
        profiles: [{
          name: 'example', alias: null, orphan: false, panelUrl: null, feishu: false, dingtalk: false,
          repo: null, branch: null, allow: null, baseClone: null, model: null, providers: null,
          plugins: 1, bundles: 1, health: { state: 'ready', running: 0 },
        }],
      },
      collapsed: false,
      onNavigate: vi.fn(),
    }))
    expect(idleSidebar).not.toContain('studio-nav-live')

    expect(menuForRoute(parseHash('#/p/example/source')).section.id).toBe('prefs')
    expect(panelView(parseHash('#/p/example/source'))).toBeUndefined()
    expect(parseHash('#/p/%/session')).toEqual({ kind: 'g', page: 'overview' })
    expect(parseHash('#/g/new')).toEqual({ kind: 'g', page: 'new' })
    expect(routeTitle(parseHash('#/g/new'))).toBe('新建项目')
    expect(activeGlobalSection(parseHash('#/g/new')).id).toBe('projects')
  })

  it('统一生成全局与项目页面的面包屑层级', () => {
    expect(routeBreadcrumbs(parseHash('#/g/overview'))).toEqual([
      { label: '工作台', href: '#/g/overview' },
      { label: '总览' },
    ])
    expect(routeBreadcrumbs(parseHash('#/g/todos'))).toEqual([
      { label: '工作台', href: '#/g/overview' },
      { label: '全部待办' },
    ])
    expect(routeBreadcrumbs(parseHash('#/g/new'))).toEqual([
      { label: '项目', href: '#/g/projects' },
      { label: '新建项目' },
    ])
    expect(routeBreadcrumbs(parseHash('#/g/execution-hub'))).toEqual([
      { label: '资源', href: '#/g/agents' },
      { label: '执行器' },
    ])
    expect(routeBreadcrumbs(parseHash('#/g/updates'))).toEqual([
      { label: '管理', href: '#/g/server-settings' },
      { label: '环境与更新' },
    ])
    expect(routeBreadcrumbs(parseHash('#/g/faq'))).toEqual([
      { label: '帮助中心' },
    ])
    expect(routeBreadcrumbs(parseHash('#/p/example/overview'), '示例项目')).toEqual([
      { label: '项目', href: '#/g/projects' },
      { label: '示例项目', href: '#/p/example/overview', title: '示例项目' },
      { label: '项目概览' },
    ])
  })

  it('工单、线程、工作区和所有设置分组均可往返，筛选参数保留且不传任意参数', () => {
    for (const route of [
      { page: 'trigger', id: 'source:群/线程?1', query: { trigger: 'event#2' } },
      { page: 'trigger', query: { filter: 'subscribed' } },
      { page: 'execution', id: 't2' }, { page: 'execution', query: { filter: 'person' } },
      { page: 'workspaces', id: 't2', query: { driver: 'hosted-agent:local:codex', attempt: 'r1' } },
      { page: 'eval', query: { window: '24h', filter: 'work' } },
      { page: 'source' }, { page: 'monitor' }, { page: 'overview' },
      { page: 'settings', query: { group: 'execution', tab: 'nodes' } },
      ...['source','eval','execution','prompts','env','deployment'].map(group => ({ page: 'settings', query: { group } })),
    ]) {
      const hash = hrefFromPanel('alpha', route)!
      expect(hash).toMatch(/^#\/p\/alpha\//)
      expect(panelView(parseHash(hash))).toEqual({ kind: 'page', route })
    }
    expect(hrefFromPanel('alpha', { page: 'settings', query: { group: 'bad' } })).toBeUndefined()
    expect(hrefFromPanel('alpha', { page: 'execution', query: { extra: 'ignored' } })).toBe('#/p/alpha/tickets')
    expect(panelView(parseHash(projectHref('alpha', 'overview')))).toEqual({ kind: 'page', route: { page: 'monitor' } })
    expect(panelView(parseHash(projectHref('alpha', 'session')))).toEqual({ kind: 'conversation' })
    expect(panelView(parseHash(projectHref('alpha', 'session', 'worker/1')))).toEqual({ kind: 'conversation', sessionId: 'worker/1' })
  })

  it('详情操作只能回到同项目同类列表', () => {
    const detail = { page: 'execution', id: 't2' }
    expect(isPanelListParent('alpha', detail, '#/p/alpha/tickets?filter=person')).toBe(true)
    for (const from of ['#/p/beta/tickets', '#/p/alpha/threads', '#/p/alpha/tickets/t1', '#/g/todos', null]) {
      expect(isPanelListParent('alpha', detail, from)).toBe(false)
    }
  })
})

it('面板只在显式嵌入的同源或本机页面启用，拒绝错误消息和无效路由', () => {
  const studio = 'https://studio.example.test'
  expect(panelParent(STUDIO_PANEL_HASH, studio + '/', studio)).toBe(studio)
  expect(panelParent(STUDIO_PANEL_HASH, 'http://localhost:3090/', 'http://127.0.0.1:3091')).toBe('http://localhost:3090')
  expect(panelParent('', studio, studio)).toBeUndefined()
  expect(panelParent(STUDIO_PANEL_HASH, '', studio)).toBeUndefined()
  expect(panelParent(STUDIO_PANEL_HASH, 'https://other.example.test', studio)).toBeUndefined()
  expect(readStudioPanelEvent({ type: 'navigate', id: 1, route: { page: '../g/overview' } })).toBeUndefined()
  expect(readStudioPanelEvent({ type: 'open-session', id: 1, sessionId: '' })).toBeUndefined()
  for (const action of [{ type: 'back' }, { type: 'open-session', sessionId: 'worker' }, { type: 'navigate', route: { page: 'monitor' } }]) {
    expect(readStudioPanelEvent(action)).toBeUndefined()
    expect(readStudioPanelEvent({ ...action, id: 0 })).toBeUndefined()
    expect(readStudioPanelEvent({ ...action, id: 2 })).toEqual({ ...action, id: 2 })
  }
  expect(readStudioPanelRequest({ type: 'show', id: 1, view: { kind: 'conversation' },
    appearance: { accent: 'invalid', dark: true } })).toBeUndefined()
})

describe('服务操作按钮', () => {
  const base = {
    name: 'alpha',
    plugins: 0,
    bundles: 0,
    health: { state: 'stopped' },
  } as ProfileSummary

  it('按在线、离线和停止未确认状态展示对应动作', () => {
    const stopped = renderToStaticMarkup(createElement(ServiceActions, { profile: base, emphasis: 'soft', onAction: vi.fn() }))
    expect(stopped).toContain('启动')
    expect(stopped).toContain('studio-btn-start-soft')
    expect(stopped).not.toContain('停止')

    const running = renderToStaticMarkup(createElement(ServiceActions, { profile: { ...base, health: { state: 'ready' } }, onAction: vi.fn() }))
    expect(running).toContain('重启')
    expect(running).toContain('停止')
    expect(running).not.toContain('启动')

    const unconfirmed = renderToStaticMarkup(createElement(ServiceActions, { profile: { ...base, stopUnconfirmed: true }, onAction: vi.fn() }))
    expect(unconfirmed).toContain('重试停止')
    expect(unconfirmed).toContain('urgent')
  })
})
