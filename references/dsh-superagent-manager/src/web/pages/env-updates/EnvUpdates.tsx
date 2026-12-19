import type { UpdatesResponse } from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { client } from '../../api/client'
import { ManagerUpdateCard } from './ManagerUpdateCard'
import { ReleaseChangelog } from './ReleaseChangelog'
import { useManagerUpdate } from './use-manager-update'
import { useSuperagentUpdate } from './use-superagent-update'

interface Props {
  updates: UpdatesResponse | null
  onUpdatesLoaded: (updates: UpdatesResponse) => void
  onToast: (message: string, error?: boolean) => void
  onMarkPendingRestart: (names: string[], reason: string) => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
}

export function EnvUpdates({ updates, onUpdatesLoaded, onToast, onMarkPendingRestart, onConfirm }: Props) {
  const [busyUpdates, setBusyUpdates] = useState(false)
  const [editingRepos, setEditingRepos] = useState(false)
  const [mgrRepoInput, setMgrRepoInput] = useState('')
  const [saRepoInput, setSaRepoInput] = useState('')
  const [saBranchInput, setSaBranchInput] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)
  const request = useRef(0)
  const updater = useManagerUpdate({
    sourceKey: `${updates?.manager.repo || ''}|${updates?.manager.latest?.tag || ''}`,
    onConfirm,
    onToast,
    onVersionLoaded: (currentVersion) => {
      if (!updates || updates.manager.currentVersion === currentVersion) return
      onUpdatesLoaded({
        ...updates,
        manager: {
          ...updates.manager,
          currentVersion,
          hasUpdate:
            updates.manager.hasUpdate &&
            updates.manager.latest?.tag.replace(/^v/i, '') !== currentVersion.replace(/^v/i, ''),
        },
      })
    },
  })
  const superagentUpdate = useSuperagentUpdate({
    superagent: updates?.superagent,
    blocked: updater.busy || updater.loading || busyUpdates || editingRepos,
    onConfirm,
    onToast,
    onUpdatesLoaded,
    onMarkPendingRestart,
  })
  const operationsBlocked = updater.busy || updater.loading || superagentUpdate.busy || busyUpdates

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

  const openRepoEditor = () => {
    if (operationsBlocked) return
    setMgrRepoInput(updates?.manager.repo || '')
    setSaRepoInput(updates?.superagent.repo || '')
    setSaBranchInput(updates?.superagent.branch || 'master')
    setEditingRepos(true)
  }

  const saveRepos = async () => {
    if (operationsBlocked) return
    const id = ++request.current
    setBusyUpdates(true)
    try {
      await client.saveUpdateConfig({
        managerRepo: mgrRepoInput.trim() || null,
        superagentRepo: saRepoInput.trim() || null,
        superagentBranch: saBranchInput.trim() || null,
      })
      if (id !== request.current) return
      setEditingRepos(false)
      const result = await client.updates(true)
      if (id === request.current) {
        onUpdatesLoaded(result)
        onToast('更新源仓库配置已保存')
        updater.refresh()
      }
    } catch (cause: any) {
      if (id === request.current) onToast(cause.message, true)
    } finally {
      if (id === request.current) setBusyUpdates(false)
    }
  }

  if (!updates)
    return loadError ? (
      <div className="card" role="alert">
        <p>{loadError}</p>
        <button type="button" disabled={busyUpdates} onClick={() => void load(true)}>
          重新检测
        </button>
      </div>
    ) : (
      <div className="skeleton">正在通过 GitHub Releases API 检测更新…</div>
    )

  const { manager, superagent } = updates
  const currentManagerVersion = updater.status?.currentVersion || manager.currentVersion
  const managerHasUpdate =
    manager.hasUpdate && manager.latest?.tag.replace(/^v/i, '') !== currentManagerVersion.replace(/^v/i, '')
  return (
    <>
      <div className="tiles">
        <div className="tile">
          <div className="k">管理台版本</div>
          <div className="v">v{currentManagerVersion.replace(/^v/i, '')}</div>
          <div className="d">
            {managerHasUpdate
              ? `有新版 ${manager.latest?.tag}`
              : manager.latest
                ? `最新 ${manager.latest.tag}`
                : manager.repo
                  ? '暂无 Release'
                  : '未配置仓库'}
          </div>
        </div>
        <div className="tile">
          <div className="k">DSH SuperAgent 插件</div>
          <div className="v">{superagent.currentTag || `v${superagent.currentVersion}`}</div>
          <div className="d">
            {superagent.currentCommit ? `commit ${superagent.currentCommit}` : '本地源码'}
            {superagent.hasUpdate ? ` · 有新版 ${superagent.latest?.tag}` : ''}
          </div>
        </div>
        <div className="tile">
          <div className="k">内置 DSH CLI</div>
          <div className="v">{superagent.dshVersion || '—'}</div>
          <div className="d">{superagent.enginesDsh ? `要求 ${superagent.enginesDsh}` : '版本墙受保护'}</div>
        </div>
        <div className="tile">
          <div className="k">检测时间</div>
          <div className="v">{new Date(updates.checkedAt).toLocaleTimeString('zh-CN')}</div>
          <div className="d">
            {managerHasUpdate || superagent.hasUpdate ? '发现可用更新' : 'GitHub Releases API'}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="row" style={{ marginBottom: 10 }}>
          <h2 style={{ margin: 0 }}>更新源（GitHub Releases）</h2>
          <span style={{ flex: 1 }} />
          <button type="button" disabled={operationsBlocked} onClick={openRepoEditor}>
            配置仓库
          </button>
          <button
            type="button"
            disabled={operationsBlocked || editingRepos}
            onClick={() => {
              void load(true)
              updater.refresh()
            }}
          >
            {busyUpdates ? '检测中…' : '重新检测'}
          </button>
        </div>
        {editingRepos ? (
          <div style={{ display: 'grid', gap: 10, marginTop: 8 }}>
            <label style={{ display: 'grid', gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                管理台仓库（owner/repo，留空则恢复默认 yaolonga/dsh-superagent-manager）
              </span>
              <input
                value={mgrRepoInput}
                disabled={operationsBlocked}
                onChange={(event) => setMgrRepoInput(event.target.value)}
                placeholder="例如：yaolonga/dsh-superagent-manager"
              />
            </label>
            <label style={{ display: 'grid', gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                DSH SuperAgent 插件更新源（owner/repo，留空则读取 origin 或默认仓库）
              </span>
              <input
                value={saRepoInput}
                disabled={operationsBlocked}
                onChange={(event) => setSaRepoInput(event.target.value)}
                placeholder="例如：yaolonga/dsh-superagent-prototype"
              />
            </label>
            <label style={{ display: 'grid', gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                DSH SuperAgent 源码分支（用于源码拉取构建更新，默认 master）
              </span>
              <input
                value={saBranchInput}
                disabled={operationsBlocked}
                onChange={(event) => setSaBranchInput(event.target.value)}
                placeholder="master"
              />
            </label>
            <div className="row">
              <button
                type="button"
                className="primary"
                disabled={operationsBlocked}
                onClick={() => void saveRepos()}
              >
                保存并检测
              </button>
              <button type="button" disabled={operationsBlocked} onClick={() => setEditingRepos(false)}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <dl className="kv">
            <div style={{ display: 'contents' }}>
              <dt>管理台更新源</dt>
              <dd className="mono">{manager.repo || '未配置（点击「配置仓库」填入 owner/repo）'}</dd>
            </div>
            <div style={{ display: 'contents' }}>
              <dt>DSH SuperAgent 插件更新源</dt>
              <dd className="mono">
                {superagent.repo || '未检测到 origin'}
                {superagent.branch ? ` @ ${superagent.branch}` : ''}
              </dd>
            </div>
          </dl>
        )}
      </div>

      <ManagerUpdateCard
        manager={manager}
        updater={updater}
        blocked={busyUpdates || superagentUpdate.busy || editingRepos}
        onToast={onToast}
      />

      <div className="card">
        <div className="row" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>DSH SuperAgent 插件</h2>
          {superagent.hasBranchUpdate ? (
            <span className="tag warn">
              源码有新提交 ({superagent.branch || 'master'}@{superagent.remoteCommit})
            </span>
          ) : null}
          {superagent.hasUpdate ? (
            <span className="tag warn">Release 可更新至 {superagent.latest?.tag}</span>
          ) : superagent.latest ? (
            <span className="tag ok">Release 已是最新</span>
          ) : (
            <span className="tag">暂无 Release</span>
          )}
          <span style={{ flex: 1 }} />
          {superagent.previousCommit ? (
            <button
              type="button"
              className="sm"
              disabled={operationsBlocked || editingRepos}
              onClick={() => void superagentUpdate.rollback()}
            >
              回滚上一版（{superagent.previousTag || superagent.previousCommit.slice(0, 7)}）
            </button>
          ) : null}
          <button
            type="button"
            className={superagent.hasBranchUpdate ? 'primary sm' : 'sm'}
            disabled={operationsBlocked || editingRepos}
            onClick={() => void superagentUpdate.pull()}
            title={`从 ${superagent.repo || 'origin'} 的 ${superagent.branch || 'master'} 分支拉取源码并构建`}
          >
            {superagentUpdate.busy ? '更新中…' : `源码拉取构建（${superagent.branch || 'master'}）`}
          </button>
          {superagent.latest?.tag ? (
            <button
              type="button"
              className={superagent.hasUpdate ? 'primary sm' : 'sm'}
              disabled={operationsBlocked || editingRepos}
              onClick={() => void superagentUpdate.apply()}
            >
              {superagentUpdate.busy
                ? '更新中…'
                : superagent.hasUpdate
                  ? `Release 更新到 ${superagent.latest.tag}`
                  : `重新部署 ${superagent.latest.tag}`}
            </button>
          ) : null}
        </div>
        <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>
          当前版本：<span className="mono">{superagent.currentTag || `v${superagent.currentVersion}`}</span>
          {superagent.currentCommit ? (
            <>
              {' '}
              (<span className="mono">{superagent.currentCommit}</span>)
            </>
          ) : null}
          {superagent.remoteCommit ? (
            <>
              {' '}
              · 远端 {superagent.branch || 'master'}：<span className="mono">{superagent.remoteCommit}</span>
            </>
          ) : null}
          {superagent.latest?.publishedAt ? (
            <> · 最新 Release：{new Date(superagent.latest.publishedAt).toLocaleString('zh-CN')}</>
          ) : null}
        </div>
        {superagent.error ? <div className="muted">{superagent.error}</div> : null}
        <ReleaseChangelog
          releases={superagent.releases ?? (superagent.latest ? [superagent.latest] : [])}
          defaultOpenLatest={superagent.hasUpdate}
          disabled={operationsBlocked || editingRepos}
          onInstallTag={(tag) => void superagentUpdate.apply(tag)}
        />
      </div>
    </>
  )
}
