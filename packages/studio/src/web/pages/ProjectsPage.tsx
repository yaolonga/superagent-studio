import { SOURCE_LIST } from '@shared/sources'
import { type OverviewResponse, type ScopeConflict, isProfileUp } from '@shared/types'
import { conflictLabels } from '../app/activity'
import { useState } from 'react'
import { projectHref } from '../app/navigation'
import { Icon } from '../components/Icons'
import { Status } from './OverviewPage'
import { profileLabel } from '../components/Sidebar'

interface ProjectsPageProps {
  overview: OverviewResponse
  conflicts?: ScopeConflict[]
  busyProfiles: Map<string, string>
  resumeProject?: (name: string) => string
  onNavigate: (hash: string) => void
  onServiceAction: (name: string, action: 'start' | 'stop' | 'restart') => void
  onRemoveProfile: (name: string) => void
}

export function ProjectsPage({ overview, conflicts = [], busyProfiles, resumeProject = projectHref, onNavigate, onServiceAction, onRemoveProfile }: ProjectsPageProps) {
  const [filter,setFilter] = useState('all')
  const [query,setQuery] = useState('')
  const projects = overview.profiles.filter(profile => {
    const active = isProfileUp(profile.health.state)
    const matches = filter === 'all' || (filter === 'up' ? active : !active)
    return matches && [profile.name,profile.alias,profile.repo,profile.port].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  })
  return (
    <section className="studio-page">
      <div className="studio-toolbar">
        <div className="studio-segments" aria-label="项目状态">
          {([['all','全部'], ['up','在线'], ['down','离线']] as const).map(([id,label]) =>
            <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}{id === 'all' && <span>{overview.profiles.length}</span>}</button>)}
        </div>
        <label className="studio-project-search">
          <Icon name="search" size={17} />
          <input type="search" placeholder="搜索项目、仓库或端口" aria-label="搜索项目" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        <a className="btn primary" href="#/g/new"><Icon name="plus" size={16} />新建项目</a>
      </div>
      {conflicts.length > 0 && <div className="studio-surface studio-conflicts">
        <h2>来源作用域冲突</h2>
        {conflicts.map(({ kind, value, profiles }) => <div className="row" key={kind + ':' + value}>
          <span>{conflictLabels[kind] ?? kind} · {value}</span>
          {profiles.map(name => <a key={name} href={projectHref(name, kind.includes('-') ? 'source' : 'config')}>{name}</a>)}
        </div>)}
      </div>}
      <div className="studio-surface studio-project-list">
        {projects.length > 0 && <div className="studio-project-columns" aria-hidden="true">
          <span>项目名称</span><span>仓库与来源</span><span>运行状态</span><span>操作</span>
        </div>}
        {projects.map(profile => {
          const busy = busyProfiles.get(profile.name)
          const up = isProfileUp(profile.health.state)
          const sources = SOURCE_LIST.filter(source => profile.enabledSources?.[source.id] ?? profile[source.id])
          return (
            <article className="studio-project-row" key={profile.name}>
              <a className="studio-project-link" href={resumeProject(profile.name)}>
                <span className="studio-folder-icon"><Icon name="folder" size={21} /></span>
                <div><strong>{profileLabel(profile)}</strong><small>{[profile.alias && profile.name, profile.port && '端口 ' + profile.port].filter(Boolean).join(' · ')}</small></div>
              </a>
              <div className="studio-repo"><span>{profile.repo || '未登记仓库'}</span>
                <small>{[profile.branch, ...sources.map(source => source.label)].filter(Boolean).join(' · ') || '未启用消息来源'}</small>
              </div>
              <div>{busy ? <span className="muted">{busy}</span> : <Status profile={profile} />}
                {profile.health.running !== undefined && <small>{profile.health.running} 张工单运行中</small>}</div>
              <div className="studio-row-actions">
                {!profile.orphan && <>
                  <button type="button" className="sm" disabled={!!busy} onClick={() => onNavigate(projectHref(profile.name, 'session'))}>主会话</button>
                  <button type="button" className="sm" disabled={!!busy} onClick={() => onNavigate(projectHref(profile.name, 'panel'))}>面板</button>
                  <button type="button" className="sm" disabled={!!busy} onClick={() => onServiceAction(profile.name, up ? 'restart' : 'start')}>{up ? '重启' : '启动'}</button>
                  {(up || profile.desired === 'running' || profile.stopUnconfirmed) && <button type="button" className="sm" disabled={!!busy} onClick={() => onServiceAction(profile.name, 'stop')}>{profile.stopUnconfirmed ? '重试停止' : '停止'}</button>}
                </>}
                <button type="button" className="studio-icon-action" disabled={!!busy} title={profile.orphan ? '清理项目' : '删除项目'} aria-label={(profile.orphan ? '清理项目 ' : '删除项目 ') + profileLabel(profile)} onClick={() => onRemoveProfile(profile.name)}><Icon name="trash" size={16} /></button>
              </div>
            </article>
          )
        })}
        {!projects.length && <div className="studio-empty"><Icon name="folder" size={26} />
          <strong>{overview.profiles.length ? '没有符合筛选条件的项目' : '还没有项目'}</strong>
          {overview.profiles.length ? <button type="button" onClick={() => { setFilter('all'); setQuery('') }}>重置筛选</button>
            : <><span>连接代码库和消息来源，集中管理项目的会话与工单。</span><a className="btn" href="#/g/new">创建第一个项目</a></>}
        </div>}
      </div>
    </section>
  )
}
