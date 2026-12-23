import { SOURCE_LIST } from '@shared/sources'
import { PROFILE_WATCHDOG_LABELS, type ProfileSummary, isProfileUp } from '@shared/types'

import type { ProjectActivity } from '@shared/project-activity'
import { readable } from '../app/activity'
import { projectHref } from '../app/navigation'
import { Icon, type IconName } from '../components/Icons'
import { Status } from './OverviewPage'
import { FlowSummary } from './ProjectMonitorPage'

const shortcuts: [string, string, IconName, string, string?][] = [
  ['session', '主会话', 'messages', '打开 DSH 对话'],
  ['monitor', '全局流转', 'activity', '查看消息与工单流向'],
  ['workspaces', '工作区', 'terminal', '跟踪执行过程'],
  ['execution-settings', '派单与路由', 'inbox', '设置派工规则和默认智能体', 'routing'],
  ['execution-settings', '节点与接入', 'server', '管理本机、直连和 Hub 节点', 'nodes'],
  ['health', '运行诊断', 'doctor', '检查服务与巡检状态'],
]

interface ProfileOverviewPageProps {
  diagnostics: boolean
  activity?: ProjectActivity | null
  profile: ProfileSummary
  onServiceAction: (name: string, action: 'start' | 'stop' | 'restart') => void
  onSyncPlugins: (name: string) => void
}

