import type { UpdateTargetState } from '@shared/types'
import { copyToClipboard } from '../../api/client'
import { ReleaseChangelog } from './ReleaseChangelog'
import type { useStudioUpdate } from './use-studio-update'
import { areSameStudioVersion, formatStudioVersion } from '../../studio-version'

type StudioUpdater = ReturnType<typeof useStudioUpdate>
const labels = {
  downloading: '正在下载正式版本构建包',
  verifying: '正在校验并准备新版本',
  ready: '新版本已准备，等待应用',
  restarting: '正在重启并验证Studio',
  done: '更新已完成',
  failed: '更新失败',
  'rolled-back': '新版启动失败，已恢复旧版',
}
const installations = { source: '源码 CLI', release: 'Release CLI', npm: 'npm CLI', npx: 'npx CLI' }

export function StudioUpdateCard({
  studio,
  updater,
  blocked,
  onToast,
}: {
  studio: UpdateTargetState
  updater: StudioUpdater
  blocked: boolean
  onToast: (message: string, error?: boolean) => void
}) {
  const { status, loading, busy, submitting, disconnected, timedOut, error } = updater
  const currentVersion = status?.currentVersion || studio.currentVersion
  const target = studio.latest?.tag
  const targetLabel = target ? formatStudioVersion(target) : ''
  const hasUpdate = Boolean(studio.hasUpdate && target && !areSameStudioVersion(target, currentVersion))
  const job = status?.job
  const terminalFailure = job?.phase === 'failed' || job?.phase === 'rolled-back'
  const versionMismatch =
    job?.phase === 'done' && !areSameStudioVersion(currentVersion, job.to)
  const disabled =
    blocked ||
    busy ||
    loading ||
    Boolean(error) ||
    !status?.installation.canUpdate ||
    !target ||
    Boolean(studio.error) ||
    Boolean(studio.latest?.prerelease)
  return (
    <div className="card" aria-labelledby="studio-update-heading" aria-busy={busy}>
      <div className="row" style={{ marginBottom: 8 }}>
        <h2 id="studio-update-heading" style={{ margin: 0 }}>
          SuperAgent Studio
        </h2>
        {hasUpdate ? (
          <span className="tag warn">发现新版本 {targetLabel}</span>
        ) : studio.latest ? (
          <span className="tag ok">已是最新</span>
        ) : (
          <span className="tag">{studio.repo ? '暂无 Release' : '未配置仓库'}</span>
        )}
        <span style={{ flex: 1 }} />
        {studio.latest?.url ? (
          <a className="btn sm" href={studio.latest.url} target="_blank" rel="noreferrer">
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
            ? 'Studio更新中…'
            : loading
              ? '读取更新状态…'
              : target
                ? `${hasUpdate ? '更新至' : '重新部署'} ${targetLabel}`
                : '更新Studio'}
        </button>
      </div>
      <p className="hint" role="note" style={{ margin: '8px 0' }}>
        更新下载校验完成后，若存在运行中的项目，将在你确认后自动暂停，并在更新完成（或安全回滚）后自动恢复启动。
      </p>
      <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>
        当前运行版本：<span className="mono">{formatStudioVersion(currentVersion)}</span>
        {status ? <> · 启动入口：{installations[status.installation.kind]}</> : null}
        {studio.latest?.publishedAt ? (
          <> · 最新发布：{new Date(studio.latest.publishedAt).toLocaleString('zh-CN')}</>
        ) : null}
      </div>
      <p className="muted" style={{ margin: '8px 0', fontSize: 13 }}>
        网页与 CLI 共用更新服务。Studio从正式 Release 下载构建包，校验后由启动器应用。
      </p>
      {loading ? (
        <div className="skeleton inline" role="status">
          正在读取安装方式与更新任务…
        </div>
      ) : null}
      {studio.error ? <p role="alert">{studio.error}</p> : null}
      {status?.installation.reason ? (
        <p className="muted" style={{ fontSize: 13 }}>
          {status.installation.reason}
        </p>
      ) : null}
      {status && !status.installation.canRestart ? (
        <p className="muted" style={{ fontSize: 13 }}>
          当前启动方式需要手动重启；构建包准备完成后，请使用下方命令安装并重新启动Studio。
        </p>
      ) : null}
      {error ? (
        <div role="alert" style={{ margin: '10px 0' }}>
          <p style={{ margin: '0 0 8px' }}>{error}</p>
          <button type="button" className="sm" onClick={updater.refresh} disabled={submitting}>
            {timedOut ? '重新连接Studio' : '重试读取状态'}
          </button>
        </div>
      ) : null}
      {disconnected && !timedOut ? (
        <p role="status">连接暂时中断，正在重新连接并确认运行版本，请稍候…</p>
      ) : null}
      {job ? (
        <section style={{ marginTop: 12 }} aria-label="Studio更新进度">
          <div className="row" role="status" aria-live="polite">
            <span
              className={`tag ${terminalFailure || versionMismatch ? 'warn' : job.phase === 'done' ? 'ok' : ''}`}
            >
              {versionMismatch ? '更新记录已完成，运行版本待核实' : labels[job.phase]}
            </span>
            <span className="mono">
              {formatStudioVersion(job.from)} → {formatStudioVersion(job.to)}
            </span>
          </div>
          {job.phase === 'restarting' ? (
            <p className="muted">Studio会短暂断开；新版本验证通过后自动刷新，启动失败时恢复旧版。</p>
          ) : null}
          {versionMismatch ? (
            <p role="alert">
              该次更新的目标为 {formatStudioVersion(job.to)}，当前运行版本为 {formatStudioVersion(currentVersion)}，尚未确认该次更新已生效。
            </p>
          ) : null}
          {job.phase === 'done' && !versionMismatch ? (
            <>
              <p className="muted">
                {job.restoreState === 'restoring'
                  ? 'Studio 已启动成功，正在自动恢复更新前暂停的项目，请稍候…'
                  : job.restoreState === 'pending' && job.restoreProfiles?.length
                    ? `Studio 已启动成功，准备自动恢复 ${job.restoreProfiles.length} 个项目…`
                    : job.restoreState === 'done' && job.restoreProfiles?.length
                      ? `Studio 已确认新版本启动成功，并已自动恢复 ${job.restoreProfiles.length} 个项目。`
                      : job.restoreState === 'partial'
                        ? 'Studio 已确认新版本启动成功，但有部分项目未能自动恢复，请查看下方清单并重试。'
                        : 'Studio 已确认新版本启动成功。'}
              </p>
              <div className="row" style={{ marginTop: 10 }}>
                <span className="muted">已核实当前运行版本为 {formatStudioVersion(job.to)}。</span>
                <button type="button" className="sm" onClick={() => window.location.reload()}>
                  刷新Studio
                </button>
              </div>
            </>
          ) : null}
          {job.restoreState === 'pending' && job.restoreProfiles?.length && job.phase !== 'done' ? (
            <p className="muted">已记录 {job.restoreProfiles.length} 个待恢复项目：{job.restoreProfiles.join('、')}</p>
          ) : null}
          {job.restoreState === 'restoring' && job.phase !== 'done' ? (
            <p className="muted">正在恢复之前暂停的项目，请稍候…</p>
          ) : null}
          {job.restoreState === 'partial' ? (
            <div role="alert" style={{ marginTop: 10 }}>
              <div className="row" style={{ gap: 8, marginBottom: 6 }}>
                <span className="tag warn">
                  {job.restoreFailures?.length ? `${job.restoreFailures.length} 个项目待恢复` : '有项目待恢复'}
                </span>
                <button
                  type="button"
                  className="sm primary"
                  disabled={blocked || submitting}
                  onClick={() => void updater.retryRestore()}
                >
                  重试恢复项目
                </button>
              </div>
              {job.restoreFailures?.length ? (
                <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                  {job.restoreFailures.map((item) => (
                    <li key={item.name}>
                      <span className="mono">{item.name}</span>：{item.error}
                    </li>
                  ))}
                </ul>
              ) : null}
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
                  重启并应用 {formatStudioVersion(job.to)}
                </button>
              ) : (
                <span className="muted">重新启动Studio后生效。</span>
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
              安装指定正式版本，完成后按提示重启Studio。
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
        releases={studio.releases ?? (studio.latest ? [studio.latest] : [])}
        defaultOpenLatest={Boolean(hasUpdate)}
      />
    </div>
  )
}
