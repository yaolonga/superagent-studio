import type { UpdatesResponse } from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { client } from '../../api/client'
import { areSameStudioVersion, formatStudioVersion } from '../../studio-version'
import { StudioUpdateCard } from './StudioUpdateCard'
import { useStudioUpdate } from './use-studio-update'

interface Props {
  updates: UpdatesResponse | null
  onUpdatesLoaded: (updates: UpdatesResponse) => void
  onToast: (message: string, error?: boolean) => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
}

export function EnvUpdates({ updates, onUpdatesLoaded, onToast, onConfirm }: Props) {
  const [busyUpdates, setBusyUpdates] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const request = useRef(0)
  const updater = useStudioUpdate({
    sourceKey: `${updates?.studio.repo || ''}|${updates?.studio.latest?.tag || ''}`,
    onConfirm,
    onToast,
    onVersionLoaded: (currentVersion) => {
      if (!updates || areSameStudioVersion(updates.studio.currentVersion, currentVersion)) return
      const latestTag = updates.studio.latest?.tag
      onUpdatesLoaded({
        ...updates,
        studio: {
          ...updates.studio,
          currentVersion,
          hasUpdate: Boolean(
            updates.studio.hasUpdate && latestTag && !areSameStudioVersion(latestTag, currentVersion),
          ),
        },
      })
    },
  })

  const load = async (fresh: boolean) => {
    const id = ++request.current
    setBusyUpdates(true)
    setLoadError(null)
    try {
      const result = await client.updates(fresh)
      if (id === request.current) onUpdatesLoaded(result)
    } catch (cause: any) {
      if (id === request.current) {
        setLoadError(cause.message)
        onToast(cause.message, true)
      }
    } finally {
      if (id === request.current) setBusyUpdates(false)
    }
  }

  useEffect(() => {
    if (!updates) void load(false)
    return () => {
      request.current++
    }
  }, [])

  if (!updates)
    return loadError ? (
      <div className="card" role="alert">
        <p>{loadError}</p>
        <button type="button" disabled={busyUpdates} onClick={() => void load(true)}>
          重新检测
        </button>
      </div>
    ) : (
      <div className="skeleton">正在读取 Studio 版本与随包状态…</div>
    )

  const { studio, superagent } = updates
  const currentStudioVersion = updater.status?.currentVersion || studio.currentVersion
  const studioHasUpdate = Boolean(
    studio.hasUpdate && studio.latest?.tag && !areSameStudioVersion(studio.latest.tag, currentStudioVersion),
  )
  const manifest = superagent.bundleManifest
  const bundleName = manifest?.pluginName || superagent.pluginName || 'dsh-superagent'
  const bundleVersion = manifest?.pluginVersion || superagent.pluginVersion || superagent.currentVersion
  const operationsBlocked = updater.busy || updater.loading || busyUpdates

  return (
    <>
      <div className="tiles">
        <div className="tile">
          <div className="k">SuperAgent Studio</div>
          <div className="v">{formatStudioVersion(currentStudioVersion)}</div>
          <div className="d">
            {studioHasUpdate
              ? `发现正式版本 ${studio.latest ? formatStudioVersion(studio.latest.tag) : ''}`
              : studio.latest
                ? `最新正式版本 ${formatStudioVersion(studio.latest.tag)}`
                : '暂无正式 Release'}
          </div>
        </div>
        <div className="tile">
          <div className="k">随包 SuperAgent</div>
          <div className="v">{bundleVersion || '—'}</div>
          <div className="d">{bundleName} · 随 Studio 一起交付</div>
        </div>
        <div className="tile">
          <div className="k">DSH CLI</div>
          <div className="v">{superagent.dshVersion || '—'}</div>
          <div className="d">{superagent.enginesDsh ? `随包要求 ${superagent.enginesDsh}` : '未声明版本要求'}</div>
        </div>
        <div className="tile">
          <div className="k">检查时间</div>
          <div className="v">{new Date(updates.checkedAt).toLocaleTimeString('zh-CN')}</div>
          <div className="d">{studioHasUpdate ? 'Studio 有可用更新' : '随包状态只读'}</div>
        </div>
      </div>

      <div className="card">
        <div className="row" style={{ marginBottom: 10 }}>
          <h2 style={{ margin: 0 }}>Studio 正式发布</h2>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            disabled={operationsBlocked}
            onClick={() => {
              void load(true)
              updater.refresh()
            }}
          >
            {busyUpdates || updater.loading ? '检测中…' : '重新检测'}
          </button>
        </div>
        <dl className="kv">
          <div style={{ display: 'contents' }}>
            <dt>正式 Release 仓库</dt>
            <dd className="mono">{studio.repo || '未检测到发布仓库'}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>当前发布标签</dt>
            <dd className="mono">{studio.latest?.tag || '暂无正式 Release'}</dd>
          </div>
        </dl>
      </div>

      <StudioUpdateCard studio={studio} updater={updater} blocked={busyUpdates} onToast={onToast} />

      <div className="card">
        <h2>随包运行组件与 DSH 状态</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          SuperAgent 运行包随 Studio 正式包交付；AgentHost 通过 Studio 的 npm 运行时依赖提供。升级时由 Studio
          启动器确认新版本启动验证就绪后再切换；不提供独立升级、版本选择或回退。
        </p>
        <dl className="kv">
          <div style={{ display: 'contents' }}>
            <dt>随包组件</dt>
            <dd className="mono">{bundleName}@{bundleVersion || '未知版本'}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>随包 Studio 版本</dt>
            <dd className="mono">{manifest?.studioVersion ? formatStudioVersion(manifest.studioVersion) : '清单未提供'}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>当前组件提交</dt>
            <dd className="mono">{manifest?.commit || superagent.currentCommit || '—'}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>包 SHA-256</dt>
            <dd className="mono">{manifest?.archiveSha256 || '—'}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>包大小</dt>
            <dd>{manifest ? `${manifest.archiveBytes.toLocaleString('zh-CN')} 字节` : '—'}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>DSH CLI 当前版本</dt>
            <dd className="mono">{superagent.dshVersion || '未检测到'}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>DSH 兼容要求</dt>
            <dd className="mono">{superagent.enginesDsh || '未声明'}</dd>
          </div>
        </dl>
        {superagent.updateHint ? <p className="hint">{superagent.updateHint}</p> : null}
        {superagent.error ? <p role="alert">{superagent.error}</p> : null}
      </div>
    </>
  )
}
