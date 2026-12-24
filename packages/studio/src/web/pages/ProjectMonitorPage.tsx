import type { ProjectActivity } from '@shared/project-activity'
import { isProfileUp, type ProfileSummary } from '@shared/types'
import { useState } from 'react'
import { readable, type Activity } from '../app/activity'
import { projectHref } from '../app/navigation'
import { Icon } from '../components/Icons'
import { profileLabel } from '../components/Sidebar'
import { Status } from './OverviewPage'

export function FlowSummary({ data }: { data: ProjectActivity }) {
  const { received, triggers, judged, accepted } = data.flow
  const stages: [string, number][] = [
    ['收到消息', received],
    ['触发', triggers],
    ['完成评估', judged],
    ['接单', accepted],
  ]
  return (
    <ol className="studio-pipeline" aria-label="近 24 小时流转">
      {stages.map(([label, value], index) => (
        <li key={label}>
          {index > 0 && <span className="studio-stream" data-moving={value > 0} aria-hidden="true" />}
          <div>
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        </li>
      ))}
    </ol>
  )
}

export function ProjectMonitorPage({
  profiles,
  activity,
  coverage,
}: {
  profiles: ProfileSummary[]
  activity: Activity
  coverage: string
}) {
  const [filter, setFilter] = useState<'all' | 'up' | 'down'>('all')
  const online = profiles.filter(readable)
  const counts = online.flatMap((profile) => activity.get(profile.name) ?? [])
  const upCount = profiles.filter((p) => isProfileUp(p.health.state)).length
  const runningTickets = online.reduce(
    (total, p) => total + (activity.get(p.name)?.executor.running ?? p.health.running ?? 0),
    0,
  )
  const queuedTickets = counts.length ? counts.reduce((sum, data) => sum + data.executor.queued, 0) : '—'
  const waitingPerson = counts.length ? counts.reduce((sum, data) => sum + data.person.length, 0) : '—'
  const visible = profiles.filter((profile) => {
    const active = isProfileUp(profile.health.state)
    return filter === 'all' || (filter === 'up' ? active : !active)
  })

  return (
    <section className="studio-page">
      <div className="studio-toolbar">
        <div className="studio-segments" role="group" aria-label="项目监控筛选">
          {(
            [
              ['all', '全部', profiles.length],
              ['up', '在线', upCount],
              ['down', '离线', profiles.length - upCount],
            ] as const
          ).map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {label}
              <span>{count}</span>
            </button>
          ))}
        </div>
        <div className="studio-summary-strip" aria-label="汇总指标">
          <span>
            就绪 <b>{online.filter((p) => p.health.state === 'ready' && !p.health.paused && !p.health.setup).length} / {profiles.length}</b>
          </span>
          <span>
            运行中 <b>{runningTickets}</b>
          </span>
          <span>
            排队 <b>{queuedTickets}</b>
          </span>
          <span>
            待处理 <b>{waitingPerson}</b>
          </span>
        </div>
        <span className="studio-monitor-meta">近 24 小时 · 每 30 秒刷新</span>
      </div>
      {coverage && (
        <div className="studio-coverage" role="status">
          {coverage}
        </div>
      )}
      {!profiles.length && (
        <div className="studio-surface studio-empty">
          <Icon name="activity" size={24} />
          <strong>还没有可监控的项目</strong>
          <a className="btn primary" href="#/g/new">
            新建项目
          </a>
        </div>
      )}
      {profiles.length > 0 && !visible.length && (
        <div className="studio-surface studio-empty">
          <Icon name="activity" size={24} />
          <strong>当前筛选下没有项目</strong>
          <button type="button" onClick={() => setFilter('all')}>
            显示全部项目
          </button>
        </div>
      )}
      {visible.map((profile) => {
        const data = readable(profile) ? activity.get(profile.name) : null
        return (
          <article key={profile.name} className="studio-surface studio-project-monitor">
            <div className="studio-heading">
              <a href={projectHref(profile.name)}>
                <h2>{profileLabel(profile)}</h2>
              </a>
              <Status profile={profile} />
              <a className="studio-flow-detail" href={projectHref(profile.name, data ? 'monitor' : 'health')}>
                {data ? '全局流转' : '运行诊断'}
                <Icon name="caret" size={14} />
              </a>
            </div>
            {data ? (
              <>
                <FlowSummary data={data} />
                <div className="studio-monitor-stats">
                  <a href={projectHref(profile.name, 'workspaces')}>
                    执行槽位{' '}
                    <b>
                      {data.executor.running} / {data.executor.maxWorkers}
                    </b>
                  </a>
                  <a href={projectHref(profile.name, 'tickets')}>
                    排队 <b>{data.executor.queued}</b>
                  </a>
                  <a href={projectHref(profile.name, 'operations')}>
                    待处理 <b>{data.person.length}</b>
                  </a>
                  <a href={projectHref(profile.name, 'operations')}>
                    巡检异常 <b>{data.incidents}</b>
                  </a>
                  <a href={projectHref(profile.name, 'evaluations')}>
                    评估中 <b>{data.flow.evaluating}</b>
                  </a>
                </div>
              </>
            ) : (
              <span className="muted">
                {!readable(profile)
                  ? '项目未就绪，暂无实时流转数据。'
                  : data === null
                    ? '未能读取项目概况，请检查运行状态。'
                    : '正在读取流转数据…'}
              </span>
            )}
          </article>
        )
      })}
    </section>
  )
}
