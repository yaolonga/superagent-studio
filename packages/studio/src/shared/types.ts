import type { ReleaseWorkflow } from './release-workflow.js'
import type { RepositoryRef } from './repositories.js'
export type { ReleaseWorkflow } from './release-workflow.js'

/** Shared API types between the Node control-plane server and the React web UI. */

/** 插件工单巡检的只读摘要。无工单正文、诊断、执行参数或用户标识。 */
export interface TicketWatchdogSummary {
  intervalMinutes: number
  lastPatrolAt: string | null
  activeIncidents: number
  pendingEffects: number
  oldestPendingAt: string | null
}

export interface ProfileHealth {
  state: string
  detail?: string
  setup?: string | null
  github?: string | null
  feishu?: string | null
  dingtalk?: string | null
  sources?: Record<string, string | null>
  paused?: boolean
  /** 仅代表当前插件进程已完整执行的调度轮次。旧插件可能不提供。 */
  lastPassAt?: string | null
  watchdog?: TicketWatchdogSummary
  componentErrors?: string[]
  master?: string | null
  running?: number
  errors?: string[]
}

export const PROFILE_WATCHDOG_LABELS = {
  healthy: '调度正常',
  verifying: '等待新的调度心跳',
  starting: '等待首轮调度',
  paused: '业务已暂停',
  setup: '等待完成配置',
  component: '组件异常，请检查插件状态',
  unavailable: '无法确认进程或插件状态',
  missingHeartbeat: '未收到调度心跳，请检查插件版本和启动日志',
  clockSkew: '心跳时间超前于本机时钟，请检查系统/WSL 时间同步',
  stalled: '主循环心跳停滞，请检查运行日志',
  patrolStalled: '主循环有心跳，工单巡检已超期，请检查插件日志',
  conflict: '存在多个进程或端口已被占用',
  recovering: '进程已退出，正在恢复',
  backoff: '进程未恢复，等待下次尝试',
  exhausted: '自动恢复次数已用尽，请排查后手动启动',
} as const
export type ProfileWatchdogState = keyof typeof PROFILE_WATCHDOG_LABELS

export interface ProfileWatchdogIncident {
  id: string
  cause: ProfileWatchdogState
  openedAt: number
}

/** 仅公开运维事实，不透传原始脚本输出、面板地址、认证信息或内部锁。时间为毫秒。 */
export interface ProfileWatchdogStatus {
  state: ProfileWatchdogState
  checkedAt: number
  lastPassAt: number | null
  attempts: number
  nextAttemptAt: number | null
  incident: ProfileWatchdogIncident | null
  lastRecovery: (ProfileWatchdogIncident & { recoveredAt: number }) | null
}

export function isProfileUp(state?: string | null): boolean {
  if (!state) return false
  return state === 'ready' || state === 'paused' || state === 'starting' || state === 'running' || state.startsWith('http ')
}

export interface ProfileModel {
  provider: string
  model: string
}

export interface ProfileSummary {
  name: string
  alias: string | null
  orphan: boolean
  port?: number
  panelUrl: string | null
  directPanelUrl?: string | null
  feishu: boolean
  dingtalk: boolean
  enabledSources?: Record<string, boolean>
  repo: string | null
  repository?: RepositoryRef | null
  branch: string | null
  allow: string | null
  baseClone: string | null
  model: ProfileModel | null
  /** Shared providers synced to this profile; null means all of them. */
  providers: string[] | null
  plugins: number
  bundles: number
  health: ProfileHealth
  watchdog?: ProfileWatchdogStatus
  desired?: 'running' | 'stopped'
  stopUnconfirmed?: boolean
  watchdogUnavailable?: boolean
}

export interface SharedModelsInfo {
  provider: string | null
  model: string | null
  providers: string[]
}

export interface OverviewResponse {
  runtime: string
  port: number
  panelProxyEnabled?: boolean
  bindHosts?: string[]
  models: SharedModelsInfo
  profiles: ProfileSummary[]
}

