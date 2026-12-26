import type { ReleaseWorkflow, ReleaseWorkflowView } from '@shared/release-workflow'
import type { StorageOverviewResponse } from '@superagent-studio/contracts/storage-usage'
import type {
  ScaffoldDetail,
  ScaffoldFileContent,
  ScaffoldInitializeResult,
  ScaffoldPreviewResult,
  ScaffoldSummary,
  ScaffoldToolCheck,
  ScaffoldTreeResponse,
  ScaffoldUpdateCheckResult,
} from '@shared/scaffolds'
import type { ProjectActivity, ProjectEvent } from '@shared/project-activity'
import type { PortForwardSettings, PortForwardSettingsResponse } from '@shared/port-forward'
import type { AgentDefaultsForm, AgentDefaultsSnapshot, AgentDefaultValues, ProfileAgentDefaultsPreview } from '@shared/agent-defaults'
import type { NodeAgentConfigApply, NodeAgentConfigForm, NodeAgentConfigOperation, NodeAgentConfigReceipt } from '@shared/node-agent-config'
export type { ReleaseWorkflowView } from '@shared/release-workflow'
import type {
  BootstrapJobState,
  CatalogResponse,
  CreateJobState,
  DeviceFlowState,
  DoctorResponse,
  ExecutorKind,
  FeishuChat,
  FeishuChatsResponse,
  FeishuProbeResponse,
  IdentityResponse,
  LocalAgentActionResult,
  StudioAccessTokenResponse,
  StudioMcpTokenCreateResponse,
  StudioMcpTokenScope,
  StudioMcpTokenSummary,
  StudioServerSettings,
  StudioServerSettingsResponse,
  LocalAgentConfigInput,
  LocalAgentConfigPreview,
  LocalAgentId,
  LocalAgentsResponse,
  MarketResponse,
  McpServerDefinition,
  McpSummary,
  McpTestResult,
  OverviewResponse,
  PlatformInfoResponse,
  PluginUpdateApplyResponse,
  PluginUpdateCheckResponse,
  ProfileExecutorOption,
  ProfileDetailResponse,
  ProfileLogsResponse,
  ProfileMcpsResponse,
  ProfileSharedVar,
  ProfileSkillsResponse,
  ProfileSourceResponse,
  ProfileSourceSaveResponse,
  ProfileSummary,
  ProxyConfigResponse,
  ProxyTestResponse,
  RestartSummary,
  ScopeConflict,
  SkillBindingConflict,
  SkillDetail,
  SkillEnvField,
  SkillSummary,
  SkillUploadConflict,
  UpdateTargetState,
  UpdatesResponse,
  ExecutionHubClient,
  ExecutionHubClientInput,
  ExecutionHubResponse,
  WorkflowTemplate,
} from '@shared/types'
import type { AgentModelTestRequest, AgentModelTestResult } from '@shared/agent-model-test'
import type {
  AssistantApproval,
  AssistantApprovalMode,
  AssistantAttachment,
  AssistantConversation,
  AssistantConversationSummary,
  AssistantModelsResponse,
  AssistantSseEvent,
  AssistantThinkingLevel,
} from '@shared/assistant'
import type { StudioUpdateJob, StudioUpdateStatus } from '@shared/updates/studio'

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export async function api<T = any>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json', ...(options?.headers ?? {}) },
    ...options,
  })
  const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` }))
  if (!response.ok) throw new ApiError(body.error || `HTTP ${response.status}`, response.status, typeof body.code === 'string' ? body.code : undefined)
  return body as T
}

function nodeAgentConfigPath(nodeId: string, providerId: string) {
  return `/api/execution-hub/nodes/${encodeURIComponent(nodeId)}/agents/${encodeURIComponent(providerId)}/config`
}

export const client = {
  overview: () => api<OverviewResponse>('/api/overview'),
  projectSummary: (name: string, signal?: AbortSignal) =>
    api<ProfileSummary>('/api/profile/' + encodeURIComponent(name) + '/summary', { signal }),
  projectActivity: (name: string, signal: AbortSignal) =>
    api<ProjectActivity>('/api/profile/' + encodeURIComponent(name) + '/activity', { signal }),
  projectEvents: (name: string, signal: AbortSignal) =>
    api<ProjectEvent[]>('/api/profile/' + encodeURIComponent(name) + '/events', { signal }),
  setPanelProxy: (enabled: boolean) =>
    api<{ ok: boolean; enabled: boolean }>('/api/panel-proxy', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  catalog: () => api<CatalogResponse>('/api/catalog'),
  conflicts: () => api<{ conflicts: ScopeConflict[] }>('/api/conflicts'),
  doctor: () => api<DoctorResponse>('/api/doctor'),
  platform: () => api<PlatformInfoResponse>('/api/platform'),
  localAgents: (checkUpdates = false) =>
    api<LocalAgentsResponse>(`/api/local-agents${checkUpdates ? '?checkUpdates=1' : ''}`),
  profileExecutors: () => api<{ executors: ProfileExecutorOption[] }>('/api/local-agents/profile-executors'),
  agentExecutionDefaults: (id: string) =>
    api<AgentDefaultsForm>(`/api/local-agents/${encodeURIComponent(id)}/execution-defaults`),
  saveAgentExecutionDefaults: (id: string, revision: string, values: AgentDefaultValues) =>
    api<AgentDefaultsSnapshot>(`/api/local-agents/${encodeURIComponent(id)}/execution-defaults`, {
      method: 'PUT', body: JSON.stringify({ revision, values }),
    }),
  previewProfileAgentDefaults: (name: string) =>
    api<ProfileAgentDefaultsPreview>(`/api/profile/${encodeURIComponent(name)}/agent-defaults`),
  syncProfileAgentDefaults: (name: string, confirmation: string) =>
    api<{ updated: boolean; unsupported: string[] }>(`/api/profile/${encodeURIComponent(name)}/agent-defaults`, {
      method: 'PUT', body: JSON.stringify({ confirmation }),
    }),
  executionHub: () => api<ExecutionHubResponse>('/api/execution-hub'),
  storageUsage: () => api<StorageOverviewResponse>('/api/storage'),
  scanStorageUsage: () => api<StorageOverviewResponse>('/api/storage/scan', { method: 'POST' }),
  scaffolds: () => api<{ scaffolds: ScaffoldSummary[] }>('/api/scaffolds'),
  scaffoldDetail: (id: string, lazy = false) =>
    api<{ scaffold: ScaffoldDetail }>(`/api/scaffolds/${encodeURIComponent(id)}${lazy ? '?lazy=1' : ''}`),
  scaffoldTree: (id: string, path = '') =>
    api<ScaffoldTreeResponse>(`/api/scaffolds/${encodeURIComponent(id)}/tree${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  scaffoldSearchFiles: (id: string, query: string) =>
    api<ScaffoldTreeResponse>(`/api/scaffolds/${encodeURIComponent(id)}/tree?q=${encodeURIComponent(query)}`),
  scaffoldFile: (id: string, path: string) =>
    api<ScaffoldFileContent>(`/api/scaffolds/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`),
  importScaffoldArchive: async (
    file: File,
    options: { conflictPolicy?: 'error' | 'overwrite' | 'rename'; newId?: string } = {},
  ) => {
    const qs = new URLSearchParams({
      filename: file.name,
      conflictPolicy: options.conflictPolicy ?? 'error',
    })
    if (options.newId) qs.set('newId', options.newId)
    const buffer = await file.arrayBuffer()
    const res = await fetch(`/api/scaffolds/import/archive?${qs.toString()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: buffer,
    })
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
    if (!res.ok) throw new ApiError(body.error || `HTTP ${res.status}`, res.status)
    return body as { scaffold: ScaffoldDetail }
  },
  importScaffoldGit: (input: {
    provider: 'github' | 'gitea'
    baseUrl?: string
    repo: string
    ref?: string
    subpath?: string
    identityRef?: string
    id?: string
    name?: string
    conflictPolicy?: 'error' | 'overwrite' | 'rename'
  }) => api<{ scaffold: ScaffoldDetail }>('/api/scaffolds/import/git', { method: 'POST', body: JSON.stringify(input) }),
  exportScaffold: (input: {
    sourceType: 'project' | 'directory'
    projectId?: string
    directory?: string
    id: string
    name?: string
    description?: string
    tags?: string[]
    templatizeToken?: string
    conflictPolicy?: 'error' | 'overwrite' | 'rename'
  }) => api<{ scaffold: ScaffoldDetail }>('/api/scaffolds/export', { method: 'POST', body: JSON.stringify(input) }),
  checkScaffoldTools: (id: string) =>
    api<{ tools: ScaffoldToolCheck[] }>(`/api/scaffolds/${encodeURIComponent(id)}/check-tools`, { method: 'POST' }),
  checkScaffoldUpdate: (id: string) =>
    api<ScaffoldUpdateCheckResult>(`/api/scaffolds/${encodeURIComponent(id)}/check-update`, { method: 'POST' }),
  syncScaffold: (id: string) =>
    api<{ scaffold: ScaffoldDetail }>(`/api/scaffolds/${encodeURIComponent(id)}/sync`, { method: 'POST' }),
  previewScaffold: (id: string, variables: Record<string, string>) =>
    api<ScaffoldPreviewResult>(`/api/scaffolds/${encodeURIComponent(id)}/preview`, {
      method: 'POST',
      body: JSON.stringify({ variables }),
    }),
  initializeScaffold: (id: string, input: {
    variables: Record<string, string>
    provider: 'github' | 'gitea'
    baseUrl?: string
    repo: string
    identityRef?: string
    defaultBranch?: string
    createDevBranch?: boolean
    commitMessage?: string
  }) => api<ScaffoldInitializeResult>(`/api/scaffolds/${encodeURIComponent(id)}/initialize`, {
    method: 'POST',
    body: JSON.stringify(input),
  }),
  deleteScaffold: (id: string) =>
    api<{ ok: boolean; id: string }>(`/api/scaffolds/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testNodeAgentModel: (nodeId: string, executorClientId: string, nodeIncarnation: string, providerId: string,
    input: AgentModelTestRequest, signal: AbortSignal) =>
    api<AgentModelTestResult>(
      `/api/execution-hub/nodes/${encodeURIComponent(nodeId)}/agents/${encodeURIComponent(providerId)}/model-test?${new URLSearchParams({ executorClientId, nodeIncarnation })}`,
      { method: 'POST', body: JSON.stringify(input), signal },
    ),
  nodeAgentConfig: (nodeId: string, executorClientId: string, providerId: string) =>
    api<NodeAgentConfigForm>(`${nodeAgentConfigPath(nodeId, providerId)}?${new URLSearchParams({ executorClientId })}`),
  saveNodeAgentConfig: (nodeId: string, executorClientId: string, providerId: string, input: NodeAgentConfigApply) =>
    api<NodeAgentConfigReceipt>(`${nodeAgentConfigPath(nodeId, providerId)}?${new URLSearchParams({ executorClientId })}`, {
      method: 'PUT', body: JSON.stringify(input),
    }),
  nodeAgentConfigOperation: (nodeId: string, executorClientId: string, providerId: string, operationId: string, baseRevision: string) =>
    api<NodeAgentConfigOperation>(`${nodeAgentConfigPath(nodeId, providerId)}/operations/${encodeURIComponent(operationId)}?${new URLSearchParams({ executorClientId, baseRevision })}`),
  createExecutionHubClient: (input: ExecutionHubClientInput) =>
    api<{ client: ExecutionHubClient }>('/api/execution-hub/clients', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  revokeExecutionHubClient: (id: string) =>
    api<{ ok: boolean }>(`/api/execution-hub/clients/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
  executionHubNodeAction: (nodeId: string, action: 'start' | 'restart' | 'stop') =>
    api<{ ok: boolean; result?: unknown; error?: string }>(
      `/api/execution-hub/nodes/${encodeURIComponent(nodeId)}/${action}`,
      { method: 'POST' },
    ),
  executionHubNodeSelfUpdate: (
    nodeId: string,
    body: { action: 'check'; refresh?: boolean } | { action: 'apply'; version?: string; registry?: string },
  ) =>
    api<{ ok: boolean; result?: unknown; error?: string }>(
      `/api/execution-hub/nodes/${encodeURIComponent(nodeId)}/self-update`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  studioServerSettings: () => api<StudioServerSettingsResponse>('/api/server-settings'),
  portForwardSettings: () => api<PortForwardSettingsResponse>('/api/port-forward-settings'),
  savePortForwardSettings: (input: PortForwardSettings) =>
    api<PortForwardSettingsResponse>('/api/port-forward-settings', { method: 'PUT', body: JSON.stringify(input) }),
  saveStudioServerSettings: (input: StudioServerSettings) =>
    api<StudioServerSettingsResponse>('/api/server-settings', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  accessToken: () => api<StudioAccessTokenResponse>('/api/access-token'),
  saveAccessToken: (token: string) =>
    api<StudioAccessTokenResponse>('/api/access-token', {
      method: 'PUT',
      body: JSON.stringify({ token }),
    }),
  resetAccessToken: () =>
    api<StudioAccessTokenResponse>('/api/access-token/reset', {
      method: 'POST',
    }),
  mcpTokens: (includeRevoked = false) =>
    api<{ tokens: StudioMcpTokenSummary[] }>(`/api/mcp/tokens${includeRevoked ? '?all=1' : ''}`),
  createMcpToken: (label: string, scope: StudioMcpTokenScope) =>
    api<StudioMcpTokenCreateResponse>('/api/mcp/tokens', {
      method: 'POST',
      body: JSON.stringify({ label, scope }),
    }),
  revokeMcpToken: (id: string) =>
    api<{ token: StudioMcpTokenSummary }>(`/api/mcp/tokens/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  assistantModels: () => api<AssistantModelsResponse>('/api/assistant/models'),
  assistantConversations: () =>
    api<{ conversations: AssistantConversationSummary[] }>('/api/assistant/conversations'),
  createAssistantConversation: (title?: string, modelKey?: string) =>
    api<AssistantConversation>('/api/assistant/conversations', {
      method: 'POST',
      body: JSON.stringify({ title, modelKey }),
    }),
  assistantConversation: (id: string) =>
    api<AssistantConversation>(`/api/assistant/conversations/${encodeURIComponent(id)}`),
  deleteAssistantConversation: (id: string) =>
    api<{ ok: boolean }>(`/api/assistant/conversations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  decideAssistantApproval: (id: string, decision: 'approve' | 'reject') =>
    api<{ approval: AssistantApproval; conversation: AssistantConversation }>(
      `/api/assistant/approvals/${encodeURIComponent(id)}/decide`,
      { method: 'POST', body: JSON.stringify({ decision }) },
    ),
  stopAssistantRun: (id: string) =>
    api<{ ok: boolean }>(`/api/assistant/conversations/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),
  compactAssistantConversation: (id: string, modelKey?: string) =>
    api<AssistantConversation>(`/api/assistant/conversations/${encodeURIComponent(id)}/compact`, {
      method: 'POST',
      body: JSON.stringify({ modelKey }),
    }),
  streamAssistantChat: async (
    conversationId: string,
    payload: {
      message: string
      modelKey?: string
      thinkingLevel?: AssistantThinkingLevel
      approvalMode?: AssistantApprovalMode
      contextWindow?: number
      autoCompact?: boolean
      attachments?: AssistantAttachment[]
      truncateFromMessageId?: string
      currentRoute?: string
    },
    onEvent: (event: AssistantSseEvent) => void,
    signal: AbortSignal,
  ) => {
    const response = await fetch(`/api/assistant/conversations/${encodeURIComponent(conversationId)}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(payload),
      signal,
    })
    if (!response.ok || !response.body) {
      const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` }))
      throw new ApiError(body.error || `HTTP ${response.status}`, response.status)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const chunks = buffer.split('\n\n')
      buffer = chunks.pop() ?? ''
      for (const chunk of chunks) {
        const dataLine = chunk
          .split('\n')
          .find((line) => line.startsWith('data:'))
        if (!dataLine) continue
        const jsonText = dataLine.slice(5).trim()
        if (!jsonText) continue
        onEvent(JSON.parse(jsonText) as AssistantSseEvent)
      }
    }
  },
  assistantDispatches: (conversationId?: string, projectId?: string) => {
    const qs = new URLSearchParams()
    if (conversationId) qs.set('conversationId', conversationId)
    if (projectId) qs.set('projectId', projectId)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return api<{ dispatches: import('@shared/assistant').AssistantDispatchRecord[] }>(
      `/api/assistant/dispatches${suffix}`,
    )
  },
  enableStudioSource: (projectId: string) =>
    api<{
      ok: boolean
      projectId: string
      overlayEnabled: boolean
      configured: boolean
      needsRestart: boolean
      message: string
    }>(`/api/assistant/projects/${encodeURIComponent(projectId)}/enable-studio-source`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  disableStudioSource: (projectId: string) =>
    api<{
      ok: boolean
      projectId: string
      overlayEnabled: boolean
      configured: boolean
      needsRestart: boolean
      message: string
    }>(`/api/assistant/projects/${encodeURIComponent(projectId)}/disable-studio-source`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  assistantImConfig: () =>
    api<{
      config: import('@shared/assistant').AssistantImConfig
      statuses: import('@shared/assistant').AssistantImChannelStatus[]
      conflicts: Array<{ kind: string; projectId: string; detail: string }>
      feishuIdentities: Array<{ id: string; label: string; appId: string | null; botReady: boolean }>
    }>('/api/assistant/im/config'),
  saveAssistantImConfig: (config: import('@shared/assistant').AssistantImConfig) =>
    api<{
      config: import('@shared/assistant').AssistantImConfig
      statuses: import('@shared/assistant').AssistantImChannelStatus[]
      conflicts: Array<{ kind: string; projectId: string; detail: string }>
      feishuIdentities: Array<{ id: string; label: string; appId: string | null; botReady: boolean }>
    }>('/api/assistant/im/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  restartAssistantImFeishu: () =>
    api<{ status: import('@shared/assistant').AssistantImChannelStatus }>(
      '/api/assistant/im/feishu/restart',
      { method: 'POST', body: JSON.stringify({}) },
    ),
  probeLocalAgent: (id: LocalAgentId, checkUpdate = false, restartIdle = true) =>
    api<LocalAgentActionResult>(`/api/local-agents/${encodeURIComponent(id)}/probe`, {
      method: 'POST',
      body: JSON.stringify({ checkUpdate, restartIdle }),
    }),
  testLocalAgentModel: (id: LocalAgentId, input: AgentModelTestRequest, signal: AbortSignal) =>
    api<AgentModelTestResult>(`/api/local-agents/${encodeURIComponent(id)}/model-test`, {
      method: 'POST', body: JSON.stringify(input), signal,
    }),
  installLocalAgent: (id: LocalAgentId, restartIdle = true) =>
    api<LocalAgentActionResult>(`/api/local-agents/${encodeURIComponent(id)}/install`, {
      method: 'POST',
      body: JSON.stringify({ restartIdle }),
    }),
  upgradeLocalAgent: (id: LocalAgentId, restartIdle = true) =>
    api<LocalAgentActionResult>(`/api/local-agents/${encodeURIComponent(id)}/upgrade`, {
      method: 'POST',
      body: JSON.stringify({ restartIdle }),
    }),
  uninstallLocalAgent: (id: LocalAgentId, restartIdle = true) =>
    api<LocalAgentActionResult>(`/api/local-agents/${encodeURIComponent(id)}/uninstall`, {
      method: 'POST',
      body: JSON.stringify({ restartIdle }),
    }),
  configureLocalAgent: (id: LocalAgentId, input: LocalAgentConfigInput) =>
    api<LocalAgentActionResult>(`/api/local-agents/${encodeURIComponent(id)}/config`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  previewLocalAgent: (id: LocalAgentId, input: LocalAgentConfigInput) =>
    api<LocalAgentConfigPreview>(`/api/local-agents/${encodeURIComponent(id)}/preview`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  restoreLocalAgent: (id: LocalAgentId, backupId: string, restartIdle = true) =>
    api<LocalAgentActionResult>(`/api/local-agents/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ backupId, restartIdle }),
    }),
  identity: (fresh = false) => api<IdentityResponse>(`/api/identity${fresh ? '?fresh=1' : ''}`),
  identitySummary: () => api<IdentityResponse>('/api/identity/summary'),
  market: (q = '', limit = 40) =>
    api<MarketResponse>(`/api/market?q=${encodeURIComponent(q)}&limit=${limit}`),
  feishuChats: (identityRef?: string | null) =>
    api<FeishuChatsResponse>(
      `/api/feishu/chats${identityRef ? `?id=${encodeURIComponent(identityRef)}` : ''}`,
    ),
  feishuUsers: (identityRef?: string | null, chatIds?: string[]) => {
    const qs = new URLSearchParams()
    if (identityRef) qs.set('id', identityRef)
    if (chatIds?.length) qs.set('chatIds', chatIds.join(','))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return api<{ ok: boolean; users: { id: string; name: string; chatName?: string }[]; error?: string }>(
      `/api/feishu/users${suffix}`,
    )
  },
  dingtalkChats: () => api<FeishuChatsResponse>('/api/dingtalk/chats'),
  dingtalkUsers: () => api<{ ok: boolean; users: { id: string; name: string }[] }>('/api/dingtalk/users'),
  discoverDingtalkChat: (identityRef?: string | null) =>
    api<{ ok: boolean; chat?: FeishuChat; user?: { id: string; name: string }; error?: string }>(
      '/api/dingtalk/discover',
      { method: 'POST', body: JSON.stringify(identityRef ? { identityRef } : {}) },
    ),
  feishuProbe: (identityRef?: string | null) =>
    api<FeishuProbeResponse>(
      `/api/feishu/probe${identityRef ? `?id=${encodeURIComponent(identityRef)}` : ''}`,
    ),
  dingtalkProbe: (identityRef?: string | null) =>
    api<{ ok: boolean; clientId: string | null; detail: string }>(
      `/api/dingtalk/probe${identityRef ? `?id=${encodeURIComponent(identityRef)}` : ''}`,
    ),

  saveGithubToken: (token: string, identityRef?: string, label?: string) =>
    api<{ id: string; ok: boolean; detail: string }>('/api/identity/github', {
      method: 'POST',
      body: JSON.stringify({ token, identityRef, label }),
    }),
  deleteGithubIdentity: (id: string) =>
    api<{ deleted: string }>(`/api/identity/github?id=${encodeURIComponent(id)}`, { method: 'DELETE' }),
  checkGithubRepo: (repo: string, identityRef?: string | null) =>
    api<{ ok: boolean; push: boolean; repo: string; detail: string }>('/api/github/check-repo', {
      method: 'POST',
      body: JSON.stringify({ repo, identityRef }),
    }),
  checkRepository: (payload: {
    provider: 'github' | 'gitea'
    baseUrl?: string
    repo: string
    token?: string
    identityRef?: string
  }) => api<any>('/api/repository/check', { method: 'POST', body: JSON.stringify(payload) }),
  saveGiteaIdentity: (payload: { baseUrl: string; token?: string; clear?: boolean; id?: string }) =>
    api<any>('/api/identity/gitea', { method: 'POST', body: JSON.stringify(payload) }),
  startGithubDevice: (identityRef?: string, label?: string) =>
    api<DeviceFlowState>('/api/identity/github/device', {
      method: 'POST',
      body: JSON.stringify({ identityRef, label }),
    }),
  githubDeviceStatus: (id: string) => api<DeviceFlowState>(`/api/identity/github/device/${id}`),
  cancelGithubDevice: (id: string) => api(`/api/identity/github/device/${id}`, { method: 'DELETE' }),

  saveFeishuApp: (appId: string, appSecret: string, identityRef?: string, label?: string) =>
    api<{ id: string; ok: boolean; labelOnly?: boolean; detail: string }>('/api/identity/feishu', {
      method: 'POST',
      body: JSON.stringify({ appId, appSecret, identityRef, label }),
    }),
  deleteFeishuIdentity: (id: string) =>
    api<{ deleted: string }>(`/api/identity/feishu?id=${encodeURIComponent(id)}`, { method: 'DELETE' }),
  saveDingtalkApp: (clientId: string, clientSecret: string, identityRef?: string, label?: string) =>
    api<{
      saved: boolean
      ok: boolean
      id: string
      clientId: string
      detail: string
      synced: string[]
      unsynced: string[]
    }>('/api/identity/dingtalk', {
      method: 'POST',
      body: JSON.stringify({ clientId, clientSecret, identityRef, label }),
    }),
  deleteDingtalkIdentity: (id: string) =>
    api<{ deleted: string }>(`/api/identity/dingtalk?id=${encodeURIComponent(id)}`, { method: 'DELETE' }),
  startFeishuDevice: (identityRef?: string, label?: string) =>
    api<DeviceFlowState>('/api/identity/feishu/device', {
      method: 'POST',
      body: JSON.stringify({ identityRef, label }),
    }),
  feishuDeviceStatus: (id: string) => api<DeviceFlowState>(`/api/identity/feishu/device/${id}`),
  cancelFeishuDevice: (id: string) => api(`/api/identity/feishu/device/${id}`, { method: 'DELETE' }),

  validatePlugins: (specs: string[]) =>
    api<{ checks: any[] }>('/api/plugin/validate', { method: 'POST', body: JSON.stringify({ specs }) }),
  downloadPlugins: (specs: string[], source = 'manual') =>
    api<any>('/api/plugin/download', { method: 'POST', body: JSON.stringify({ specs, source }) }),
  checkPluginUpdate: (name: string) =>
    api<PluginUpdateCheckResponse>('/api/plugin/check-update', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  updatePlugin: (name: string, version?: string) =>
    api<PluginUpdateApplyResponse>('/api/plugin/update', {
      method: 'POST',
      body: JSON.stringify({ name, version }),
    }),
  removePlugin: (name: string) =>
    api('/api/plugin/remove', { method: 'POST', body: JSON.stringify({ name }) }),
  setMarketIndexes: (indexes: string[]) =>
    api('/api/catalog/market', { method: 'POST', body: JSON.stringify({ indexes }) }),

  saveDefaultModel: (provider: string, model: string, restart = false) =>
    api<{ saved: boolean; provider: string; model: string } & RestartSummary>('/api/models', {
      method: 'POST',
      body: JSON.stringify({ provider, model, restart }),
    }),
  /** `providers`: shared providers to sync to `profile`; null syncs all; omit to keep the current choice. */
  syncModels: (profile?: string, providers?: string[] | null) =>
    api<RestartSummary & { providers?: string[] | null }>('/api/models/sync', {
      method: 'POST',
      body: JSON.stringify(profile ? (providers === undefined ? { profile } : { profile, providers }) : {}),
    }),
  saveProvider: (provider: any, key: string, restart = false) =>
    api<any & RestartSummary>('/api/provider', {
      method: 'POST',
      body: JSON.stringify({ provider, key, restart }),
    }),
  removeProvider: (name: string, restart = false) =>
    api<any & RestartSummary>('/api/provider/remove', {
      method: 'POST',
      body: JSON.stringify({ name, restart }),
    }),
  fetchProviderModels: (payload: { baseURL: string; apiKeyEnv: string; key: string; api: string }) =>
    api<{ models: string[]; errors: string[]; keySource: string }>('/api/provider/models', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testProviderModel: (provider: string, model: string) =>
    api<import('@shared/types').ProviderModelTestResult>('/api/provider/test-model', {
      method: 'POST', body: JSON.stringify({ provider, model }),
    }),

  startCreateProfile: (payload: any) =>
    api<{ id: string }>('/api/profile/jobs', { method: 'POST', body: JSON.stringify(payload) }),
  previewRepositoryMigration: (name: string, payload: any) =>
    api<any>(`/api/profile/${encodeURIComponent(name)}/repository-migration-preview`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  readCreateJob: (id: string) => api<CreateJobState>(`/api/profile/jobs/${id}`),
  profileDetail: (name: string) =>
    api<ProfileDetailResponse>(`/api/profile/${encodeURIComponent(name)}/detail`),
  profileDoctor: (name: string) => api<DoctorResponse>(`/api/profile/${encodeURIComponent(name)}/doctor`),
  profileRepositoryCapabilities: (name: string, provider?: 'github' | 'gitea') =>
    api<any>(
      `/api/profile/${encodeURIComponent(name)}/repository-capabilities${provider ? `?provider=${provider}` : ''}`,
    ),
  profileSource: (name: string) =>
    api<ProfileSourceResponse>(`/api/profile/${encodeURIComponent(name)}/source`),
  saveProfileSource: (name: string, payload: any) =>
    api<ProfileSourceSaveResponse>(`/api/profile/${encodeURIComponent(name)}/source`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  saveFeishuSync: (name: string, syncChat: string, revision: number) =>
    api<any>(`/api/profile/${encodeURIComponent(name)}/feishu-sync`, {
      method: 'POST',
      body: JSON.stringify({ syncChat, revision }),
    }),
  saveSourceAllowed: (
    name: string,
    sourceId: string,
    allowed: { id: string; name?: string }[],
    revision?: number,
  ) =>
    api<{ allowed: { id: string; name?: string }[]; saved: boolean }>(
      `/api/profile/${encodeURIComponent(name)}/source-allowed`,
      {
        method: 'POST',
        body: JSON.stringify({ sourceId, allowed, revision }),
      },
    ),
  profileService: (name: string, action: 'start' | 'stop' | 'restart' | 'status') =>
    api<{ ok: boolean; error?: string; output?: string; state?: string; skipped?: boolean }>(
      `/api/profile/${encodeURIComponent(name)}/service`,
      {
        method: 'POST',
        body: JSON.stringify({ action }),
      },
    ),
  syncProfilePlugins: (name: string) =>
    api<{ ok: boolean; specs?: string[]; output?: string }>(
      `/api/profile/${encodeURIComponent(name)}/plugins`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    ),
  removeProfile: (name: string, confirm: string) =>
    api<{ archived: string }>(`/api/profile/${encodeURIComponent(name)}/remove`, {
      method: 'POST',
      body: JSON.stringify({ confirm }),
    }),
  saveProfileModel: (name: string, provider: string, model: string) =>
    api(`/api/profile/${encodeURIComponent(name)}/model`, {
      method: 'POST',
      body: JSON.stringify({ provider, model }),
    }),
  saveProfileAlias: (name: string, alias: string) =>
    api(`/api/profile/${encodeURIComponent(name)}/alias`, {
      method: 'POST',
      body: JSON.stringify({ alias }),
    }),
  profileLogs: (name: string, file?: string) =>
    api<ProfileLogsResponse>(
      `/api/profile/${encodeURIComponent(name)}/logs${file ? `?file=${encodeURIComponent(file)}` : ''}`,
    ),
  pruneArchive: (days = 7) =>
    api<{ removed: number; kept: number; days: number }>('/api/archive/prune', {
      method: 'POST',
      body: JSON.stringify({ days }),
    }),
  updates: (fresh = false) => api<UpdatesResponse>(`/api/updates${fresh ? '?fresh=1' : ''}`),
  studioUpdateCheck: (fresh = false, signal?: AbortSignal) =>
    api<UpdateTargetState>(`/api/updates/studio/check${fresh ? '?fresh=1' : ''}`, { signal }),
  studioUpdateStatus: (signal?: AbortSignal) => api<StudioUpdateStatus>('/api/updates/studio', { signal }),
  applyStudioUpdate: (tag: string, stopAndRestore = false) =>
    api<StudioUpdateJob>('/api/updates/studio/apply', {
      method: 'POST',
      body: JSON.stringify({ tag, stopAndRestore }),
    }),
  retryStudioRestore: () =>
    api<StudioUpdateJob>('/api/updates/studio/retry-restore', {
      method: 'POST',
    }),
  restartStudioUpdate: (id: string) =>
    api<{ ok: boolean }>('/api/updates/studio/restart', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  startBootstrap: (options: { withLark?: boolean; withBrowser?: boolean; upgradeNode?: boolean }) =>
    api<BootstrapJobState>('/api/bootstrap/init', {
      method: 'POST',
      body: JSON.stringify(options),
    }),
  readBootstrapJob: (id: string) => api<BootstrapJobState>(`/api/bootstrap/jobs/${id}`),
  latestBootstrapJob: () => api<{ job: BootstrapJobState | null }>('/api/bootstrap/latest'),
  proxyConfig: () => api<ProxyConfigResponse>('/api/proxy'),
  saveProxyConfig: (payload: { url?: string; noProxy?: string }) =>
    api<ProxyConfigResponse>('/api/proxy', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testProxy: (url?: string) =>
    api<ProxyTestResponse>('/api/proxy/test', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),

  skills: () => api<{ skills: SkillSummary[] }>('/api/skills'),
  skillDetail: (id: string) => api<{ skill: SkillDetail }>(`/api/skills/${encodeURIComponent(id)}`),
  createSkillWithFiles: (payload: {
    id: string
    files: { path: string; content: string }[]
    dirs?: string[]
  }) =>
    api<{ skill: SkillDetail }>('/api/skills/create', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  batchDeleteSkills: (ids: string[]) =>
    api<{ deleted: string[]; unlinkedProfiles: string[] }>('/api/skills/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
  createSkillDir: (id: string, path: string) =>
    api<{ created: string }>(`/api/skills/${encodeURIComponent(id)}/mkdir`, {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  deleteSkillEntry: (id: string, path: string) =>
    api<{ deleted: string }>(`/api/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
    }),
  createSkillScaffold: (payload: {
    id: string
    name?: string
    description: string
    env?: SkillEnvField[]
    skillMdBody?: string
    withSampleScript?: boolean
  }) =>
    api<{ skill: SkillDetail }>('/api/skills/scaffold', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  uploadSkill: async (
    file: File,
    opts?: { conflictPolicy?: 'error' | 'overwrite' | 'rename'; newId?: string },
  ): Promise<{ ok: true; skill: SkillDetail } | SkillUploadConflict> => {
    const qs = new URLSearchParams({ filename: file.name })
    if (opts?.conflictPolicy) qs.set('conflictPolicy', opts.conflictPolicy)
    if (opts?.newId) qs.set('newId', opts.newId)
    const response = await fetch(`/api/skills/upload?${qs.toString()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
    return data
  },
  deleteSkill: (id: string) =>
    api<{ deleted: string; unlinkedProfiles: string[] }>(`/api/skills/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  readSkillFile: (id: string, path: string, signal?: AbortSignal) =>
    api<{ path: string; content: string }>(
      `/api/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
      signal ? { signal } : undefined,
    ),
  saveSkillFile: (id: string, path: string, content: string) =>
    api<{ saved: string }>(`/api/skills/${encodeURIComponent(id)}/file`, {
      method: 'PUT',
      body: JSON.stringify({ path, content }),
    }),
  checkSkillConflicts: (payload: { profileName?: string; skills: string[]; cloneDir?: string }) =>
    api<{ conflicts: SkillBindingConflict[] }>('/api/skills/check-conflicts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  mcps: () => api<{ mcps: McpSummary[] }>('/api/mcps'),
  saveMcp: (payload: Partial<McpServerDefinition> & { id: string }) =>
    api<{ mcp: McpSummary; syncedProfiles: string[] }>('/api/mcps/save', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  importMcps: (raw: unknown) =>
    api<{ imported: McpSummary[] }>('/api/mcps/import', {
      method: 'POST',
      body: JSON.stringify(typeof raw === 'string' ? { raw } : raw),
    }),
  deleteMcp: (id: string) =>
    api<{ deleted: string; unlinkedProfiles: string[] }>(`/api/mcps/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  batchDeleteMcps: (ids: string[]) =>
    api<{ deleted: string[]; unlinkedProfiles: string[] }>('/api/mcps/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
  testMcp: (payload: {
    mcp?: Partial<McpServerDefinition> & { id?: string }
    mcpId?: string
    profileName?: string
    envValues?: Record<string, string>
    envRefs?: Record<string, string>
    sharedEnv?: ProfileSharedVar[]
    clearSecrets?: string[]
  }) =>
    api<McpTestResult>('/api/mcps/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  templates: () => api<{ templates: WorkflowTemplate[] }>('/api/templates'),
  saveTemplate: (payload: Partial<WorkflowTemplate> & { id: string }) =>
    api<{ template: WorkflowTemplate }>('/api/templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteTemplate: (id: string) =>
    api<{ deleted: string }>(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  batchDeleteTemplates: (ids: string[]) =>
    api<{ deleted: string[]; skippedBuiltins: string[] }>('/api/templates/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),

  profileReleaseWorkflow: (name: string) =>
    api<ReleaseWorkflowView>(`/api/profile/${encodeURIComponent(name)}/release-workflow`),
  saveProfileReleaseWorkflow: (
    name: string,
    payload: { baseRevision: string; override: ReleaseWorkflow | null },
  ) =>
    api<ReleaseWorkflowView>(`/api/profile/${encodeURIComponent(name)}/release-workflow`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  profileSharedEnv: (name: string) =>
    api<{ sharedEnv: ProfileSharedVar[] }>(`/api/profile/${encodeURIComponent(name)}/shared-env`),
  saveProfileSharedEnv: (
    name: string,
    payload: {
      sharedEnv: ProfileSharedVar[]
      restart?: boolean
    },
  ) =>
    api<{
      sharedEnv: ProfileSharedVar[]
      envChanged: boolean
      mcpJsonChanged: boolean
      restarted: boolean
    }>(`/api/profile/${encodeURIComponent(name)}/shared-env`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  profileSkills: (name: string) =>
    api<ProfileSkillsResponse>(`/api/profile/${encodeURIComponent(name)}/skills`),
  saveProfileSkills: (
    name: string,
    payload: {
      skills: string[]
      skillEnv?: Record<string, Record<string, string>>
      skillEnvRefs?: Record<string, Record<string, string>>
      sharedEnv?: ProfileSharedVar[]
      clearSecrets?: Record<string, string[]>
      skipConflictIds?: string[]
      executorType?: ExecutorKind
      templateId?: string | null
      restart?: boolean
    },
  ) =>
    api<{ skills: string[]; envChanged: boolean; skippedRepoLinks: string[]; restarted: boolean }>(
      `/api/profile/${encodeURIComponent(name)}/skills`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  profileMcps: (name: string) => api<ProfileMcpsResponse>(`/api/profile/${encodeURIComponent(name)}/mcps`),
  saveProfileMcps: (
    name: string,
    payload: {
      mcps: string[]
      mcpEnv?: Record<string, Record<string, string>>
      mcpEnvRefs?: Record<string, Record<string, string>>
      sharedEnv?: ProfileSharedVar[]
      clearSecrets?: Record<string, string[]>
      executorType?: ExecutorKind
      restart?: boolean
    },
  ) =>
    api<{
      mcps: string[]
      envChanged: boolean
      overlayChanged: boolean
      mcpJsonChanged?: boolean
      skippedRepoMcpLink: boolean
      restarted: boolean
    }>(`/api/profile/${encodeURIComponent(name)}/mcps`, { method: 'POST', body: JSON.stringify(payload) }),
  applyProfileTemplate: (
    name: string,
    payload: {
      templateId?: string | null
      reviewGate?: boolean
      baseBranch?: string
      branchPrefix?: string
      linkNodeModules?: boolean
      deliveryPrompt?: string
      applySkills?: boolean
      applyMcps?: boolean
    },
  ) =>
    api<{
      ok: boolean
      reviewGate: boolean
      prepare: string
      deliveryApplied: boolean
      baseBranch: string
      needRestart?: boolean
    }>(`/api/profile/${encodeURIComponent(name)}/apply-template`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  }
}
