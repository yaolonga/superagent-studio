import type { UpdateTargetState } from '@shared/types'
import { copyToClipboard } from '../../api/client'
import { ReleaseChangelog } from './ReleaseChangelog'
import type { useManagerUpdate } from './use-manager-update'

type ManagerUpdater = ReturnType<typeof useManagerUpdate>
const labels = {
  downloading: '正在下载正式版本构建包',
  verifying: '正在校验并准备新版本',
  ready: '新版本已准备，等待应用',
  restarting: '正在重启并验证管理台',
  done: '更新已完成',
  failed: '更新失败',
  'rolled-back': '新版启动失败，已恢复旧版',
}
const installations = { source: '源码 CLI', release: 'Release CLI', npm: 'npm CLI', npx: 'npx CLI' }

export function ManagerUpdateCard({
  manager,
  updater,
  blocked,
  onToast,
}: {
  manager: UpdateTargetState
  updater: ManagerUpdater
  blocked: boolean
  onToast: (message: string, error?: boolean) => void
}) {
  const { status, loading, busy, submitting, disconnected, timedOut, error } = updater
  const currentVersion = status?.currentVersion || manager.currentVersion
  const target = manager.latest?.tag
  const hasUpdate = manager.hasUpdate && target?.replace(/^v/i, '') !== currentVersion.replace(/^v/i, '')
  const job = status?.job
  const terminalFailure = job?.phase === 'failed' || job?.phase === 'rolled-back'
  const versionMismatch =
    job?.phase === 'done' && currentVersion.replace(/^v/i, '') !== job.to.replace(/^v/i, '')
  const disabled =
    blocked ||
    busy ||
    loading ||
    Boolean(error) ||
    !status?.installation.canUpdate ||
    !target ||
    Boolean(manager.error) ||
    Boolean(manager.latest?.prerelease)
  return (
    <div className="card" aria-labelledby="manager-update-heading" aria-busy={busy}>
      <div className="row" style={{ marginBottom: 8 }}>
        <h2 id="manager-update-heading" style={{ margin: 0 }}>
          dsh-superagent-manager 管理台
        </h2>
        {hasUpdate ? (
          <span className="tag warn">发现新版本 {target}</span>
        ) : manager.latest ? (
          <span className="tag ok">已是最新</span>
        ) : (
          <span className="tag">{manager.repo ? '暂无 Release' : '未配置仓库'}</span>
        )}
        <span style={{ flex: 1 }} />
        {manager.latest?.url ? (
          <a className="btn sm" href={manager.latest.url} target="_blank" rel="noreferrer">
            查看 Release
          </a>
        ) : null}
        <button
          type="button"
          className="primary sm"
          disabled={disabled}
          onClick={() => {
            if (target) void updater.apply(target)
          }}
          title={blocked ? '请先等待当前操作完成' : status?.installation.reason || undefined}
        >
          {busy
            ? '管理台更新中…'
            : loading
              ? '读取更新状态…'
              : target
                ? `${hasUpdate ? '更新至' : '重新部署'} ${target}`
                : '更新管理台'}
        </button>
      </div>
      <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>
        当前运行版本：<span className="mono">v{currentVersion.replace(/^v/i, '')}</span>
        {status ? <> · 启动入口：{installations[status.installation.kind]}</> : null}
        {manager.latest?.publishedAt ? (
          <> · 最新发布：{new Date(manager.latest.publishedAt).toLocaleString('zh-CN')}</>
        ) : null}
      </div>
      <p className="muted" style={{ margin: '8px 0', fontSize: 13 }}>
        网页与 CLI 共用更新服务。此处从已配置的 GitHub Release 下载构建包，校验后应用。
      </p>
      {loading ? (
        <p className="muted" role="status">
          正在读取安装方式与更新任务…
        </p>
      ) : null}
      {manager.error ? <p role="alert">{manager.error}</p> : null}
      {status?.installation.reason ? (
        <p className="muted" style={{ fontSize: 13 }}>
          {status.installation.reason}
        </p>
      ) : null}
      {status && !status.installation.canRestart ? (
        <p className="muted" style={{ fontSize: 13 }}>
          当前启动方式需要手动重启；构建包准备完成后，请使用下方命令安装并重新启动管理台。
        </p>
      ) : null}
      {error ? (
        <div role="alert" style={{ margin: '10px 0' }}>
          <p style={{ margin: '0 0 8px' }}>{error}</p>
          <button type="button" className="sm" onClick={updater.refresh} disabled={submitting}>
            {timedOut ? '重新连接管理台' : '重试读取状态'}
          </button>
        </div>
      ) : null}
      {disconnected && !timedOut ? (
        <p role="status">连接暂时中断，正在重新连接并确认运行版本，请稍候…</p>
      ) : null}
      {job ? (
        <section style={{ marginTop: 12 }} aria-label="管理台更新进度">
          <div className="row" role="status" aria-live="polite">
            <span
              className={`tag ${terminalFailure || versionMismatch ? 'warn' : job.phase === 'done' ? 'ok' : ''}`}
            >
              {versionMismatch ? '更新记录已完成，运行版本待核实' : labels[job.phase]}
            </span>
            <span className="mono">
              {job.from} → {job.to}
            </span>
          </div>
          {job.phase === 'restarting' ? (
            <p className="muted">管理台会短暂断开；新版本验证通过后自动刷新，启动失败时恢复旧版。</p>
          ) : null}
          {versionMismatch ? (
            <p role="alert">
              该次更新的目标为 {job.to}，当前运行版本为 {currentVersion}，尚未确认该次更新已生效。
            </p>
          ) : null}
          {job.phase === 'done' && !versionMismatch ? (
            <div className="row" style={{ marginTop: 10 }}>
              <span className="muted">已核实当前运行版本为 {job.to}。</span>
              <button type="button" className="sm" onClick={() => window.location.reload()}>
                刷新管理台
              </button>
            </div>
          ) : null}
          {job.phase === 'ready' ? (
            <div className="row" style={{ marginTop: 10 }}>
              <span className="muted">构建包已通过校验。</span>
              {status?.installation.canRestart ? (
                <button
                  type="button"
                  className="primary sm"
                  disabled={blocked || submitting}
                  onClick={() => void updater.restart()}
                >
                  重启并应用 {job.to}
                </button>
              ) : (
                <span className="muted">重新启动管理台后生效。</span>
              )}
            </div>
          ) : null}
          {job.error ? (
            <p role="alert" style={{ overflowWrap: 'anywhere' }}>
              {job.error}
            </p>
          ) : null}
          {job.log ? (
            <details open={terminalFailure} style={{ marginTop: 10 }}>
              <summary style={{ cursor: 'pointer' }}>更新日志</summary>
              <pre
                style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
              >
                {job.log}
              </pre>
            </details>
          ) : null}
        </section>
      ) : null}
      {status?.installation.manualCommand ? (
        <details style={{ marginTop: 12 }}>
          <summary style={{ cursor: 'pointer' }}>手动升级命令</summary>
          <div className="row" style={{ margin: '8px 0 6px' }}>
            <span className="muted" style={{ fontSize: 12 }}>
              安装指定正式版本，完成后按提示重启管理台。
            </span>
            <span style={{ flex: 1 }} />
            <button
              type="button"
              className="sm"
              onClick={async () => {
                const copied = await copyToClipboard(status.installation.manualCommand!)
                onToast(copied ? '已复制正式版本升级命令' : '复制失败，请手动选择下方命令', !copied)
              }}
            >
              复制升级命令
            </button>
          </div>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {status.installation.manualCommand}
          </pre>
        </details>
      ) : null}
      <ReleaseChangelog
        releases={manager.releases ?? (manager.latest ? [manager.latest] : [])}
        defaultOpenLatest={Boolean(hasUpdate)}
      />
    </div>
  )
}
