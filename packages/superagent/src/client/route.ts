/** Typed panel routes, route parser, and sessionStorage location history. */
import { THREAD_FILTERS, TICKET_FILTERS, type ThreadFilter, type TicketFilter } from '../app/api.ts'
import type { SetupPlace } from '../setup.ts'
import { DECISION_FILTERS, type DecisionFilter } from './api.ts'
import type { T } from './text.ts'

export const TABS = ['monitor', 'overview', 'source', 'trigger', 'eval', 'execution', 'workspaces', 'settings'] as const
export type Tab = typeof TABS[number]
export const SETTINGS_GROUPS = ['source', 'eval', 'execution', 'prompts', 'env', 'deployment'] as const
export type SettingsGroup = typeof SETTINGS_GROUPS[number]
const EXECUTION_TABS = ['routing', 'nodes', 'governance', 'environment'] as const
export type ExecutionTab = typeof EXECUTION_TABS[number]
export type SettingsQuery = { group: SettingsGroup; source?: string; version?: string; tab?: ExecutionTab }
export type Route = { page: 'overview' | 'source' | 'monitor'; id?: undefined; query?: undefined }
  | { page: 'trigger'; id?: undefined; query?: { filter?: ThreadFilter } }
  | { page: 'trigger'; id: string; query?: { trigger?: string } }
  | { page: 'eval'; id?: undefined; query?: { filter?: DecisionFilter; window?: '24h' } }
  | { page: 'execution'; id?: undefined; query?: { filter?: TicketFilter } }
  | { page: 'execution'; id: string; query?: undefined }
  | { page: 'workspaces'; id?: string; query?: { driver?: string; attempt?: string } }
  | { page: 'settings'; id?: undefined; query: SettingsQuery }
export const HOME: Route = { page: 'monitor' }
export const settingsRoute = (group: SettingsGroup, query: Omit<SettingsQuery, 'group'> = {}): Route =>
  ({ page: 'settings', query: { group, ...query } })
export const setupPage = (place: SetupPlace): Route =>
  place === 'deployment' ? settingsRoute('deployment') : settingsRoute('source', { source: place })
export const routeLabel = (t: T, route: Route): string =>
  route.id && route.page !== 'workspaces' ? t(route.page === 'trigger' ? 'term.thread' : 'term.ticket') : t(`tab.${route.page}`)

const pick = <V extends string>(values: readonly V[], value: unknown): V | undefined => values.find(item => item === value)
function compact<Q extends object>(query: Q): Q | undefined {
  const set = Object.entries(query).filter(([, value]) => value !== undefined)
  return set.length ? Object.fromEntries(set) as Q : undefined
}
/** Validate and normalize a stored route, dropping unrecognized query filters or removed tabs (such as the legacy `policy` tab). */
export function parseRoute(value: unknown): Route | undefined {
  const { page, id, query } = (value ?? {}) as { page?: unknown; id?: unknown; query?: Record<string, unknown> }
  const text = (name: string) => typeof query?.[name] === 'string' ? query[name] as string : undefined
  const record = typeof id === 'string' && id ? id : undefined
  switch (page) {
    case 'overview': case 'source': case 'monitor': return { page }
    case 'lab': return { page: 'workspaces' }
    case 'workspaces': {
      const q = compact({ driver: text('driver'), attempt: text('attempt') })
      return { page: 'workspaces', ...(record ? { id: record } : {}), ...(q ? { query: q } : {}) }
    }
    case 'trigger': return record ? { page, id: record, query: compact({ trigger: text('trigger') }) }
      : { page, query: compact({ filter: pick(THREAD_FILTERS, query?.filter) }) }
    case 'eval': return { page, query: compact({ filter: pick(DECISION_FILTERS, query?.filter),
      window: query?.window === '24h' ? '24h' as const : undefined }) }
    case 'execution': return record ? { page, id: record } : { page, query: compact({ filter: pick(TICKET_FILTERS, query?.filter) }) }
    case 'settings': return { page, query: { group: pick(SETTINGS_GROUPS, query?.group) ?? 'source',
      ...compact({ source: text('source'), version: text('version'),
        tab: query?.group === 'execution' ? pick(EXECUTION_TABS, query.tab) : undefined }) } }
    default: return undefined
  }
}

const ROUTE_KEY = 'dsh-superagent/route'
const routeKey = (scope?: string) => scope ? ROUTE_KEY + ':' + encodeURIComponent(scope) : ROUTE_KEY
export interface Location { route: Route; stack: Route[]; group?: SettingsGroup | undefined }
export const lastSettingsGroup = ({ route, group }: Location): SettingsGroup => route.page === 'settings' ? route.query.group
  : group ?? 'source'
export function initialLocation(scope?: string): Location {
  try {
    const stored = JSON.parse(sessionStorage.getItem(routeKey(scope)) ?? 'null') as { route?: unknown; stack?: unknown; group?: unknown } | null
    const route = parseRoute(stored?.route)
    const stack = Array.isArray(stored?.stack) ? stored.stack as unknown[] : []
    if (route) return { route, stack: stack.flatMap(item => parseRoute(item) ?? []), group: pick(SETTINGS_GROUPS, stored?.group) }
  } catch (error) {
    // Route memory is a convenience; an unreadable value falls back to HOME.
    void error
  }
  return { route: HOME, stack: [] }
}
export function remember(location: Location, scope?: string): void {
  try { sessionStorage.setItem(routeKey(scope), JSON.stringify(location)) } catch (failure) { void failure /* Route memory is a convenience. */ }
}