export interface ProviderConfig {
  name: string
  displayName: string
  baseURL: string | null
  apiKeyEnv: string | null
  api: string
  models: string[]
  keyConfigured?: boolean
}

export interface ProviderModelTestResult {
  ok: boolean
  model: string
  durationMs: number
  keySource: 'env.local' | 'none'
  message: string
}

export interface ProvidersState {
  default: { provider: string; model: string | null } | null
  providers: ProviderConfig[]
}

export interface DownloadedPlugin {
  name: string
  version: string
  spec: string
  title: string
  source: string
  note: string
  core: boolean
  present: boolean
}

export interface CatalogResponse {
  catalog: {
    version: number
    downloaded: DownloadedPlugin[]
    market: { indexes: string[]; updatedAt?: string }
    updatedAt: string | null
  }
  downloaded: DownloadedPlugin[]
  providers: ProvidersState
  catalogPath: string
  storePath: string
  defaultIndex: string
}

export interface MarketItem {
  name: string
  title: string
  description: string
  latest: string | null
  spec: string
  author: string | null
  homepage: string | null
  index: string
  downloaded: boolean
  library: 'core' | 'preset' | 'store' | null
}

export interface MarketResponse {
  indexes: string[]
  total: number
  results: MarketItem[]
  errors: string[]
}

export interface ScopeConflict {
  kind: 'repo' | 'clone' | 'port' | `${string}-chat` | `${string}-broad` | `${string}-direct`
  value: string | number
  profiles: string[]
}

export interface CheckItem {
  id: string
  title: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
  hint?: string
}

export interface DoctorResponse {
  checkedAt: string
  summary: { ok: number; warn: number; fail: number }
  checks: CheckItem[]
}

export interface GithubIdentitySummary {
  id: string
  label: string
  loggedIn: boolean
  login: string | null
  cliPath: string
  isDefault: boolean
}

export interface FeishuIdentitySummary {
  id: string
  label: string
  configured: boolean
  appId: string | null
  botReady: boolean
  strictMode: string | null
  cliPath: string
  isDefault: boolean
}

export interface DingtalkIdentitySummary {
  id: string
  label: string
  configured: boolean
  clientId: string | null
  isDefault: boolean
}

export interface IdentityResponse {
  github: {
    loggedIn: boolean
    login: string | null
    detail: string
  }
  feishu: {
    configured: boolean
    appId: string | null
    botReady: boolean
    strictMode: string | null
    detail: string
  }
  dingtalk: {
    configured: boolean
    clientId: string | null
  }
  githubList?: GithubIdentitySummary[]
  feishuList?: FeishuIdentitySummary[]
  dingtalkList?: DingtalkIdentitySummary[]
  repositories?: {
    provider: 'gitea' | 'github'
    id: string
    baseUrl: string
    login: string | null
    configured: boolean
  }[]
}

export interface DeviceFlowState {
  id?: string
  status: 'starting' | 'pending' | 'done' | 'error' | 'unknown'
  code?: string | null
  url?: string | null
  qr?: string
  output?: string
  detail?: string
}

export interface FeishuChat {
  chatId: string
  name: string
  members: number | null
}

export interface FeishuChatsResponse {
  ok: boolean
  chats: FeishuChat[]
  error?: string
  code?: number | null
  next?: string | null
}

export interface FeishuProbeResponse {
  ok: boolean
  botOk: boolean
  historyOk: boolean | null
  appId?: string | null
  chats?: number
  code?: number | null
  error?: string
  hint?: string
  note?: string
  requiredScopes?: { scope: string; why: string }[]
  requiredEvents?: string[]
}

export interface PlatformInfoResponse {
  inWsl: boolean
  distro: string | null
  platform: string
  runtime: string
  nodeRuntime: { installed: boolean; version: string | null; target: string | null; canUpgrade: boolean }
  steps: { id: string; title: string; done: boolean; hint: string }[]
  binaries: { bin: string; ok: boolean }[]
  checks: { id: string; label: string; value: string; ok: boolean }[]
}

