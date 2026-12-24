import { SOURCE_LIST } from '@shared/sources'
import { PROFILE_WATCHDOG_LABELS, type ProfileSummary } from '@shared/types'
import type { ProjectActivity } from '@shared/project-activity'
import { readable } from '../app/activity'
import { projectHref } from '../app/navigation'
import { Icon, type IconName } from '../components/Icons'
import { ServiceActions, type ServiceAction } from '../components/ServiceActions'
import { Status } from './OverviewPage'
import { FlowSummary } from './ProjectMonitorPage'

/** 只保留高频跨区或带深链参数的快捷入口，避免与左侧固定菜单 1:1 重复。 */
const shortcuts: [string, string, IconName, string, string?][] = [
  ['session', '主会话', 'messages', '打开 DSH 对话'],
  ['monitor', '全局流转', 'activity', '消息与工单流向'],
  ['execution-settings', '派单与路由', 'inbox', '规则与默认智能体', 'routing'],
  ['execution-settings', '节点与接入', 'server', '本机与远程节点', 'nodes'],
]

interface ProfileOverviewPageProps {
  diagnostics: boolean
  activity?: ProjectActivity | null
  profile: ProfileSummary
  busy?: string
  onServiceAction: (name: string, action: ServiceAction) => void
}

export function ProfileOverviewPage({
  profile,
  busy,
  onServiceAction,
  diagnostics,
  activity,
}: ProfileOverviewPageProps) {
  const health = profile.health ?? { state: 'unknown' }
  const guard = profile.watchdog
  const patrol = health.watchdog
  const watching = profile.desired === 'running'
  const statusLabels: Record<string, string> = {
    ready: '已就绪',
    running: '运行中',
    paused: '已暂停',
    starting: '启动中',
    stopped: '未启动',
    down: '已停止',
    error: '运行异常',
    unknown: '未知',
  }

  if (diagnostics) {
    const providerLabel =
      profile.repository?.provider === 'gitea'
        ? 'Gitea 来源'
        : profile.repository?.provider === 'github'
          ? 'GitHub 来源'
          : '代码库来源'

    return (
      <section className="studio-page studio-project-home">
        <div className="studio-heading studio-project-head">
          <div className="studio-project-title">
            <h2>运行诊断</h2>
            <Status profile={profile} />
          </div>
          <ServiceActions profile={profile} busy={busy} emphasis="solid" onAction={onServiceAction} />
        </div>

        {profile.stopUnconfirmed && (
          <div className="banner warn" role="alert">
            <span>已取消自动恢复，但尚未确认服务进程已停止，请点击「重试停止」确认退出。</span>
          </div>
        )}

        <div className="studio-diag-grid">
          <div className="studio-surface studio-diag-card">
            <span>运行状态</span>
            <strong>{statusLabels[health.state ?? 'unknown'] ?? health.state ?? '未知'}</strong>
            <small>{health.detail || '当前运行时响应正常'}</small>
          </div>
          <div className="studio-surface studio-diag-card">
            <span>{providerLabel}</span>
            <strong>{health.github ?? '—'}</strong>
            <small>仓库事件轮询状态</small>
          </div>
          {SOURCE_LIST.map((src) => {
            const enabled = profile.enabledSources?.[src.id] ?? profile[src.id]
            const status = health.sources?.[src.id] ?? health[src.id]
            return (
              <div key={src.id} className="studio-surface studio-diag-card">
                <span>{src.label}</span>
                <strong>{status ?? (enabled ? '未就绪' : '未启用')}</strong>
                <small>{src.healthDescription}</small>
              </div>
            )
          })}
          <div className="studio-surface studio-diag-card">
            <span>运行中工单</span>
            <strong>{health.running ?? 0}</strong>
            <small>{health.paused ? '新工单处理已暂停' : '当前活跃任务'}</small>
          </div>
        </div>

        <article className="studio-surface">
          <div className="studio-heading">
            <h2>服务守护与巡检</h2>
          </div>
          <dl className="kv">
            <dt>服务守护</dt>
            <dd>
              {profile.watchdogUnavailable
                ? '状态不可读，请检查运行目录及权限'
                : profile.stopUnconfirmed
                  ? '已取消自动恢复，尚未确认服务停止，请重试停止'
                  : guard?.state === 'verifying' && guard.incident?.cause === 'patrolStalled'
                    ? '等待工单巡检与调度心跳恢复'
                    : guard
                      ? PROFILE_WATCHDOG_LABELS[guard.state]
                      : watching
                        ? '等待首次巡检'
                        : profile.desired === 'stopped'
                          ? '已取消自动恢复'
                          : '尚未登记，启动或重启后启用'}
            </dd>
            {guard && (
              <>
                <dt>最近服务检查</dt>
                <dd>{new Date(guard.checkedAt).toLocaleString()}</dd>
                <dt>最近调度心跳</dt>
                <dd>{guard.lastPassAt ? new Date(guard.lastPassAt).toLocaleString() : '暂无心跳'}</dd>
                {guard.incident && (
                  <>
                    <dt>本次异常</dt>
                    <dd>
                      {new Date(guard.incident.openedAt).toLocaleString()} · 已尝试恢复 {guard.attempts} 次
                      {guard.state === 'backoff' &&
                        guard.nextAttemptAt &&
                        ` · ${new Date(guard.nextAttemptAt).toLocaleString()} 后重试`}
                    </dd>
                  </>
                )}
                {!guard.incident && guard.attempts > 0 && (
                  <>
                    <dt>自动恢复</dt>
                    <dd>已尝试 {guard.attempts} 次，连续健康 10 分钟后重置</dd>
                  </>
                )}
                {guard.lastRecovery && (
                  <>
                    <dt>上次恢复</dt>
                    <dd>{new Date(guard.lastRecovery.recoveredAt).toLocaleString()}</dd>
                  </>
                )}
              </>
            )}
            {patrol && (
              <>
                <dt>工单巡检</dt>
                <dd>
                  {patrol.intervalMinutes === 0
                    ? '已关闭'
                    : health.paused || health.state === 'paused'
                      ? '已暂停'
                      : `每 ${patrol.intervalMinutes} 分钟`}
                </dd>
                <dt>最近工单巡检</dt>
                <dd>{patrol.lastPatrolAt ? new Date(patrol.lastPatrolAt).toLocaleString() : '暂无记录'}</dd>
                <dt>未解决异常</dt>
                <dd>{patrol.activeIncidents} 项</dd>
                <dt>排队操作</dt>
                <dd>{patrol.pendingEffects} 项</dd>
                <dt>最早未完成时间</dt>
                <dd>{patrol.oldestPendingAt ? new Date(patrol.oldestPendingAt).toLocaleString() : '暂无记录'}</dd>
              </>
            )}
          </dl>
        </article>

        <article className="studio-surface">
          <div className="studio-heading">
            <h2>项目档案</h2>
            <a href={projectHref(profile.name, 'config')}>
              前往项目配置 <Icon name="caret" size={14} />
            </a>
          </div>
          <dl className="kv">
            {profile.alias ? (
              <>
                <dt>显示别名</dt>
                <dd>{profile.alias}</dd>
              </>
            ) : null}
            <dt>项目 ID</dt>
            <dd>{profile.name}</dd>
            <dt>端口</dt>
            <dd>{profile.port ?? '—'}</dd>
            <dt>代码仓库</dt>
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
        </article>
      </section>
    )
  }

  return (
    <section className="studio-page studio-project-home">
      <div className="studio-project-hero">
        <div className="studio-project-hero-main">
          <div className="studio-project-title">
            <h2>{profile.alias || profile.name}</h2>
            <Status profile={profile} />
          </div>
          <div className="studio-project-summary">
            <span>
              <Icon name="branch" size={15} />
              {[profile.repo, profile.branch].filter(Boolean).join(' · ') || '尚未登记代码库'}
            </span>
            <span>
              <Icon name="inbox" size={15} />
              {health.running !== undefined ? `${health.running} 张工单运行中` : '暂无运行数据'}
            </span>
            {profile.port && (
              <span>
                <Icon name="server" size={15} />
                端口 {profile.port}
              </span>
            )}
          </div>
        </div>
        <div className="studio-project-hero-actions">
          <ServiceActions profile={profile} busy={busy} emphasis="solid" onAction={onServiceAction} />
        </div>
      </div>

      {profile.stopUnconfirmed && (
        <div className="banner warn" role="alert">
          <span>已取消自动恢复，但尚未确认服务停止，请点击「重试停止」。</span>
        </div>
      )}

      <nav aria-label="常用入口" className="studio-shortcuts studio-shortcuts-4">
        {shortcuts.map(([page, label, icon, hint, tab]) => (
          <a
            key={label}
            href={projectHref(profile.name, page, undefined, tab ? { tab } : undefined)}
          >
            <span className="studio-shortcut-icon">
              <Icon name={icon} size={19} />
            </span>
            <div>
              <strong>{label}</strong>
              <small>{hint}</small>
            </div>
            <Icon name="caret" size={15} />
          </a>
        ))}
      </nav>

      {readable(profile) ? (
        <article className="studio-surface">
          <div className="studio-heading">
            <h2>近 24 小时流转</h2>
            <a href={projectHref(profile.name, 'operations')}>
              编排概况 <Icon name="caret" size={14} />
            </a>
          </div>
          {activity ? (
            <FlowSummary data={activity} />
          ) : (
            <p className="muted">{activity === null ? '未能读取流转数据' : '读取中…'}</p>
          )}
        </article>
      ) : (
        <article className="studio-surface studio-empty">
          <Icon name="activity" size={24} />
          <strong>项目启动后显示实时流转与执行统计</strong>
          <span>插件、模型和项目档案仍可在左侧「设置 → 项目配置」中维护。</span>
        </article>
      )}
    </section>
  )
}
