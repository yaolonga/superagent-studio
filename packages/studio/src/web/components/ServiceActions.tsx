import { type ProfileSummary, isProfileUp } from '@shared/types'
import { Icon } from './Icons'

export type ServiceAction = 'start' | 'stop' | 'restart'

interface ServiceActionsProps {
  profile: ProfileSummary
  busy?: string
  /** 列表中用柔和强调，避免多个离线项目同时堆叠大块实心主色按钮。 */
  emphasis?: 'solid' | 'soft'
  /** 紧凑模式用于列表行和运行面板顶栏。 */
  compact?: boolean
  onAction: (name: string, action: ServiceAction) => void
}

export function ServiceActions({
  profile,
  busy,
  emphasis = 'solid',
  compact = false,
  onAction,
}: ServiceActionsProps) {
  if (profile.orphan) return null
  const up = isProfileUp(profile.health.state)
  const canStop = up || profile.desired === 'running' || profile.stopUnconfirmed
  const sizeClass = compact ? ' sm' : ''
  const startClass =
    emphasis === 'solid'
      ? `primary studio-btn-start${sizeClass}`
      : `studio-btn-start-soft${sizeClass}`

  return (
    <span className="studio-service-actions">
      {!up && !profile.stopUnconfirmed ? (
        <button
          type="button"
          className={startClass}
          disabled={Boolean(busy)}
          title="启动项目服务"
          onClick={() => onAction(profile.name, 'start')}
        >
          <Icon name="play" size={compact ? 13 : 14} />
          <span>{busy || '启动'}</span>
        </button>
      ) : null}
      {up ? (
        <button
          type="button"
          className={`studio-btn-restart${sizeClass}`}
          disabled={Boolean(busy)}
          title="重启项目服务"
          onClick={() => onAction(profile.name, 'restart')}
        >
          <Icon name="refresh" size={compact ? 13 : 14} />
          <span>{busy || '重启'}</span>
        </button>
      ) : null}
      {canStop ? (
        <button
          type="button"
          className={`studio-btn-stop${profile.stopUnconfirmed ? ' urgent' : ''}${sizeClass}`}
          disabled={Boolean(busy)}
          title={profile.stopUnconfirmed ? '重试停止并确认服务已退出' : '停止服务并取消自动恢复'}
          onClick={() => onAction(profile.name, 'stop')}
        >
          <Icon name="stop" size={compact ? 12 : 13} />
          <span>{busy && !up ? busy : profile.stopUnconfirmed ? '重试停止' : '停止'}</span>
        </button>
      ) : null}
    </span>
  )
}