export interface CreateJobStep {
  key: string
  title: string
  status: 'pending' | 'active' | 'done' | 'failed'
}

export interface CreateJobFailure {
  stage: string
  line: number | null
  command: string | null
  exitCode: number | null
}

export interface CreateJobState {
  id?: string
  name?: string
  status: 'running' | 'done' | 'failed' | 'unknown'
  steps?: CreateJobStep[]
  log?: string
  error?: string | null
  warning?: string
  result?: unknown
  failure?: CreateJobFailure
  startedAt?: string
  finishedAt?: string | null
}

export interface ProfileDetailResponse {
  name: string
  alias: string | null
  port?: number
  feishu: boolean
  dingtalk: boolean
  panelUrl: string | null
  directPanelUrl?: string | null
  repo: string | null
  repository?: RepositoryRef | null
  branch: string | null
  allow: string | null
  clone: string | null
  model: ProfileModel | null
  dependencies: Record<string, string>
  bundles: string[]
  state: any
  settings: any
  sources: any
  error: string | null
}

export interface RepositoryCapabilitiesResponse {
  installed: boolean
  supported: boolean
  provider: 'github' | 'gitea'
  canRead: boolean
  canPush: boolean
  revision: number | null
  detail: string
  fields: string[]
  facts: Record<string, unknown>
  subpathSupported: boolean
}

export interface ProfileSourceSaveResponse {
  saved: true
  restarted: boolean
  pendingRestart: boolean
  warning?: string
  disabled?: boolean
  sources?: ProfileSourceResponse['sources']
}

export interface ProjectSourceMeta {
  identityRef?: string | null
  chats?: { chatId: string; name?: string; listen?: string }[]
  directMessages?: boolean
  otherChats?: string
}

export interface ProfileSourceResponse {
  sources: { id: string; enabled: boolean; revision: number }[]
  project: {
    alias?: string | null
    allow?: string
    clone?: string
    repository?: RepositoryRef | null
    model?: ProfileModel | null
    providers?: string[] | null
    feishu?: (ProjectSourceMeta & { syncChat?: string | null }) | null
    dingtalk?: ProjectSourceMeta | null
  }
  reachable: boolean
}

export interface ProfileLifecycleStep {
  key: string
  label: string
  state: 'running' | 'done' | 'failed'
  startedAt: string
  endedAt?: string
  durationMs?: number
  detail?: string
}

export interface ProfileLifecycleTrace {
  action: 'start' | 'stop' | 'restart'
  status: 'running' | 'done' | 'failed'
  startedAt: string
  endedAt?: string
  durationMs?: number
  currentStep?: string
  error?: string
  steps: ProfileLifecycleStep[]
  lines: string[]
}

export interface ProfileLogsResponse {
  file: string | null
  files: string[]
  tail: string
  lifecycle?: ProfileLifecycleTrace | null
}

export interface RestartSummary {
  restarted?: string[]
  skipped?: { name: string; reason: string }[]
  pendingRestartProfiles?: string[]
}

export interface GitHubReleaseInfo {
  tag: string
  name: string
  url: string
  publishedAt: string | null
  body: string
  prerelease?: boolean
}

export interface UpdateTargetState {
  /** Studio 发布仓库；插件不再拥有独立更新源。 */
  repo: string | null
  currentVersion: string
  currentCommit?: string | null
  currentTag?: string | null
  latest: GitHubReleaseInfo | null
  releases: GitHubReleaseInfo[]
  hasUpdate: boolean
  error: string | null
}

/** 随 Studio 正式包交付的插件清单，供安装后状态核对。 */
export interface StudioBundleManifest {
  schema: 1
  studioVersion: string
  pluginName: string
  pluginVersion: string
  archiveSha256: string
  archiveBytes: number
  commit: string | null
  createdAt?: string
}

