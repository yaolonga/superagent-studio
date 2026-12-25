import type { ProjectActivity } from '@shared/project-activity'
import { isProfileUp, type ProfileSummary } from '@shared/types'
import { useState } from 'react'
import { readable, type Activity } from '../app/activity'
import { projectHref } from '../app/navigation'
import { Icon, type IconName } from '../components/Icons'
import { profileLabel } from '../components/Sidebar'
import { Status } from './OverviewPage'
import './ProjectMonitorPage.css'

export function FlowSummary({
  data,
  hrefs,
}: {
  data: ProjectActivity
  hrefs?: Partial<Record<'received' | 'triggers' | 'judged' | 'accepted', string>>
}) {
  const { received, triggers, judged, accepted } = data.flow
  const base = Math.max(received, triggers, judged, accepted, 0)
  const stages: { key: 'received' | 'triggers' | 'judged' | 'accepted'; label: string; value: number; icon: IconName; tone?: 'ok' }[] = [
    { key: 'received', label: '收到消息', value: received, icon: 'radio' },
    { key: 'triggers', label: '触发', value: triggers, icon: 'messages' },
    { key: 'judged', label: '完成评估', value: judged, icon: 'search' },
    { key: 'accepted', label: '接单', value: accepted, icon: 'inbox', tone: 'ok' },
  ]
  return (
    <ol className="studio-pipeline" aria-label="近 24 小时流转">
      {stages.map((stage, index) => {
        const pct = base > 0 ? Math.min(100, Math.round((stage.value / base) * 100)) : 0
        const ratio = index > 0 && received > 0 ? `${Math.round((stage.value / received) * 100)}%` : null
        const href = hrefs?.[stage.key]
        const inner = (
          <>
            <div className="studio-pipe-top">
              <span className="studio-pipe-label">
                <Icon name={stage.icon} size={13} />
                {stage.label}
              </span>
              {ratio ? <small className="studio-pipe-ratio">{ratio}</small> : null}
            </div>
            <strong>{stage.value}</strong>
            <span className="studio-pipe-bar">
              <b className={stage.tone === 'ok' && stage.value > 0 ? 'is-ok' : undefined} style={{ width: `${pct}%` }} />
            </span>
          </>
        )
        return (
          <li key={stage.key}>
            {index > 0 && <span className="studio-stream" data-moving={stage.value > 0} aria-hidden="true" />}
            {href ? (
              <a className="studio-pipe-node" href={href}>
                {inner}
              </a>
            ) : (
              <div className="studio-pipe-node">{inner}</div>
            )}
          </li>
        )
      })}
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
  const [query, setQuery] = useState('')
  const online = profiles.filter(readable)
  const counts = online.flatMap((profile) => activity.get(profile.name) ?? [])
  const upCount = profiles.filter((p) => isProfileUp(p.health.state)).length
  const readyCount = online.filter((p) => p.health.state === 'ready' && !p.health.paused && !p.health.setup).length
  const runningTickets = online.reduce(
    (total, p) => total + (activity.get(p.name)?.executor.running ?? p.health.running ?? 0),
    0,
  )
  const totalSlots = counts.reduce((sum, data) => sum + data.executor.maxWorkers, 0)
  const queuedTickets = counts.length ? counts.reduce((sum, data) => sum + data.executor.queued, 0) : null
  const evaluatingCount = counts.length ? counts.reduce((sum, data) => sum + data.flow.evaluating, 0) : null
  const waitingPerson = counts.length ? counts.reduce((sum, data) => sum + data.person.length, 0) : null
  const totalIncidents = counts.length ? counts.reduce((sum, data) => sum + data.incidents, 0) : null
  const term = query.trim().toLowerCase()
  const visible = profiles.filter((profile) => {
    const active = isProfileUp(profile.health.state)
    const matchesFilter = filter === 'all' || (filter === 'up' ? active : !active)
    const matchesQuery = !term || [profile.name, profile.alias, profile.repo, profile.port].join(' ').toLowerCase().includes(term)
    return matchesFilter && matchesQuery
  })

  const readyPct = profiles.length > 0 ? Math.round((readyCount / profiles.length) * 100) : 0
  const slotPct = totalSlots > 0 ? Math.min(100, Math.round((runningTickets / totalSlots) * 100)) : 0
  const queueTotal = (queuedTickets ?? 0) + (evaluatingCount ?? 0)
  const alertTotal = (waitingPerson ?? 0) + (totalIncidents ?? 0)

  return (
    <section className="studio-page">
      <div className="pm-metrics" aria-label="汇总指标">
        <div className="pm-metric">
          <span className="pm-metric-label">就绪 / 在线项目</span>
          <strong>
            {readyCount}
            <small>/ {profiles.length} · 在线 {upCount}</small>
          </strong>
          <span className="pm-meter"><b className="is-ok" style={{ width: `${readyPct}%` }} /></span>
        </div>
        <div className="pm-metric">
          <span className="pm-metric-label">执行槽位占用</span>
          <strong>
            {runningTickets}
            <small>/ {totalSlots || '—'}</small>
          </strong>
          <span className="pm-meter"><b style={{ width: `${slotPct}%` }} /></span>
        </div>
        <div className="pm-metric">
          <span className="pm-metric-label">排队 / 评估中</span>
          <strong>
            {queuedTickets ?? '—'}
            <small>/ 评估 {evaluatingCount ?? '—'}</small>
          </strong>
          <span className="pm-meter"><b style={{ width: `${queueTotal > 0 ? Math.min(100, queueTotal * 20) : 0}%` }} /></span>
        </div>
        <div className="pm-metric">
          <span className="pm-metric-label">待处理 / 巡检异常</span>
          <strong className={(totalIncidents ?? 0) > 0 ? 'is-err' : (waitingPerson ?? 0) > 0 ? 'is-warn' : undefined}>
            {waitingPerson ?? '—'}
            <small>/ 异常 {totalIncidents ?? '—'}</small>
          </strong>
          <span className="pm-meter">
            <b
              className={(totalIncidents ?? 0) > 0 ? 'is-err' : (waitingPerson ?? 0) > 0 ? 'is-warn' : 'is-ok'}
              style={{ width: `${alertTotal > 0 ? 100 : 0}%` }}
            />
          </span>
        </div>
      </div>

      <div className="pm-toolbar">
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
        <label className="studio-project-search">
          <Icon name="search" size={15} />
          <input
            type="search"
            placeholder="搜索项目、仓库或端口"
            aria-label="搜索项目"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div className="pm-toolbar-right">
          <span className="pm-refresh-meta">近 24 小时 · 每 30 秒刷新</span>
          <a className="pm-map-link" href="#/g/flow-map">
            <Icon name="compass" size={14} />
            全局流转地图
          </a>
        </div>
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
          <button
            type="button"
            onClick={() => {
              setFilter('all')
              setQuery('')
            }}
          >
            重置筛选
          </button>
        </div>
      )}

      {visible.length > 0 && (
        <div className="pm-list">
          {visible.map((profile) => {
            const isUp = isProfileUp(profile.health.state)
            const data = readable(profile) ? activity.get(profile.name) : null
            const metaParts = [profile.repo, profile.port ? `:${profile.port}` : undefined].filter(Boolean)
            return (
              <article key={profile.name} className="pm-card">
                <header className="pm-card-head">
                  <div className="pm-card-id">
                    <span className="studio-folder-icon" data-online={isUp}>
                      <Icon name="folder" size={17} />
                    </span>
                    <div className="pm-card-title">
                      <div className="pm-card-title-row">
                        <a href={projectHref(profile.name)}>{profileLabel(profile)}</a>
                        <Status profile={profile} />
                      </div>
                      {metaParts.length > 0 && (
                        <span className="pm-card-meta">{metaParts.join(' · ')}</span>
                      )}
                    </div>
                  </div>
                  <nav className="pm-card-actions" aria-label="快捷入口">
                    <a className="pm-action-link" href={projectHref(profile.name, 'workspaces')}>
                      工作区
                    </a>
                    <a className="pm-action-link" href={projectHref(profile.name, 'tickets')}>
                      工单
                    </a>
                    <a className="pm-action-link" href={projectHref(profile.name, 'session')}>
                      主会话
                    </a>
                    <a className="pm-action-link is-primary" href={projectHref(profile.name, data ? 'monitor' : 'health')}>
                      {data ? '查看流转' : '运行诊断'}
                      <Icon name="caret" size={13} />
                    </a>
                  </nav>
                </header>

                <div className="pm-card-body">
                  {data ? (
                    <FlowSummary
                      data={data}
                      hrefs={{
                        received: projectHref(profile.name, 'sources'),
                        triggers: projectHref(profile.name, 'threads'),
                        judged: projectHref(profile.name, 'evaluations'),
                        accepted: projectHref(profile.name, 'tickets'),
                      }}
                    />
                  ) : (
                    <div className="pm-card-offline">
                      <Icon name="activity" size={15} />
                      <span>
                        {!readable(profile)
                          ? '项目未就绪，暂无实时流转数据。'
                          : data === null
                            ? '未能读取项目概况，请检查运行状态。'
                            : '正在读取流转数据…'}
                      </span>
                    </div>
                  )}
                </div>

                {data && (
                  <footer className="pm-card-foot">
                    <a className="pm-stat-cell" href={projectHref(profile.name, 'workspaces')}>
                      <span>执行槽位</span>
                      <b className={data.executor.running > 0 ? 'is-active' : undefined}>
                        {data.executor.running} / {data.executor.maxWorkers}
                      </b>
                    </a>
                    <a className="pm-stat-cell" href={projectHref(profile.name, 'tickets')}>
                      <span>排队</span>
                      <b className={data.executor.queued > 0 ? 'is-active' : undefined}>{data.executor.queued}</b>
                    </a>
                    <a className="pm-stat-cell" href={projectHref(profile.name, 'operations')}>
                      <span>待处理</span>
                      <b className={data.person.length > 0 ? 'is-warn' : undefined}>{data.person.length}</b>
                    </a>
                    <a className="pm-stat-cell" href={projectHref(profile.name, 'operations')}>
                      <span>巡检异常</span>
                      <b className={data.incidents > 0 ? 'is-err' : undefined}>{data.incidents}</b>
                    </a>
                    <a className="pm-stat-cell" href={projectHref(profile.name, 'evaluations')}>
                      <span>评估中</span>
                      <b className={data.flow.evaluating > 0 ? 'is-active' : undefined}>{data.flow.evaluating}</b>
                    </a>
                  </footer>
                )}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
