import { SOURCE_LIST } from '@shared/sources'
import { PROFILE_WATCHDOG_LABELS, type ProfileSummary, isProfileUp } from '@shared/types'

interface ProfileOverviewPageProps {
  profile: ProfileSummary
  onServiceAction: (name: string, action: 'start' | 'stop' | 'restart') => void
  onSyncPlugins: (name: string) => void
}

export function ProfileOverviewPage({ profile, onServiceAction, onSyncPlugins }: ProfileOverviewPageProps) {
  const health = profile.health ?? { state: 'unknown' }
  const up = isProfileUp(health.state)
  const guard = profile.watchdog
  const patrol = health.watchdog
  const watching = profile.desired === 'running'
  const canStop = up || watching || profile.stopUnconfirmed
  return (
    <>
      <div className="tiles">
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
      </div>

      <div className="card">
        <h2>服务与插件</h2>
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
          <span className="muted">当前 {health.state ?? 'unknown'}</span>
        </div>
        <dl className="kv">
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
        </dl>
      </div>

      <div className="card">
        <h2>项目信息</h2>
        <dl className="kv">
          {profile.alias ? (
            <>
              <dt>别名</dt>
              <dd>{profile.alias}</dd>
            </>
          ) : null}
          <dt>profile</dt>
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
          <a className="btn primary" href={`#/p/${profile.name}/panel`}>
            查看面板
          </a>
          <a className="btn" href={`#/p/${profile.name}/source`}>
            配置来源与模型
          </a>
          <a className="btn" href={`#/p/${profile.name}/logs`}>
            看日志
          </a>
        </div>
      </div>
    </>
  )
}
