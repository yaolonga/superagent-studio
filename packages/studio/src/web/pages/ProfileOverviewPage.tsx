import { type ProfileSummary } from '@shared/types'
import type { ProjectActivity } from '@shared/project-activity'
import { readable } from '../app/activity'
import { projectHref } from '../app/navigation'
import { Icon, type IconName } from '../components/Icons'
import { ServiceActions, type ServiceAction } from '../components/ServiceActions'
import { Status } from './OverviewPage'
import { ProfileDiagnostics } from './ProfileDiagnostics'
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

  if (diagnostics) {
    return (
      <ProfileDiagnostics
        profile={profile}
        busy={busy}
        onServiceAction={onServiceAction}
      />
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
