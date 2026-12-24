import { validStudioRoute, type StudioPanelRoute, type StudioPanelView } from '@superagent-studio/contracts/studio-panel'
import { parseHash, projectHref, type RouteState } from './navigation'

const pages = new Map([
  ['operations', 'overview'], ['monitor', 'monitor'], ['sources', 'source'], ['threads', 'trigger'],
  ['evaluations', 'eval'], ['tickets', 'execution'], ['workspaces', 'workspaces'],
])
const groups = new Map([
  ['source-settings', 'source'], ['eval-settings', 'eval'], ['execution-settings', 'execution'],
  ['prompt-settings', 'prompts'], ['environment-settings', 'env'], ['deployment', 'deployment'],
])
const allowedQuery = new Set(['filter', 'window', 'trigger', 'source', 'version', 'driver', 'attempt', 'tab'])

function selectQuery(entries: Iterable<[string, string | undefined]>) {
  const query: Record<string, string> = {}
  for (const [key, value] of entries) if (value && allowedQuery.has(key)) query[key] = value
  return query
}

/** The root /source URL was Studio's legacy project configuration page. */
export function panelView(route: RouteState): StudioPanelView | undefined {
  if (route.kind !== 'p') return
  if (route.page === 'panel') return { kind: 'panel' }
  if (route.page === 'overview') return { kind: 'page', route: { page: 'monitor' } }
  if (route.page === 'session') return { kind: 'conversation', ...(route.tail ? { sessionId: route.tail } : {}) }
  const group = groups.get(route.page)
  const page = group ? 'settings' : pages.get(route.page)
  if (!page) return
  const query = selectQuery(new URLSearchParams(route.search))
  if (group) query.group = group
  return { kind: 'page', route: { page, ...(route.tail ? { id: route.tail } : {}), ...(Object.keys(query).length ? { query } : {}) } }
}

export function hrefFromPanel(project: string, route: StudioPanelRoute) {
  if (!validStudioRoute(route)) return
  const key = route.page === 'settings' ? route.query?.group : route.page
  const mapping = route.page === 'settings' ? groups : pages
  const page = [...mapping].find(([, value]) => value === key)?.[0]
  if (page) return projectHref(project, page, route.id, selectQuery(Object.entries(route.query ?? {})))
}

/** Only pop a Studio-created entry if it came from the same project's matching list. */
export function isPanelListParent(project: string, route: StudioPanelRoute, from: unknown) {
  if (!route.id || typeof from !== 'string') return false
  const parent = parseHash(from)
  if (parent.kind !== 'p' || parent.name !== project || parent.tail) return false
  const entry = panelView(parent)
  return entry?.kind === 'page' && entry.route.page === route.page
}
