/** Browser navigation only. Runtime commands and conversation content do not cross this channel. */
export const STUDIO_PANEL_CHANNEL = 'superagent-studio/panel/v1'
export const STUDIO_PANEL_HASH = '#studio-workspace'
export const STUDIO_ACCENTS = ['ink', 'blue', 'green', 'purple'] as const
export type StudioAccent = typeof STUDIO_ACCENTS[number]
export type StudioAppearance = { dark: boolean; accent: StudioAccent }

export interface StudioPanelRoute {
  page: string
  id?: string
  query?: Record<string, string | undefined>
}

export type StudioPanelView = { kind: 'page'; route: StudioPanelRoute } | { kind: 'conversation'; sessionId?: string } | { kind: 'panel' }
export type StudioPanelRequest = { type: 'show'; id: number; view: StudioPanelView; appearance: StudioAppearance }
  | { type: 'appearance'; appearance: StudioAppearance }
  | { type: 'visibility'; active: boolean }
export type StudioPanelAction = { type: 'navigate'; route: StudioPanelRoute; replace?: boolean }
  | { type: 'back' }
  | { type: 'open-session'; sessionId: string }
  | { type: 'open-assistant'; conversationId?: string }
export type StudioPanelEvent = { type: 'ready' }
  | { type: 'shown'; id: number }
  | { type: 'error'; id: number; error: 'unavailable' | 'missing-session' | 'invalid-route' }
  | (StudioPanelAction & { id: number })

export function studioPanelConnect(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const { channel, type } = value as Record<string, unknown>
  return channel === STUDIO_PANEL_CHANNEL && type === 'connect'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const bounded = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value)
const requestId = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
function appearance(value: unknown): value is StudioAppearance {
  const data = record(value)
  return !!data && typeof data.dark === 'boolean' && STUDIO_ACCENTS.some((accent) => data.accent === accent)
}

export function validStudioRoute(value: unknown): value is StudioPanelRoute {
  const route = record(value)
  if (!route || typeof route.page !== 'string' || !/^[a-z-]{1,32}$/.test(route.page) || (route.id !== undefined && !bounded(route.id))) return false
  if (route.query === undefined) return true
  const query = record(route.query)
  if (!query) return false
  const keys = Object.keys(query)
  return keys.length <= 8 && keys.every((key) => /^[a-zA-Z]{1,18}$/.test(key) && (query[key] === undefined || bounded(query[key])))
}

export function readStudioPanelRequest(value: unknown): StudioPanelRequest | undefined {
  const data = record(value)
  if (!data) return
  if (data.type === 'visibility' && typeof data.active === 'boolean') return value as StudioPanelRequest
  if (!appearance(data.appearance)) return
  if (data.type === 'appearance') return value as StudioPanelRequest
  const view = record(data.view)
  if (data.type !== 'show' || !requestId(data.id) || !view) return
  if (view.kind === 'page' ? validStudioRoute(view.route) : view.kind === 'panel' || (view.kind === 'conversation' && (view.sessionId === undefined || bounded(view.sessionId)))) {
    return value as StudioPanelRequest
  }
}

export function readStudioPanelEvent(value: unknown): StudioPanelEvent | undefined {
  const data = record(value)
  if (!data) return
  if (data.type === 'ready') return value as StudioPanelEvent
  if (!requestId(data.id)) return
  if (data.type === 'shown' || data.type === 'back') return value as StudioPanelEvent
  if (data.type === 'error' && ['unavailable', 'missing-session', 'invalid-route'].some(error => error === data.error)) return value as StudioPanelEvent
  if (data.type === 'navigate' && validStudioRoute(data.route) && (data.replace === undefined || typeof data.replace === 'boolean')) return value as StudioPanelEvent
  if (data.type === 'open-session' && bounded(data.sessionId)) return value as StudioPanelEvent
  if (data.type === 'open-assistant' && (data.conversationId === undefined || bounded(data.conversationId))) return value as StudioPanelEvent
}

/** DSH exchanges its token via a redirect. The URL fragment stays in the browser. */
export function panelParent(hash: string, referrer: string, origin: string): string | undefined {
  if (hash !== STUDIO_PANEL_HASH) return
  try {
    const parent = new URL(referrer)
    const child = new URL(origin)
    if (parent.origin === child.origin) return child.origin
    const local = (url: URL) => (url.protocol === 'http:' || url.protocol === 'https:') &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (local(parent) && local(child)) return parent.origin
  } catch { /* An opaque or missing referrer cannot establish a parent. */ }
}
