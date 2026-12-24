/** Studio is a navigation shell. Only DSH resolves and opens conversation identities. */
import { panelParent, readStudioPanelRequest, studioPanelConnect, STUDIO_PANEL_CHANNEL, STUDIO_PANEL_HASH,
  type StudioAppearance, type StudioPanelAction, type StudioPanelEvent, type StudioPanelRoute, type StudioPanelView } from '@superagent-studio/contracts/studio-panel'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openKnownSession, SessionNavigationError } from '../navigation.ts'
import { parseRoute, type Route } from './route.ts'
import STUDIO_STYLES from './studio.css?raw'

interface PanelHost {
  sessions: Pick<ISessions, 'list' | 'refresh'>
  layout: Pick<ILayout, 'selectPanel'>
  uiWorkspace: { openSession(id: SessionId): void }
}

export interface StudioPage {
  route: Route
  send(event: StudioPanelAction): void
}

export interface PanelBridge {
  snapshot(): StudioPage | undefined
  view(): StudioPanelView | undefined
  navigate(route: StudioPanelRoute): void
  openSession(sessionId: string): void
  subscribe(listener: () => void): () => void
  dispose(): void
}

async function masterSession(signal: AbortSignal) {
  const response = await fetch('/orchestrator/api/state', { signal, headers: { 'x-orchestrator-request': '1' } })
  if (!response.ok) throw new Error('state unavailable')
  const value: unknown = await response.json()
  if (!value || typeof value !== 'object' || !('masterId' in value) || typeof value.masterId !== 'string' || !value.masterId) {
    throw new SessionNavigationError('not-listed')
  }
  return value.masterId
}

/** The standalone plugin never subscribes to messages, and never inherits Studio's visual settings. */
export function registerStudioPanelBridge(ctx: PanelHost, panel: MainPanelId): PanelBridge | undefined {
  if (typeof window === 'undefined' || window.parent === window) return
  if (location.hash !== STUDIO_PANEL_HASH) return
  let origin = panelParent(location.hash, document.referrer, location.origin)
  if (document.referrer && !origin) return
  const send = (event: StudioPanelEvent) => {
    if (origin) window.parent.postMessage({ channel: STUDIO_PANEL_CHANNEL, ...event }, origin)
  }
  const listeners = new Set<() => void>()
  const styles = document.createElement('style')
  styles.textContent = STUDIO_STYLES
  const body = document.body
  const scheme = document.documentElement.style.colorScheme
  const dark = body.hasAttribute('data-ds-dark-theme')
  const apply = (appearance: StudioAppearance) => {
    body.dataset.studioAccent = appearance.accent
    body.toggleAttribute('data-ds-dark-theme', appearance.dark)
    document.documentElement.style.colorScheme = appearance.dark ? 'dark' : 'light'
  }
  let page: StudioPage | undefined
  let currentView: StudioPanelView | undefined
  let pending: AbortController | undefined
  let lastId = 0
  function setPage(next: StudioPage | undefined) {
    page = next
    for (const listener of listeners) listener()
  }
  async function show(view: StudioPanelView, id: number) {
    if (id <= lastId) return
    lastId = id
    currentView = view
    pending?.abort()
    const request = new AbortController()
    pending = request
    const { signal } = request
    try {
      if (view.kind === 'page') {
        const route = parseRoute(view.route)
        if (!route || route.page !== view.route.page) { send({ type: 'error', id, error: 'invalid-route' }); return }
        setPage({ route, send(event) { if (!signal.aborted) send({ ...event, id }) } })
        ctx.layout.selectPanel(panel)
      } else if (view.kind === 'conversation') {
        const target = view.sessionId ?? await masterSession(signal)
        const opened = await openKnownSession(ctx.sessions, target as SessionId,
          sessionId => ctx.uiWorkspace.openSession(sessionId), signal)
        if (!opened) return
        setPage(undefined)
      } else {
        // The full DSH workspace keeps the user's actual current panel and conversation.
        setPage(undefined)
      }
      body.dataset.studioView = view.kind
      send({ type: 'shown', id })
    } catch (error) {
      if (!signal.aborted) send({ type: 'error', id, error: error instanceof SessionNavigationError && error.code === 'not-listed'
        ? 'missing-session' : 'unavailable' })
    }
  }
  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== window.parent) return
    const data = event.data
    // DSH login can redirect with Referrer-Policy: no-referrer. In that case only a
    // valid connect from the actual embedding window may establish the origin.
    if (!origin && studioPanelConnect(data)) {
      origin = panelParent(location.hash, event.origin, location.origin)
      if (origin) document.head.append(styles)
    }
    if (!origin || event.origin !== origin) return
    if (!data || typeof data !== 'object' || !('channel' in data) || data.channel !== STUDIO_PANEL_CHANNEL) return
    if (studioPanelConnect(data)) { send({ type: 'ready' }); return }
    const request = readStudioPanelRequest(data)
    if (!request) return
    if (request.type === 'visibility') {
      if (!request.active) pending?.abort()
      body.toggleAttribute('data-studio-inactive', !request.active)
      document.dispatchEvent(new Event('studio-visibility'))
      return
    }
    apply(request.appearance)
    if (request.type === 'show') void show(request.view, request.id)
  }
  window.addEventListener('message', receive)
  // Register the DSH slots before a parent can ask us to select one.
  if (origin) {
    document.head.append(styles)
    queueMicrotask(() => send({ type: 'ready' }))
  }
  return {
    snapshot: () => page,
    view: () => currentView,
    navigate(route) { if (currentView) send({ type: 'navigate', id: lastId, route }) },
    openSession(sessionId) { if (currentView) send({ type: 'open-session', id: lastId, sessionId }) },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    dispose() {
      pending?.abort()
      window.removeEventListener('message', receive)
      listeners.clear()
      currentView = undefined
      styles.remove()
      delete body.dataset.studioView
      delete body.dataset.studioAccent
      body.removeAttribute('data-studio-inactive')
      body.toggleAttribute('data-ds-dark-theme', dark)
      document.documentElement.style.colorScheme = scheme
    },
  }
}
