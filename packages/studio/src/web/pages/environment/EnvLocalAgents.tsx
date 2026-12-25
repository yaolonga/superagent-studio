import type {
  LocalAgentActionResult,
  LocalAgentBackupSummary,
  LocalAgentConfigPreview,
  LocalAgentId,
  LocalAgentModelSource,
  LocalAgentProbeOutcome,
  LocalAgentsResponse,
  ProviderConfig,
} from '@shared/types'
import { useCallback, useEffect, useState } from 'react'
import { client, copyToClipboard } from '../../api/client'
import { Dropdown } from '../../components/Dropdown'
import { installed, LocalAgentCatalog } from '../execution-hub/LocalAgentCatalog'
import { AgentExecutionDefaults } from '../execution-hub/AgentExecutionDefaults'
import { AgentModelTestDialog } from '../execution-hub/AgentModelTestDialog'
import { LazyLocalAgentAuthTerminalDialog } from './LazyLocalAgentAuthTerminalDialog'

interface Props {
  onToast: (message: string, error?: boolean) => void
  onMarkPendingRestart: (names: string[], reason: string) => void
  onReloadOverview: () => void
  onRefreshDoctor: () => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
}

interface AgentConfigDraft {
  modelSource: LocalAgentModelSource
  providerName: string
  model: string
  catalogModels: string[] | null
  customModel: boolean
  dirty: boolean
}

interface RemoteModelPreviewState {
  providerName: string
  loading: boolean
  models: string[]
  keySource?: string
  error?: string | null
  query: string
  open: boolean
}

interface ConfigPreviewState {
  loading: boolean
  open: boolean
  activeFile: string
  error?: string | null
  data: LocalAgentConfigPreview | null
}

function authBadge(status: LocalAgentProbeOutcome['auth']['status']) {
  if (status === 'logged_in') return { text: '已就绪', cls: 'ok' }
  if (status === 'logged_out') return { text: '未登录', cls: 'warn' }
  return { text: '状态未知', cls: 'warn' }
}

function supportedModelSources(agent: LocalAgentProbeOutcome): LocalAgentModelSource[] {
  if (agent.capabilities.supportedModelSources) return agent.capabilities.supportedModelSources
  return (agent.capabilities.supportedAuthModes ?? []).map(mode => mode === 'provider' ? 'provider' : 'cli')
}

function draftFromAgent(
  agent: LocalAgentProbeOutcome,
  compatibleProviders: ProviderConfig[],
): AgentConfigDraft {
  const providerName = agent.modelConfig.providerName ?? compatibleProviders[0]?.name ?? ''
  const selectedProvider = compatibleProviders.find((p) => p.name === providerName)
  const model = agent.modelConfig.model ?? selectedProvider?.models[0] ?? ''
  const listed = selectedProvider?.models ?? []
  const customModel = Boolean(model && listed.length > 0 && !listed.includes(model))
  return {
    modelSource: agent.modelConfig.modelSource,
    providerName,
    model,
    catalogModels: agent.modelConfig.catalogModels ?? null,
    customModel,
    dirty: false,
  }
}

