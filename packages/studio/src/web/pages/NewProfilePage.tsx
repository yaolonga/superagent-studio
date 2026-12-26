import { ASSISTANT_NEW_PROJECT_DRAFT_KEY } from '@shared/assistant'
import { STUDIO_SCAFFOLD_PRESET_KEY } from './scaffolds/ScaffoldsPage'
import type { SourceId } from '@shared/sources'
import type {
  CatalogResponse,
  CreateJobState,
  ExecutorKind,
  FeishuChat,
  IdentityResponse,
  McpSummary,
  OverviewResponse,
  SkillSummary,
  WorkflowTemplate,
} from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { client } from '../api/client'
import { Dropdown } from '../components/Dropdown'
import { Icon } from '../components/Icons'
import { ProfileMcpsPicker } from '../components/mcps/ProfileMcpsPicker'
import {
  ProfileSharedEnvEditor,
  type ProfileSharedVarRow,
  fromSharedVarRows,
} from '../components/resource-env/ProfileSharedEnvEditor'
import { ProfileSkillsPicker } from '../components/skills/ProfileSkillsPicker'
import {
  type ImSourceId,
  PROFILE_SOURCE_BY_ID,
  PROFILE_SOURCE_STRATEGIES,
  type ProfileSourceState,
} from '../sources/strategies'
import {
  firstErrorMessage,
  type NewProjectErrors,
  type NewProjectField,
  validateNewProjectStep,
} from './new-profile/validation'

interface NewProfilePageProps {
  overview: OverviewResponse | null
  catalog: CatalogResponse | null
  identities: IdentityResponse | null
  onToast: (msg: string, err?: boolean) => void
  onReload: () => Promise<void>
}

const NEW_PROJECT_STEPS = [
  ['基本信息', '名称、仓库与工作流'],
  ['插件', '选择预装插件'],
  ['模型', '继承或覆盖默认'],
  ['消息来源', '飞书或钉钉（可选）'],
  ['技能与环境', '技能与 MCP（可选）'],
] as const