export interface SuperagentUpdateState extends UpdateTargetState {
  /** @deprecated 插件不再独立检测 Release 或 Git 分支，仅保留兼容字段。 */
  branch?: string | null
  remoteCommit?: string | null
  hasBranchUpdate?: boolean
  dshVersion: string | null
  enginesDsh: string | null
  previousCommit: string | null
  previousTag: string | null
  updatedAt: string | null
  pluginName?: string | null
  pluginVersion?: string | null
  bundleManifest?: StudioBundleManifest | null
  updateHint?: string | null
}

export interface PluginUpdateCheckResponse {
  name: string
  current: string
  latest: string | null
  hasUpdate: boolean
  error?: string | null
}

export interface PluginUpdateApplyResponse {
  ok: boolean
  name: string
  from: string
  to: string
  runningProfiles: string[]
}

export interface UpdatesResponse {
  checkedAt: string
  studio: UpdateTargetState
  superagent: SuperagentUpdateState
}

export interface SuperagentApplyResult {
  ok: boolean
  from: string
  to: string
  tag: string
  installed: boolean
  built: boolean
  needRestart: boolean
  runningProfiles: string[]
  error?: string
}

export interface BootstrapJobState {
  id: string
  status: 'running' | 'done' | 'failed'
  withLark: boolean
  withBrowser?: boolean
  upgradeNode: boolean
  startedAt: string
  endedAt: string | null
  exitCode: number | string | null
  log: string
}

export interface ProxyConfigResponse {
  url: string
  noProxy: string
  effective: string | null
  source: 'config' | 'env' | 'wsl-gateway' | 'none'
}

export interface ProxyTestResponse {
  ok: boolean
  status: string
  latencyMs: number
  proxy: string | null
  detail: string
}

/** ID from the Manager's registered Profile executors. */
export type ExecutorKind = string

export interface ProfileWorkspaceLayout {
  skillDirectory: string
  mcp: 'dsh-overlay' | 'workspace-json'
}

export interface ProfileExecutorOption extends ProfileWorkspaceLayout {
  id: ExecutorKind
  name: string
}

export type EnvFieldType = 'text' | 'secret' | 'number' | 'boolean'

export interface SkillEnvField {
  key: string
  label: string
  type: EnvFieldType
  placeholder?: string
  required?: boolean
  defaultValue?: string
}

export interface SkillMetaJson {
  id: string
  name: string
  description: string
  env?: SkillEnvField[]
}

export interface SkillSummary {
  id: string
  name: string
  description: string
  env: SkillEnvField[]
  hasScripts: boolean
  hasReferences: boolean
  hasAssets: boolean
  fileCount: number
  usedBy: string[]
  updatedAt: string
}

export interface SkillFileEntry {
  path: string
  size: number
  executable: boolean
  isText: boolean
}

export interface SkillDetail extends SkillSummary {
  skillMd: string
  skillJsonRaw: string | null
  files: SkillFileEntry[]
  dirs: string[]
}

export interface SkillUploadConflict {
  conflict: true
  reason: 'id-exists' | 'name-exists'
  existingId: string
  existingName: string
  suggestedRenameId: string
  usedBy: string[]
  message: string
}

export interface SkillBindingConflict {
  skillId: string
  scope: 'repo' | 'global'
  location: string
  detail: string
}

export interface WorkflowTemplate {
  id: string
  name: string
  description: string
  builtin?: boolean
  releaseWorkflow?: ReleaseWorkflow
  workflow: {
    baseBranch: string
    branchPrefix: string
    linkNodeModules: boolean
  }
  executorDefaults: {
    reviewGate: boolean
  }
  promptOverrides: {
    delivery?: string
  }
  skills: string[]
  mcps?: string[]
}

export interface ProfileSharedVar {
  key: string
  label?: string
  type: EnvFieldType
  value?: string
  hasSecret?: boolean
  clearSecret?: boolean
}

export interface ProfileSkillEnvState {
  values: Record<string, Record<string, string>>
  configuredSecrets: Record<string, string[]>
}

