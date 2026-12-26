import { DEFAULT_RELEASE_WORKFLOW } from '@shared/release-workflow'
import type { McpSummary, SkillSummary, WorkflowTemplate } from '@shared/types'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { client } from '../api/client'
import { EmptyState } from '../components/EmptyState'
import { Icon } from '../components/Icons'
import {
  ReleaseWorkflowEditor,
  normalizeReleaseWorkflowDraft,
} from '../components/release/ReleaseWorkflowEditor'

interface TemplatesPageProps {
  onToast: (msg: string, err?: boolean) => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
}

const EMPTY_TEMPLATE: WorkflowTemplate = {
  id: '',
  name: '',
  description: '',
  workflow: {
    baseBranch: 'dev',
    branchPrefix: 'feature',
    linkNodeModules: false,
  },
  executorDefaults: {
    reviewGate: false,
  },
  promptOverrides: {
    delivery: '',
  },
  skills: [],
  mcps: [],
  releaseWorkflow: { ...DEFAULT_RELEASE_WORKFLOW, checkCommands: [] },
}

export function TemplatesPage({ onToast, onConfirm }: TemplatesPageProps) {
  const [templates, setTemplates] = useState<WorkflowTemplate[]>([])
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [mcps, setMcps] = useState<McpSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [batchDeleting, setBatchDeleting] = useState(false)

  // Modal form state
  const [editing, setEditing] = useState<WorkflowTemplate | null>(null)
  const [isNew, setIsNew] = useState(false)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [tplRes, skillRes, mcpRes] = await Promise.all([
        client.templates(),
        client.skills(),
        client.mcps(),
      ])
      setTemplates(tplRes.templates)
      setSkills(skillRes.skills)
      setMcps(mcpRes.mcps)
      setSelectedIds((prev) => {
        const customIds = new Set(tplRes.templates.filter((t) => !t.builtin).map((t) => t.id))
        return new Set([...prev].filter((id) => customIds.has(id)))
      })
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setLoading(false)
    }
  }, [onToast])

  useEffect(() => {
    void load()
  }, [load])

  const filteredTemplates = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return templates
    return templates.filter(
      (t) =>
        t.id.toLowerCase().includes(q) ||
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q),
    )
  }, [templates, query])

  const selectableCustom = useMemo(() => filteredTemplates.filter((t) => !t.builtin), [filteredTemplates])
  const allCustomSelected =
    selectableCustom.length > 0 && selectableCustom.every((t) => selectedIds.has(t.id))

  const startCreate = () => {
    setIsNew(true)
    setEditing({
      ...EMPTY_TEMPLATE,
      workflow: { ...EMPTY_TEMPLATE.workflow },
      executorDefaults: { ...EMPTY_TEMPLATE.executorDefaults },
      promptOverrides: { ...EMPTY_TEMPLATE.promptOverrides },
    })
  }

  const startEdit = (tpl: WorkflowTemplate) => {
    setIsNew(false)
    setEditing(JSON.parse(JSON.stringify(tpl)))
  }

  const startDuplicate = (tpl: WorkflowTemplate) => {
    setIsNew(true)
    setEditing({
      ...JSON.parse(JSON.stringify(tpl)),
      id: `${tpl.id}-custom`,
      name: `${tpl.name}（副本）`,
      builtin: false,
    })
  }

  const handleSave = async () => {
    if (!editing) return
    if (!editing.id.trim() || !editing.name.trim()) {
      onToast('模板 ID 和名称不能为空', true)
      return
    }
    setSaving(true)
    try {
      const releaseWorkflow = normalizeReleaseWorkflowDraft(
        editing.releaseWorkflow ?? {
          ...DEFAULT_RELEASE_WORKFLOW,
          developmentBranch: editing.workflow.baseBranch || 'dev',
        },
      )
      await client.saveTemplate({ ...editing, releaseWorkflow })
      onToast(`已保存工作流模板「${editing.name}」`)
      setEditing(null)
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (tpl: WorkflowTemplate) => {
    const ok = await onConfirm({
      title: `删除模板「${tpl.name}」`,
      message: '已使用该模板创建的项目不会受影响，确认删除该模板吗？',
      confirmLabel: '确认删除',
      danger: true,
    })
    if (!ok) return
    try {
      await client.deleteTemplate(tpl.id)
      onToast(`已删除模板 ${tpl.id}`)
      if (editing?.id === tpl.id) setEditing(null)
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    }
  }

  const handleBatchDelete = async () => {
    const ids = [...selectedIds]
    if (!ids.length) return
    const ok = await onConfirm({
      title: `批量删除 ${ids.length} 个自定义模板`,
      message: `确认删除以下模板吗：${ids.join('、')}？（已创建的项目不受影响）`,
      confirmLabel: '确认批量删除',
      danger: true,
    })
    if (!ok) return
    setBatchDeleting(true)
    try {
      const res = await client.batchDeleteTemplates(ids)
      setSelectedIds(new Set())
      onToast(`已删除 ${res.deleted.length} 个模板`)
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setBatchDeleting(false)
    }
  }

  return (
    <>
      <div className="card mgr-card studio-res-card-shell">
        <div className="studio-res-head">
          <div className="studio-res-head-main">
            <div className="studio-res-title-row">
              <h2>工作流模板</h2>
              <span className="studio-res-count">{templates.length}</span>
            </div>
            <p className="studio-res-sub">
              打包分支策略、<code>reviewGate</code>、交付提示词与推荐技能 / MCP，创建或配置项目时可一键装配。
            </p>
          </div>
          <button type="button" className="primary" onClick={startCreate}>
            <Icon name="plus" size={15} />
            新增模板
          </button>
        </div>

        <div className="studio-res-toolbar">
          <label className="studio-project-search mgr-search">
            <Icon name="search" size={16} />
            <input
              type="search"
              aria-label="搜索工作流模板"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索模板 ID、名称或描述…"
            />
          </label>
          {selectableCustom.length > 0 ? (
            <label className="studio-res-selectall">
              <input
                type="checkbox"
                checked={allCustomSelected}
                onChange={(e) => {
                  if (e.target.checked) {
                    setSelectedIds(new Set([...selectedIds, ...selectableCustom.map((t) => t.id)]))
                  } else {
                    const customSet = new Set(selectableCustom.map((t) => t.id))
                    setSelectedIds(new Set([...selectedIds].filter((id) => !customSet.has(id))))
                  }
                }}
              />
              <span>全选自定义</span>
            </label>
          ) : null}
          {selectedIds.size > 0 ? (
            <button
              type="button"
              className="sm studio-res-batch-del"
              disabled={batchDeleting}
              onClick={() => void handleBatchDelete()}
            >
              <Icon name="trash" size={14} />
              {batchDeleting ? '删除中…' : `批量删除 (${selectedIds.size})`}
            </button>
          ) : null}
        </div>

        <div className="scroll-pane">
          {loading ? (
            <div className="skeleton" role="status">正在加载模板…</div>
          ) : filteredTemplates.length === 0 ? (
            <EmptyState
              icon="templates"
              title={templates.length ? '没有匹配的工作流模板' : '还没有工作流模板'}
              description={templates.length ? '尝试调整搜索条件，或清空筛选查看全部模板。' : '把分支策略、Review Gate 和交付约定整理成模板，创建项目时即可复用。'}
              action={templates.length ? (
                <button type="button" onClick={() => setQuery('')}>清空搜索</button>
              ) : (
                <button type="button" className="primary" onClick={startCreate}>
                  <Icon name="plus" size={15} />新增模板
                </button>
              )}
            />
          ) : (
            <div className="studio-res-grid">
              {filteredTemplates.map((tpl) => {
                const checked = !tpl.builtin && selectedIds.has(tpl.id)
                const skillCount = tpl.skills.length
                const mcpCount = tpl.mcps?.length ?? 0
                return (
                  <div key={tpl.id} className={`entity-card studio-res-card${checked ? ' selected' : ''}`}>
                    <div className="studio-res-card-head">
                      <span className={`studio-res-badge${tpl.builtin ? ' is-ok' : ''}`}>
                        <Icon name="templates" size={16} />
                      </span>
                      <div className="studio-res-card-title">
                        <h3 title={tpl.name}>{tpl.name}</h3>
                        <span className="studio-res-id" title={tpl.id}>{tpl.id}</span>
                      </div>
                      <div className="studio-res-card-corner">
                        <span className={`studio-res-pill${tpl.builtin ? ' ok' : ''}`}>
                          {tpl.builtin ? '预置' : '自定义'}
                        </span>
                        {!tpl.builtin ? (
                          <input
                            type="checkbox"
                            className="studio-res-check"
                            checked={checked}
                            aria-label={`选择模板 ${tpl.name}`}
                            onChange={(e) => {
                              setSelectedIds((prev) => {
                                const next = new Set(prev)
                                if (e.target.checked) next.add(tpl.id)
                                else next.delete(tpl.id)
                                return next
                              })
                            }}
                          />
                        ) : null}
                      </div>
                    </div>

                    <p className="studio-res-desc" title={tpl.description}>
                      {tpl.description || '暂无描述'}
                    </p>

                    <div className="studio-res-meta">
                      <span className="studio-res-pill mono">
                        <Icon name="branch" size={11} />
                        {tpl.workflow.baseBranch || '默认'} → {tpl.workflow.branchPrefix}/*
                      </span>
                      {tpl.executorDefaults.reviewGate ? (
                        <span className="studio-res-pill warn">审查闸门</span>
                      ) : null}
                      {tpl.releaseWorkflow?.enabled ? (
                        <span className="studio-res-pill">发布流程</span>
                      ) : null}
                      {tpl.promptOverrides.delivery ? (
                        <span className="studio-res-pill">交付提示词</span>
                      ) : null}
                      {tpl.workflow.linkNodeModules ? (
                        <span className="studio-res-pill">软链依赖</span>
                      ) : null}
                      {skillCount > 0 ? (
                        <span className="studio-res-pill">{skillCount} 技能</span>
                      ) : null}
                      {mcpCount > 0 ? (
                        <span className="studio-res-pill">{mcpCount} MCP</span>
                      ) : null}
                    </div>

                    <div className="entity-card-foot">
                      <button type="button" className="sm" onClick={() => startEdit(tpl)}>
                        <Icon name={tpl.builtin ? 'eye' : 'edit'} size={13} />
                        {tpl.builtin ? '查看默认' : '编辑'}
                      </button>
                      <button type="button" className="sm" onClick={() => startDuplicate(tpl)}>
                        <Icon name="copy" size={13} />
                        复制
                      </button>
                      <span className="spacer" />
                      {!tpl.builtin ? (
                        <button
                          type="button"
                          className="studio-icon-action studio-danger-icon"
                          title={`删除模板 ${tpl.name}`}
                          aria-label={`删除模板 ${tpl.name}`}
                          onClick={() => void handleDelete(tpl)}
                        >
                          <Icon name="trash" size={14} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {editing ? (
        <div className="modal open">
          <div className="modal-card wide">
            <div className="modal-head">
              <h3>
                {isNew
                  ? '新增工作流模板'
                  : editing.builtin
                    ? `预置模板详情：${editing.name}`
                    : `编辑模板：${editing.name}`}
              </h3>
              <span className="spacer" />
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => setEditing(null)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="modal-body-scroll">
              {editing.builtin ? (
                <div className="banner info" style={{ marginBottom: 14 }}>
                  内置预置模板为只读默认配置，不可直接修改；点击右下角「复制为自定义模板」可基于它创建新模板。
                </div>
              ) : null}

              <fieldset
                disabled={Boolean(editing.builtin)}
                style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
              >
                <div className="form-2col">
                  <div className="field">
                    <label htmlFor="tpl-id">模板 ID（英文/数字/-/_）</label>
                    <input
                      id="tpl-id"
                      value={editing.id}
                      disabled={!isNew || Boolean(editing.builtin)}
                      onChange={(e) => setEditing({ ...editing, id: e.target.value })}
                      placeholder="gitflow-release"
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="tpl-name">模板名称</label>
                    <input
                      id="tpl-name"
                      value={editing.name}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                      placeholder="Gitflow 发版标准流"
                    />
                  </div>
                  <div className="field span-2">
                    <label htmlFor="tpl-desc">说明描述</label>
                    <input
                      id="tpl-desc"
                      value={editing.description}
                      onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                      placeholder="简要说明适用团队或分支规范"
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="tpl-base-branch">基准分支 baseBranch（留空用仓库默认分支）</label>
                    <input
                      id="tpl-base-branch"
                      value={editing.workflow.baseBranch}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          workflow: { ...editing.workflow, baseBranch: e.target.value },
                        })
                      }
                      placeholder="dev"
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="tpl-branch-prefix">工单工作分支前缀 branchPrefix</label>
                    <input
                      id="tpl-branch-prefix"
                      value={editing.workflow.branchPrefix}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          workflow: { ...editing.workflow, branchPrefix: e.target.value },
                        })
                      }
                      placeholder="feature"
                    />
                  </div>
                  <div className="field span-2">
                    <label htmlFor="tpl-delivery">
                      交付提示词覆盖 <code>delivery</code>（支持变量 <code>{'{{baseBranch}}'}</code>、
                      <code>{'{{branchPrefix}}'}</code>）
                    </label>
                    <textarea
                      id="tpl-delivery"
                      rows={4}
                      style={{ width: '100%' }}
                      value={editing.promptOverrides.delivery ?? ''}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          promptOverrides: { ...editing.promptOverrides, delivery: e.target.value },
                        })
                      }
                      placeholder="所有日常功能与修复分支必须基于 origin/{{baseBranch}} 创建..."
                    />
                  </div>
                </div>

                <div className="row" style={{ gap: 20, marginTop: 14, flexWrap: 'wrap' }}>
                  <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={editing.executorDefaults.reviewGate}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          executorDefaults: { ...editing.executorDefaults, reviewGate: e.target.checked },
                        })
                      }
                      style={{ width: 'auto' }}
                    />
                    默认开启总管前置验收（<code>reviewGate: true</code>）
                  </label>
                  <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={editing.workflow.linkNodeModules}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          workflow: { ...editing.workflow, linkNodeModules: e.target.checked },
                        })
                      }
                      style={{ width: 'auto' }}
                    />
                    worktree 自动软链主仓 <code>node_modules</code>
                  </label>
                </div>

                <div style={{ marginTop: 14 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 500, marginBottom: 8 }}>默认推荐绑定技能</div>
                  {skills.length === 0 ? (
                    <div className="muted" style={{ fontSize: 12.5 }}>
                      统一技能库暂无技能，请先在「技能库」页新建或导入。
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px' }}>
                      {skills.map((s) => {
                        const checked = editing.skills.includes(s.id)
                        return (
                          <label
                            key={s.id}
                            style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5 }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              style={{ width: 'auto' }}
                              onChange={(e) => {
                                const next = e.target.checked
                                  ? [...new Set([...editing.skills, s.id])]
                                  : editing.skills.filter((id) => id !== s.id)
                                setEditing({ ...editing, skills: next })
                              }}
                            />
                            <span>{s.name}</span>
                            <span className="muted mono">({s.id})</span>
                          </label>
                        )
                      })}
                    </div>
                  )}
                </div>
              </fieldset>
              <div
                style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
              >
                <h3 style={{ margin: '0 0 10px', fontSize: 14 }}>发布流程</h3>
                <p className="hint" style={{ marginBottom: 12 }}>
                  新项目自动继承；已有项目可在项目配置中选择继承或覆盖。
                </p>
                <ReleaseWorkflowEditor
                  value={
                    editing.releaseWorkflow ?? {
                      ...DEFAULT_RELEASE_WORKFLOW,
                      developmentBranch: editing.workflow.baseBranch || 'dev',
                    }
                  }
                  onChange={(releaseWorkflow) => setEditing({ ...editing, releaseWorkflow })}
                  disabled={Boolean(editing.builtin) || saving}
                />
              </div>
              <fieldset
                style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 12, marginTop: 12 }}
              >
                <legend style={{ padding: '0 6px', fontSize: 13, fontWeight: 600 }}>
                  默认推荐绑定 MCP 服务
                </legend>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {mcps.length === 0 ? (
                    <span className="muted" style={{ fontSize: 13 }}>
                      暂无全局 MCP 服务，可在左侧「MCP 服务」中添加
                    </span>
                  ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {mcps.map((mcp) => {
                        const selected = (editing.mcps ?? []).includes(mcp.id)
                        return (
                          <label
                            key={mcp.id}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '4px 10px',
                              borderRadius: 6,
                              border: '1px solid var(--border)',
                              cursor: 'pointer',
                              fontSize: 13,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={selected}
                              onChange={(e) => {
                                const prev = editing.mcps ?? []
                                const next = e.target.checked
                                  ? [...prev, mcp.id]
                                  : prev.filter((id) => id !== mcp.id)
                                setEditing({ ...editing, mcps: next })
                              }}
                            />
                            <span className="mono">{mcp.id}</span>
                            <span className="muted">({mcp.serverName})</span>
                          </label>
                        )
                      })}
                    </div>
                  )}
                </div>
              </fieldset>
            </div>

            <div className="modal-foot">
              <span className="spacer" />
              <button type="button" onClick={() => setEditing(null)}>
                取消
              </button>
              {editing.builtin ? (
                <button type="button" className="primary" onClick={() => startDuplicate(editing)}>
                  复制为自定义模板
                </button>
              ) : (
                <button type="button" className="primary" disabled={saving} onClick={() => void handleSave()}>
                  {saving ? '保存中…' : '保存模板'}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
