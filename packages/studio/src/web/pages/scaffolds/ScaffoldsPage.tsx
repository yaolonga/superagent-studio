import type {
  ScaffoldDetail,
  ScaffoldFileContent,
  ScaffoldInitializeResult,
  ScaffoldPreviewResult,
  ScaffoldSummary,
  ScaffoldToolCheck,
  ScaffoldUpdateCheckResult,
} from '@shared/scaffolds'
import type { IdentityResponse, OverviewResponse } from '@shared/types'
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { client } from '../../api/client'
import { Dropdown } from '../../components/Dropdown'
import { Icon } from '../../components/Icons'
import { ScaffoldCover } from './ScaffoldCover'
import { FileTypeIcon, ScaffoldFileTree } from './ScaffoldFileTree'
import { highlightCode } from './codeHighlight'

export const STUDIO_SCAFFOLD_PRESET_KEY = 'studio-new-project-scaffold-v1'

interface Props {
  overview: OverviewResponse | null
  identities: IdentityResponse | null
  onToast(message: string, error?: boolean): void
  onConfirm(opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }): Promise<boolean>
}

type DetailTab = 'files' | 'preview' | 'env' | 'init'
type ImportMode = 'zip' | 'git' | 'export'
type SourceFilter = 'all' | 'builtin' | 'custom'

const SOURCE_LABELS: Record<ScaffoldSummary['source']['kind'], string> = {
  builtin: '内置',
  zip: '压缩包',
  git: 'Git 仓库',
  export: '项目提炼',
}

