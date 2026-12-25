import { isProfileUp, type ProfileSummary } from '@shared/types'
import { readStudioPanelEvent, STUDIO_PANEL_CHANNEL, STUDIO_PANEL_HASH, type StudioPanelRequest,
  type StudioPanelView, type StudioAppearance } from '@superagent-studio/contracts/studio-panel'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../components/Icons'
import { profileLabel } from '../components/Sidebar'
import { panelAccessIssue } from './activity'
import { projectHref, type RouteState } from './navigation'
import { hrefFromPanel, isPanelListParent, panelView } from './panel-navigation'
import { retainRecentProjectFrames } from './project-frame-cache'

interface FrameProps {
  profile: ProfileSummary
  href: string
  view?: StudioPanelView
  appearance: StudioAppearance
  navigate(hash: string, replace?: boolean, fromPanel?: boolean): void
  onOpenAssistant?(conversationId?: string): void
}

const titles = {
  'missing-session': '暂未找到项目会话',
  'invalid-route': '当前项目不支持此页面',
  unavailable: '无法显示项目页面',
  timeout: '项目页面响应超时',
} as const

const messages = {
  'missing-session': '项目会话尚未出现在 DSH 会话列表中。稍后重试，或打开 DSH运行面板 检查会话。',
  'invalid-route': '当前项目不支持这个页面。请检查项目运行版本，或打开完整 DSH运行面板。',
  unavailable: '暂时无法打开这个页面，请检查项目服务状态后重试。',
  timeout: '项目没有响应导航请求。请确认项目已加载新版 SuperAgent，或打开完整 DSH运行面板。',
} as const

