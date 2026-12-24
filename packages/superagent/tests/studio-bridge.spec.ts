// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { STUDIO_PANEL_CHANNEL as channel, STUDIO_PANEL_HASH, type StudioPanelView } from '@superagent-studio/contracts/studio-panel'
import { registerStudioPanelBridge, type PanelBridge } from '../src/client/studio-bridge.ts'
import { initialLocation, remember } from '../src/client/route.ts'

let bridge: PanelBridge | undefined
const panel = 'dsh-superagent' as Parameters<typeof registerStudioPanelBridge>[1]
function fixture(referrer = location.origin + '/') {
  const parent = document.createElement('iframe')
  document.body.append(parent)
  const host = parent.contentWindow!
  const send = vi.spyOn(host, 'postMessage').mockImplementation(() => {})
  const origin = location.origin
  history.replaceState(null, '', '/panel/example/' + STUDIO_PANEL_HASH)
  vi.stubGlobal('parent', host)
  vi.spyOn(document, 'referrer', 'get').mockReturnValue(referrer)
  const fetchState = vi.fn(async () => Response.json({ masterId: 'master-example' }))
  vi.stubGlobal('fetch', fetchState)
  const openSession = vi.fn()
  const selectPanel = vi.fn()
  const refresh = vi.fn(async () => {})
  const list = { getSnapshot: () => ({ phase: 'ready', byId: { 'master-example': {}, worker: {} } }) }
  bridge = registerStudioPanelBridge({ sessions: { list, refresh } as never, layout: { selectPanel }, uiWorkspace: { openSession } }, panel)
  expect(bridge).toBeDefined()
  const dispatch = (data: object, source: Window = host, from = origin) => {
    window.dispatchEvent(new MessageEvent('message', { source, origin: from, data: { channel, ...data } }))
  }
  const show = (id: number, view: StudioPanelView) => dispatch({ type: 'show', id, view, appearance: { dark: true, accent: 'green' } })
  return { send, host, dispatch, show, openSession, selectPanel, refresh, fetchState, origin }
}

afterEach(() => {
  bridge?.dispose()
  bridge = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
  history.replaceState(null, '', '/')
  sessionStorage.clear()
})

it('keeps standalone DSH independent and isolates remembered routes by proxied project', () => {
  expect(registerStudioPanelBridge({} as never, panel)).toBeUndefined()
  remember({ route: { page: 'execution', id: 't1' }, stack: [] }, 'alpha')
  expect(initialLocation('alpha').route).toEqual({ page: 'execution', id: 't1' })
  expect(initialLocation('beta').route.page).toBe('monitor')
  expect(initialLocation().route.page).toBe('monitor')
})

it('only responds to the embedding window and restores the standalone layout on exit', async () => {
  const { send, dispatch, host, origin, selectPanel, show } = fixture()
  await Promise.resolve()
  expect(send).toHaveBeenCalledExactlyOnceWith({ channel, type: 'ready' }, origin)
  send.mockClear()
  dispatch({ type: 'connect', channel: 'invalid' })
  dispatch({ type: 'connect' }, window)
  dispatch({ type: 'connect' }, host, 'https://other.example.test')
  expect(send).not.toHaveBeenCalled()
  dispatch({ type: 'connect' })
  expect(send).toHaveBeenCalledExactlyOnceWith({ channel, type: 'ready' }, origin)
  show(1, { kind: 'page', route: { page: 'execution', id: 't2' } })
  expect(selectPanel).toHaveBeenCalledExactlyOnceWith(panel)
  const previous = bridge!.snapshot()!
  expect(previous.route).toMatchObject({ page: 'execution', id: 't2' })
  previous.send({ type: 'open-session', sessionId: 'worker' })
  expect(send).toHaveBeenLastCalledWith({ channel, type: 'open-session', id: 1, sessionId: 'worker' }, origin)
  expect(document.body.dataset.studioAccent).toBe('green')
  expect(document.body.dataset.studioView).toBe('page')
  show(2, { kind: 'panel' })
  expect(bridge!.snapshot()).toBeUndefined()
  expect(document.body.dataset.studioView).toBe('panel')
  send.mockClear()
  previous.send({ type: 'back' })
  previous.send({ type: 'open-session', sessionId: 'worker' })
  show(1, { kind: 'page', route: { page: 'source' } })
  bridge!.dispose()
  bridge = undefined
  dispatch({ type: 'connect' })
  expect(send).not.toHaveBeenCalled()
  expect(document.body.dataset.studioView).toBeUndefined()
  expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(false)
})

it.each([location.origin, 'http://127.0.0.1:42651'])('accepts a parent handshake after a no-referrer redirect and pins %s', async from => {
  const { send, host, dispatch, selectPanel } = fixture('')
  await Promise.resolve()
  const show = { type: 'show', id: 1, view: { kind: 'page', route: { page: 'monitor' } }, appearance: { dark: false, accent: 'ink' } }
  dispatch(show, host, from)
  dispatch({ type: 'connect' }, window, from)
  dispatch({ type: 'connect' }, host, 'https://other.example.test')
  dispatch({ type: 'connect' }, host, 'null')
  dispatch({ type: 'connect', channel: 'other' }, host, from)
  expect(send).not.toHaveBeenCalled()
  expect(selectPanel).not.toHaveBeenCalled()
  dispatch({ type: 'connect' }, host, from)
  dispatch({ type: 'connect' }, host, 'http://localhost:42652')
  dispatch(show, host, 'http://localhost:42652')
  expect(send).toHaveBeenCalledExactlyOnceWith({ channel, type: 'ready' }, from)
  expect(selectPanel).not.toHaveBeenCalled()
  dispatch(show, host, from)
  expect(selectPanel).toHaveBeenCalledExactlyOnceWith(panel)
  expect(send).toHaveBeenLastCalledWith({ channel, type: 'shown', id: 1 }, from)
})

it('resolves the active project master through DSH and refuses an unlisted conversation', async () => {
  const { show, send, fetchState, openSession, refresh, origin } = fixture()
  show(1, { kind: 'conversation' })
  await vi.waitFor(() => expect(openSession).toHaveBeenCalledExactlyOnceWith('master-example'))
  expect(fetchState).toHaveBeenCalledWith('/orchestrator/api/state', expect.objectContaining({ headers: { 'x-orchestrator-request': '1' } }))
  expect(document.body.dataset.studioView).toBe('conversation')
  show(2, { kind: 'conversation', sessionId: 'missing' })
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ channel, type: 'error', id: 2, error: 'missing-session' }, origin))
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(openSession).toHaveBeenCalledTimes(1)
  show(3, { kind: 'conversation', sessionId: 'worker' })
  await vi.waitFor(() => expect(openSession).toHaveBeenLastCalledWith('worker'))
  expect(fetchState).toHaveBeenCalledTimes(1)
})

it.each(['navigate', 'hide'])('ignores a late master response after %s', async change => {
  const { show, fetchState, dispatch, openSession, send } = fixture()
  const pending = Promise.withResolvers<Response>()
  fetchState.mockReturnValueOnce(pending.promise)
  show(1, { kind: 'conversation' })
  if (change === 'navigate') show(2, { kind: 'page', route: { page: 'monitor' } })
  else dispatch({ type: 'visibility', active: false })
  pending.resolve(Response.json({ masterId: 'master-example' }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(openSession).not.toHaveBeenCalled()
  expect(send.mock.calls.map(([value]) => value)).not.toContainEqual(expect.objectContaining({ id: 1 }))
})
