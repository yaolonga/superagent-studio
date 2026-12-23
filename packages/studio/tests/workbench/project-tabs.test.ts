import { describe, expect, it } from 'vitest'
import { parseHash, projectHref } from '@web/app/navigation'
import { visitProject } from '@web/app/ProjectTabs'

const route = (hash: string) => parseHash(hash) as Parameters<typeof visitProject>[1]

describe('项目最近页面', () => {
  it('回到各项目最近打开的位置，并区分列表与工单/线程详情', () => {
    let alpha = visitProject(undefined, route('#/p/alpha/tickets?filter=person'))
    alpha = visitProject(alpha, route(projectHref('alpha', 'tickets', 't1')))
    alpha = visitProject(alpha, route(projectHref('alpha', 'threads', 'source:thread')))
    const beta = visitProject(undefined, route(projectHref('beta', 'workspaces')))
    expect(alpha.tabs.map(tab => tab.key)).toEqual(['tickets', 'tickets:t1', 'threads:source:thread'])
    expect(alpha.tabs[0]!.href).toBe('#/p/alpha/tickets?filter=person')
    expect(beta.tabs[0]!.href).toBe('#/p/beta/workspaces')
  })

  it('筛选和设置分组更新已有标签，并限制最近访问数量', () => {
    let state = visitProject(undefined, route('#/p/alpha/config/execution'))
    state = visitProject(state, route('#/p/alpha/config/models'))
    expect(state.tabs).toHaveLength(1)
    expect(state.tabs[0]!.href).toBe('#/p/alpha/config/models')
    for (let index = 0; index < 12; index++) state = visitProject(state, route(projectHref('alpha', 'tickets', 't' + index)))
    expect(state.tabs).toHaveLength(8)
    expect(state.selected).toBe('tickets:t11')
  })
})
