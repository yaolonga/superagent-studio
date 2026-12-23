import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { Sidebar } from '@web/components/Sidebar'
import { menuForRoute, parseHash, projectHref } from '@web/app/navigation'
import { hrefFromPanel, isPanelListParent, panelView } from '@web/app/panel-navigation'
import { panelParent, readStudioPanelEvent, readStudioPanelRequest, STUDIO_PANEL_HASH } from '@superagent-studio/contracts/studio-panel'

function menu(hash: string) {
  const route = parseHash(hash)
  return renderToStaticMarkup(createElement(Sidebar, { route, overview: null, collapsed: false, onNavigate: vi.fn() }))
    .split('class="studio-context"')[1].split('</nav>')[0]
}

describe('分区导航', () => {
  it('只展示当前分区的菜单，二级标签和旧地址也能定位分区', () => {
    const home = menu('#/g/overview')
    expect(home).toContain('全部待办')
    expect(home).not.toMatch(/全部项目|新建项目|工作流模板|模型|服务器配置/)
    expect(menu('#/g/projects')).toContain('跨项目监控')
    expect(menu('#/g/projects')).not.toContain('全部待办')
    expect(menu('#/g/execution-hub')).toContain('技能')
    expect(menu('#/g/updates')).toContain('服务器配置')
    expect(menu('#/p/example/monitor')).toContain('运行诊断')
    expect(menu('#/p/example/tickets/t1')).not.toMatch(/常用入口|运行面板|运行日志/)
    expect(menuForRoute(parseHash('#/p/example/source')).section.id).toBe('prefs')
    expect(panelView(parseHash('#/p/example/source'))).toBeUndefined()
    expect(parseHash('#/p/%/session')).toEqual({ kind: 'g', page: 'overview' })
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
