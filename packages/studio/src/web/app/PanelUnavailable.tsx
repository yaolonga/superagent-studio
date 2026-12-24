import type { ProfileSummary } from '@shared/types'
import { Icon } from '../components/Icons'
import { panelAccessIssue } from './activity'
import { projectHref } from './navigation'

interface PanelUnavailableProps {
  profile: ProfileSummary
  busy?: string
  onStart: () => void
  onRefresh: () => void
  onViewLogs: () => void
}

function isRecovering(profile: ProfileSummary): boolean {
  const state = profile.watchdog?.state
  return (
    state === 'recovering' || state === 'backoff' || (state === 'verifying' && profile.desired === 'running')
  )
}

export function PanelUnavailable({ profile, busy, onStart, onRefresh, onViewLogs }: PanelUnavailableProps) {
  const recovering = isRecovering(profile)
  const starting = profile.health.state === 'starting'
  const access = panelAccessIssue(profile)
  const checking = !!access || profile.health.state === 'unknown' || profile.health.state === 'unavailable'
  const [title, description] = recovering
    ? ['服务正在恢复', 'Studio 正在检查并恢复此项目，就绪后会自动显示。']
    : starting ? ['服务正在启动', '服务进程正在响应检查，就绪后会自动显示，请稍候。']
    : access ? [access, '服务端口正在监听，但 Studio 无法访问面板。请查看运行诊断，恢复后刷新状态。']
    : checking ? ['正在确认服务状态', '暂时无法确认面板是否可用，请刷新状态或查看运行日志。']
    : ['项目服务尚未启动', '启动服务后即可使用此页面，已有文件与运行记录会保留。']
  const address = profile.port ? ['127.0.0.1', profile.port].join(':') : '尚未分配端口'
  const actionLabel =
    busy || (recovering ? '自动恢复中…' : starting ? '启动中…' : checking ? '刷新服务状态' : '启动服务')
  const iconTone = access ? ' warn' : recovering || starting ? ' active' : ''

  return (
    <section className="panel-unavailable" aria-labelledby="panel-unavailable-title">
      <div className="panel-unavailable-card">
        <div className={recovering ? 'panel-status-mark recovering' : 'panel-status-mark'} aria-hidden="true">
          <span className={`panel-status-icon${iconTone}`}>
            {recovering || starting ? <span className="spinner" /> : <Icon name="panel" size={22} />}
          </span>
        </div>

        <h2 id="panel-unavailable-title">{title}</h2>
        <p className="panel-status-description">{description}</p>

        <div className="panel-status-endpoint">
          <span className="panel-endpoint-label">面板地址</span>
          <code>{address}</code>
        </div>

        <div className="panel-status-actions">
          {access && (
            <a className="btn panel-logs-button" href={projectHref(profile.name, 'health')}>
              <Icon name="doctor" size={15} />
              运行诊断
            </a>
          )}
          <button
            type="button"
            className="panel-start-button"
            disabled={Boolean(busy) || recovering || starting}
            onClick={checking ? onRefresh : onStart}
          >
            {checking && !busy ? <Icon name="refresh" size={15} /> : <Icon name="play" size={15} />}
            {actionLabel}
          </button>
          <button type="button" className="panel-logs-button" onClick={onViewLogs}>
            <Icon name="logs" size={15} />
            运行日志
          </button>
        </div>

        <details className="panel-diagnostics">
          <summary>
            <Icon name="caret" size={12} />
            <span>查看诊断信息</span>
          </summary>
          <div className="panel-diagnostics-content">
            <span>当前状态：{profile.health.state || 'unknown'}</span>
            {profile.health.detail ? <code>{profile.health.detail}</code> : <span>暂无额外诊断信息</span>}
          </div>
        </details>
      </div>
    </section>
  )
}