export function NewProfilePage({ overview, catalog, identities, onToast, onReload }: NewProfilePageProps) {
  const downloaded = catalog?.downloaded ?? []
  const providers = catalog?.providers?.providers ?? []
  const shared = catalog?.providers?.default ?? overview?.models

  const suggestPort = () => {
    const ports = (overview?.profiles ?? []).map((p) => Number(p.port)).filter(Number.isInteger)
    return ports.length ? Math.max(...ports) + 1 : 3082
  }

  const [name, setName] = useState('')
  const [alias, setAlias] = useState('')
  const [port, setPort] = useState(String(suggestPort()))
  const [repo, setRepo] = useState('')
  const [repositoryProvider, setRepositoryProvider] = useState<'github' | 'gitea'>('github')
  const [repositoryBaseUrl, setRepositoryBaseUrl] = useState('https://github.com')
  const [repositoryIdentityRef, setRepositoryIdentityRef] = useState('')
  const [repoCheck, setRepoCheck] = useState('')
  const [checkingRepo, setCheckingRepo] = useState(false)
  const [branch, setBranch] = useState('')
  const [allow, setAllow] = useState('')
  const [clone, setClone] = useState('')
  const [pluginFilter, setPluginFilter] = useState('')
  const [picked, setPicked] = useState<Set<string>>(() => new Set(downloaded.map((i) => i.spec)))
  const [modelMode, setModelMode] = useState<'inherit' | 'custom'>('inherit')
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [sourceId, setSourceId] = useState<'' | ImSourceId>('')
  const [sourceState, setSourceState] = useState<ProfileSourceState>(() =>
    PROFILE_SOURCE_STRATEGIES[0].defaultState(true),
  )
  const [sourceChats, setSourceChats] = useState<FeishuChat[] | null>(null)
  const [sourceChatErr, setSourceChatErr] = useState<string | null>(null)
  const [templates, setTemplates] = useState<WorkflowTemplate[]>([])
  const [skillsCatalog, setSkillsCatalog] = useState<SkillSummary[]>([])
  const [mcpsCatalog, setMcpsCatalog] = useState<McpSummary[]>([])
  const [templateId, setTemplateId] = useState<string>('')
  const selectedTemplate = templates.find((template) => template.id === templateId)
  const templateBranch = selectedTemplate?.workflow.baseBranch.trim()
  const reviewGate = selectedTemplate?.executorDefaults.reviewGate
  const [executorType, setExecutorType] = useState<ExecutorKind>('dsh')
  const [selectedSkills, setSelectedSkills] = useState<string[]>([])
  const [skillEnv, setSkillEnv] = useState<Record<string, Record<string, string>>>({})
  const [skillEnvRefs, setSkillEnvRefs] = useState<Record<string, Record<string, string>>>({})
  const [skipConflictIds, setSkipConflictIds] = useState<string[]>([])
  const [selectedMcps, setSelectedMcps] = useState<string[]>([])
  const [mcpEnv, setMcpEnv] = useState<Record<string, Record<string, string>>>({})
  const [mcpEnvRefs, setMcpEnvRefs] = useState<Record<string, Record<string, string>>>({})
  const [sharedEnvRows, setSharedEnvRows] = useState<ProfileSharedVarRow[]>([])
  const [appliedScaffoldName, setAppliedScaffoldName] = useState<string | null>(null)

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(STUDIO_SCAFFOLD_PRESET_KEY)
      if (!raw) return
      sessionStorage.removeItem(STUDIO_SCAFFOLD_PRESET_KEY)
      const preset = JSON.parse(raw) as {
        id?: string
        name?: string
        workflowTemplateId?: string
        skills?: string[]
        mcps?: string[]
        repo?: string
        branch?: string
      }
      if (preset.workflowTemplateId) setTemplateId(preset.workflowTemplateId)
      if (Array.isArray(preset.skills) && preset.skills.length) setSelectedSkills(preset.skills)
      if (Array.isArray(preset.mcps) && preset.mcps.length) setSelectedMcps(preset.mcps)
      if (preset.repo) setRepo(preset.repo)
      if (preset.branch) setBranch(preset.branch)
      setAppliedScaffoldName(preset.name || preset.id || null)
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(ASSISTANT_NEW_PROJECT_DRAFT_KEY)
      if (!raw) return
      sessionStorage.removeItem(ASSISTANT_NEW_PROJECT_DRAFT_KEY)
      const draft = JSON.parse(raw) as { name?: string; alias?: string; repo?: string; branch?: string; allow?: string }
      if (draft.name) setName(draft.name)
      if (draft.alias) setAlias(draft.alias)
      if (draft.repo) setRepo(draft.repo)
      if (draft.branch) setBranch(draft.branch)
      if (draft.allow) setAllow(draft.allow)
    } catch {
      /* ignore invalid assistant draft */
    }
  }, [])
  const [activeStep, setActiveStep] = useState(0)
  const [maxUnlockedStep, setMaxUnlockedStep] = useState(0)
  const [errors, setErrors] = useState<NewProjectErrors>({})
  const [job, setJob] = useState<CreateJobState | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const timer = useRef<number | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)

  const clearError = (field: NewProjectField) => {
    setErrors((prev) => {
      if (!prev[field]) return prev
      const next = { ...prev }
      delete next[field]
      return next
    })
  }

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [activeStep])

  useEffect(() => {
    Promise.all([client.templates(), client.skills(), client.mcps().catch(() => ({ mcps: [] }))])
      .then(([tplRes, skillRes, mcpRes]) => {
        setTemplates(tplRes.templates)
        setSkillsCatalog(skillRes.skills)
        setMcpsCatalog(mcpRes.mcps)
      })
      .catch(() => {})
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])

  const checkRepo = async () => {
    if (!repo.trim()) {
      setRepoCheck('先填 owner/name')
      return
    }
    setCheckingRepo(true)
    setRepoCheck('检查中…')
    try {
      const res = await client.checkRepository({
        provider: repositoryProvider,
        baseUrl: repositoryBaseUrl,
        repo: repo.trim(),
        identityRef: repositoryIdentityRef || undefined,
      })
      setRepoCheck(`${res.ok ? '✓' : '✗'} ${res.detail}`)
    } catch (error: any) {
      setRepoCheck(`✗ ${error.message}`)
    } finally {
      setCheckingRepo(false)
    }
  }

  const loadSourceChats = async (id: ImSourceId, identityRef?: string) => {
    const strategy = PROFILE_SOURCE_BY_ID[id]
    if (!strategy?.fetchChats) {
      setSourceChats([])
      setSourceChatErr(null)
      return
    }
    setSourceChats(null)
    setSourceChatErr(null)
    try {
      const res = await strategy.fetchChats(identityRef || 'default')
      if (res.ok) setSourceChats(res.chats)
      else {
        setSourceChats([])
        setSourceChatErr(res.error || '无法读取群列表')
      }
    } catch (error: any) {
      setSourceChats([])
      setSourceChatErr(error.message)
    }
  }

  const submit = async () => {
    const basicErrors = validateStep(0)
    if (Object.keys(basicErrors).length) {
      setErrors(basicErrors)
      setActiveStep(0)
      onToast(firstErrorMessage(basicErrors) ?? '请先完善基本信息', true)
      return
    }
    const modelErrors = validateStep(2)
    if (Object.keys(modelErrors).length) {
      setErrors(modelErrors)
      setActiveStep(2)
      onToast(firstErrorMessage(modelErrors) ?? '请先完善模型设置', true)
      return
    }
    const activeSourceStrategy = sourceId ? PROFILE_SOURCE_BY_ID[sourceId] : null
    let sourcePayload: Record<string, any> | undefined
    if (activeSourceStrategy) {
      const enabledState = { ...sourceState, enabled: true }
      const err = activeSourceStrategy.validate(enabledState)
      if (err) {
        setActiveStep(3)
        onToast(`消息来源配置未完成：${err}`, true)
        return
      }
      const { extraPayload, config } = activeSourceStrategy.buildSaveArgs(
        enabledState,
        overview?.runtime,
      )
      sourcePayload = {
        id: sourceId,
        enabledRow: true,
        ...(extraPayload ?? {}),
        value: { enabled: true, config },
      }
    }
    setSubmitting(true)
    try {
      const started = await client.startCreateProfile({
        name: name.trim(),
        alias: alias.trim(),
        port: Number(port),
        repo: repo.trim(),
        repository: {
          provider: repositoryProvider,
          baseUrl: repositoryBaseUrl.trim(),
          identityRef: repositoryIdentityRef || null,
        },
        branch: branch.trim() || templateBranch || '',
        allow: allow.trim(),
        clone: clone.trim(),
        plugins: [...picked],
        provider: modelMode === 'custom' ? provider : '',
        model: modelMode === 'custom' ? model.trim() : '',
        ...(templateId ? { templateId } : {}),
        ...(reviewGate !== undefined ? { reviewGate } : {}),
        executorType,
        sharedEnv: fromSharedVarRows(sharedEnvRows),
        skills: selectedSkills,
        skillEnv,
        skillEnvRefs,
        mcps: selectedMcps,
        mcpEnv,
        mcpEnvRefs,
        skipConflictIds,
        ...(sourcePayload ? { source: sourcePayload } : {}),
      })
      const jobName = name.trim() || 'project'
      setJob({ id: started.id, name: jobName, status: 'running', steps: [], log: '' })

      const poll = async () => {
        try {
          const state = await client.readCreateJob(started.id)
          setJob({ ...state, name: jobName })
          if (state.status === 'done') {
            onToast(`${jobName} 创建完成`)
            await onReload()
            return
          }
          if (state.status === 'failed' || state.status === 'unknown') {
            onToast(`${jobName} 创建失败`, true)
            await onReload()
            return
          }
          timer.current = window.setTimeout(poll, 1200)
        } catch {
          timer.current = window.setTimeout(poll, 3000)
        }
      }
      timer.current = window.setTimeout(poll, 800)
    } catch (error: any) {
      onToast(error.message, true)
      setJob(null)
    } finally {
      setSubmitting(false)
    }
  }

  if (job) {
    const started = job.startedAt ? new Date(job.startedAt).getTime() : Date.now()
    const ended = job.finishedAt ? new Date(job.finishedAt).getTime() : Date.now()
    const seconds = Math.max(0, Math.round((ended - started) / 1000))
    const icons: Record<string, string> = { done: '✓', active: '●', failed: '✕', pending: '·' }
    return (
      <section className="studio-config new-project-shell">
        <div className="new-project-top">
          <header className="new-project-header">
            <div className="new-project-title-row">
              <h2>创建项目</h2>
              <p>按阶段完成项目初始化</p>
            </div>
            <a className="new-project-back" href="#/g/projects">
              <span aria-hidden="true">←</span> 返回项目列表
            </a>
          </header>
        </div>
        <div className="new-project-body">
        <div className="card new-project-job">
        <div className="card-head">
          <h2>正在创建 {job.name}</h2>
          <span className="spacer" />
          <span className={`tag ${job.status === 'done' ? 'ok' : job.status === 'failed' ? 'fail' : 'warn'}`}>
            {job.status === 'done' ? '完成' : job.status === 'failed' ? '失败' : `进行中 · ${seconds}s`}
          </span>
        </div>
        <p className="muted" style={{ margin: '0 0 12px' }}>
          {job.status === 'done'
            ? '项目已创建，下一步配置来源。'
            : job.status === 'failed'
              ? '创建失败，请查看下方错误信息。'
              : '这一步通常需要 1–4 分钟：装插件、拉基线、首次启动、登记主会话。可以留在这个页面等。'}
        </p>
        {job.id ? <p className="muted" style={{ margin: '0 0 12px', fontSize: 12 }}>诊断编号：<code>{job.id}</code></p> : null}
        <ol className="steps">
          {job.steps?.length ? (
            job.steps.map((step) => (
              <li key={step.key} className={`step ${step.status}`}>
                <span className="step-icon">{icons[step.status] ?? '·'}</span>
                <span className="step-title">{step.title}</span>
              </li>
            ))
          ) : (
            <li className="step active">
              <span className="step-icon">●</span>
              <span className="step-title">即将开始…</span>
            </li>
          )}
        </ol>
        {job.warning && <p className="hint" role="status">{job.warning}</p>}
        {job.failure ? (
          <div
            role="status"
            style={{
              marginTop: 12,
              padding: 12,
              border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)',
              borderRadius: 10,
              background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 5%, transparent)',
              fontSize: 12.5,
            }}
          >
            <strong>失败诊断</strong>
            <div style={{ marginTop: 6 }}>阶段：{job.failure.stage} · 退出码：{job.failure.exitCode ?? '未知'}
              {job.failure.line !== null ? ` · 脚本行：${job.failure.line}` : ''}
            </div>
            {job.failure.command ? <pre style={{ marginTop: 8, maxHeight: 100 }}>{job.failure.command}</pre> : null}
          </div>
        ) : null}
        {job.error ? (
          <pre
            style={{
              marginTop: 12,
              maxHeight: 220,
              borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)',
            }}
          >
            {job.error}
          </pre>
        ) : null}
        <details style={{ marginTop: 12 }}>
          <summary className="muted" style={{ cursor: 'pointer', fontSize: 12.5 }}>
            查看完整日志
          </summary>
          <pre style={{ marginTop: 8, maxHeight: 280 }}>{job.log || '（暂无输出）'}</pre>
        </details>
        <div className="row" style={{ marginTop: 14 }}>
          {job.status === 'done' ? (
            <>
              <a className="btn primary" href={`#/p/${job.name}/source`}>
                下一步：配置来源
              </a>
              <a className="btn" href={`#/p/${job.name}/overview`}>
                打开概览
              </a>
            </>
          ) : null}
          {job.status === 'failed' ? (
            <button type="button" onClick={() => setJob(null)}>
              返回修改
            </button>
          ) : null}
        </div>
        </div>
        </div>
      </section>
    )
  }

  const githubIdentities = identities?.githubList ?? []
  const selectedGhIdentity = githubIdentities.find((g) => g.id === (repositoryIdentityRef || 'default'))
  const ghOk = selectedGhIdentity ? selectedGhIdentity.loggedIn : identities?.github.loggedIn === true
  const giteaIdentities = (identities?.repositories ?? []).filter(
    (item) => item.provider === 'gitea' && item.configured,
  )
  const normalizedBaseUrl = repositoryBaseUrl.trim().replace(/\/+$/, '').toLowerCase()
  const matchedGiteaIdentities = giteaIdentities.filter(
    (item) => item.baseUrl.trim().replace(/\/+$/, '').toLowerCase() === normalizedBaseUrl,
  )
  const repositoryReady = repositoryProvider === 'github' ? ghOk : matchedGiteaIdentities.length > 0
  const hasOtherGitea = repositoryProvider === 'gitea' && !repositoryReady && giteaIdentities.length > 0
  const modelOk = Boolean(shared?.provider && shared?.model)
  const selectedProvider = providers.find((p) => p.name === provider)
  const hasMatchingGiteaIdentity = Boolean(
    giteaIdentities.find((i) => i.id === repositoryIdentityRef) ?? matchedGiteaIdentities[0],
  )
  const validateStep = (step: number) =>
    validateNewProjectStep(step, {
      name,
      port,
      repo,
      repositoryProvider,
      repositoryBaseUrl,
      hasMatchingGiteaIdentity,
      allow,
      branch,
      modelMode,
      provider,
      model,
      existingProfiles: overview?.profiles,
    })

  const goToStep = (target: number) => {
    if (target === activeStep) return
    if (target < activeStep) {
      setErrors({})
      setActiveStep(target)
      return
    }
    // 向前切换时，依次校验跨越的必填步骤；消息来源与技能环境为可选步骤，不阻断。
    for (let step = activeStep; step < target; step++) {
      const stepErrors = validateStep(step)
      if (Object.keys(stepErrors).length) {
        setErrors(stepErrors)
        setActiveStep(step)
        onToast(firstErrorMessage(stepErrors) ?? '请先完成当前步骤的必填项', true)
        return
      }
    }
    setErrors({})
    setMaxUnlockedStep((prev) => Math.max(prev, target))
    setActiveStep(target)
  }

  return (
    <section className="studio-config new-project-shell">
      <div className="new-project-top">
        <header className="new-project-header">
          <div className="new-project-title-row">
            <h2>创建项目</h2>
            <p>先完成基本与仓库信息，再按需接入消息来源与执行能力。</p>
          </div>
          <a className="new-project-back" href="#/g/projects">
            <span aria-hidden="true">←</span> 返回项目列表
          </a>
        </header>

        {appliedScaffoldName ? (
          <div className="server-note" role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <span>
              已带入开发模板「<strong>{appliedScaffoldName}</strong>」推荐的工作流、技能、MCP 或仓库信息；如需先初始化空仓库，可前往{' '}
              <a href="#/g/scaffolds">开发模板</a>。
            </span>
            <button type="button" onClick={() => setAppliedScaffoldName(null)}>知道了</button>
          </div>
        ) : null}

        <nav className="new-project-stepper" aria-label="创建项目步骤">
          {NEW_PROJECT_STEPS.map(([label, hint], index) => {
            const isActive = index === activeStep
            const isDone = index < activeStep || (index < maxUnlockedStep && !isActive)
            const isLocked = index > Math.max(activeStep, maxUnlockedStep)
            return (
              <button
                key={label}
                type="button"
                className={isActive ? 'active' : isDone ? 'done' : isLocked ? 'locked' : undefined}
                aria-current={isActive ? 'step' : undefined}
                onClick={() => goToStep(index)}
              >
                <span className="new-project-step-number">
                  {isDone ? <Icon name="check" size={13} /> : index + 1}
                </span>
                <span className="new-project-step-copy">
                  <strong>{label}</strong>
                  <small>{hint}</small>
                </span>
              </button>
            )
          })}
        </nav>

        <div className="banner info new-project-checks">
          <span>前置检查：</span>
          <span
            className={`tag ${identities ? (repositoryReady ? 'ok' : hasOtherGitea ? 'warn' : 'fail') : ''}`}
          >
            {repositoryProvider === 'github' ? 'GitHub 机器人' : 'Gitea 身份'}{' '}
            {identities ? (repositoryReady ? '已配置' : hasOtherGitea ? '站点未匹配' : '未配置') : '检查中'}
          </span>
          {identities && !repositoryReady ? (
            <a className="btn sm" href="#/g/identity">
              去登录
            </a>
          ) : null}
          <span className={`tag ${modelOk ? 'ok' : 'fail'}`}>
            默认模型 {modelOk ? `${shared?.provider} / ${shared?.model}` : '未配置'}
          </span>
          {!modelOk ? (
            <a className="btn sm" href="#/g/models">
              去配置
            </a>
          ) : null}
        </div>
      </div>

      <div ref={bodyRef} className="new-project-body">
        <div className="card new-project-section" hidden={activeStep !== 0}>
          <div className="form-2col">
            <div className="field">
              <label>
                项目 ID（英文）<span className="new-project-req" aria-hidden="true">*</span>
              </label>
              <input
                value={name}
                aria-invalid={Boolean(errors.name)}
                onChange={(e) => {
                  setName(e.target.value)
                  clearError('name')
                }}
                placeholder="my-project"
              />
              {errors.name ? <div className="field-error" role="alert">{errors.name}</div> : null}
            </div>
            <div className="field">
              <label>显示别名（可选，支持中文）</label>
              <input value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="例如：核心服务" />
            </div>
            <div className="field">
              <label>
                端口<span className="new-project-req" aria-hidden="true">*</span>
              </label>
              <input
                value={port}
                aria-invalid={Boolean(errors.port)}
                onChange={(e) => {
                  setPort(e.target.value)
                  clearError('port')
                }}
                inputMode="numeric"
              />
              {errors.port ? <div className="field-error" role="alert">{errors.port}</div> : null}
            </div>
            <div className="field">
              <label htmlFor="new-project-template">工作流模板（可选）</label>
              <Dropdown
                id="new-project-template"
                value={templateId}
                searchable={templates.length > 8}
                options={[
                  { value: '', label: '不使用模板', sub: '默认标准配置' },
                  ...templates.map((t) => ({
                    value: t.id,
                    label: t.name,
                    sub: [t.workflow.baseBranch || '默认分支', t.workflow.branchPrefix,
                      t.executorDefaults.reviewGate && '含 Review Gate'].filter(Boolean).join(' · '),
                  })),
                ]}
                onChange={(nextId) => {
                  setTemplateId(nextId)
                  const tpl = templates.find((t) => t.id === nextId)
                  if (tpl) {
                    setSelectedSkills((prev) => [...new Set([...prev, ...tpl.skills])])
                    if (tpl.mcps?.length) {
                      setSelectedMcps((prev) => [...new Set([...prev, ...(tpl.mcps ?? [])])])
                    }
                  }
                }}
              />
              {!selectedTemplate && <div className="hint">选择模板后自动装配分支规则、Review Gate、提示词与推荐技能。</div>}
              {selectedTemplate && (
                <div className="hint">
                  {selectedTemplate.description}
                  {selectedTemplate.promptOverrides.delivery ? ` · 含交付提示词约束` : ''}
                  {selectedTemplate.releaseWorkflow?.enabled ? ' · 自动继承发布流程（可在创建后覆盖）' : ' · 发布流程未启用'}
                </div>
              )}
            </div>
            <div className="field">
              <label>代码库平台</label>
              <div className="seg">
                <button
                  type="button"
                  className={repositoryProvider === 'github' ? 'active' : ''}
                  onClick={() => {
                    setRepositoryProvider('github')
                    setRepositoryBaseUrl('https://github.com')
                    clearError('giteaIdentity')
                    clearError('repo')
                  }}
                >
                  GitHub
                </button>
                <button
                  type="button"
                  className={repositoryProvider === 'gitea' ? 'active' : ''}
                  onClick={() => {
                    setRepositoryProvider('gitea')
                    clearError('repo')
                    const first = giteaIdentities[0]
                    if (first) {
                      const current = giteaIdentities.find((i) => i.id === repositoryIdentityRef)
                      const target = current ?? first
                      setRepositoryIdentityRef(target.id)
                      setRepositoryBaseUrl(target.baseUrl)
                      clearError('giteaIdentity')
                    } else {
                      setRepositoryIdentityRef('')
                      setRepositoryBaseUrl('https://gitea.com')
                    }
                  }}
                >
                  Gitea
                </button>
              </div>
            </div>
            {repositoryProvider === 'github' && githubIdentities.length > 0 ? (
              <div className="field">
                <label htmlFor="new-github-identity">GitHub 机器人身份</label>
                <Dropdown
                  id="new-github-identity"
                  value={repositoryIdentityRef || 'default'}
                  searchable={githubIdentities.length > 8}
                  options={githubIdentities.map((item) => ({
                    value: item.id,
                    label: item.label,
                    sub: item.login ? '@' + item.login : item.loggedIn ? '已登录' : '未登录',
                  }))}
                  onChange={setRepositoryIdentityRef}
                />
              </div>
            ) : null}
            {repositoryProvider === 'gitea' ? (
              <div className="field">
                <label htmlFor="new-gitea-identity">
                  Gitea 身份<span className="new-project-req" aria-hidden="true">*</span>
                </label>
                {giteaIdentities.length > 0 ? (
                    <Dropdown
                      id="new-gitea-identity"
                      className={errors.giteaIdentity ? 'new-project-field-invalid' : undefined}
                      value={
                      giteaIdentities.find((i) => i.id === repositoryIdentityRef)?.id ??
                      matchedGiteaIdentities[0]?.id ??
                      ''
                    }
                    placeholder="请选择已配置的 Gitea 身份"
                    searchable={giteaIdentities.length > 8}
                    options={giteaIdentities.map((item) => ({
                      value: item.id,
                      label: item.baseUrl,
                      sub: item.login ? '@' + item.login : item.id,
                    }))}
                    onChange={(value) => {
                      const picked = giteaIdentities.find((i) => i.id === value)
                      setRepositoryIdentityRef(value)
                      if (picked) setRepositoryBaseUrl(picked.baseUrl)
                      clearError('giteaIdentity')
                      clearError('repo')
                    }}
                  />
                ) : (
                  <div className="hint" style={{ marginTop: 4 }}>
                    尚未配置 Gitea 身份，请先前往「机器人身份 → Gitea 身份」添加站点与 PAT。
                  </div>
                )}
                {errors.giteaIdentity ? <div className="field-error" role="alert">{errors.giteaIdentity}</div> : null}
              </div>
            ) : null}
            <div className="field span-2">
              <label>
                {repositoryProvider === 'github' ? 'GitHub' : 'Gitea'} 仓库（owner/name）
                <span className="new-project-req" aria-hidden="true">*</span>
              </label>
              <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
                <input
                  value={repo}
                  aria-invalid={Boolean(errors.repo)}
                  onChange={(e) => {
                    setRepo(e.target.value)
                    clearError('repo')
                  }}
                  placeholder="owner/repo"
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button type="button" style={{ flex: 'none' }} disabled={checkingRepo} onClick={checkRepo}>
                  {checkingRepo ? '检查中…' : '检查写权限'}
                </button>
              </div>
              {errors.repo ? <div className="field-error" role="alert">{errors.repo}</div> : null}
              {repoCheck ? <div className="hint">{repoCheck}</div> : null}
            </div>
            <div className="field">
              <label>
                允许名单（账号）<span className="new-project-req" aria-hidden="true">*</span>
              </label>
              <input
                value={allow}
                aria-invalid={Boolean(errors.allow)}
                onChange={(e) => {
                  setAllow(e.target.value)
                  clearError('allow')
                }}
                placeholder="明确填写账号，不自动使用仓库 owner"
              />
              {errors.allow ? <div className="field-error" role="alert">{errors.allow}</div> : null}
              <div className="hint">允许名单是账号，不是组织名；创建前请明确确认具体账号。</div>
            </div>
            <div className="field">
              <label>基线分支</label>
              <input
                value={branch}
                aria-invalid={Boolean(errors.branch)}
                onChange={(e) => {
                  setBranch(e.target.value)
                  clearError('branch')
                }}
                placeholder={templateBranch ? `留空用模板分支 ${templateBranch}` : '留空用仓库默认分支'}
              />
              {errors.branch ? <div className="field-error" role="alert">{errors.branch}</div> : null}
            </div>
            <div className="field span-2">
              <label>本地仓库目录（可选）</label>
              <input
                value={clone}
                onChange={(e) => setClone(e.target.value)}
                placeholder="留空默认存放在项目数据目录/repo"
              />
            </div>
          </div>
        </div>

        <div className="card new-project-section" hidden={activeStep !== 1}>
          <div className="card-head studio-plugin-filter">
            <span className="tag">
              已选 {picked.size} / {downloaded.length}
            </span>
            <span className="spacer" />
            <input
              value={pluginFilter}
              onChange={(e) => setPluginFilter(e.target.value)}
              placeholder="筛选"
              aria-label="筛选插件"
            />
            <button type="button" onClick={() => setPicked(new Set(downloaded.map((i) => i.spec)))}>
              全选
            </button>
            <button
              type="button"
              onClick={() => setPicked(new Set(downloaded.filter((i) => i.core).map((i) => i.spec)))}
            >
              清空
            </button>
          </div>
        {downloaded.length ? (
          <div className="plugin-list">
            {downloaded
              .filter(
                (i) =>
                  !pluginFilter.trim() || i.name.toLowerCase().includes(pluginFilter.trim().toLowerCase()),
              )
              .map((item) => {
                const checked = picked.has(item.spec) || item.core
                return (
                  <label
                    key={item.spec}
                    className={`plugin-row${checked ? ' picked' : ''}${item.core ? ' disabled' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={item.core}
                      onChange={(e) => {
                        const next = new Set(picked)
                        if (e.target.checked) next.add(item.spec)
                        else next.delete(item.spec)
                        setPicked(next)
                      }}
                    />
                    <span className="pname">{item.name}</span>
                    <span className="pver">{item.core ? '核心' : item.version}</span>
                  </label>
                )
              })}
          </div>
        ) : (
          <p className="muted" style={{ margin: 0 }}>
            还没有已下载的插件。先去「插件 → 插件市场」下载，或手动导入。
          </p>
        )}
        <div className="hint">
          只有「已下载」的插件可选；<a href="#/g/plugins">去插件页管理</a>
        </div>
      </div>

      <div className="card new-project-section" hidden={activeStep !== 2}>
        <div className="row" style={{ marginBottom: 12 }}>
          <div className="seg">
            <button
              type="button"
              className={modelMode === 'inherit' ? 'active' : ''}
              onClick={() => {
                setModelMode('inherit')
                clearError('provider')
                clearError('model')
              }}
            >
              继承公共默认
            </button>
            <button
              type="button"
              className={modelMode === 'custom' ? 'active' : ''}
              onClick={() => setModelMode('custom')}
            >
              单独指定
            </button>
          </div>
          <span className="muted">
            {modelMode === 'inherit'
              ? `将使用 ${shared?.provider ?? '—'} / ${shared?.model ?? '—'}`
              : '只影响这个项目，写在它自己的覆盖层里'}
          </span>
        </div>
        {modelMode === 'custom' ? (
          <div className="form-2col">
            <div className="field">
              <label>
                模型提供商<span className="new-project-req" aria-hidden="true">*</span>
              </label>
              <Dropdown
                aria-label="模型提供商"
                className={errors.provider ? 'new-project-field-invalid' : undefined}
                searchable={providers.length > 8}
                value={provider}
                options={providers.map((p) => ({ value: p.name, label: p.displayName || p.name }))}
                placeholder="选择模型提供商"
                onChange={(v) => {
                  setProvider(v)
                  setModel('')
                  clearError('provider')
                  clearError('model')
                }}
              />
              {errors.provider ? <div className="field-error" role="alert">{errors.provider}</div> : null}
            </div>
            <div className="field">
              <label>
                模型<span className="new-project-req" aria-hidden="true">*</span>
              </label>
              {selectedProvider?.models.length ? (
                <Dropdown
                  aria-label="模型"
                  className={errors.model ? 'new-project-field-invalid' : undefined}
                  searchable={selectedProvider.models.length > 8}
                  value={model}
                  options={selectedProvider.models.map((m) => ({ value: m, label: m }))}
                  placeholder="选择模型"
                  onChange={(v) => {
                    setModel(v)
                    clearError('model')
                  }}
                />
              ) : (
                <input
                  value={model}
                  aria-invalid={Boolean(errors.model)}
                  onChange={(e) => {
                    setModel(e.target.value)
                    clearError('model')
                  }}
                  placeholder={provider ? '手动填写模型 ID' : '先选择 provider'}
                />
              )}
              {errors.model ? <div className="field-error" role="alert">{errors.model}</div> : null}
            </div>
          </div>
        ) : null}
      </div>

      <div className="card new-project-section" hidden={activeStep !== 3}>
        <div className="row" style={{ marginBottom: 14 }}>
          <div className="seg">
            <button type="button" className={sourceId === '' ? 'active' : ''} onClick={() => setSourceId('')}>
              暂不配置
            </button>
            {PROFILE_SOURCE_STRATEGIES.map((s) => (
              <button
                key={s.descriptor.id}
                type="button"
                className={sourceId === s.descriptor.id ? 'active' : ''}
                onClick={() => {
                  const nextId = s.descriptor.id
                  setSourceId(nextId)
                  const nextState = s.defaultState(true)
                  setSourceState(nextState)
                  if (s.supportsChatPicker) void loadSourceChats(nextId, nextState.identityRef)
                }}
              >
                {s.descriptor.label}
              </button>
            ))}
          </div>
          <span className="muted">
            {sourceId ? '创建完成后将自动写入并启用该消息来源' : '也可以创建后再到配置页按需开启'}
          </span>
        </div>

        {sourceId
          ? (() => {
              const strategy = PROFILE_SOURCE_BY_ID[sourceId]
              const identityOptions =
                sourceId === 'feishu' ? (identities?.feishuList ?? []) : (identities?.dingtalkList ?? [])
              return (
                <>
                  <div className="form-2col">
                    <div className="field">
                      <label htmlFor="new-source-identity">{strategy.descriptor.label}机器人身份</label>
                      <Dropdown
                        id="new-source-identity"
                        value={sourceState.identityRef || 'default'}
                        searchable={identityOptions.length > 8}
                        options={identityOptions.length
                          ? identityOptions.map((item) => ({
                              value: item.id,
                              label: item.label,
                              sub: ('appId' in item ? item.appId : item.clientId) || '未配置',
                            }))
                          : [{ value: sourceState.identityRef || 'default', label: '默认' + strategy.descriptor.label + '机器人' }]}
                        onChange={(nextRef) => {
                          setSourceState((prev) => ({ ...prev, identityRef: nextRef }))
                          if (strategy.supportsChatPicker) void loadSourceChats(sourceId, nextRef)
                        }}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="new-source-listen">接收方式</label>
                      <Dropdown
                        id="new-source-listen"
                        value={sourceState.listen}
                        options={[
                          { value: 'mentions', label: '仅 @' },
                          { value: 'all', label: '全部消息' },
                        ]}
                        onChange={(v) => setSourceState((prev) => ({ ...prev, listen: v }))}
                      />
                    </div>
                    <div className="field">
                      <label>{strategy.chatIdLabel}</label>
                      {strategy.supportsChatPicker ? (
                        <div className="row" style={{ gap: 6 }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            {sourceChats === null ? (
                              <input value={sourceState.chatId} disabled placeholder="正在读取群列表…" />
                            ) : sourceChats.length > 0 ? (
                              <Dropdown
                                aria-label={strategy.chatIdLabel}
                                searchable={sourceChats.length > 8}
                                value={sourceState.chatId}
                                options={[
                                  { value: '', label: '不指定群' },
                                  ...sourceChats.map((c) => ({
                                    value: c.chatId,
                                    label: c.name || c.chatId,
                                  })),
                                ]}
                                placeholder="选择群"
                                onChange={(v) => setSourceState((prev) => ({ ...prev, chatId: v }))}
                              />
                            ) : (
                              <input
                                value={sourceState.chatId}
                                onChange={(e) =>
                                  setSourceState((prev) => ({ ...prev, chatId: e.target.value }))
                                }
                                placeholder={sourceChatErr || strategy.chatIdPlaceholder}
                              />
                            )}
                          </div>
                          <button
                            type="button"
                            className="icon-btn"
                            title="刷新群列表"
                            aria-label="刷新群列表"
                            onClick={() => void loadSourceChats(sourceId, sourceState.identityRef)}
                          >
                            <Icon name="refresh" size={14} />
                          </button>
                        </div>
                      ) : (
                        <input
                          value={sourceState.chatId}
                          onChange={(e) => setSourceState((prev) => ({ ...prev, chatId: e.target.value }))}
                          placeholder={strategy.chatIdPlaceholder}
                        />
                      )}
                    </div>
                    <div className="field">
                      <label>群名称（可选）</label>
                      <input
                        value={sourceState.chatName}
                        onChange={(e) => setSourceState((prev) => ({ ...prev, chatName: e.target.value }))}
                        placeholder="项目研发群"
                      />
                    </div>
                  </div>
                  {strategy.supportsDirectMessages ? (
                    <label
                      style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, marginTop: 12 }}
                    >
                      <input
                        type="checkbox"
                        checked={sourceState.directMessages}
                        onChange={(e) =>
                          setSourceState((prev) => ({ ...prev, directMessages: e.target.checked }))
                        }
                        style={{ width: 'auto' }}
                      />
                      <span>接收机器人私聊消息</span>
                    </label>
                  ) : null}
                  <label
                    style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, marginTop: 8 }}
                  >
                    <input
                      type="checkbox"
                      checked={sourceState.allGroups}
                      onChange={(e) => setSourceState((prev) => ({ ...prev, allGroups: e.target.checked }))}
                      style={{ width: 'auto' }}
                    />
                    <span>接收所有群的 @（不填群 ID 时用这个）</span>
                  </label>
                </>
              )
            })()
          : null}

        <div className="row" style={{ marginTop: 12 }}>
          <span className="muted">本步骤为可选项；可直接点击「下一步」配置技能与环境。</span>
        </div>
      </div>

      <div className="card new-project-section" hidden={activeStep !== 4}>
        <p className="muted" style={{ margin: '0 0 12px' }}>
          勾选统一技能库与 MCP 服务后，创建时将自动挂载到 worktree / 执行器配置并隔离写入{' '}
          <code>skills.env</code>。
        </p>
        <ProfileSharedEnvEditor
          vars={sharedEnvRows}
          onChange={setSharedEnvRows}
          referencedKeys={
            new Set([
              ...selectedSkills.flatMap((id) => Object.values(skillEnvRefs[id] ?? {})),
              ...selectedMcps.flatMap((id) => Object.values(mcpEnvRefs[id] ?? {})),
            ])
          }
        />

        <ProfileSkillsPicker
          cloneDir={clone.trim() || undefined}
          availableSkills={skillsCatalog}
          selectedSkills={selectedSkills}
          onChangeSkills={setSelectedSkills}
          skillEnv={skillEnv}
          onChangeSkillEnv={setSkillEnv}
          skillEnvRefs={skillEnvRefs}
          onChangeSkillEnvRefs={setSkillEnvRefs}
          sharedVars={sharedEnvRows}
          skipConflictIds={skipConflictIds}
          onChangeSkipConflictIds={setSkipConflictIds}
          executorType={executorType}
          onChangeExecutorType={setExecutorType}
        />

        <div
          style={{
            marginTop: 16,
            paddingTop: 14,
            borderTop: '1px solid var(--dsw-alias-border-l2)',
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>绑定 MCP 服务</div>
          <ProfileMcpsPicker
            availableMcps={mcpsCatalog}
            selectedMcps={selectedMcps}
            onChangeMcps={setSelectedMcps}
            mcpEnv={mcpEnv}
            onChangeMcpEnv={setMcpEnv}
            mcpEnvRefs={mcpEnvRefs}
            onChangeMcpEnvRefs={setMcpEnvRefs}
            sharedVars={sharedEnvRows}
          />
        </div>

        <div className="new-project-inline-note">约 1–3 分钟；创建期间不要重复提交</div>
      </div>
      </div>

      <div className="new-project-footer">
        <button type="button" disabled={activeStep === 0} onClick={() => goToStep(Math.max(0, activeStep - 1))}>上一步</button>
        <span>步骤 {activeStep + 1} / {NEW_PROJECT_STEPS.length}</span>
        {activeStep < NEW_PROJECT_STEPS.length - 1 ? (
          <button type="button" className="primary" onClick={() => goToStep(Math.min(NEW_PROJECT_STEPS.length - 1, activeStep + 1))}>下一步 <span aria-hidden="true">→</span></button>
        ) : (
          <button type="button" className="primary" disabled={submitting} onClick={submit}>{submitting ? '提交中…' : '创建项目'}</button>
        )}
      </div>
    </section>
  )
}
