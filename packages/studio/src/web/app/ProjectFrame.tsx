import { isProfileUp, type ProfileSummary } from '@shared/types'
import { readStudioPanelEvent, STUDIO_PANEL_CHANNEL, STUDIO_PANEL_HASH, type StudioPanelRequest,
  type StudioPanelView, type StudioAppearance } from '@superagent-studio/contracts/studio-panel'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { profileLabel } from '../components/Sidebar'
import { panelAccessIssue } from './activity'
import { projectHref, type RouteState } from './navigation'
import { hrefFromPanel, isPanelListParent, panelView } from './panel-navigation'

interface FrameProps {
  profile: ProfileSummary
  href: string
  view?: StudioPanelView
  appearance: StudioAppearance
  navigate(hash: string, replace?: boolean, fromPanel?: boolean): void
}

const messages = {
  'missing-session': '项目会话尚未出现在 DSH 会话列表中。稍后重试，或打开运行面板检查会话。',
  'invalid-route': '当前项目不支持这个页面。请检查项目运行版本。',
  unavailable: '暂时无法打开这个页面，请检查项目服务状态。',
  timeout: '项目没有响应导航请求。请确认项目已加载新版 SuperAgent，或打开完整运行面板。',
}

function ProjectFrame({ profile, href, view, appearance, navigate }: FrameProps) {
  const frame = useRef<HTMLIFrameElement>(null)
  const requestId = useRef(0)
  const timeout = useRef<number>()
  const active = !!view
  const key = view && JSON.stringify(view)
  const [connection, setConnection] = useState(0)
  const ready = connection > 0
  const [loaded, setLoaded] = useState(false)
  const [shown, setShown] = useState<string>()
  const [failure, setFailure] = useState<keyof typeof messages>()
  const [retry, setRetry] = useState(0)
  const url = new URL(href, window.location.origin)
  url.hash = STUDIO_PANEL_HASH
  const origin = url.origin
  const post = useCallback((request: StudioPanelRequest | { type: 'connect' }) => {
    frame.current?.contentWindow?.postMessage({ channel: STUDIO_PANEL_CHANNEL, ...request }, origin)
  }, [origin])
  const latest = useRef({ view, appearance, navigate, key })
  latest.current = { view, appearance, navigate, key }
  const name = profile.name
  useEffect(() => {
    const receive = (event: MessageEvent<unknown>) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== origin) return
      const data = event.data
      if (!data || typeof data !== 'object' || !('channel' in data) || data.channel !== STUDIO_PANEL_CHANNEL) return
      const message = readStudioPanelEvent(data)
      if (!message) return
      if (message.type === 'ready') { setConnection(value => value + 1); return }
      const { view, navigate, key } = latest.current
      if (!view || message.id !== requestId.current) return
      if (message.type === 'error' || message.type === 'shown') {
        window.clearTimeout(timeout.current)
        if (message.type === 'error') setFailure(message.error)
        else { setShown(key); setFailure(undefined) }
        return
      }
      if (view.kind !== 'page') return
      if (message.type === 'navigate') {
        const next = hrefFromPanel(name, message.route)
        if (next) navigate(next, message.replace, true)
      } else if (message.type === 'open-session') {
        navigate(projectHref(name, 'session', message.sessionId === profile.health.master ? undefined : message.sessionId))
      } else if (message.type === 'back') {
        if (isPanelListParent(name, view.route, window.history.state?.studioFrom)) {
          window.history.back()
          return
        }
        const parent = { ...view.route, id: undefined, query: undefined }
        navigate(hrefFromPanel(name, parent) ?? projectHref(name), true)
      }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [name, origin, profile.health.master])

  // The DSH login redirect retains the fragment. If its client starts late, repeat only the harmless handshake.
  useEffect(() => {
    if (ready || !loaded || !active || failure) return
    post({ type: 'connect' })
    const timer = window.setInterval(() => post({ type: 'connect' }), 750)
    return () => window.clearInterval(timer)
  }, [ready, loaded, active, post, failure])
  useLayoutEffect(() => {
    if (ready) post({ type: 'visibility', active })
  }, [active, connection, post])
  const { dark, accent } = appearance
  useEffect(() => {
    if (ready) post({ type: 'appearance', appearance: { dark, accent } })
  }, [dark, accent, connection, post])
  useLayoutEffect(() => {
    setFailure(undefined)
    setShown(undefined)
    const { view, appearance: { dark, accent } } = latest.current
    if (!view) return
    const id = ++requestId.current
    if (ready) post({ type: 'show', id, view, appearance: { dark, accent } })
    timeout.current = window.setTimeout(() => {
      if (requestId.current === id) setFailure('timeout')
    }, 15_000)
    return () => { window.clearTimeout(timeout.current); requestId.current++ }
  }, [connection, key, post, retry])

  const full = view?.kind === 'panel'
  const displayed = full && !ready ? loaded : !!shown && shown === key
  const retryLoad = () => {
    setFailure(undefined)
    setConnection(0)
    setLoaded(false)
    setRetry((count) => count + 1)
  }
  return (
    <div className="studio-project-frame" hidden={!active}>
      <iframe ref={frame} key={retry} className="frame" src={url.href} referrerPolicy="origin"
        title={profileLabel(profile) + ' DSH 工作区'} tabIndex={active && displayed ? 0 : -1}
        style={{ visibility: displayed ? 'visible' : 'hidden' }}
        onLoad={() => setLoaded(true)} />
      {active && !displayed && <div className="studio-frame-loading" role="status">
        {failure ? <>
          <h2>无法显示项目页面</h2><p>{messages[failure]}</p>
          <div className="row"><button type="button" className="primary" onClick={retryLoad}>重新连接</button>
            <a className="btn" href={projectHref(name, 'panel')}>打开运行面板</a>
            <a className="btn" href={projectHref(name, 'logs')}>查看日志</a></div>
        </> : <><span className="spinner" /><span>正在连接项目工作区…</span></>}
      </div>}
    </div>
  )
}

export function canOpenFrame(profile: ProfileSummary) {
  return !profile.orphan && !panelAccessIssue(profile) && isProfileUp(profile.health.state) && profile.health.state !== 'starting'
}

interface FramesProps extends Pick<FrameProps, 'appearance' | 'navigate'> {
  profiles: ProfileSummary[]
  route: RouteState
  proxy: boolean
  revisions: Record<string, number>
}

/** Lazy per-project frames. A stopped, removed or restarted project cannot reuse its old document. */
export function ProjectFrames({ profiles, route, proxy, revisions, appearance, navigate }: FramesProps) {
  const [visited, setVisited] = useState<Set<string>>(new Set())
  const view = panelView(route)
  const current = route.kind === 'p' && view ? route.name : undefined
  useEffect(() => {
    setVisited(previous => {
      const next = new Set(profiles.filter(p => canOpenFrame(p) && (previous.has(p.name) || p.name === current)).map(p => p.name))
      return previous.size === next.size && [...next].every(name => previous.has(name)) ? previous : next
    })
  }, [current, profiles])
  return <>{profiles.map(profile => {
    if ((!visited.has(profile.name) && profile.name !== current) || !canOpenFrame(profile)) return null
    const href = proxy ? profile.panelUrl : profile.directPanelUrl
    if (!href) return null
    return <ProjectFrame key={[profile.name, href, revisions[profile.name] ?? 0].join(':')}
      profile={profile} href={href} view={current === profile.name ? view : undefined}
      appearance={appearance} navigate={navigate} />
  })}</>
}