export interface ProfileSkillsResponse {
  templateId: string | null
  executorType: ExecutorKind
  skills: string[]
  skillEnv: ProfileSkillEnvState
  skillEnvRefs: Record<string, Record<string, string>>
  sharedEnv: ProfileSharedVar[]
  availableSkills: SkillSummary[]
  conflicts: SkillBindingConflict[]
}

export type McpTransportKind = 'stdio' | 'streamable-http'

export interface McpServerDefinition {
  id: string
  name: string
  serverName: string
  description: string
  transport: McpTransportKind
  command?: string
  args?: string[]
  cwd?: string
  envTemplate?: Record<string, string>
  url?: string
  headersTemplate?: Record<string, string>
  toolCallTimeoutMs?: number
  failOnStartupError?: boolean
  env: SkillEnvField[]
}

export interface McpSummary extends McpServerDefinition {
  usedBy: string[]
  updatedAt: string
}

export type ProfileMcpEnvState = ProfileSkillEnvState

export interface ProfileMcpsResponse {
  mcps: string[]
  mcpEnv: ProfileMcpEnvState
  mcpEnvRefs: Record<string, Record<string, string>>
  sharedEnv: ProfileSharedVar[]
  availableMcps: McpSummary[]
  executorType: ExecutorKind
}

export interface McpDiscoveredTool {
  name: string
  prefixedName: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface McpTestResult {
  ok: boolean
  transport: McpTransportKind
  serverName: string
  durationMs: number
  serverInfo?: {
    name?: string
    version?: string
    protocolVersion?: string
  }
  instructions?: string
  tools: McpDiscoveredTool[]
  missingVars?: string[]
  stderr?: string
  error?: string
}

export type LocalAgentId = string

export type LocalAgentSource = 'none' | 'system' | 'managed'

export type LocalAgentAuthStatus = 'logged_in' | 'logged_out' | 'unknown'

/** 旧版配置字段的兼容类型；新代码使用 modelSource。 */
export type LocalAgentAuthMode = 'login' | 'provider'

export type LocalAgentModelSource = 'cli' | 'provider'

export interface LocalAgentCandidateProbe {
  path: string
  resolvedPath?: string
  usable: boolean
  reason?: string
}

export interface LocalAgentCapabilities {
  installSource?: string
  executable?: string
  /** 是否支持查询已发布的最新版本。 */
  supportsUpdateCheck?: boolean
  supportedModelSources?: LocalAgentModelSource[]
  /** @deprecated 使用 supportedModelSources；保留用于读取旧适配器元数据。 */
  supportedAuthModes?: LocalAgentAuthMode[]
  supportedProviderApis: string[]
  preferredProviderApis?: string[]
  supportsDefaultModel: boolean
  managedSubdir: string
  configHomeSubdir: string | null
  configFormatHint?: string
  modelCatalogFilename?: string
  providerProtocolNote?: string
  authentication?: {
    /** Manager 可直接启动此 CLI 的原生登录流程。 */
    managerTerminal: boolean
    /** CLI 账号登录与 Provider API 凭据是否能并存，由具体适配器声明。 */
    withProviderModel: 'independent' | 'conflicts' | 'unknown'
    note?: string
  }
}

export interface LocalAgentAuthInfo {
  status: LocalAgentAuthStatus
  method: string | null
  detail: string
  configHome: string
  authFileExists: boolean
  commandHint: string
  envStripNote: string
}

export interface LocalAgentEnvBinding {
  key: string
  value: string | null
  description: string
}

export interface LocalAgentModelConfig {
  modelSource: LocalAgentModelSource
  /** @deprecated 使用 modelSource。 */
  authMode?: LocalAgentAuthMode
  providerName: string | null
  providerDisplayName?: string | null
  providerApi?: string | null
  model: string | null
  catalogModels?: string[] | null
  configHome: string
  managedConfigDir: string | null
  configSyncedAt: string | null
  compatibilityNote?: string | null
  /** Provider 模型配置就绪情况；与 CLI 账号登录状态分开呈现。 */
  providerReady?: boolean | null
}

export interface LocalAgentBackupSummary {
  id: string
  createdAt: string
  origin: 'system-baseline' | 'before-switch'
  label: string
  modelSource: LocalAgentModelSource
  /** @deprecated 旧备份清单字段，仅用于读取历史数据。 */
  authMode?: LocalAgentAuthMode
  providerName: string | null
  model: string | null
  files: string[]
  configHome: string
  pinned?: boolean
}

export interface LocalAgentProbeOutcome {
  id: LocalAgentId
  agentModelTest?: { modelOverride: boolean }
  supportsExecutionDefaults?: boolean
  probeFailed?: boolean
  name: string
  description: string
  npmPackage: string
  available: boolean
  source: LocalAgentSource
  binPath: string | null
  version: string | null
  managedInstalled: boolean
  managedBinPath: string | null
  managedVersion: string | null
  systemCandidatesChecked: LocalAgentCandidateProbe[]
  capabilities: LocalAgentCapabilities
  modelConfig: LocalAgentModelConfig
  auth: LocalAgentAuthInfo
  backups?: LocalAgentBackupSummary[]
  envBindings: LocalAgentEnvBinding[]
  /** Companion executables discovered outside the standard PATH, added to the runtime PATH. */
  runtimePathDirs?: string[]
  env: Record<string, string | null>
  latestVersion: string | null
  hasUpdate: boolean
  updateError: string | null
  checkedAt: string
  error: string | null
  /** 系统 CLI 存在，但不支持插件所需入口时仍可安装受管版本。 */
  compatibilityWarning?: string
}

export interface LocalAgentsResponse {
  agents: LocalAgentProbeOutcome[]
  runtime?: { root: string; label: string }
  availableProviders: ProviderConfig[]
  checkedAt: string
}

export interface ExecutionHubModel {
  slug: string
  displayName?: string
  description?: string
  defaultReasoningLevel?: string
  supportedReasoningLevels?: readonly string[]
  defaultEffortLevel?: string
  supportedEffortLevels?: readonly string[]
}

export interface ExecutionHubCapabilities {
  inputModes: Array<'next-turn' | 'live-queue' | 'live-steer' | 'context-inject'>
  inputEvidence: Array<'host-queued' | 'process-started' | 'turn-observed' | 'provider-accepted' | 'consumed'>
  resume: Array<'none' | 'host-context' | 'native-session'>
  reattach: boolean
  cancellation: 'native-with-owned-work' | 'process-tree' | 'none'
  toolBridges: Array<'dsh-tools' | 'mcp' | 'native-callback'>
  images: Array<'local-file' | 'content-block' | 'url'>
  promptUpdate: 'next-model-request' | 'next-turn' | 'next-run'
  background: 'none' | 'owned' | 'explicit-handoff'
  subagents: 'none' | 'bounded' | 'uncontrolled'
  usage: Array<'tokens' | 'estimated-cost'>
}

export interface ExecutionHubProbe {
  runtimeId: string
  state: 'available' | 'missing' | 'incompatible' | 'misconfigured' | 'unknown'
  binaryVersion?: string
  adapterVersion: string
  configDigest: string
  authentication: 'known-valid' | 'required' | 'unknown'
  capabilities: ExecutionHubCapabilities
  checkedAt: string
}

export interface ExecutionHubProvider {
  providerId: string
  adapterVersion: string
  binaryPath?: string
  source?: 'env-override' | 'system-path' | 'default-install' | 'none'
  homeDir?: string
  defaultModel?: string
  defaultEffort?: string
  models?: ExecutionHubModel[]
  configuration?: {
    model: boolean
    sandbox: readonly string[]
    approvalMode: readonly string[]
    reasoningEffort?: readonly string[]
    effort?: readonly string[]
    permissionMode?: readonly string[]
  }
  probe: ExecutionHubProbe
}

export interface ExecutionHubNode {
  relayVersion: 2
  nodeId: string
  createdAt: string
  executorClientId: string
  nodeConnected: boolean
  controllerConnected: boolean
  nodeSeenAt: string
  node: import('@superagent-studio/contracts/remote-protocol').RemoteNodeLoad & {
    nodeIncarnation: string
    hostname: string
    ip?: string
    platform: string
    arch: string
    agentHostVersion: string
    previewConnectionId?: string
    stateDir?: string
    providers: ExecutionHubProvider[]
    agentConfig?: import('./node-agent-config.js').NodeAgentConfigCapability
    agentConfigRevisions?: Record<string, string>
    agentModelTest?: import('./agent-model-test.js').AgentModelTestCapability
    agentAuthTerminal?: import('./agent-auth-terminal.js').AgentAuthTerminalCapability
    selfUpdate?: { version: 1; packageName: string }
    storageUsage?: { version: 1 }
  }
}

export interface ExecutionHubNodeUpdateCheck {
  packageName: string
  current: string
  latest?: string
  updateAvailable: boolean
  registry?: string
  checkedAt: string
  status: 'up-to-date' | 'update-available' | 'unpublished' | 'unavailable'
  error?: string
}

export interface ExecutionHubNodeUpdateResult {
  ok: boolean
  packageName: string
  from: string
  to: string
  registry?: string
  restarting: boolean
  message: string
}

export interface ExecutionHubClientProject {
  profileId: string
  name?: string
  nodeIds: string[]
}

export interface ExecutionHubClient {
  id: string
  name: string
  type: 'executor' | 'superagent'
  token: string
  createdAt: string
  revokedAt?: string
  connected: boolean
  nodeIds: string[]
  projects?: ExecutionHubClientProject[]
}

export interface ExecutionHubResponse {
  clients: ExecutionHubClient[]
  nodes: ExecutionHubNode[]
  connectionAddresses: ExecutionHubConnectionAddress[]
}

export interface ExecutionHubConnectionAddress {
  interfaceName: string
  address: string
  url: string
}

export interface ExecutionHubClientInput {
  name: string
  type: 'executor' | 'superagent'
  token?: string
}

export interface StudioServerSettings {
  host: string
  port: number
}

export interface StudioServerSettingsResponse {
  active: StudioServerSettings
  saved: StudioServerSettings | null
  pendingRestart: boolean
  overrides: string[]
  startCommand: string
  warning?: string
}

export interface StudioAccessTokenResponse {
  token: string
  source: 'file' | 'env' | 'ephemeral'
  filePath: string
  envOverride: boolean
  persisted: boolean
  warning?: string
}

export interface LocalAgentConfigInput {
  modelSource?: LocalAgentModelSource
  /** @deprecated 使用 modelSource。 */
  authMode?: LocalAgentAuthMode
  providerName?: string | null
  model?: string | null
  catalogModels?: string[] | null
  restartIdle?: boolean
}

export interface LocalAgentPreviewFile {
  filename: string
  path: string
  language: 'toml' | 'json' | 'text'
  content: string
  note?: string
}

export interface LocalAgentConfigPreview {
  agentId: LocalAgentId
  providerName: string | null
  providerDisplayName: string | null
  defaultModel: string | null
  models: string[]
  configHome: string
  files: LocalAgentPreviewFile[]
  compatibilityNote?: string | null
}

export interface LocalAgentActionResult {
  ok: boolean
  action: 'probe' | 'install' | 'upgrade' | 'uninstall' | 'configure' | 'restore'
  agent: LocalAgentProbeOutcome
  restartedProfiles: string[]
  skippedProfiles: Array<{ name: string; reason: string }>
  pendingRestartProfiles: string[]
  message: string
}

export type StudioMcpTokenScope = 'read' | 'dispatch' | 'ops'

export interface StudioMcpTokenSummary {
  id: string
  label: string
  scope: StudioMcpTokenScope
  prefix: string
  createdAt: string
  lastUsedAt?: string
  revokedAt?: string
  active: boolean
}

export interface StudioMcpTokenCreateResponse {
  token: string
  record: StudioMcpTokenSummary
}
