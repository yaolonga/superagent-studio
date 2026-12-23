import { DEFAULT_RELEASE_WORKFLOW, type ReleaseWorkflow } from '@shared/release-workflow'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ApiError, type ReleaseWorkflowView, client } from '../../api/client'
import { Dropdown } from '../Dropdown'
import { ReleaseWorkflowEditor, normalizeReleaseWorkflowDraft } from './ReleaseWorkflowEditor'

interface ProfileReleaseWorkflowProps {
  profileName: string
  developmentBranch?: string | null
  refreshKey?: number
  onToast: (message: string, error?: boolean) => void
}

export function ProfileReleaseWorkflow({
  profileName,
  developmentBranch,
  refreshKey = 0,
  onToast,
}: ProfileReleaseWorkflowProps) {
  const id = useId()
  const [view, setView] = useState<ReleaseWorkflowView | null>(null)
  const [draft, setDraft] = useState<ReleaseWorkflow | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [reloadAvailable, setReloadAvailable] = useState(false)
  const sequence = useRef(0)
  const pendingSave = useRef<number | null>(null)
  const mounted = useRef(true)
  const lastRefresh = useRef(refreshKey)
  const dirty = view !== null && JSON.stringify(draft) !== JSON.stringify(view.override)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const inherited =
    view?.template ??
    (view?.override === null
      ? view.effective
      : {
          ...DEFAULT_RELEASE_WORKFLOW,
          developmentBranch:
            developmentBranch && developmentBranch !== 'HEAD'
              ? developmentBranch
              : DEFAULT_RELEASE_WORKFLOW.developmentBranch,
        })

  const load = useCallback(async () => {
    const current = ++sequence.current
    setLoading(true)
    setError('')
    try {
      const response = await client.profileReleaseWorkflow(profileName)
      if (current !== sequence.current) return
      setView(response)
      setDraft(response.override)
      setConflict(false)
      setReloadAvailable(false)
    } catch (err) {
      if (current === sequence.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current === sequence.current) setLoading(false)
    }
  }, [profileName])

  useEffect(() => {
    const refreshed = lastRefresh.current !== refreshKey
    lastRefresh.current = refreshKey
    if (refreshed) {
      sequence.current += 1
      if (dirtyRef.current || pendingSave.current !== null) {
        setLoading(false)
        setReloadAvailable(true)
        return
      }
    }
    void load()
  }, [load, refreshKey])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      sequence.current += 1
    }
  }, [])

  let validationError = ''
  if (draft) {
    try {
      normalizeReleaseWorkflowDraft(draft)
    } catch (err) {
      validationError = err instanceof Error ? err.message : String(err)
    }
  }

  const save = async () => {
    if (!view || loading || conflict || reloadAvailable || pendingSave.current !== null) return
    const current = ++sequence.current
    pendingSave.current = current
    setSaving(true)
    setError('')
    try {
      const override = draft ? normalizeReleaseWorkflowDraft(draft) : null
      const response = await client.saveProfileReleaseWorkflow(profileName, {
        baseRevision: view.revision,
        override,
      })
      if (!mounted.current || current !== sequence.current) return
      setView(response)
      setDraft(response.override)
      setConflict(false)
      setReloadAvailable(false)
      onToast(
        response.prompt.status === 'synced'
          ? '发布流程已保存，下一次模型请求生效'
          : '发布流程已保存，请查看提示词同步状态',
      )
    } catch (err) {
      if (!mounted.current || current !== sequence.current) return
      const message = err instanceof Error ? err.message : String(err)
      setConflict(err instanceof ApiError && err.status === 409)
      setError(message)
      onToast(message, true)
    } finally {
      if (pendingSave.current === current) {
        pendingSave.current = null
        if (mounted.current) setSaving(false)
      }
    }
  }

  return (
    <div className="card" aria-busy={loading || saving}>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <h2 style={{ marginRight: 6 }}>发布流程</h2>
        {view ? <span className="tag">{draft ? '项目覆盖' : '继承模板'}</span> : null}
        {dirty ? <span className="tag warn">有未保存草稿</span> : null}
      </div>
      <p className="muted" style={{ margin: '0 0 14px', fontSize: 12.5 }}>
        独立保存至现有交付提示词的发布段，下一次模型请求生效。模板的日常开发规则与其它交付内容继续保留。
      </p>

      {loading ? <output className="muted">正在读取发布流程…</output> : null}
      {error ? (
        <div className="banner" role="alert">
          <span>{error}</span>
          {conflict ? (
            <span>
              配置已被其他操作更新。草稿已保留；请先复制需要保留的内容，重新加载最新配置后合并修改。
            </span>
          ) : null}
        </div>
      ) : null}
      {reloadAvailable ? (
        <output className="banner">
          模板已更新，当前草稿已保留。请先复制需要保留的内容，再重新加载最新配置并合并修改。
        </output>
      ) : null}

      {view ? (
        <>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 14, fontSize: 12 }}>
            <span className="muted">
              模板：<span className="mono">{view.templateId ?? '未绑定'}</span>
            </span>
            <span className={`tag ${view.prompt.status === 'synced' ? 'ok' : 'warn'}`}>
              {view.prompt.status === 'synced'
                ? '已同步提示词'
                : view.prompt.status === 'outdated'
                  ? '提示词待同步'
                  : '运行时不可用'}
            </span>
            <span className="muted">提示词版本：{view.prompt.revision ?? '不可用'}</span>
            <span className="muted" title={view.revision}>
              配置版本：<span className="mono">{view.revision.slice(0, 12)}</span>
            </span>
          </div>
          {view.templateError ? (
            <div className="banner" role="alert">
              <span>{view.templateError}</span>
              <span>请使用项目独立配置，或重新应用有效模板后再继承发布流程。</span>
            </div>
          ) : null}
          {view.prompt.status !== 'synced' ? (
            <output className="banner info">
              {view.prompt.status === 'unavailable'
                ? '请先启动项目服务，再重新加载；当前无法同步交付提示词。'
                : '当前配置与交付提示词不同。保存后更新发布段，下一次模型请求生效。'}
              {view.prompt.error ? <span>{view.prompt.error}</span> : null}
            </output>
          ) : null}

          {!draft && !inherited.enabled ? (
            <div className="banner info">
              <span>
                当前继承的{view.template ? '模板' : '默认配置'}
                未启用发布流程。点击后改为项目独立配置，保存后生效。
              </span>
              <button
                type="button"
                className="primary"
                disabled={loading || saving}
                onClick={() =>
                  setDraft({
                    ...inherited,
                    enabled: true,
                    checkCommands: [...inherited.checkCommands],
                  })
                }
              >
                为本项目启用发布流程
              </button>
            </div>
          ) : null}

          <div className="field" style={{ marginBottom: 14 }}>
            <label htmlFor={`${id}-source`}>配置来源</label>
            <Dropdown
              id={`${id}-source`}
              value={draft ? 'override' : 'inherit'}
              disabled={loading || saving}
              options={[
                { value: 'inherit', label: '继承模板的发布流程' },
                { value: 'override', label: '使用项目独立配置' },
              ]}
              onChange={(source) =>
                setDraft(
                  source === 'inherit'
                    ? null
                    : { ...view.effective, checkCommands: [...view.effective.checkCommands] },
                )
              }
            />
            {!draft ? (
              <div className="hint">
                {view.templateError
                  ? '已绑定模板不可用，无法保存继承配置；可切换为项目独立配置。'
                  : view.template
                    ? '随已绑定模板的发布流程配置更新；选择“使用项目独立配置”可单独修改本项目的规则。'
                    : '当前未绑定模板，继承结果为关闭。切换为项目独立配置后可启用。'}
              </div>
            ) : null}
          </div>

          <ReleaseWorkflowEditor
            value={draft ?? inherited}
            onChange={setDraft}
            disabled={!draft || loading || saving}
            previewText={dirty ? undefined : view.preview}
            previewLabel={dirty ? '待保存的发布规则正文预览' : '已保存的发布规则正文预览'}
          />

          <div className="row" style={{ gap: 10, flexWrap: 'wrap', marginTop: 14 }}>
            <button
              type="button"
              className="primary"
              disabled={
                loading ||
                saving ||
                conflict ||
                reloadAvailable ||
                (!draft && Boolean(view.templateError)) ||
                Boolean(validationError) ||
                view.prompt.status === 'unavailable' ||
                (!dirty && view.prompt.status === 'synced')
              }
              onClick={() => void save()}
            >
              {saving ? '保存中…' : '保存发布流程并同步提示词'}
            </button>
            <button type="button" disabled={loading || saving} onClick={() => void load()}>
              {dirty ? '重新加载（丢弃草稿）' : '重新加载状态'}
            </button>
          </div>
        </>
      ) : !loading ? (
        <button type="button" onClick={() => void load()}>
          重新读取发布流程
        </button>
      ) : null}
    </div>
  )
}
