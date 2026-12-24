import { PROFILE_WATCHDOG_LABELS, type ProfileSummary } from '@shared/types'
import { eventLabels, type ProjectEvent } from '@shared/project-activity'
import { useEffect, useRef, useState } from 'react'
import { client } from '../api/client'
import { Icon } from '../components/Icons'
import { Status } from '../pages/OverviewPage'
import { ProfileLogsPage } from '../pages/ProfileLogsPage'
import { readable } from './activity'
import { projectHref } from './navigation'

function ProjectEvents({ name }: { name: string }) {
  const [events, setEvents] = useState<ProjectEvent[] | null>()
  useEffect(() => {
    const controller = new AbortController()
    let timer: number
    const refresh = async () => {
      if (!document.hidden) {
        const result = await client.projectEvents(name, controller.signal).catch(() => null)
        if (!controller.signal.aborted) setEvents(result)
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, 5000)
    }
    void refresh()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [name])
  if (events === undefined) return <p className="muted">正在获取执行事件…</p>
  if (events === null) return <p className="muted">暂时无法读取执行事件，稍后自动重试</p>
  if (!events.length) return <p className="muted">最近 30 分钟没有执行事件</p>
  return <ol className="studio-recent-events">
    {events.map(({ at, kind, ticketId }, index) => <li key={at + ':' + index}>
      <time dateTime={at}>{new Date(at).toLocaleTimeString()}</time><span>{eventLabels[kind]}</span>
      {ticketId && <a href={projectHref(name, 'tickets', ticketId)}>工单 · {ticketId}</a>}
    </li>)}
  </ol>
}

function HealthSummary({ profile }: { profile: ProfileSummary }) {
  const guard = profile.watchdog
  const patrol = profile.health.watchdog
  return <dl className="kv">
    <dt>项目状态</dt><dd><Status profile={profile} /></dd>
    <dt>服务守护</dt><dd>{profile.watchdogUnavailable ? '状态不可读' : guard ? PROFILE_WATCHDOG_LABELS[guard.state] : '暂无记录'}</dd>
    <dt>工单巡检</dt><dd>{patrol ? patrol.activeIncidents + ' 项未解决异常 · ' + patrol.pendingEffects + ' 项操作排队中' : '暂无记录'}</dd>
    <dt>最近巡检</dt><dd>{patrol?.lastPatrolAt ? new Date(patrol.lastPatrolAt).toLocaleString() : '暂无记录'}</dd>
  </dl>
}

const tools = [
  ['events', '执行事件', 'activity', 'monitor'], ['logs', '运行日志', 'logs', 'logs'], ['health', '运行诊断', 'doctor', 'health'],
] as const

export function ProjectDock({
  profile,
  onToast,
  requestedTool,
  onRequestedToolHandled,
}: {
  profile: ProfileSummary
  onToast(message: string, error?: boolean): void
  requestedTool?: (typeof tools)[number][0] | null
  onRequestedToolHandled?: () => void
}) {
  const [active, setActive] = useState<(typeof tools)[number]>()
  const trigger = useRef<HTMLButtonElement>()
  useEffect(() => {
    if (!requestedTool) return
    const matched = tools.find((item) => item[0] === requestedTool)
    if (matched) setActive(matched)
    onRequestedToolHandled?.()
  }, [requestedTool, onRequestedToolHandled])
  const close = () => {
    setActive(undefined)
    trigger.current?.focus()
  }
  return (
    <footer className="studio-dock" onKeyDown={(event) => { if (event.key === 'Escape' && active) close() }}>
      {active && (
        <section id="project-tray" aria-label={active[1]}>
          <header>
            <strong>
              {active[1]} <small>快捷预览</small>
            </strong>
            <a href={projectHref(profile.name, active[3])} onClick={close}>
              打开完整页面 <Icon name="caret" size={13} />
            </a>
            <button className="studio-icon-action" type="button" aria-label="收起运行信息" onClick={close}>
              <Icon name="close" size={16} />
            </button>
          </header>
          <div className="studio-tray-body">
            {active[0] === 'events' ? (
              readable(profile) ? <ProjectEvents name={profile.name} /> : <p className="muted">项目就绪后可查看执行事件</p>
            ) : active[0] === 'logs' ? (
              <ProfileLogsPage compact profileName={profile.name} onToast={onToast} />
            ) : (
              <HealthSummary profile={profile} />
            )}
          </div>
        </section>
      )}
      <div className="studio-dock-bar">
        <Status profile={profile} />
        {tools.map((tool) => (
          <button
            key={tool[0]}
            type="button"
            aria-expanded={active === tool}
            aria-controls={active === tool ? 'project-tray' : undefined}
            title={`快速预览${tool[1]}`}
            onClick={(event) => {
              trigger.current = event.currentTarget
              setActive(active === tool ? undefined : tool)
            }}
          >
            <Icon name={tool[2]} size={14} />
            {tool[1]}
          </button>
        ))}
      </div>
    </footer>
  )
}