function ProjectFrame({ profile, href, view, appearance, navigate, onOpenAssistant }: FrameProps) {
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
  const latest = useRef({ view, appearance, navigate, onOpenAssistant, key })
  latest.current = { view, appearance, navigate, onOpenAssistant, key }
  const name = profile.name
  useEffect(() => {
    const receive = (event: MessageEvent<unknown>) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== origin) return
      const data = event.data
      if (!data || typeof data !== 'object' || !('channel' in data) || data.channel !== STUDIO_PANEL_CHANNEL) return
      const message = readStudioPanelEvent(data)
      if (!message) return
      if (message.type === 'ready') { setConnection(value => value + 1); return }
      const { view, navigate, onOpenAssistant, key } = latest.current
      if (!view || message.id !== requestId.current) return
      if (message.type === 'open-assistant') {
        onOpenAssistant?.(message.conversationId)
        return
      }
      if (message.type === 'error' || message.type === 'shown') {
        window.clearTimeout(timeout.current)
        if (message.type === 'error') setFailure(message.error)
        else { setShown(key); setFailure(undefined) }
        return
      }
      if (view.kind === 'conversation') {
        if (message.type === 'open-session') {
          navigate(projectHref(name, 'session', message.sessionId === profile.health.master ? undefined : message.sessionId), false, true)
        } else if (message.type === 'navigate') {
          const next = hrefFromPanel(name, message.route)
          if (next) navigate(next, false, true)
        }
        return
      }
      if (view.kind !== 'page') return
      if (message.type === 'navigate') {
        const next = hrefFromPanel(name, message.route)
        if (next) navigate(next, message.replace, true)
      } else if (message.type === 'open-session') {
        navigate(projectHref(name, 'session', message.sessionId === profile.health.master ? undefined : message.sessionId), false, true)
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
  const address = profile.port ? `127.0.0.1:${profile.port}` : url.pathname
  const targetLabel =
    view?.kind === 'page'
      ? `${view.route.page}${view.route.id ? ` / ${view.route.id}` : ''}`
      : view?.kind === 'conversation'
        ? view.sessionId
          ? `conversation / ${view.sessionId}`
          : 'conversation / master'
        : 'panel'

  return (
    <div className="studio-project-frame" hidden={!active}>
      <iframe ref={frame} key={retry} className="frame" src={url.href} referrerPolicy="origin"
        title={profileLabel(profile) + ' 项目工作区'} tabIndex={active && displayed ? 0 : -1}
        style={{ visibility: displayed ? 'visible' : 'hidden' }}
        onLoad={() => setLoaded(true)} />
      {active && !displayed && (
        <div className="studio-frame-loading panel-unavailable" role="status">
          <div className="panel-unavailable-card">
            <div className="panel-status-mark" aria-hidden="true">
              <span className={`panel-status-icon${failure ? ' warn' : ' active'}`}>
                {failure ? <Icon name="panel" size={22} /> : <span className="spinner" />}
              </span>
            </div>

            <h2>{failure ? titles[failure] : '正在连接项目工作区'}</h2>
            <p className="panel-status-description">
              {failure ? messages[failure] : '正在与项目 DSH运行面板建立导航连接并同步界面状态，请稍候。'}
            </p>

            <div className="panel-status-endpoint">
              <span className="panel-endpoint-label">面板地址</span>
              <code title={address}>{address}</code>
            </div>

            <div className="panel-status-actions">
              {failure ? (
                <>
                  <button type="button" className="panel-start-button" onClick={retryLoad}>
                    <Icon name="refresh" size={15} />
                    重新连接
                  </button>
                  <a className="btn panel-logs-button" href={projectHref(name, 'panel')}>
                    <Icon name="dsh" size={15} />
                    打开DSH运行面板
                  </a>
                  <a className="btn panel-logs-button" href={projectHref(name, 'logs')}>
                    <Icon name="logs" size={15} />
                    运行日志
                  </a>
                </>
              ) : (
                <a className="btn panel-logs-button" href={projectHref(name, 'panel')}>
                  <Icon name="dsh" size={15} />
                  打开DSH运行面板
                </a>
              )}
            </div>

            {failure && (
              <details className="panel-diagnostics">
                <summary>
                  <Icon name="caret" size={12} />
                  <span>查看诊断信息</span>
                </summary>
                <div className="panel-diagnostics-content">
                  <span>失败类型：{failure}</span>
                  <span>目标视图：<code>{targetLabel}</code></span>
                  <span>服务状态：{profile.health.state || 'unknown'}</span>
                  {profile.health.detail ? <code>{profile.health.detail}</code> : null}
                </div>
              </details>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function canOpenFrame(profile: ProfileSummary) {
  return !profile.orphan && !panelAccessIssue(profile) && isProfileUp(profile.health.state) && profile.health.state !== 'starting'
}

interface FramesProps extends Pick<FrameProps, 'appearance' | 'navigate' | 'onOpenAssistant'> {
  profiles: ProfileSummary[]
  route: RouteState
  proxy: boolean
  revisions: Record<string, number>
}

/** Keep a small LRU of project frames; each embeds a complete DSH UI runtime. */
export function ProjectFrames({ profiles, route, proxy, revisions, appearance, navigate, onOpenAssistant }: FramesProps) {
  const [visited, setVisited] = useState<string[]>([])
  const view = panelView(route)
  const current = route.kind === 'p' && view ? route.name : undefined
  const availableNames = profiles.filter(canOpenFrame).map(p => p.name)
  // Derive the bounded list during render as well as committing it to state below.
  // That way a switch to a fourth project never mounts a transient fourth iframe.
  const availableKey = availableNames.join('\u0000')
  const retained = useMemo(
    () => retainRecentProjectFrames(visited, current, availableNames),
    [visited, current, availableKey],
  )
  useEffect(() => {
    setVisited(previous => previous.length === retained.length && previous.every((name, index) => name === retained[index])
      ? previous
      : retained)
  }, [retained])
  return <>{profiles.map(profile => {
    if (!retained.includes(profile.name) || !canOpenFrame(profile)) return null
    const href = proxy ? profile.panelUrl : profile.directPanelUrl
    if (!href) return null
    return <ProjectFrame key={[profile.name, href, revisions[profile.name] ?? 0].join(':')}
      profile={profile} href={href} view={current === profile.name ? view : undefined}
      appearance={appearance} navigate={navigate} onOpenAssistant={onOpenAssistant} />
  })}</>
}