export function EnvLocalAgents({
  onToast,
  onMarkPendingRestart,
  onReloadOverview,
  onRefreshDoctor,
  onConfirm,
}: Props) {
  const [data, setData] = useState<LocalAgentsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [restartIdle, setRestartIdle] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selectedAgentId, setSelectedAgentId] = useState<string>()
  const [testAgentId, setTestAgentId] = useState<LocalAgentId>()
  const [authAgentId, setAuthAgentId] = useState<LocalAgentId>()
  const [expandedCandidates, setExpandedCandidates] = useState<Record<string, boolean>>({})
  const [expandedBackups, setExpandedBackups] = useState<Record<string, boolean>>({})
  const [drafts, setDrafts] = useState<Record<string, AgentConfigDraft>>({})
  const [remotePreviews, setRemotePreviews] = useState<Record<string, RemoteModelPreviewState>>({})
  const [configPreviews, setConfigPreviews] = useState<Record<string, ConfigPreviewState>>({})

  const syncDraftsFromResponse = useCallback((next: LocalAgentsResponse, resetDirtyIds?: Set<string>) => {
    setDrafts((prev) => {
      const updated: Record<string, AgentConfigDraft> = { ...prev }
      for (const agent of next.agents) {
        if (!supportedModelSources(agent).length) continue
        const existing = prev[agent.id]
        if (existing?.dirty && !resetDirtyIds?.has(agent.id)) continue
        const compatible = next.availableProviders.filter((p) =>
          agent.capabilities.supportedProviderApis.includes(p.api),
        )
        updated[agent.id] = draftFromAgent(agent, compatible)
      }
      return updated
    })
  }, [])

  const load = useCallback(
    async (checkUpdates = false) => {
      setLoading(true)
      setLoadError(null)
      try {
        const next = await client.localAgents(checkUpdates)
        setData(next)
        syncDraftsFromResponse(next)
      } catch (error: any) {
        setLoadError(error?.message || '检测本机智能体失败')
      } finally {
        setLoading(false)
      }
    },
    [syncDraftsFromResponse],
  )

  useEffect(() => {
    void load(false)
  }, [load])

  const applyActionResult = (res: LocalAgentActionResult) => {
    if (data) {
      const agents = data.agents.map((a) => (a.id === res.agent.id
        ? { ...res.agent, supportsExecutionDefaults: a.supportsExecutionDefaults } : a))
      const nextResp = { ...data, agents, checkedAt: res.agent.checkedAt }
      setData(nextResp)
      syncDraftsFromResponse(
        nextResp,
        res.action === 'probe' ? undefined : new Set([res.agent.id]),
      )
    }
    onToast(res.message)
    if (res.pendingRestartProfiles.length) {
      onMarkPendingRestart(res.pendingRestartProfiles, `${res.agent.name} 环境配置已变更`)
    }
    if (res.restartedProfiles.length || res.action !== 'probe') {
      onReloadOverview()
      onRefreshDoctor()
    }
  }

  const runAction = async (
    agent: LocalAgentProbeOutcome,
    action: 'probe' | 'install' | 'upgrade' | 'uninstall',
    checkUpdate = false,
  ) => {
    const id: LocalAgentId = agent.id
    const runtime = data?.runtime
    const target = `${runtime?.root.replace(/\/$/, '') ?? '当前运行根'}/${agent.capabilities.managedSubdir}`
    const source = agent.capabilities.installSource || `npm · ${agent.npmPackage}`
    if (action === 'install') {
      const ok = await onConfirm({
        title: `安装 ${agent.name}`,
        message: `将从 ${source} 下载并安装到 ${runtime?.label ?? '当前环境'} 的 ${target}。安装后由 SuperAgent Studio 管理此副本。`,
        confirmLabel: '开始安装',
      })
      if (!ok) return
    } else if (action === 'upgrade') {
      const ok = await onConfirm({
        title: `升级托管 ${agent.name}`,
        message: `将从 ${source} 下载新版本，验证后替换 ${target} 中的托管副本。`,
        confirmLabel: '开始升级',
      })
      if (!ok) return
    } else if (action === 'uninstall') {
      const ok = await onConfirm({
        title: `卸载 SuperAgent Studio 托管副本（${agent.name}）`,
        message: `仅删除 ${target} 下的托管副本。若系统中另有可用的 ${agent.name}，将优先使用系统版本。`,
        confirmLabel: '确认卸载',
        danger: true,
      })
      if (!ok) return
    }

    setBusyAction(`${id}:${action}`)
    try {
      const res =
        action === 'probe'
          ? await client.probeLocalAgent(id, checkUpdate, false)
          : action === 'install'
            ? await client.installLocalAgent(id, restartIdle)
            : action === 'upgrade'
              ? await client.upgradeLocalAgent(id, restartIdle)
              : await client.uninstallLocalAgent(id, restartIdle)
      applyActionResult(res)
    } catch (error: any) {
      onToast(error?.message || '操作失败', true)
      if (action !== 'probe') await load(false)
    } finally {
      setBusyAction(null)
    }
  }

  const saveAgentConfig = async (
    agent: LocalAgentProbeOutcome,
    input: {
      modelSource: LocalAgentModelSource
      providerName: string | null
      model: string | null
      catalogModels: string[] | null
    },
  ): Promise<boolean> => {
    setBusyAction(`${agent.id}:configure`)
    try {
      const res = await client.configureLocalAgent(agent.id, {
        modelSource: input.modelSource,
        providerName: input.modelSource === 'provider' ? input.providerName : null,
        model: input.model?.trim() || null,
        catalogModels: input.modelSource === 'provider' ? input.catalogModels : null,
        restartIdle,
      })
      applyActionResult(res)
      return true
    } catch (error: any) {
      onToast(error?.message || '保存认证与模型配置失败', true)
      return false
    } finally {
      setBusyAction(null)
    }
  }

  const openManagerLogin = async (agent: LocalAgentProbeOutcome): Promise<boolean> => {
    const auth = agent.capabilities.authentication
    if (!auth?.managerTerminal) return false

    if (agent.modelConfig.modelSource === 'provider' && auth.withProviderModel === 'conflicts') {
      const accepted = await onConfirm({
        title: `切换 ${agent.name} 的认证方式`,
        message: `${auth.note || 'CLI 登录凭据与 Provider 凭据共用存储位置。'} SuperAgent Studio 会先保留当前配置备份，再切换到 CLI 原生模型配置，然后打开登录终端。切换后该智能体不再使用当前公共 Provider，是否继续？`,
        confirmLabel: '备份、切换并登录',
      })
      if (!accepted) return false
      const saved = await saveAgentConfig(agent, {
        modelSource: 'cli', providerName: null, model: null, catalogModels: null,
      })
      if (!saved) return false
    } else if (agent.modelConfig.modelSource === 'provider' && auth.withProviderModel === 'unknown') {
      const accepted = await onConfirm({
        title: `确认登录 ${agent.name}`,
        message: `${auth.note || '当前适配器尚未确认 CLI 登录凭据与 Provider 凭据是否相互独立。'} SuperAgent Studio 将保留现有模型来源并启动 CLI 登录；如果两者共用凭据，登录可能改变当前认证。是否继续？`,
        confirmLabel: '继续登录',
      })
      if (!accepted) return false
    }

    setAuthAgentId(agent.id)
    return true
  }

  const restoreAgentBackup = async (agent: LocalAgentProbeOutcome, backup: LocalAgentBackupSummary) => {
    const ok = await onConfirm({
      title: `还原 ${agent.name} 配置备份`,
      message:
        backup.origin === 'system-baseline'
          ? `将切回「CLI 原生登录」模式，并把备份时的原始文件（${backup.files.join('、')}）写回 ${backup.configHome}；当前配置会先自动保留一份还原前快照。`
          : `将把配置还原为「${backup.label}」（${backup.files.join('、')}）；当前配置会先自动保留一份还原前快照。`,
      confirmLabel: '确认还原',
    })
    if (!ok) return
    setBusyAction(`${agent.id}:restore`)
    try {
      const res = await client.restoreLocalAgent(agent.id, backup.id, restartIdle)
      applyActionResult(res)
    } catch (error: any) {
      onToast(error?.message || '还原备份失败', true)
    } finally {
      setBusyAction(null)
    }
  }

  const fetchRemoteModelsPreview = async (agent: LocalAgentProbeOutcome, provider: ProviderConfig) => {
    if (!provider.baseURL?.trim()) {
      onToast('该公共 Provider 缺少 baseURL，无法拉取远端模型', true)
      return
    }
    setRemotePreviews((prev) => ({
      ...prev,
      [agent.id]: {
        providerName: provider.name,
        loading: true,
        models: prev[agent.id]?.providerName === provider.name ? prev[agent.id].models : [],
        query: prev[agent.id]?.query ?? '',
        error: null,
        open: true,
      },
    }))
    try {
      const res = await client.fetchProviderModels({
        baseURL: provider.baseURL,
        apiKeyEnv: provider.apiKeyEnv ?? '',
        key: '',
        api: provider.api,
      })
      if (!res.models.length) {
        const errMsg = res.errors?.[0] || '远端未返回可用模型'
        setRemotePreviews((prev) => ({
          ...prev,
          [agent.id]: {
            providerName: provider.name,
            loading: false,
            models: [],
            keySource: res.keySource,
            error: errMsg,
            query: prev[agent.id]?.query ?? '',
            open: true,
          },
        }))
        onToast(`拉取模型失败：${errMsg}`, true)
        return
      }
      setRemotePreviews((prev) => ({
        ...prev,
        [agent.id]: {
          providerName: provider.name,
          loading: false,
          models: res.models,
          keySource: res.keySource,
          error: null,
          query: '',
          open: true,
        },
      }))
      setDrafts((prev) => {
        const cur = prev[agent.id]
        if (!cur || cur.providerName !== provider.name) return prev
        return {
          ...prev,
          [agent.id]: {
            ...cur,
            catalogModels: res.models,
            model: cur.model.trim() || res.models[0] || '',
            dirty: true,
          },
        }
      })
      onToast(`已拉取 ${res.models.length} 个远端模型，可点选默认模型并同步生成 Catalog`)
    } catch (error: any) {
      const errMsg = error?.message || '拉取远端模型失败'
      setRemotePreviews((prev) => ({
        ...prev,
        [agent.id]: {
          providerName: provider.name,
          loading: false,
          models: [],
          error: errMsg,
          query: prev[agent.id]?.query ?? '',
          open: true,
        },
      }))
      onToast(errMsg, true)
    }
  }

  const loadConfigPreview = async (agent: LocalAgentProbeOutcome, draft: AgentConfigDraft) => {
    setConfigPreviews((prev) => ({
      ...prev,
      [agent.id]: {
        loading: true,
        open: true,
        activeFile: prev[agent.id]?.activeFile || '',
        error: null,
        data: prev[agent.id]?.data ?? null,
      },
    }))
    try {
      const preview = await client.previewLocalAgent(agent.id, {
        modelSource: draft.modelSource,
        providerName: draft.modelSource === 'provider' ? draft.providerName || null : null,
        model: draft.model.trim() || null,
        catalogModels: draft.modelSource === 'provider' ? draft.catalogModels : null,
      })
      setConfigPreviews((prev) => ({
        ...prev,
        [agent.id]: {
          loading: false,
          open: true,
          activeFile: preview.files[0]?.filename ?? '',
          error: null,
          data: preview,
        },
      }))
    } catch (error: any) {
      const errMsg = error?.message || '生成配置预览失败'
      setConfigPreviews((prev) => ({
        ...prev,
        [agent.id]: {
          loading: false,
          open: true,
          activeFile: '',
          error: errMsg,
          data: null,
        },
      }))
      onToast(errMsg, true)
    }
  }

  if (loading && !data) {
    return (
      <>
        <div className="local-agent-toolbar">
          <strong>当前运行环境</strong>
          <span className="muted">正在检测本机智能体…</span>
        </div>
        <div className="skeleton">正在检测本机智能体…</div>
      </>
    )
  }

  if (loadError && !data) {
    return (
      <div className="card" role="alert">
        <p>{loadError}</p>
        <button type="button" onClick={() => void load(false)}>
          重试检测
        </button>
      </div>
    )
  }

  const agents = data?.agents ?? []
  const allProviders = data?.availableProviders ?? []
  const isBusy = loading || Boolean(busyAction)
  const selectedAgent = agents.find(agent => agent.id === selectedAgentId)
  const testAgent = agents.find(agent => agent.id === testAgentId)
  const authAgent = agents.find(agent => agent.id === authAgentId)
  const testModels = testAgent ? [
    ...(testAgent.modelConfig.model ? [testAgent.modelConfig.model] : []),
    ...(testAgent.modelConfig.catalogModels ?? []),
    ...(allProviders.find(provider => provider.name === testAgent.modelConfig.providerName)?.models ?? []),
  ] : []
  const configurable = agents.filter(
    (agent) =>
      agent.id === selectedAgentId && installed(agent) && supportedModelSources(agent).length,
  )
  return (
    <>
      <div className="local-agent-toolbar">
        <strong>{data?.runtime?.label || '当前运行环境'}</strong>
        <span className="mono">{data?.runtime?.root}</span>
        <span className="spacer" />
        <label>
          <input type="checkbox" checked={restartIdle} disabled={isBusy} onChange={(e) => setRestartIdle(e.target.checked)} />
          变更后重启空闲项目
        </label>
        <button type="button" className="sm" disabled={isBusy} onClick={() => void load(false)}>
          {loading ? '检测中…' : '重新检测'}
        </button>
      </div>
      {loadError && <div role="alert">{loadError}</div>}

      <LocalAgentCatalog
        agents={agents}
        busyAction={busyAction}
        loading={loading}
        runAction={runAction}
        selectedId={selectedAgentId}
        onSelect={(agent) => setSelectedAgentId(agent?.id)}
        onTest={(agent) => setTestAgentId(agent.id)}
        onLogin={(agent) => void openManagerLogin(agent)}
        defaults={selectedAgent?.supportsExecutionDefaults
          ? <AgentExecutionDefaults key={selectedAgent.id} agent={selectedAgent} disabled={isBusy} onToast={onToast} /> : null}
      >
        {configurable.map((agent) => {
          const auth = authBadge(agent.auth.status)
          const showCandidates = Boolean(expandedCandidates[agent.id]) || !agent.available

          const compatibleProviders = allProviders.filter((p) =>
            agent.capabilities.supportedProviderApis.includes(p.api),
          )
          const incompatibleCount = allProviders.length - compatibleProviders.length
          const draft = drafts[agent.id] ?? draftFromAgent(agent, compatibleProviders)
          const selectedProvider = compatibleProviders.find((p) => p.name === draft.providerName) ?? null
          const modelSources = supportedModelSources(agent)
          const supportsProviderReuse = modelSources.includes('provider')
          const supportsCliModelSource = modelSources.includes('cli')
          const authCapability = agent.capabilities.authentication
          const authBlockedByProvider = agent.modelConfig.modelSource === 'provider' && authCapability?.withProviderModel === 'conflicts'

          const providerOptions = compatibleProviders.map((p) => {
            const isPreferred =
              !agent.capabilities.preferredProviderApis?.length ||
              agent.capabilities.preferredProviderApis.includes(p.api)
            const keyState = p.keyConfigured ? '已配密钥' : '缺密钥'
            const protoTag = isPreferred ? p.api : `${p.api} · 需兼容 Responses`
            return {
              value: p.name,
              label: `${p.displayName || p.name} (${protoTag} · ${keyState})`,
            }
          })

          const updateDraft = (patch: Partial<AgentConfigDraft>) => {
            setDrafts((prev) => ({
              ...prev,
              [agent.id]: { ...(prev[agent.id] ?? draft), ...patch, dirty: true },
            }))
          }

          const configChanged =
            draft.modelSource !== agent.modelConfig.modelSource ||
            (draft.modelSource === 'provider' &&
              (draft.providerName !== (agent.modelConfig.providerName ?? '') ||
                draft.model.trim() !== (agent.modelConfig.model ?? '')))

          return (
            <div key={agent.id} className="agent-adapter-config">
              <p className="agent-desc muted">
                {agent.description}
                {agent.source === 'system'
                  ? ' 当前正在使用宿主机系统原生安装，SuperAgent Studio 不会重复安装，也不会允许卸载或修改系统目录。'
                  : ''}
              </p>

              <dl className="agent-meta-list">
                <div className="agent-meta-row">
                  <dt>生效路径</dt>
                  <dd>
                    <div className="agent-meta-inline">
                      <code className="mono agent-meta-path">{agent.binPath ?? '未检测到（未注入）'}</code>
                      {agent.binPath ? (
                        <button
                          type="button"
                          className="sm"
                          onClick={async () => {
                            await copyToClipboard(agent.binPath!)
                            onToast('已复制可执行文件路径')
                          }}
                        >
                          复制路径
                        </button>
                      ) : null}
                    </div>
                  </dd>
                </div>

                <div className="agent-meta-row">
                  <dt>SuperAgent Studio 托管</dt>
                  <dd>
                    {agent.managedInstalled ? (
                      <div className="agent-meta-inline">
                        <span className="tag mono">v{agent.managedVersion ?? '?'}</span>
                        <code className="mono agent-meta-path">{agent.managedBinPath}</code>
                      </div>
                    ) : (
                      <span className="muted">未安装托管副本（{agent.capabilities.managedSubdir}）</span>
                    )}
                  </dd>
                </div>

                {agent.envBindings.map((binding) => (
                  <div className="agent-meta-row" key={binding.key}>
                    <dt className="mono">{binding.key}</dt>
                    <dd>
                      <code className="mono agent-meta-path">{binding.value ?? '未注入'}</code>
                      <small className="agent-meta-sub muted">{binding.description}</small>
                    </dd>
                  </div>
                ))}

                <div className="agent-meta-row">
                  <dt>CLI 登录状态</dt>
                  <dd>
                    <div className="agent-meta-inline">
                      <span className={`tag ${auth.cls}`}>{auth.text}</span>
                      <span>{agent.auth.detail}</span>
                    </div>
                    {agent.modelConfig.modelSource === 'provider' && agent.modelConfig.providerReady !== null
                      && agent.modelConfig.providerReady !== undefined ? (
                        <div className="agent-meta-inline agent-provider-status">
                          <span className={`tag ${agent.modelConfig.providerReady ? 'ok' : 'warn'}`}>
                            {agent.modelConfig.providerReady ? 'Provider 模型配置已就绪' : 'Provider 模型配置未就绪'}
                          </span>
                          {agent.modelConfig.providerDisplayName ? <span>{agent.modelConfig.providerDisplayName}</span> : null}
                        </div>
                      ) : null}
                    {authCapability?.managerTerminal ? (
                      <div className="agent-login-actions">
                        <button type="button" className="sm" disabled={isBusy}
                          onClick={() => void openManagerLogin(agent)}>
                          {authBlockedByProvider ? '备份并切换到 CLI 配置后登录' : '在 SuperAgent Studio 中登录'}
                        </button>
                      </div>
                    ) : null}
                  </dd>
                </div>
              </dl>

              <section className="agent-strategy-card">
                <div className="agent-strategy-head">
                  <div className="agent-strategy-title">
                    <strong>模型来源配置</strong>
                    {agent.capabilities.configFormatHint ? (
                      <span className="tag mono">{agent.capabilities.configFormatHint}</span>
                    ) : null}
                  </div>
                  {supportsCliModelSource && supportsProviderReuse ? (
                    <div className="seg agent-auth-seg" role="group" aria-label="模型来源">
                      <button
                        type="button"
                        className={draft.modelSource === 'cli' ? 'active' : ''}
                        disabled={isBusy}
                        onClick={() => updateDraft({ modelSource: 'cli' })}
                      >
                        CLI 原生配置
                      </button>
                      <button
                        type="button"
                        className={draft.modelSource === 'provider' ? 'active' : ''}
                        disabled={isBusy}
                        onClick={() => {
                          const fallbackProvider =
                            draft.providerName &&
                            compatibleProviders.some((p) => p.name === draft.providerName)
                              ? draft.providerName
                              : (compatibleProviders[0]?.name ?? '')
                          const target = compatibleProviders.find((p) => p.name === fallbackProvider)
                          updateDraft({
                            modelSource: 'provider',
                            providerName: fallbackProvider,
                            model: draft.model || target?.models[0] || '',
                          })
                        }}
                      >
                        公共 Provider
                      </button>
                    </div>
                  ) : null}
                </div>

                {draft.modelSource === 'provider' && supportsProviderReuse ? (
                  <div className="agent-strategy-body">
                    {agent.capabilities.providerProtocolNote ? (
                      <p className="agent-note muted">
                        {agent.capabilities.providerProtocolNote}
                        {incompatibleCount > 0
                          ? `（已按策略自动过滤 ${incompatibleCount} 个协议不兼容的公共 Provider）`
                          : ''}
                      </p>
                    ) : null}

                    {authCapability ? (
                      <div className="agent-login-note">
                        <span className="muted">
                          CLI 账号认证与 Provider 模型配置的关系：
                          {authCapability.withProviderModel === 'independent' ? '可以同时使用。' : null}
                          {authCapability.withProviderModel === 'conflicts' ? '共用凭据文件，不能同时使用；登录前需要切换到 CLI 原生配置。' : null}
                          {authCapability.withProviderModel === 'unknown' ? '适配器尚未确认两种凭据的优先级，请以 CLI 实际行为为准。' : null}
                          {authCapability.note ? ` ${authCapability.note}` : ''}
                        </span>
                        {authCapability.managerTerminal ? (
                          <div className="agent-login-actions">
                            <button type="button" className="sm" disabled={isBusy}
                              onClick={() => void openManagerLogin(agent)}>
                              {authBlockedByProvider ? '备份并切换到 CLI 配置后登录' : '在 SuperAgent Studio 中完成 CLI 登录'}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {compatibleProviders.length === 0 ? (
                      <div className="agent-empty-provider">
                        <span className="muted">
                          当前没有符合策略协议（{agent.capabilities.supportedProviderApis.join(' / ')}
                          ）的公共 Provider。
                        </span>
                        <a className="btn sm" href="#/g/models">
                          前往模型配置添加 Provider
                        </a>
                      </div>
                    ) : (
                      <div className="form-2col">
                        <div className="field">
                          <label>选择公共 Provider</label>
                          <Dropdown
                            aria-label="公共模型提供商"
                            value={draft.providerName}
                            options={providerOptions}
                            placeholder="选择兼容的公共 Provider"
                            disabled={isBusy}
                            searchable={providerOptions.length > 6}
                            searchPlaceholder="搜索 Provider…"
                            onChange={(nextName) => {
                              const nextProv = compatibleProviders.find((p) => p.name === nextName)
                              updateDraft({
                                providerName: nextName,
                                model: nextProv?.models[0] ?? '',
                                catalogModels: null,
                                customModel: false,
                              })
                            }}
                          />
                          {selectedProvider && !selectedProvider.keyConfigured ? (
                            <div className="hint">
                              该 Provider 尚未设置密钥变量{' '}
                              <code className="mono">{selectedProvider.apiKeyEnv}</code>，请前往{' '}
                              <a href="#/g/models">模型配置</a> 补充密钥。
                            </div>
                          ) : null}
                        </div>

                        {agent.capabilities.supportsDefaultModel ? (
                          <div className="field">
                            <div className="agent-field-head">
                              <label htmlFor={`agent-model-input-${agent.id}`}>默认模型</label>
                              {(() => {
                                const effectiveModels = draft.catalogModels?.length
                                  ? draft.catalogModels
                                  : (selectedProvider?.models ?? [])
                                return effectiveModels.length ? (
                                  <button
                                    type="button"
                                    className="sm"
                                    disabled={isBusy}
                                    onClick={() => updateDraft({ customModel: !draft.customModel })}
                                  >
                                    {draft.customModel ? '从列表选择' : '手动填写'}
                                  </button>
                                ) : null
                              })()}
                            </div>
                            {(() => {
                              const effectiveModels = draft.catalogModels?.length
                                ? draft.catalogModels
                                : (selectedProvider?.models ?? [])
                              return effectiveModels.length && !draft.customModel ? (
                                <Dropdown
                                  id={`agent-model-input-${agent.id}`}
                                  value={draft.model}
                                  options={effectiveModels.map((m) => ({ value: m, label: m }))}
                                  placeholder="选择默认模型"
                                  disabled={isBusy}
                                  searchable={effectiveModels.length > 8}
                                  searchPlaceholder="搜索模型 ID…"
                                  onChange={(m) => updateDraft({ model: m })}
                                />
                              ) : (
                                <input
                                  id={`agent-model-input-${agent.id}`}
                                  value={draft.model}
                                  disabled={isBusy}
                                  onChange={(e) => updateDraft({ model: e.target.value })}
                                  placeholder={
                                    selectedProvider ? '输入该 Provider 支持的模型 ID' : '先选择 Provider'
                                  }
                                />
                              )
                            })()}
                          </div>
                        ) : null}
                      </div>
                    )}

                    {selectedProvider
                      ? (() => {
                          const remoteState = remotePreviews[agent.id]
                          const matchingRemote =
                            remoteState && remoteState.providerName === selectedProvider.name
                              ? remoteState
                              : null
                          const catalogList = draft.catalogModels?.length
                            ? draft.catalogModels
                            : selectedProvider.models
                          const mergedCatalog = [
                            ...new Set([draft.model.trim(), ...catalogList].filter(Boolean)),
                          ]
                          const cfgPreview = configPreviews[agent.id]

                          return (
                            <div className="agent-catalog-panel">
                              <div className="agent-catalog-head">
                                <div className="agent-catalog-meta">
                                  <strong>模型目录（Catalog）</strong>
                                  <span className="tag mono">{mergedCatalog.length} 个模型</span>
                                  {draft.catalogModels?.length ? (
                                    <span className="tag ok">已使用远端拉取列表</span>
                                  ) : (
                                    <span className="tag">来自公共 Provider 声明</span>
                                  )}
                                </div>
                                <div className="agent-catalog-actions">
                                  {draft.catalogModels?.length ? (
                                    <button
                                      type="button"
                                      className="sm"
                                      disabled={isBusy}
                                      onClick={() => updateDraft({ catalogModels: null })}
                                    >
                                      恢复 Provider 原列表
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="sm"
                                    disabled={isBusy || Boolean(matchingRemote?.loading)}
                                    onClick={() => void fetchRemoteModelsPreview(agent, selectedProvider)}
                                  >
                                    {matchingRemote?.loading ? '拉取远端模型中…' : '拉取远端模型预览'}
                                  </button>
                                  <button
                                    type="button"
                                    className="sm"
                                    disabled={isBusy || Boolean(cfgPreview?.loading)}
                                    onClick={() => {
                                      if (cfgPreview?.open && cfgPreview.data) {
                                        setConfigPreviews((prev) => ({
                                          ...prev,
                                          [agent.id]: { ...prev[agent.id], open: false },
                                        }))
                                      } else {
                                        void loadConfigPreview(agent, draft)
                                      }
                                    }}
                                  >
                                    {cfgPreview?.loading
                                      ? '生成预览中…'
                                      : cfgPreview?.open
                                        ? '收起配置与 Catalog 预览'
                                        : '预览配置与 Catalog'}
                                  </button>
                                </div>
                              </div>

                              {matchingRemote?.error ? (
                                <div className="hint" role="alert">
                                  远端模型拉取失败：{matchingRemote.error}
                                </div>
                              ) : null}

                              {mergedCatalog.length > 0 ? (
                                <div className="agent-catalog-picker">
                                  <Dropdown
                                    aria-label="从目录选择默认模型"
                                    value={draft.model.trim()}
                                    options={mergedCatalog.map((m) => ({
                                      value: m,
                                      label: m,
                                      sub: draft.model.trim() === m ? '当前默认' : undefined,
                                    }))}
                                    placeholder={`从目录选择默认模型（共 ${mergedCatalog.length} 个）`}
                                    disabled={isBusy}
                                    searchable
                                    searchPlaceholder="输入关键字筛选目录模型…"
                                    onChange={(m) => updateDraft({ model: m, customModel: false })}
                                  />
                                  <small className="muted">
                                    全部 {mergedCatalog.length} 项将写入{' '}
                                    <code className="mono">{agent.capabilities.modelCatalogFilename || 'model_catalog.json'}</code>
                                    ，从下拉框选择可直接设为默认模型。
                                  </small>
                                </div>
                              ) : (
                                <p className="agent-note muted">
                                  当前 Provider 暂未声明模型；可点击右上角「拉取远端模型预览」或手动填写默认模型后同步生成 Catalog。
                                </p>
                              )}

                              {cfgPreview?.open ? (
                                <div className="agent-config-preview">
                                  {cfgPreview.error ? (
                                    <div className="hint" role="alert">
                                      {cfgPreview.error}
                                    </div>
                                  ) : cfgPreview.data ? (
                                    <>
                                      <div className="agent-preview-tabs">
                                        {cfgPreview.data.files.map((file) => (
                                          <button
                                            key={file.filename}
                                            type="button"
                                            className={`sm mono${
                                              cfgPreview.activeFile === file.filename ? ' primary' : ''
                                            }`}
                                            onClick={() =>
                                              setConfigPreviews((prev) => ({
                                                ...prev,
                                                [agent.id]: {
                                                  ...prev[agent.id],
                                                  activeFile: file.filename,
                                                },
                                              }))
                                            }
                                          >
                                            {file.filename}
                                          </button>
                                        ))}
                                        <span className="spacer" />
                                        <button
                                          type="button"
                                          className="sm"
                                          onClick={() => void loadConfigPreview(agent, draft)}
                                        >
                                          刷新预览
                                        </button>
                                      </div>
                                      {(() => {
                                        const active =
                                          cfgPreview.data.files.find(
                                            (f) => f.filename === cfgPreview.activeFile,
                                          ) ?? cfgPreview.data.files[0]
                                        if (!active) return null
                                        return (
                                          <div className="agent-preview-file">
                                            <div className="agent-preview-file-head">
                                              <code className="mono">{active.path}</code>
                                              {active.note ? (
                                                <span className="muted">· {active.note}</span>
                                              ) : null}
                                              <span className="spacer" />
                                              <button
                                                type="button"
                                                className="sm"
                                                onClick={async () => {
                                                  await copyToClipboard(active.content)
                                                  onToast(`已复制 ${active.filename} 预览内容`)
                                                }}
                                              >
                                                复制内容
                                              </button>
                                            </div>
                                            <pre className="mono agent-preview-code">{active.content}</pre>
                                          </div>
                                        )
                                      })()}
                                    </>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          )
                        })()
                      : null}

                    {agent.modelConfig.compatibilityNote ? (
                      <div className="hint" role="alert">
                        {agent.modelConfig.compatibilityNote}
                      </div>
                    ) : null}

                    <div className="agent-strategy-foot">
                      <span className="muted">
                        托管配置目录：
                        <code className="mono">
                          {agent.modelConfig.managedConfigDir ?? `toolchain/agents/${agent.id}/home`}
                        </code>
                        （不修改个人主目录配置，Provider 改密/改址自动联动同步）
                      </span>
                      <button
                        type="button"
                        className="sm primary"
                        disabled={isBusy || !draft.providerName}
                        onClick={() =>
                          void saveAgentConfig(agent, {
                            modelSource: draft.modelSource,
                            providerName: draft.providerName || null,
                            model: draft.model.trim() || null,
                            catalogModels: draft.catalogModels,
                          })
                        }
                      >
                        {busyAction === `${agent.id}:configure` ? '同步配置中…' : '保存并同步配置'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="agent-login-note">
                    <span className="muted">
                      {configChanged ? (
                        `提示：当前项目仍在使用公共 Provider「${agent.modelConfig.providerDisplayName || agent.modelConfig.providerName}」。保存 CLI 模型来源会切换模型配置；CLI 登录状态独立管理。`
                      ) : (
                        <>
                          {authCapability?.managerTerminal
                            ? '可直接在 SuperAgent Studio 打开当前运行环境的 CLI 登录终端。登录凭据会由对应 CLI 写入其配置目录。'
                            : <>{agent.auth.envStripNote} 请在运行环境（WSL / Linux 终端）执行：{' '}
                              <code className="mono">{agent.auth.commandHint}</code></>}
                        </>
                      )}
                    </span>
                    <div className="agent-login-actions">
                      {authCapability?.managerTerminal ? (
                        <button type="button" className="sm" disabled={isBusy}
                          onClick={() => void openManagerLogin(agent)}>
                          {authBlockedByProvider ? '备份并切换到 CLI 配置后登录' : '在 SuperAgent Studio 中登录'}
                        </button>
                      ) : (
                        <button type="button" className="sm" onClick={async () => {
                          await copyToClipboard(agent.auth.commandHint)
                          onToast(`已复制登录命令：${agent.auth.commandHint}`)
                        }}>
                          复制登录命令
                        </button>
                      )}
                      {configChanged ? (
                        <button
                          type="button"
                          className="sm primary"
                          disabled={isBusy}
                          onClick={() =>
                            void saveAgentConfig(agent, {
                              modelSource: 'cli',
                              providerName: null,
                              model: null,
                              catalogModels: null,
                            })
                          }
                        >
                          {busyAction === `${agent.id}:configure` ? '切换中…' : '保存并切换为 CLI 模型配置'}
                        </button>
                      ) : null}
                    </div>
                  </div>
                )}
              </section>

              <div className="agent-secondary-blocks">
                {agent.backups?.length ? (
                  <div className="agent-collapsible">
                    <button
                      type="button"
                      className="sm"
                      onClick={() =>
                        setExpandedBackups((prev) => ({
                          ...prev,
                          [agent.id]: !prev[agent.id],
                        }))
                      }
                    >
                      {expandedBackups[agent.id]
                        ? `收起配置备份与还原（${agent.backups.length} 份）`
                        : `查看配置备份与还原（${agent.backups.length} 份）`}
                    </button>
                    {expandedBackups[agent.id] ? (
                      <div className="agent-table-wrap">
                        <table>
                          <thead>
                            <tr>
                              <th>备份来源 / 说明</th>
                              <th>模式与模型</th>
                              <th>备份文件</th>
                              <th>操作</th>
                            </tr>
                          </thead>
                          <tbody>
                            {agent.backups.map((backup) => (
                              <tr key={backup.id}>
                                <td>
                                  <span
                                    className={`tag ${backup.origin === 'system-baseline' ? 'ok' : ''}`}
                                  >
                                    {backup.origin === 'system-baseline' ? '原始环境基线' : '替换前快照'}
                                  </span>{' '}
                                  <span>{backup.label}</span>
                                  <div className="muted agent-table-sub">
                                    {new Date(backup.createdAt).toLocaleString()} ·{' '}
                                    <code className="mono">{backup.configHome}</code>
                                  </div>
                                </td>
                                <td className="mono">
                                  {(backup.authMode ?? (backup.modelSource === 'provider' ? 'provider' : 'login')) === 'provider'
                                    ? `${backup.providerName ?? 'provider'}${backup.model ? ` / ${backup.model}` : ''}`
                                    : 'CLI 登录模式'}
                                </td>
                                <td className="mono">{backup.files.join(', ')}</td>
                                <td>
                                  <button
                                    type="button"
                                    className="sm"
                                    disabled={isBusy}
                                    onClick={() => void restoreAgentBackup(agent, backup)}
                                  >
                                    {busyAction === `${agent.id}:restore` ? '还原中…' : '一键还原'}
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="agent-collapsible">
                  <button
                    type="button"
                    className="sm"
                    onClick={() =>
                      setExpandedCandidates((prev) => ({ ...prev, [agent.id]: !showCandidates }))
                    }
                  >
                    {showCandidates
                      ? `收起系统候选探测明细（${agent.systemCandidatesChecked.length} 条）`
                      : `查看系统候选探测明细（${agent.systemCandidatesChecked.length} 条）`}
                  </button>
                  {showCandidates ? (
                    <div className="agent-table-wrap">
                      {agent.systemCandidatesChecked.length === 0 ? (
                        <div className="muted agent-note">
                          系统 PATH 与常见 Linux 安装目录中均未发现候选可执行文件。
                        </div>
                      ) : (
                        <table>
                          <thead>
                            <tr>
                              <th>候选路径</th>
                              <th>状态</th>
                              <th>探针说明</th>
                            </tr>
                          </thead>
                          <tbody>
                            {agent.systemCandidatesChecked.map((c) => (
                              <tr key={c.path}>
                                <td className="mono">
                                  {c.path}
                                  {c.resolvedPath && c.resolvedPath !== c.path ? (
                                    <div className="muted agent-table-sub">→ {c.resolvedPath}</div>
                                  ) : null}
                                </td>
                                <td>
                                  <span className={`tag ${c.usable ? 'ok' : 'fail'}`}>
                                    {c.usable ? '真实可用' : '已拒绝'}
                                  </span>
                                </td>
                                <td className="muted">
                                  {c.usable ? '已通过 --version 探针' : c.reason || '不可用'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          )
        })}
      </LocalAgentCatalog>
      {testAgent && (
        <AgentModelTestDialog
          key={testAgent.id} agentId={testAgent.id} agentName={testAgent.name}
          location={data?.runtime?.label || '本机'} defaultLabel="沿用执行默认值或 CLI 默认模型"
          modelOverride={testAgent.agentModelTest?.modelOverride === true} models={testModels}
          unavailableReason={testAgent.agentModelTest && installed(testAgent) ? undefined : '当前智能体无法进行模型测试，请重新检测。'}
          onRun={(input, signal) => client.testLocalAgentModel(testAgent.id, input, signal)}
          onLogin={testAgent.capabilities.authentication?.managerTerminal
            ? async () => {
                if (await openManagerLogin(testAgent)) setTestAgentId(undefined)
              }
            : undefined}
          onClose={() => setTestAgentId(undefined)}
        />
      )}
      {authAgent && (
        <LazyLocalAgentAuthTerminalDialog
          key={authAgent.id}
          agentId={authAgent.id}
          agentName={authAgent.name}
          location={data?.runtime?.label || '本机'}
          onClose={() => { setAuthAgentId(undefined); void load(false) }}
        />
      )}
    </>
  )
}