export function ProfileOverviewPage({ profile, onServiceAction, onSyncPlugins, diagnostics, activity }: ProfileOverviewPageProps) {
  const health = profile.health ?? { state: 'unknown' }
  const up = isProfileUp(health.state)
  const guard = profile.watchdog
  const patrol = health.watchdog
  const watching = profile.desired === 'running'
  const canStop = up || watching || profile.stopUnconfirmed
  return (
    <section className="studio-page studio-project-home">
      {!diagnostics ? <>
        <div className="studio-heading studio-project-title">
          <h2>{profile.alias || profile.name}</h2><Status profile={profile} />
          <a className="studio-flow-detail" href={projectHref(profile.name, 'config')}>项目配置 <Icon name="caret" size={14} /></a>
        </div>
        <div className="studio-project-summary">
          <span><Icon name="branch" size={15} />{[profile.repo, profile.branch].filter(Boolean).join(' · ') || '尚未登记代码库'}</span>
          <span><Icon name="inbox" size={15} />{health.running !== undefined ? health.running + ' 张工单运行中' : '暂无运行数据'}</span>
          {profile.port && <span><Icon name="server" size={15} />端口 {profile.port}</span>}
        </div>
        <div className="studio-heading"><h2>常用入口</h2></div>
        <nav aria-label="常用入口" className="studio-shortcuts">
          {shortcuts.map(([page, label, icon, hint, tab]) => <a key={label}
            href={projectHref(profile.name, page, undefined, tab ? { tab } : undefined)}>
            <span className="studio-shortcut-icon"><Icon name={icon} size={20} /></span>
            <div><strong>{label}</strong><small>{hint}</small></div><Icon name="caret" size={15} />
          </a>)}
        </nav>
        {readable(profile) && <article className="studio-surface">
          <div className="studio-heading"><h2>近 24 小时流转</h2>
            <a href={projectHref(profile.name,'operations')}>编排概况 <Icon name="caret" size={14} /></a></div>
          {activity ? <FlowSummary data={activity} /> : <p className="muted">{activity === null ? '未能读取流转数据' : '读取中…'}</p>}
        </article>}
      </> : <div className="tiles">
        <div className="tile">
          <div className="k">runtime</div>
          <div className="v">{health.state ?? 'unknown'}</div>
          {health.detail ? <div className="d">{health.detail}</div> : null}
        </div>
        <div className="tile">
          <div className="k">{profile.repository?.provider ?? '代码库'}</div>
          <div className="v">{health.github ?? '—'}</div>
          <div className="d">来源轮询</div>
        </div>
        {SOURCE_LIST.map((src) => {
          const enabled = profile.enabledSources?.[src.id] ?? profile[src.id]
          const status = health.sources?.[src.id] ?? health[src.id]
          return (
            <div key={src.id} className="tile">
              <div className="k">{src.id}</div>
              <div className="v">{status ?? (enabled ? '未就绪' : '未启用')}</div>
              <div className="d">{src.healthDescription}</div>
            </div>
          )
        })}
        <div className="tile">
          <div className="k">工单</div>
          <div className="v">{health.running ?? 0}</div>
          <div className="d">{health.paused ? '处理已暂停' : '运行中'}</div>
        </div>
      </div>}

      <div className={diagnostics ? 'card' : 'studio-services'}>
        <div className="studio-heading"><h2>服务与插件</h2>
          {!diagnostics && <a href={projectHref(profile.name, 'health')}>运行诊断 <Icon name="caret" size={14} /></a>}
        </div>
        <div className="row">
          <button
            type="button"
            disabled={up}
            title={up ? '服务已启动，请使用「重启」或「停止」' : '启动服务'}
            onClick={() => onServiceAction(profile.name, 'start')}
          >
            启动
          </button>
          <button
            type="button"
            disabled={!up}
            title={!up ? '服务未启动，请点击「启动」' : '重启服务'}
            onClick={() => onServiceAction(profile.name, 'restart')}
          >
            重启
          </button>
          <button
            type="button"
            disabled={!canStop}
            title={canStop ? '停止服务并取消自动恢复' : '服务已停止'}
            onClick={() => onServiceAction(profile.name, 'stop')}
          >
            {profile.stopUnconfirmed ? '重试停止' : '停止'}
          </button>
          <button type="button" onClick={() => onSyncPlugins(profile.name)}>
            同步已下载插件
          </button>
          <a className="btn" href={projectHref(profile.name,'panel')}>运行面板</a>
        </div>
        {!diagnostics && profile.stopUnconfirmed && <p role="alert">已取消自动恢复，尚未确认服务停止，请重试停止。</p>}
        {diagnostics && <dl className="kv">
          <dt>服务守护</dt>
          <dd>{profile.watchdogUnavailable ? '状态不可读，请检查运行目录及权限'
            : profile.stopUnconfirmed ? '已取消自动恢复，尚未确认服务停止，请重试停止'
            : guard?.state === 'verifying' && guard.incident?.cause === 'patrolStalled' ? '等待工单巡检与调度心跳恢复'
            : guard ? PROFILE_WATCHDOG_LABELS[guard.state]
            : watching ? '等待首次巡检'
            : profile.desired === 'stopped' ? '已取消自动恢复' : '尚未登记，启动或重启后启用'}</dd>
          {guard && <>
            <dt>最近服务检查</dt>
            <dd>{new Date(guard.checkedAt).toLocaleString()}</dd>
            <dt>最近调度</dt>
            <dd>{guard.lastPassAt ? new Date(guard.lastPassAt).toLocaleString() : '暂无心跳'}</dd>
            {guard.incident && <>
              <dt>本次异常</dt>
              <dd>{new Date(guard.incident.openedAt).toLocaleString()} · 已尝试恢复 {guard.attempts} 次
                {guard.state === 'backoff' && guard.nextAttemptAt && ` · ${new Date(guard.nextAttemptAt).toLocaleString()} 后重试`}</dd>
            </>}
            {!guard.incident && guard.attempts > 0 && <>
              <dt>自动恢复</dt>
              <dd>已尝试 {guard.attempts} 次，连续健康 10 分钟后重置</dd>
            </>}
            {guard.lastRecovery && <>
              <dt>上次恢复</dt>
              <dd>{new Date(guard.lastRecovery.recoveredAt).toLocaleString()}</dd>
            </>}
          </>}
          {patrol && <>
            <dt>工单巡检</dt>
            <dd>{patrol.intervalMinutes === 0 ? '已关闭'
              : health.paused || health.state === 'paused' ? '已暂停' : `每 ${patrol.intervalMinutes} 分钟`}</dd>
            <dt>最近工单巡检</dt>
            <dd>{patrol.lastPatrolAt ? new Date(patrol.lastPatrolAt).toLocaleString() : '暂无记录'}</dd>
            <dt>未解决异常</dt>
            <dd>{patrol.activeIncidents} 项</dd>
            <dt>排队操作</dt>
            <dd>{patrol.pendingEffects} 项</dd>
            <dt>最早未完成时间</dt>
            <dd>{patrol.oldestPendingAt ? new Date(patrol.oldestPendingAt).toLocaleString() : '暂无记录'}</dd>
          </>}
        </dl>}
      </div>

      {diagnostics && <div className="card">
        <h2>项目信息</h2>
        <dl className="kv">
          {profile.alias ? (
            <>
              <dt>别名</dt>
              <dd>{profile.alias}</dd>
            </>
          ) : null}
          <dt>项目 ID</dt>
          <dd>{profile.name}</dd>
          <dt>端口</dt>
          <dd>{profile.port ?? '—'}</dd>
          <dt>仓库</dt>
          <dd>
            {profile.repository
              ? `${profile.repository.provider} · ${profile.repository.baseUrl} · ${profile.repository.repo}`
              : '未登记'}
          </dd>
          <dt>基线分支</dt>
          <dd>{profile.branch ?? '—'}</dd>
          <dt>允许名单</dt>
          <dd>{profile.allow ?? '—'}</dd>
          <dt>基线 clone</dt>
          <dd>{profile.baseClone ?? '—'}</dd>
          <dt>依赖 / bundle</dt>
          <dd>
            {profile.plugins} / {profile.bundles}
          </dd>
          {profile.model?.provider ? (
            <>
              <dt>独立模型</dt>
              <dd>
                {profile.model.provider} / {profile.model.model ?? ''}
              </dd>
            </>
          ) : null}
          {health.master ? (
            <>
              <dt>主会话</dt>
              <dd>{health.master}</dd>
            </>
          ) : null}
        </dl>
        <div className="row" style={{ marginTop: 14 }}>
          <a className="btn primary" href={projectHref(profile.name, 'panel')}>
            查看面板
          </a>
          <a className="btn" href={`#/p/${profile.name}/source`}>
            配置来源与模型
          </a>
          <a className="btn" href={`#/p/${profile.name}/logs`}>
            看日志
          </a>
        </div>
      </div>}
    </section>
  )
}