function formatSize(bytes?: number): string {
  if (!bytes && bytes !== 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

export function ScaffoldsPage({ overview, identities, onToast, onConfirm }: Props) {
  const [list, setList] = useState<ScaffoldSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [tagFilter, setTagFilter] = useState('all')
  const [selectedId, setSelectedId] = useState<string>('')
  const [detail, setDetail] = useState<ScaffoldDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [tab, setTab] = useState<DetailTab>('files')

  // 文件预览
  const [activeFilePath, setActiveFilePath] = useState('')
  const [fileContent, setFileContent] = useState<ScaffoldFileContent | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [wrapLines, setWrapLines] = useState(false)
  const [copiedPath, setCopiedPath] = useState('')
  const copyTimerRef = useRef<number | null>(null)

  // 变量与渲染预览
  const [variables, setVariables] = useState<Record<string, string>>({})
  const [preview, setPreview] = useState<ScaffoldPreviewResult | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)

  // 环境预检与 Git 更新
  const [toolChecks, setToolChecks] = useState<ScaffoldToolCheck[] | null>(null)
  const [toolsBusy, setToolsBusy] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<ScaffoldUpdateCheckResult | null>(null)
  const [syncBusy, setSyncBusy] = useState(false)

  // 空仓初始化
  const [initProvider, setInitProvider] = useState<'github' | 'gitea'>('github')
  const [initBaseUrl, setInitBaseUrl] = useState('https://github.com')
  const [initRepo, setInitRepo] = useState('')
  const [initIdentityRef, setInitIdentityRef] = useState('')
  const [initBranch, setInitBranch] = useState('main')
  const [initCreateDev, setInitCreateDev] = useState(true)
  const [initBusy, setInitBusy] = useState(false)
  const [initResult, setInitResult] = useState<ScaffoldInitializeResult | null>(null)

  // 导入 / 提炼弹层
  const [importOpen, setImportOpen] = useState(false)
  const [importMode, setImportMode] = useState<ImportMode>('git')
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState('')
  const [zipDragging, setZipDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [zipFile, setZipFile] = useState<File | null>(null)
  const [zipId, setZipId] = useState('')
  const [zipConflict, setZipConflict] = useState<'error' | 'overwrite' | 'rename'>('rename')

  const [gitProvider, setGitProvider] = useState<'github' | 'gitea'>('github')
  const [gitBaseUrl, setGitBaseUrl] = useState('https://github.com')
  const [gitRepo, setGitRepo] = useState('')
  const [gitRef, setGitRef] = useState('')
  const [gitSubpath, setGitSubpath] = useState('')
  const [gitId, setGitId] = useState('')
  const [gitName, setGitName] = useState('')

  const [exportSourceType, setExportSourceType] = useState<'project' | 'directory'>('project')
  const [exportProjectId, setExportProjectId] = useState('')
  const [exportDir, setExportDir] = useState('')
  const [exportId, setExportId] = useState('')
  const [exportName, setExportName] = useState('')
  const [exportTags, setExportTags] = useState('custom')
  const [exportToken, setExportToken] = useState('')

  const loadList = useCallback(async (pickId?: string) => {
    setLoading(true)
    try {
      const res = await client.scaffolds()
      const items = res.scaffolds ?? []
      setList(items)
      if (pickId && items.some((item) => item.id === pickId)) {
        setSelectedId(pickId)
      } else if (selectedId && !items.some((item) => item.id === selectedId)) {
        setSelectedId('')
      }
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setLoading(false)
    }
  }, [onToast, selectedId])

  useEffect(() => {
    void loadList()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    if (!id) {
      setDetail(null)
      return
    }
    setDetailLoading(true)
    setToolChecks(null)
    setUpdateInfo(null)
    setPreview(null)
    setInitResult(null)
    try {
      const res = await client.scaffoldDetail(id, true)
      const sc = res.scaffold
      setDetail(sc)
      const defaults: Record<string, string> = {}
      for (const v of sc.manifest.variables) {
        defaults[v.key] = v.default ?? ''
      }
      setVariables(defaults)
      setInitCreateDev(
        sc.manifest.defaults.workflowTemplateId === 'gitflow-dev'
        || sc.manifest.defaults.workflowTemplateId === 'gitflow-strict',
      )
      const files = sc.files.filter((item) => item.kind === 'file')
      const preferred = files.find((f) => f.path === 'README.md')
        ?? files.find((f) => f.path === 'AGENTS.md')
        ?? files.find((f) => f.path === 'template.json')
        ?? files[0]
      setActiveFilePath(preferred?.path ?? '')
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setDetailLoading(false)
    }
  }, [onToast])

  useEffect(() => {
    void loadDetail(selectedId)
  }, [selectedId, loadDetail])

  useEffect(() => {
    if (!detail || !activeFilePath) {
      setFileContent(null)
      return
    }
    let alive = true
    setFileLoading(true)
    client.scaffoldFile(detail.id, activeFilePath).then(
      (res) => { if (alive) setFileContent(res) },
      (reason) => {
        if (alive) {
          setFileContent(null)
          onToast(reason instanceof Error ? reason.message : String(reason), true)
        }
      },
    ).finally(() => { if (alive) setFileLoading(false) })
    return () => { alive = false }
  }, [detail, activeFilePath, onToast])

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  useEffect(() => {
    if (!importOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !importBusy) setImportOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [importOpen, importBusy])

  const highlighted = useMemo(() => {
    if (!fileContent || fileContent.binary) return null
    return highlightCode(fileContent.content, fileContent.path)
  }, [fileContent])

  const handleCopyCode = async () => {
    if (!fileContent || fileContent.binary) return
    try {
      await navigator.clipboard.writeText(fileContent.content)
      setCopiedPath(fileContent.path)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedPath(''), 1800)
    } catch {
      onToast('复制失败，请手动选中复制', true)
    }
  }

  const allTags = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of list) {
      for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }, [list])

  const filteredList = useMemo(() => {
    const q = query.trim().toLowerCase()
    return list.filter((item) => {
      if (sourceFilter === 'builtin' && !item.builtin) return false
      if (sourceFilter === 'custom' && item.builtin) return false
      if (tagFilter !== 'all' && !item.tags.includes(tagFilter)) return false
      if (!q) return true
      return (
        item.id.toLowerCase().includes(q)
        || item.name.toLowerCase().includes(q)
        || item.description.toLowerCase().includes(q)
        || item.tags.some((t) => t.toLowerCase().includes(q))
      )
    })
  }, [list, query, sourceFilter, tagFilter])

  const repoIdentityOptions = useMemo(() => {
    const items = identities?.repositories ?? []
    return [
      { value: '', label: '自动匹配身份' },
      ...items.map((item) => ({
        value: item.id,
        label: item.login || item.id,
        sub: `${item.provider} · ${item.baseUrl}`,
      })),
    ]
  }, [identities])

  const projectOptions = useMemo(() => (
    (overview?.profiles ?? []).map((profile) => ({
      value: profile.name,
      label: profile.alias || profile.name,
      sub: profile.name,
    }))
  ), [overview])

  const openScaffold = (id: string, nextTab: DetailTab = 'files') => {
    setSelectedId(id)
    setTab(nextTab)
  }

  const handleUseScaffold = (item: Pick<ScaffoldSummary, 'id' | 'name' | 'defaults'>, repo?: string, branch?: string) => {
    try {
      sessionStorage.setItem(STUDIO_SCAFFOLD_PRESET_KEY, JSON.stringify({
        id: item.id,
        name: item.name,
        workflowTemplateId: item.defaults.workflowTemplateId,
        skills: item.defaults.skills ?? [],
        mcps: item.defaults.mcps ?? [],
        ...(repo ? { repo } : {}),
        ...(branch ? { branch } : {}),
      }))
    } catch {
      /* ignore */
    }
    window.location.hash = '#/g/new'
  }

  const handleRunPreview = async () => {
    if (!detail) return
    setPreviewBusy(true)
    try {
      setPreview(await client.previewScaffold(detail.id, variables))
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setPreviewBusy(false)
    }
  }

  const handleCheckTools = async () => {
    if (!detail) return
    setToolsBusy(true)
    try {
      const res = await client.checkScaffoldTools(detail.id)
      setToolChecks(res.tools)
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setToolsBusy(false)
    }
  }

  const handleCheckUpdate = async () => {
    if (!detail) return
    setSyncBusy(true)
    try {
      const res = await client.checkScaffoldUpdate(detail.id)
      setUpdateInfo(res)
      onToast(res.message)
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setSyncBusy(false)
    }
  }

  const handleSyncGit = async () => {
    if (!detail) return
    setSyncBusy(true)
    try {
      const res = await client.syncScaffold(detail.id)
      setDetail(res.scaffold)
      setUpdateInfo(null)
      onToast(`已从 Git 同步最新模板「${res.scaffold.name}」`)
      await loadList(res.scaffold.id)
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setSyncBusy(false)
    }
  }

  const handleDelete = async () => {
    if (!detail || detail.builtin) return
    const yes = await onConfirm({
      title: '删除开发模板',
      message: `确认删除自定义开发模板「${detail.name}」（${detail.id}）？不会影响已创建的项目仓库。`,
      confirmLabel: '确认删除',
      danger: true,
    })
    if (!yes) return
    try {
      await client.deleteScaffold(detail.id)
      onToast(`已删除模板「${detail.name}」`)
      setSelectedId('')
      await loadList()
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    }
  }

  const handleInitializeRepo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!detail || initBusy) return
    if (!initRepo.trim()) {
      onToast('请填写目标空仓库（owner/name）', true)
      return
    }
    const yes = await onConfirm({
      title: '初始化空仓库',
      message: `将向 ${initRepo.trim()} 的 ${initBranch.trim() || 'main'} 分支推送首提交${initCreateDev ? '并创建 dev 分支' : ''}。系统会先核验远端无提交记录，绝不覆盖已有代码。`,
      confirmLabel: '开始初始化',
    })
    if (!yes) return
    setInitBusy(true)
    setInitResult(null)
    try {
      const res = await client.initializeScaffold(detail.id, {
        variables,
        provider: initProvider,
        baseUrl: initBaseUrl.trim() || undefined,
        repo: initRepo.trim(),
        identityRef: initIdentityRef || undefined,
        defaultBranch: initBranch.trim() || 'main',
        createDevBranch: initCreateDev,
      })
      setInitResult(res)
      onToast(res.message)
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setInitBusy(false)
    }
  }

  const handleSubmitImport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (importBusy) return
    setImportBusy(true)
    setImportError('')
    try {
      let created: ScaffoldDetail
      if (importMode === 'zip') {
        if (!zipFile) throw new Error('请先选择 .zip / .tar.gz / .tgz 模板包')
        const res = await client.importScaffoldArchive(zipFile, {
          conflictPolicy: zipConflict,
          newId: zipId.trim() || undefined,
        })
        created = res.scaffold
      } else if (importMode === 'git') {
        if (!gitRepo.trim()) throw new Error('请填写 Git 仓库（owner/name）')
        const res = await client.importScaffoldGit({
          provider: gitProvider,
          baseUrl: gitBaseUrl.trim() || undefined,
          repo: gitRepo.trim(),
          ref: gitRef.trim() || undefined,
          subpath: gitSubpath.trim() || undefined,
          id: gitId.trim() || undefined,
          name: gitName.trim() || undefined,
          conflictPolicy: 'rename',
        })
        created = res.scaffold
      } else {
        if (!exportId.trim()) throw new Error('请填写新模板 ID')
        const res = await client.exportScaffold({
          sourceType: exportSourceType,
          projectId: exportSourceType === 'project' ? exportProjectId : undefined,
          directory: exportSourceType === 'directory' ? exportDir.trim() : undefined,
          id: exportId.trim(),
          name: exportName.trim() || undefined,
          tags: exportTags.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean),
          templatizeToken: exportToken.trim() || undefined,
          conflictPolicy: 'rename',
        })
        created = res.scaffold
      }
      setImportOpen(false)
      onToast(`已导入开发模板「${created.name}」`)
      await loadList(created.id)
      openScaffold(created.id, 'files')
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setImportBusy(false)
    }
  }

  return (
    <div className="sc-page">
      {!selectedId ? (
        /* ---------- 画廊视图（带应用外壳封面） ---------- */
        <div className="sc-gallery-view">
          <div className="sc-gallery-head">
            <div className="sc-gallery-title">
              <h2>开发模板</h2>
              <p className="muted">为新项目提供可直接起步的客户端/前后端外壳与 AGENTS.md 规范，配合工作流模板联动创建。</p>
            </div>
            <div className="sc-gallery-tools">
              <input
                type="search"
                aria-label="搜索开发模板"
                placeholder="搜索名称、ID 或技术栈…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Dropdown
                value={sourceFilter}
                onChange={(val) => setSourceFilter(val as SourceFilter)}
                options={[
                  { value: 'all', label: `全部来源 (${list.length})` },
                  { value: 'builtin', label: `内置 (${list.filter((i) => i.builtin).length})` },
                  { value: 'custom', label: `自定义 (${list.filter((i) => !i.builtin).length})` },
                ]}
              />
              <Dropdown
                value={tagFilter}
                onChange={setTagFilter}
                options={[
                  { value: 'all', label: '全部技术栈' },
                  ...allTags.map(([tag, count]) => ({ value: tag, label: `${tag} (${count})` })),
                ]}
              />
              <button
                type="button"
                className="primary"
                onClick={() => { setImportError(''); setImportOpen(true) }}
              >
                <Icon name="plus" size={14} />
                导入 / 提炼
              </button>
            </div>
          </div>

          <div className="sc-gallery-scroll">
            {loading ? (
              <div className="skeleton" role="status">正在加载开发模板…</div>
            ) : (
              <div className="sc-grid">
                {filteredList.map((item) => (
                  <article key={item.id} className="sc-card">
                    <button
                      type="button"
                      className="sc-card-cover-btn"
                      aria-label={`查看开发模板 ${item.name}`}
                      onClick={() => openScaffold(item.id, 'files')}
                    >
                      <ScaffoldCover scaffold={item} />
                    </button>
                    <div className="sc-card-body">
                      <div className="sc-card-title-row">
                        <button
                          type="button"
                          className="sc-card-title"
                          title={item.name}
                          onClick={() => openScaffold(item.id, 'files')}
                        >
                          {item.name}
                        </button>
                        <div className="sc-card-title-meta">
                          <span className={`tag sc-card-source-inline ${item.builtin ? 'ok' : ''}`}>
                            {SOURCE_LABELS[item.source.kind]}
                          </span>
                          <span className="sc-card-ver muted">v{item.version}</span>
                        </div>
                      </div>
                      <p className="sc-card-desc muted">{item.description || item.id}</p>
                      <div className="sc-card-tags">
                        {item.tags.slice(0, 3).map((tag) => (
                          <span key={tag} className="sc-chip">{tag}</span>
                        ))}
                        {item.defaults.workflowTemplateId ? (
                          <span className="sc-chip is-workflow">{item.defaults.workflowTemplateId}</span>
                        ) : null}
                      </div>
                    </div>
                    <div className="sc-card-foot">
                      <span className="muted">{item.fileCount} 文件 · {item.variableCount} 变量</span>
                      <div className="sc-card-actions">
                        <button type="button" onClick={() => openScaffold(item.id, 'files')}>
                          预览
                        </button>
                        <button
                          type="button"
                          className="primary"
                          onClick={() => handleUseScaffold(item)}
                        >
                          使用
                        </button>
                      </div>
                    </div>
                  </article>
                ))}

                <button
                  type="button"
                  className="sc-card-add"
                  onClick={() => { setImportError(''); setImportOpen(true) }}
                >
                  <span className="sc-card-add-icon"><Icon name="plus" size={20} /></span>
                  <strong>导入或提炼新模板</strong>
                  <span className="muted">支持 Git 仓库、ZIP 压缩包或从现有项目脱敏提炼</span>
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* ---------- 全高详情工作台 ---------- */
        <div className="sc-detail-view">
          <div className="sc-detail-bar">
            <button
              type="button"
              className="sc-back-btn"
              onClick={() => setSelectedId('')}
            >
              <Icon name="arrowLeft" size={14} />
              返回模板库
            </button>
            {detail ? (
              <div className="sc-detail-ident">
                <ScaffoldCover scaffold={detail} compact />
                <div className="sc-detail-title">
                  <div className="sc-detail-name-row">
                    <h2>{detail.name}</h2>
                    <span className={`tag ${detail.builtin ? 'ok' : ''}`}>{SOURCE_LABELS[detail.source.kind]}</span>
                    <span className="muted sc-card-ver">v{detail.version}</span>
                  </div>
                  <p className="muted">{detail.description || detail.id}</p>
                </div>
              </div>
            ) : null}
            <span className="spacer" />
            {detail ? (
              <div className="sc-detail-actions">
                {detail.source.kind === 'git' ? (
                  <>
                    <button type="button" disabled={syncBusy} onClick={() => void handleCheckUpdate()}>
                      检查更新
                    </button>
                    {updateInfo?.hasUpdate ? (
                      <button type="button" disabled={syncBusy} onClick={() => void handleSyncGit()}>
                        同步新版
                      </button>
                    ) : null}
                  </>
                ) : null}
                {!detail.builtin ? (
                  <button type="button" className="danger" onClick={() => void handleDelete()}>
                    删除
                  </button>
                ) : null}
                <button
                  type="button"
                  className="primary"
                  onClick={() => handleUseScaffold(
                    detail,
                    initResult?.repo,
                    initResult?.devBranchCreated ? 'dev' : initResult?.branch,
                  )}
                >
                  使用此模板创建项目
                </button>
              </div>
            ) : null}
          </div>

          {updateInfo ? (
            <p className={`server-note sc-update-note ${updateInfo.hasUpdate ? 'warn' : ''}`}>{updateInfo.message}</p>
          ) : null}

          <div className="sc-detail-tabs" role="tablist" aria-label="模板详情分类">
            {([
              ['files', `文件预览 (${detail?.fileCount ?? 0})`],
              ['preview', `变量与渲染 (${detail?.variableCount ?? 0})`],
              ['env', '环境与联动'],
              ['init', '空仓初始化'],
            ] as const).map(([id, text]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={tab === id ? 'active' : ''}
                onClick={() => setTab(id)}
              >
                {text}
              </button>
            ))}
          </div>

          <div className="sc-detail-body">
            {detailLoading || !detail ? (
              <div className="skeleton" role="status">正在读取模板详情…</div>
            ) : tab === 'files' ? (
              <div className="sc-files-pane">
                <ScaffoldFileTree
                  scaffoldId={detail.id}
                  files={detail.files}
                  totalFileCount={detail.fileCount}
                  lazy={Boolean(detail.treeLazy)}
                  activePath={activeFilePath}
                  onSelect={setActiveFilePath}
                />
                <div className="sc-viewer">
                  {fileLoading ? (
                    <div className="sc-viewer-empty">
                      <div className="skeleton compact" role="status">正在读取文件…</div>
                    </div>
                  ) : !fileContent ? (
                    <div className="sc-viewer-empty muted">选择左侧文件查看源码内容</div>
                  ) : fileContent.binary ? (
                    <>
                      <div className="sc-viewer-head">
                        <div className="sc-viewer-crumb">
                          <FileTypeIcon path={fileContent.path} />
                          <span className="sc-viewer-crumb-cur">{fileContent.path.split('/').pop()}</span>
                        </div>
                        <div className="sc-viewer-meta muted">
                          <span>二进制文件 · {formatSize(fileContent.size)}</span>
                        </div>
                      </div>
                      <div className="sc-viewer-empty muted">
                        二进制文件（{formatSize(fileContent.size)}），渲染时将原样复制。
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="sc-viewer-head">
                        <div className="sc-viewer-crumb" title={fileContent.path}>
                          <FileTypeIcon path={fileContent.path} />
                          {fileContent.path.split('/').map((seg, idx, arr) => (
                            <span key={`${idx}:${seg}`} className="sc-viewer-seg">
                              {idx > 0 ? <span className="sc-viewer-sep" aria-hidden="true">/</span> : null}
                              <span className={idx === arr.length - 1 ? 'sc-viewer-crumb-cur' : 'muted'}>{seg}</span>
                            </span>
                          ))}
                        </div>
                        <div className="sc-viewer-meta">
                          {highlighted ? <span className="sc-viewer-lang">{highlighted.label}</span> : null}
                          {highlighted ? <span className="muted">{highlighted.lineCount} 行</span> : null}
                          <span className="muted">{formatSize(fileContent.size)}{fileContent.truncated ? ' · 已截断' : ''}</span>
                          <button
                            type="button"
                            className={`sc-viewer-btn${wrapLines ? ' is-active' : ''}`}
                            aria-pressed={wrapLines}
                            onClick={() => setWrapLines((prev) => !prev)}
                          >
                            换行
                          </button>
                          <button
                            type="button"
                            className="sc-viewer-btn"
                            onClick={() => void handleCopyCode()}
                          >
                            <Icon name={copiedPath === fileContent.path ? 'check' : 'copy'} size={12} />
                            {copiedPath === fileContent.path ? '已复制' : '复制'}
                          </button>
                        </div>
                      </div>
                      <div className={`sc-viewer-body${wrapLines ? ' is-wrap' : ''}`}>
                        {highlighted?.highlightSkipped ? (
                          <div className="sc-viewer-note muted">文件较大，已跳过语法高亮以保持流畅滚动。</div>
                        ) : null}
                        <table className="sc-code-table">
                          <tbody>
                            {(highlighted?.lines ?? []).map((tokens, lineIdx) => (
                              <tr key={lineIdx}>
                                <td className="sc-ln" aria-hidden="true">{lineIdx + 1}</td>
                                <td className="sc-lc">
                                  {tokens.length > 0 ? tokens.map((token, tokIdx) => (
                                    token.kind === 'plain' ? (
                                      <span key={tokIdx}>{token.text}</span>
                                    ) : (
                                      <span key={tokIdx} className={`sc-tok-${token.kind}`}>{token.text}</span>
                                    )
                                  )) : '\n'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </div>
              </div>
            ) : (
              <div className="sc-pane-scroll">
                {tab === 'preview' ? (
                  <div className="studio-scaffold-section">
                    {detail.manifest.variables.length ? (
                      <div className="form-2col">
                        {detail.manifest.variables.map((v) => (
                          <div key={v.key} className="field">
                            <label>
                              {v.label} <code>{`{{${v.key}}}`}</code>
                            </label>
                            <input
                              value={variables[v.key] ?? ''}
                              placeholder={v.default ?? ''}
                              onChange={(e) => setVariables((prev) => ({ ...prev, [v.key]: e.target.value }))}
                            />
                            {v.description ? <div className="hint">{v.description}</div> : null}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="muted">该模板未声明占位变量，渲染时将原样复制文本文件。</p>
                    )}
                    <div className="row">
                      <span className="spacer" />
                      <button type="button" className="primary" disabled={previewBusy} onClick={() => void handleRunPreview()}>
                        {previewBusy ? '计算中…' : '预览渲染结果'}
                      </button>
                    </div>
                    {preview ? (
                      <div className="studio-scaffold-section">
                        <div className="server-listeners">
                          <div className="server-listener-item">
                            <span>将生成文件</span>
                            <code>{preview.totalFiles}</code>
                          </div>
                          <div className="server-listener-item">
                            <span>发生变量替换</span>
                            <code>{preview.replacedFileCount} 个文件</code>
                          </div>
                          <div className="server-listener-item">
                            <span>自动忽略项</span>
                            <code>{preview.ignoredCount}</code>
                          </div>
                        </div>
                        <div className="studio-mcp-tool-chips">
                          {preview.files.filter((f) => f.replacements > 0).map((f) => (
                            <code key={f.path}>{f.path} ({f.replacements} 处)</code>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : tab === 'env' ? (
                  <div className="studio-scaffold-section">
                    <div className="row">
                      <div className="studio-im-section-title" style={{ flex: 1, margin: 0 }}>所需本机工具链</div>
                      <button type="button" disabled={toolsBusy} onClick={() => void handleCheckTools()}>
                        {toolsBusy ? '检测中…' : '立即检测工具链'}
                      </button>
                    </div>
                    <div className="studio-mcp-tool-chips">
                      {(toolChecks ?? detail.manifest.requiredTools.map((tool) => ({ tool, available: undefined as boolean | undefined }))).map((item) => (
                        <span
                          key={item.tool}
                          className={`tag ${item.available === true ? 'ok' : item.available === false ? 'fail' : ''}`}
                        >
                          {item.tool}{'version' in item && item.version ? ` · ${item.version}` : item.available === false ? ' · 缺失' : ''}
                        </span>
                      ))}
                    </div>
                    <div className="studio-im-section-title">推荐联动配置</div>
                    <div className="server-listeners">
                      <div className="server-listener-item">
                        <span>工作流模板</span>
                        <code>{detail.manifest.defaults.workflowTemplateId || '无'}</code>
                      </div>
                      <div className="server-listener-item">
                        <span>推荐技能</span>
                        <code>{detail.manifest.defaults.skills?.join(', ') || '无'}</code>
                      </div>
                      <div className="server-listener-item">
                        <span>推荐 MCP</span>
                        <code>{detail.manifest.defaults.mcps?.join(', ') || '无'}</code>
                      </div>
                    </div>
                    <div className="studio-im-section-title">常用命令（不会自动执行）</div>
                    <pre className="server-command">
                      <code>{Object.entries(detail.manifest.commands).map(([k, v]) => `${k}: ${v}`).join('\n') || '未配置'}</code>
                    </pre>
                  </div>
                ) : (
                  <form className="studio-scaffold-section" onSubmit={handleInitializeRepo}>
                    <p className="server-note warn">
                      安全边界：初始化前会用 <code>git ls-remote</code> 核验目标仓库完全为空，绝不覆盖已有提交；模板脚本也不会自动执行。
                    </p>
                    <div className="form-2col">
                      <div className="field">
                        <label>托管平台</label>
                        <Dropdown
                          value={initProvider}
                          onChange={(val) => {
                            const next = val as 'github' | 'gitea'
                            setInitProvider(next)
                            setInitBaseUrl(next === 'github' ? 'https://github.com' : '')
                          }}
                          options={[
                            { value: 'github', label: 'GitHub' },
                            { value: 'gitea', label: 'Gitea' },
                          ]}
                        />
                      </div>
                      <div className="field">
                        <label>站点地址</label>
                        <input value={initBaseUrl} onChange={(e) => setInitBaseUrl(e.target.value)} />
                      </div>
                      <div className="field">
                        <label>目标空仓库（owner/name）</label>
                        <input value={initRepo} required placeholder="you/new-empty-repo" onChange={(e) => setInitRepo(e.target.value)} />
                      </div>
                      <div className="field">
                        <label>凭据身份</label>
                        <Dropdown value={initIdentityRef} onChange={setInitIdentityRef} options={repoIdentityOptions} />
                      </div>
                      <div className="field">
                        <label>默认分支</label>
                        <input value={initBranch} placeholder="main" onChange={(e) => setInitBranch(e.target.value)} />
                      </div>
                      <div className="field">
                        <label>同时创建 dev 分支</label>
                        <label className="studio-mcp-switch-label" style={{ minHeight: 34 }}>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={initCreateDev}
                            className={`studio-cfg-switch${initCreateDev ? ' is-on' : ''}`}
                            onClick={() => setInitCreateDev((prev) => !prev)}
                          >
                            <span />
                          </button>
                          <span>{initCreateDev ? '推送后同步创建 dev' : '仅推送默认分支'}</span>
                        </label>
                      </div>
                    </div>
                    <div className="row">
                      <span className="hint" style={{ margin: 0 }}>变量值读取自「变量与渲染」页签。</span>
                      <span className="spacer" />
                      <button type="submit" className="primary" disabled={initBusy}>
                        {initBusy ? '正在初始化并推送…' : '初始化空仓库'}
                      </button>
                    </div>
                    {initResult ? (
                      <div className="server-note">
                        <strong>{initResult.message}</strong> Commit：<code>{initResult.commitSha?.slice(0, 7)}</code>
                      </div>
                    ) : null}
                  </form>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ---------- 导入 / 提炼弹层 ---------- */}
      {importOpen ? (
        <div
          className="sc-modal-mask"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget && !importBusy) setImportOpen(false)
          }}
        >
          <form className="sc-modal" role="dialog" aria-modal="true" aria-labelledby="sc-import-title" onSubmit={handleSubmitImport}>
            <div className="sc-modal-head">
              <div>
                <h2 id="sc-import-title">导入或提炼开发模板</h2>
                <p className="muted">从 Git 仓库快照、压缩包或现有项目生成可复用的新项目骨架</p>
              </div>
              <button
                type="button"
                className="sc-modal-close"
                aria-label="关闭弹窗"
                disabled={importBusy}
                onClick={() => setImportOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="sc-modal-body">
              <div className="sc-modal-seg" role="tablist" aria-label="导入方式">
                {([
                  ['git', 'branch', 'Git 仓库'],
                  ['zip', 'paperclip', '上传压缩包'],
                  ['export', 'folder', '从项目提炼'],
                ] as const).map(([id, icon, text]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={importMode === id}
                    className={importMode === id ? 'active' : ''}
                    onClick={() => { setImportMode(id); setImportError('') }}
                  >
                    <Icon name={icon} size={14} />
                    <span>{text}</span>
                  </button>
                ))}
              </div>

              {importMode === 'git' ? (
                <div className="sc-modal-sections">
                  <div className="sc-modal-grid is-2">
                    <div className="sc-field">
                      <label>托管平台</label>
                      <div className="sc-inline-seg" role="group" aria-label="托管平台">
                        {(['github', 'gitea'] as const).map((p) => (
                          <button
                            key={p}
                            type="button"
                            className={gitProvider === p ? 'active' : ''}
                            onClick={() => {
                              setGitProvider(p)
                              setGitBaseUrl(p === 'github' ? 'https://github.com' : '')
                            }}
                          >
                            {p === 'github' ? 'GitHub' : 'Gitea'}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="sc-field">
                      <label>站点地址</label>
                      <input
                        value={gitBaseUrl}
                        placeholder={gitProvider === 'github' ? 'https://github.com' : 'https://gitea.example.com'}
                        onChange={(e) => setGitBaseUrl(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="sc-modal-grid is-repo">
                    <div className="sc-field">
                      <label>
                        模板仓库 <span className="sc-req" aria-hidden="true">*</span>
                        <span className="sc-label-sub">owner/name</span>
                      </label>
                      <input
                        value={gitRepo}
                        required
                        placeholder="acme/tauri-starter"
                        onChange={(e) => setGitRepo(e.target.value)}
                      />
                    </div>
                    <div className="sc-field">
                      <label>
                        分支 / Tag
                        <span className="sc-label-sub">可选</span>
                      </label>
                      <input
                        value={gitRef}
                        placeholder="main / v1.0.0"
                        onChange={(e) => setGitRef(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="sc-modal-divider"><span>可选设置</span></div>

                  <div className="sc-modal-grid is-3">
                    <div className="sc-field">
                      <label>子目录</label>
                      <input
                        value={gitSubpath}
                        placeholder="templates/desktop"
                        onChange={(e) => setGitSubpath(e.target.value)}
                      />
                    </div>
                    <div className="sc-field">
                      <label>模板 ID</label>
                      <input
                        value={gitId}
                        placeholder="留空自动生成"
                        onChange={(e) => setGitId(e.target.value)}
                      />
                    </div>
                    <div className="sc-field">
                      <label>显示名称</label>
                      <input
                        value={gitName}
                        placeholder="留空取仓库名"
                        onChange={(e) => setGitName(e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              ) : importMode === 'zip' ? (
                <div className="sc-modal-sections">
                  <div
                    className={`sc-dropzone${zipDragging ? ' is-drag' : ''}${zipFile ? ' has-file' : ''}`}
                    role="button"
                    tabIndex={0}
                    aria-label="选择或拖拽模板压缩包"
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        fileInputRef.current?.click()
                      }
                    }}
                    onDragOver={(event) => {
                      event.preventDefault()
                      setZipDragging(true)
                    }}
                    onDragLeave={() => setZipDragging(false)}
                    onDrop={(event) => {
                      event.preventDefault()
                      setZipDragging(false)
                      const dropped = event.dataTransfer.files?.[0]
                      if (dropped) setZipFile(dropped)
                    }}
                  >
                    <input
                      ref={fileInputRef}
                      className="sc-file-hidden"
                      type="file"
                      accept=".zip,.tar.gz,.tgz"
                      onChange={(e) => setZipFile(e.target.files?.[0] ?? null)}
                    />
                    {zipFile ? (
                      <div className="sc-dropzone-picked">
                        <span className="sc-dropzone-icon is-ok"><Icon name="check" size={18} /></span>
                        <div className="sc-dropzone-info">
                          <strong>{zipFile.name}</strong>
                          <span className="muted">{formatSize(zipFile.size)} · 点击可重新选择</span>
                        </div>
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation()
                            setZipFile(null)
                            if (fileInputRef.current) fileInputRef.current.value = ''
                          }}
                        >
                          移除
                        </button>
                      </div>
                    ) : (
                      <>
                        <span className="sc-dropzone-icon"><Icon name="paperclip" size={18} /></span>
                        <strong>点击选择或拖拽模板包到此区域</strong>
                        <span className="muted">支持 .zip / .tar.gz / .tgz · 根目录放置 cover.png 可作为封面</span>
                      </>
                    )}
                  </div>

                  <div className="sc-modal-divider"><span>可选设置</span></div>

                  <div className="sc-modal-grid is-2">
                    <div className="sc-field">
                      <label>
                        自定义 ID
                        <span className="sc-label-sub">可选</span>
                      </label>
                      <input
                        value={zipId}
                        placeholder="留空按包内配置生成"
                        onChange={(e) => setZipId(e.target.value)}
                      />
                    </div>
                    <div className="sc-field">
                      <label>重名策略</label>
                      <Dropdown
                        value={zipConflict}
                        onChange={(val) => setZipConflict(val as 'error' | 'overwrite' | 'rename')}
                        options={[
                          { value: 'rename', label: '自动重命名' },
                          { value: 'overwrite', label: '覆盖已有模板' },
                          { value: 'error', label: '提示冲突并取消' },
                        ]}
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="sc-modal-sections">
                  <div className="sc-modal-grid is-2">
                    <div className="sc-field">
                      <label>提炼来源</label>
                      <div className="sc-inline-seg" role="group" aria-label="提炼来源">
                        {([
                          ['project', '现有项目'],
                          ['directory', '本地目录'],
                        ] as const).map(([src, text]) => (
                          <button
                            key={src}
                            type="button"
                            className={exportSourceType === src ? 'active' : ''}
                            onClick={() => setExportSourceType(src)}
                          >
                            {text}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="sc-field">
                      <label>
                        {exportSourceType === 'project' ? '选择项目' : '目录路径'}
                        <span className="sc-req" aria-hidden="true">*</span>
                      </label>
                      {exportSourceType === 'project' ? (
                        <Dropdown
                          value={exportProjectId}
                          onChange={(val) => {
                            setExportProjectId(val)
                            const picked = projectOptions.find((item) => item.value === val)
                            if (val && !exportId.trim()) {
                              const slug = val.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56)
                              if (slug) setExportId(`${slug}-tpl`)
                            }
                            if (picked && !exportName.trim()) {
                              setExportName(`${picked.label} 模板`)
                            }
                          }}
                          placeholder="请选择 Studio 项目"
                          options={projectOptions}
                        />
                      ) : (
                        <input
                          value={exportDir}
                          placeholder="H:\projects\my-starter"
                          onChange={(e) => setExportDir(e.target.value)}
                        />
                      )}
                    </div>
                  </div>

                  <div className="sc-modal-divider"><span>模板信息</span></div>

                  <div className="sc-modal-grid is-2">
                    <div className="sc-field">
                      <label>
                        新模板 ID <span className="sc-req" aria-hidden="true">*</span>
                        <span className="sc-label-sub">英文 / 数字 / - / _</span>
                      </label>
                      <input
                        value={exportId}
                        required
                        placeholder="my-rust-shell"
                        onChange={(e) => setExportId(e.target.value)}
                      />
                    </div>
                    <div className="sc-field">
                      <label>
                        显示名称
                        <span className="sc-label-sub">可选</span>
                      </label>
                      <input
                        value={exportName}
                        placeholder="我的 Rust 桌面外壳"
                        onChange={(e) => setExportName(e.target.value)}
                      />
                    </div>
                    <div className="sc-field">
                      <label>
                        技术标签
                        <span className="sc-label-sub">逗号分隔</span>
                      </label>
                      <input
                        value={exportTags}
                        placeholder="rust, tauri, custom"
                        onChange={(e) => setExportTags(e.target.value)}
                      />
                    </div>
                    <div className="sc-field">
                      <label>
                        变量脱敏词
                        <span className="sc-label-sub">转为 {'{{projectName}}'}</span>
                      </label>
                      <input
                        value={exportToken}
                        placeholder="原项目名，如 demo-app"
                        onChange={(e) => setExportToken(e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              )}

              {importError ? <p role="alert" className="sc-modal-error">{importError}</p> : null}
            </div>

            <div className="sc-modal-foot">
              <span className="sc-modal-tip muted">
                自动排除 .git、node_modules、dist、.env 与密钥；内置 <code>cover.png</code> 可作封面
              </span>
              <div className="sc-modal-foot-actions">
                <button type="button" disabled={importBusy} onClick={() => setImportOpen(false)}>取消</button>
                <button type="submit" className="primary" disabled={importBusy}>
                  {importBusy
                    ? '处理中…'
                    : importMode === 'git'
                      ? '导入仓库'
                      : importMode === 'zip'
                        ? '上传导入'
                        : '开始提炼'}
                </button>
              </div>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  )
}
