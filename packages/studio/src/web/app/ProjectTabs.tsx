import type { ProfileSummary } from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '../components/Icons'
import { itemMatches, menuForRoute, projectHref, routeTitle, type RouteState } from './navigation'

type ProjectRoute = Extract<RouteState, { kind: 'p' }>
function projectTab(route: ProjectRoute) {
  const { name, page, tail, search } = route
  const item = menuForRoute(route).section.items.find(item => itemMatches(page, item))!
  const detail = tail && ['threads', 'tickets', 'session'].includes(page) ? tail : undefined
  const label = detail ? routeTitle(route).replace('详情', '') + ' · ' + detail : item.label
  const key = detail ? page + ':' + detail : item.page
  const href = projectHref(name, page, tail) + (search ? '?' + search : '')
  return { key, label, href, icon: item.icon }
}

type Tab = ReturnType<typeof projectTab>
type History = { selected: string; tabs: Tab[] }

/** A location, not a copy of a view. Filters and configuration subpages update their existing tab. */
export function visitProject(history: History | undefined, route: ProjectRoute): History {
  const tab = projectTab(route)
  const tabs = history?.tabs ?? []
  const existing = tabs.find(item => item.key === tab.key)
  if (existing?.href === tab.href && history?.selected === tab.key) return history
  return { selected: tab.key, tabs: existing ? tabs.map(item => item === existing ? tab : item) : [...tabs.slice(-7), tab] }
}

export function useProjectTabs(route: RouteState, profiles: ProfileSummary[] | undefined, navigate: (hash: string) => void) {
  const [projects, setProjects] = useState(new Map<string, History>())
  const [lastProject, setLastProject] = useState<string>()
  useEffect(() => {
    if (!profiles) return
    const valid = new Set(profiles.map(profile => profile.name))
    setProjects(current => {
      const next = new Map([...current].filter(([name]) => valid.has(name)))
      if (route.kind === 'p' && valid.has(route.name)) next.set(route.name, visitProject(next.get(route.name), route))
      return next.size === current.size && [...next].every(([key, value]) => current.get(key) === value) ? current : next
    })
    setLastProject(current => {
      if (route.kind === 'p' && valid.has(route.name)) return route.name
      return current && valid.has(current) ? current : undefined
    })
  }, [profiles, route])
  const resume = (name: string) => {
    const history = projects.get(name)
    return history?.tabs.find(item => item.key === history.selected)?.href ?? projectHref(name)
  }
  const history = route.kind === 'p' ? projects.get(route.name) : undefined
  const close = (key: string) => {
    if (!history || route.kind !== 'p' || history.tabs.length < 2) return
    const tabs = history.tabs.filter(item => item.key !== key)
    const selected = key === history.selected ? tabs[Math.max(0, history.tabs.findIndex(item => item.key === key) - 1)]!
      : tabs.find(item => item.key === history.selected)!
    setProjects(new Map(projects).set(route.name, { selected: selected.key, tabs }))
    if (key === history.selected) navigate(selected.href)
  }
  return { history, lastProject, resume, close }
}

export function ProjectTabs({ history, close }: Pick<ReturnType<typeof useProjectTabs>, 'history' | 'close'>) {
  const current = useRef<HTMLAnchorElement>(null)
  useEffect(() => { current.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' }) }, [history])
  if (!history || history.tabs.length < 2) return null
  return <nav className="studio-recent" aria-label="最近访问的项目页面">
    {history.tabs.map(({ key, label, icon, href }) => <div key={key} className="studio-recent-tab">
      <a href={href} title={label} aria-current={history.selected === key ? 'page' : undefined} ref={history.selected === key ? current : undefined}>
        <Icon name={icon} size={14} /><span>{label}</span>
      </a>
      <button type="button" aria-label={'关闭标签：' + label} onClick={() => close(key)}><Icon name="close" size={13} /></button>
    </div>)}
  </nav>
}
