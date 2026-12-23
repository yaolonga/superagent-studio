import type { ProjectActivity } from '@shared/project-activity'
import type { ProfileSummary } from '@shared/types'
import { readable, type Activity } from '../app/activity'
import { projectHref } from '../app/navigation'
import { Icon } from '../components/Icons'
import { profileLabel } from '../components/Sidebar'
import { Metrics, Status } from './OverviewPage'

export function FlowSummary({ data }: { data: ProjectActivity }) {
  const { received, triggers, judged, accepted } = data.flow
  const stages: [string, number][] = [['收到消息', received], ['触发', triggers], ['完成评估', judged], ['接单', accepted]]
  return <ol className="studio-pipeline" aria-label="近 24 小时流转">
    {stages.map(([label, value], index) => <li key={label}>
      {index > 0 && <span className="studio-stream" data-moving={value > 0} aria-hidden="true" />}
      <div><span>{label}</span><strong>{value}</strong></div>
    </li>)}
  </ol>
}

export function ProjectMonitorPage({ profiles, activity, coverage }: { profiles: ProfileSummary[]; activity: Activity; coverage: string }) {
  return <section className="studio-page">
    <Metrics profiles={profiles} activity={activity} />
    <div className="studio-heading"><h2>项目流转</h2><span>近 24 小时 · 每 30 秒刷新</span></div>
    {coverage && <div className="studio-coverage" role="status">{coverage}</div>}
    {!profiles.length && <div className="studio-surface studio-empty"><Icon name="activity" size={24} /><strong>还没有可监控的项目</strong><a className="btn" href="#/g/new">新建项目</a></div>}
    {profiles.map(profile => {
      const data = readable(profile) ? activity.get(profile.name) : null
      return <article key={profile.name} className="studio-surface studio-project-monitor">
        <div className="studio-heading">
          <a href={projectHref(profile.name)}><h2>{profileLabel(profile)}</h2></a><Status profile={profile} />
          <a className="studio-flow-detail" href={projectHref(profile.name, data ? 'monitor' : 'health')}>
            {data ? '全局流转' : '运行诊断'}<Icon name="caret" size={14} /></a>
        </div>
        {data ? <>
          <FlowSummary data={data} />
          <div className="studio-monitor-stats">
            <a href={projectHref(profile.name, 'workspaces')}>执行槽位 <b>{data.executor.running} / {data.executor.maxWorkers}</b></a>
            <a href={projectHref(profile.name, 'tickets')}>排队 <b>{data.executor.queued}</b></a>
            <a href={projectHref(profile.name, 'operations')}>待处理 <b>{data.person.length}</b></a>
            <a href={projectHref(profile.name, 'operations')}>巡检异常 <b>{data.incidents}</b></a>
            <a href={projectHref(profile.name, 'evaluations')}>评估中 <b>{data.flow.evaluating}</b></a>
          </div>
        </> : <span className="muted">{!readable(profile) ? '项目未就绪，暂无实时流转数据。' : data === null ? '未能读取项目概况，请检查运行状态。' : '正在读取流转数据…'}</span>}
      </article>
    })}
  </section>
}
