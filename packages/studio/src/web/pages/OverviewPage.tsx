import { PROFILE_WATCHDOG_LABELS, type OverviewResponse, type ProfileSummary } from '@shared/types'
import { type Activity, panelAccessIssue, readable } from '../app/activity'
import { projectHref } from '../app/navigation'
import { Icon, type IconName } from '../components/Icons'
import { profileLabel } from '../components/Sidebar'
import { TodoList, type TodoPageProps } from './TodoPage'

export function projectStatus(profile: ProfileSummary) {
  const state = profile.health.state
  if (profile.orphan) return '记录不完整'
  if (profile.stopUnconfirmed) return '停止未确认'
  if (panelAccessIssue(profile)) return '面板不可用'
  if (profile.health.paused || state === 'paused') return '已暂停'
  if (profile.health.setup) return '待配置'
  return ({ ready: '运行中', running: '运行中', starting: '启动中', stopped: '未启动', down: '已停止', error: '运行异常', unknown: '状态未知' } as Record<string,string>)[state] ?? '待检查'
}

export function Status({ profile }: { profile: ProfileSummary }) {
  const status = projectStatus(profile)
  return <span className="studio-status" data-tone={status === '运行中' ? 'good' : ['已停止', '未启动'].includes(status) ? 'quiet' : 'attention'}>{status}</span>
}

export function Metrics({ profiles, activity }: { profiles: ProfileSummary[]; activity: Activity }) {
  const online = profiles.filter(readable)
  const counts = online.flatMap(profile => activity.get(profile.name) ?? [])
  const metrics: [string, number | string, IconName, string][] = [
    ['项目就绪', online.filter(p => p.health.state === 'ready' && !p.health.paused && !p.health.setup).length + ' / ' + profiles.length, 'folder', '#/g/projects'],
    ['运行中工单', online.reduce((total, p) => total + (activity.get(p.name)?.executor.running ?? p.health.running ?? 0), 0), 'activity', '#/g/project-monitor'],
    ['排队中', counts.length ? counts.reduce((sum, data) => sum + data.executor.queued, 0) : '—', 'terminal', '#/g/project-monitor'],
    ['待人工处理', counts.length ? counts.reduce((sum, data) => sum + data.person.length, 0) : '—', 'inbox', '#/g/todos'],
  ]
  return <div className="studio-metrics">{metrics.map(([label, value, icon, href]) => (
    <a key={label} href={href}><span><Icon name={icon} size={16} />{label}</span><strong>{value}</strong></a>
  ))}</div>
}

interface DashboardProps extends TodoPageProps {
  overview: OverviewResponse
  activity: Activity
}

export function OverviewPage({ overview, activity, items, coverage }: DashboardProps) {
  const profiles = overview.profiles
  const recent = profiles.slice().sort((a,b) => (b.health.lastPassAt ?? '').localeCompare(a.health.lastPassAt ?? '')).slice(0,6)
  return <section className="studio-page">
    <div className="studio-heading"><h2>运行总览</h2><a href="#/g/project-monitor">跨项目监控 <Icon name="caret" size={14} /></a></div>
    <Metrics profiles={profiles} activity={activity} />
    <div className="studio-dash-columns">
      <article className="studio-surface">
        <div className="studio-heading"><h2>待办 <small>{items.length}</small></h2><a href="#/g/todos">全部待办 <Icon name="caret" size={14} /></a></div>
        <TodoList items={items.slice(0,6)} coverage={coverage} />
      </article>
      <article className="studio-surface">
        <div className="studio-heading"><h2>项目动态</h2><a href="#/g/projects">全部项目 <Icon name="caret" size={14} /></a></div>
        {recent.map(profile => <a key={profile.name} className="studio-pulse" href={projectHref(profile.name)}>
          <div><strong>{profileLabel(profile)}</strong><small>{profile.watchdog ? PROFILE_WATCHDOG_LABELS[profile.watchdog.state] : profile.repo ?? profile.name}</small></div>
          <Status profile={profile} />
        </a>)}
        {!profiles.length && <div className="studio-empty"><Icon name="folder" size={24} /><strong>还没有项目</strong><a className="btn" href="#/g/projects">前往项目管理</a></div>}
      </article>
    </div>
  </section>
}
