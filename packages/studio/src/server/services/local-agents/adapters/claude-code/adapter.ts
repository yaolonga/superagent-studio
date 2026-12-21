import { posix } from 'node:path'
import type {
  LocalAgentAuthInfo,
  LocalAgentAuthStatus,
  LocalAgentCandidateProbe,
  LocalAgentCapabilities,
  LocalAgentConfigInput,
  LocalAgentConfigPreview,
  LocalAgentEnvBinding,
  LocalAgentModelConfig,
  LocalAgentPreviewFile,
  LocalAgentProbeOutcome,
  ProviderConfig,
} from '../../../../../shared/types.js'
import { captureAgentBackup, listAgentBackups, loadAgentBackup, toPublicBackupSummaries } from '../../shared/backups.js'
import { readLocalAgentConfig, writeLocalAgentConfig } from '../../shared/config-store.js'
import { choices, modelField } from '../../shared/execution-defaults.js'
import { normalizeCatalogModelList } from '../../shared/model-list.js'
import { createNpmCliRuntime, isInsideDir, isWindowsMountPath, parseSemverOutput } from '../../shared/npm-cli-runtime.js'
import type {
  LocalAgentProbeOptions,
  LocalAgentRuntimeDeps,
  LocalAgentSavedConfig,
  LocalAgentStrategy,
} from '../../types.js'

export const CLAUDE_NPM_PACKAGE = '@anthropic-ai/claude-code'
export const CLAUDE_ENV_BIN = 'DSH_SUPERAGENT_CLAUDE_BIN'
export const CLAUDE_ENV_HOME = 'DSH_SUPERAGENT_CLAUDE_HOME'

const BROKEN_CLAUDE_OUTPUT_RE =
  /missing optional dependency|exec format error|cannot find module|is not recognized as an internal or external command/i

const CLAUDE_CAPABILITIES: LocalAgentCapabilities = {
  supportsUpdateCheck: true,
  supportedModelSources: ['cli', 'provider'],
  supportedAuthModes: ['login', 'provider'],
  supportedProviderApis: ['anthropic-messages'],
  preferredProviderApis: ['anthropic-messages'],
  supportsDefaultModel: true,
  managedSubdir: 'toolchain/claude-code',
  configHomeSubdir: 'toolchain/agents/claude-code/home',
  configFormatHint: 'settings.json + model_catalog.json',
  authentication: {
    managerTerminal: true,
    withProviderModel: 'unknown',
    note: 'Claude Code 允许 Provider 设置与账号凭据共存于配置目录；CLI 对环境变量和账号凭据的优先级需要以实际运行结果为准。',
  },
  providerProtocolNote:
    'Claude Code CLI 仅支持 Anthropic Messages 协议（anthropic-messages）；SuperAgent Studio 会在受控隔离目录生成 settings.json 与 model_catalog.json，并通过 DSH_SUPERAGENT_CLAUDE_HOME 注入给 dsh-superagent（映射为 CLAUDE_CONFIG_DIR）。',
}

export interface ClaudeCatalogModelEntry {
  slug: string
  displayName: string
  description: string
}

export interface ClaudeModelCatalog {
  defaultModel: string | null
  models: ClaudeCatalogModelEntry[]
}

export function parseClaudeVersion(
  ok: boolean,
  stdout: string,
  stderr: string,
): { valid: boolean; version: string | null; reason?: string } {
  return parseSemverOutput(ok, stdout, stderr, BROKEN_CLAUDE_OUTPUT_RE)
}

export function buildClaudeModelCatalog(params: {
  providerName: string
  providerDisplayName?: string | null
  models: readonly string[]
  defaultModel?: string | null
}): ClaudeModelCatalog | null {
  const ordered = normalizeCatalogModelList(params.models, params.defaultModel)
  const resolvedDefault = params.defaultModel?.trim() || ordered[0] || null
  if (!ordered.length && !resolvedDefault) return null
  const providerLabel = params.providerDisplayName?.trim() || params.providerName
  return {
    defaultModel: resolvedDefault,
    models: ordered.map((slug) => ({
      slug,
      displayName: slug,
      description: `${slug} via ${providerLabel}`,
    })),
  }
}

export function normalizeClaudeBaseUrl(raw?: string | null): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '')
    return `${parsed.origin}${cleanPath}${parsed.search}${parsed.hash}`
  } catch {
    return trimmed.replace(/\/+$/, '').replace(/\/v1$/i, '')
  }
}

export function resolveClaudeAuthEnvField(
  provider: Pick<ProviderConfig, 'apiKeyEnv' | 'baseURL'>,
): 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN' {
  const envName = (provider.apiKeyEnv ?? '').trim().toUpperCase()
  if (envName === 'ANTHROPIC_API_KEY') return 'ANTHROPIC_API_KEY'
  if (envName.endsWith('_AUTH_TOKEN') || envName === 'ANTHROPIC_AUTH_TOKEN') {
    return 'ANTHROPIC_AUTH_TOKEN'
  }
  const baseURL = normalizeClaudeBaseUrl(provider.baseURL)
  if (/^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(baseURL)) {
    return 'ANTHROPIC_API_KEY'
  }
  return 'ANTHROPIC_AUTH_TOKEN'
}

function maskSecret(secret: string | null): string {
  if (!secret) return ''
  if (secret.length <= 8) return '***'
  return `${secret.slice(0, 4)}***${secret.slice(-3)}`
}

export function buildClaudeSettingsObject(params: {
  provider: ProviderConfig
  model: string | null
  secretValue: string | null
}): Record<string, unknown> {
  const env: Record<string, string> = {}
  const baseURL = normalizeClaudeBaseUrl(params.provider.baseURL)
  if (baseURL) {
    env.ANTHROPIC_BASE_URL = baseURL
  }
  if (params.secretValue?.trim()) {
    const authField = resolveClaudeAuthEnvField(params.provider)
    env[authField] = params.secretValue.trim()
  }
  if (params.model?.trim()) {
    env.ANTHROPIC_MODEL = params.model.trim()
  }
  return { env }
}

interface ClaudeAuthFilesInfo {
  exists: boolean
  method: string | null
  detailPath: string | null
}

function inspectClaudeAuthFiles(
  deps: LocalAgentRuntimeDeps,
  claudeConfigDir: string,
  claudeStateJsonPath: string,
): ClaudeAuthFilesInfo {
  const credentialsPath = posix.join(claudeConfigDir, '.credentials.json')
  if (deps.exists(credentialsPath)) {
    const raw = deps.readJson<Record<string, unknown>>(credentialsPath)
    if (raw && typeof raw === 'object') {
      const oauth = raw.claudeAiOauth as Record<string, unknown> | undefined
      if (oauth && typeof oauth.accessToken === 'string' && oauth.accessToken.trim()) {
        return { exists: true, method: 'OAuth (.credentials.json)', detailPath: credentialsPath }
      }
      if (Object.keys(raw).length > 0) {
        return { exists: true, method: '凭证文件 (.credentials.json)', detailPath: credentialsPath }
      }
    }
    return { exists: true, method: null, detailPath: credentialsPath }
  }

  const settingsPath = posix.join(claudeConfigDir, 'settings.json')
  if (deps.exists(settingsPath)) {
    const raw = deps.readJson<Record<string, unknown>>(settingsPath)
    const env = raw?.env && typeof raw.env === 'object' ? (raw.env as Record<string, unknown>) : null
    const hasToken =
      typeof env?.ANTHROPIC_AUTH_TOKEN === 'string' && env.ANTHROPIC_AUTH_TOKEN.trim().length > 0
    const hasApiKey = typeof env?.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim().length > 0
    const hasHelper = typeof raw?.apiKeyHelper === 'string' && raw.apiKeyHelper.trim().length > 0
    if (hasToken || hasApiKey) {
      return { exists: true, method: 'API Key / Token (settings.json)', detailPath: settingsPath }
    }
    if (hasHelper) {
      return { exists: true, method: 'apiKeyHelper (settings.json)', detailPath: settingsPath }
    }
  }

  if (deps.exists(claudeStateJsonPath)) {
    const raw = deps.readJson<Record<string, unknown>>(claudeStateJsonPath)
    if (raw && typeof raw === 'object') {
      if (raw.oauthAccount && typeof raw.oauthAccount === 'object') {
        return { exists: true, method: 'OAuth (.claude.json)', detailPath: claudeStateJsonPath }
      }
      if (typeof raw.primaryApiKey === 'string' && raw.primaryApiKey.trim()) {
        return { exists: true, method: 'API Key (.claude.json)', detailPath: claudeStateJsonPath }
      }
    }
  }

  return { exists: false, method: null, detailPath: null }
}

function parseClaudeAuthStatusOutput(combined: string): {
  recognized: boolean
  loggedIn: boolean
  method?: string
  summary?: string
} {
  if (!combined) return { recognized: false, loggedIn: false }
  const firstJsonIdx = combined.indexOf('{')
  const lastJsonIdx = combined.lastIndexOf('}')
  if (firstJsonIdx !== -1 && lastJsonIdx > firstJsonIdx) {
    try {
      const parsed = JSON.parse(combined.slice(firstJsonIdx, lastJsonIdx + 1)) as Record<string, unknown>
      if (typeof parsed.loggedIn === 'boolean') {
        const method =
          typeof parsed.authMethod === 'string' && parsed.authMethod.trim()
            ? parsed.authMethod.trim()
            : undefined
        const email =
          typeof parsed.email === 'string' && parsed.email.trim() ? parsed.email.trim() : undefined
        const summary = parsed.loggedIn
          ? `已登录（${[method, email].filter(Boolean).join(' · ') || 'claude auth status'}）`
          : '未登录（claude auth status 返回 loggedIn: false）'
        return { recognized: true, loggedIn: parsed.loggedIn, method, summary }
      }
    } catch {
      // Fall through to text heuristics when output is not strict JSON.
    }
  }
  if (/not logged in|unauthenticated|no credentials|login required/i.test(combined)) {
    return { recognized: true, loggedIn: false }
  }
  if (/logged in|authenticated/i.test(combined)) {
    return { recognized: true, loggedIn: true }
  }
  return { recognized: false, loggedIn: false }
}

interface ProviderSyncResult {
  active: boolean
  ready: boolean
  changed: boolean
  provider: ProviderConfig | null
  hasKey: boolean
  compatibilityNote: string | null
}

/** Claude Code CLI 策略实现：探测、托管安装升级卸载、原生登录态与公共 Provider 复用配置同步。 */
export function createClaudeCodeAgentAdapter(deps: LocalAgentRuntimeDeps): LocalAgentStrategy {
  const managedRoot = posix.join(deps.paths.toolchain, 'claude-code')
  const cli = createNpmCliRuntime(deps, {
    id: 'claude-code',
    displayName: 'Claude Code CLI',
    npmPackage: CLAUDE_NPM_PACKAGE,
    binName: 'claude',
    altBinNames: !deps.usesWsl && process.platform === 'win32' ? ['claude.exe'] : undefined,
    managedRoot,
    brokenOutputPattern: BROKEN_CLAUDE_OUTPUT_RE,
  })
  const managedConfigDir = posix.join(deps.paths.agentsDir, 'claude-code', 'home')
  let mutationInFlight = false

  const readFileIfExists = (filePath: string): string | null => {
    if (!deps.exists(filePath)) return null
    if (deps.readText) {
      try {
        return deps.readText(filePath)
      } catch {
        return null
      }
    }
    const json = deps.readJson(filePath)
    return json !== undefined ? `${JSON.stringify(json, null, 2)}\n` : null
  }

  const clearManagedSecretSettings = (): boolean => {
    const settingsPath = posix.join(managedConfigDir, 'settings.json')
    if (!deps.exists(settingsPath)) return false
    const existing = readFileIfExists(settingsPath)
    if (existing === '{}\n') return false
    deps.writeText(settingsPath, '{}\n', 0o600)
    return true
  }

  const providerConfig = (
    saved: LocalAgentSavedConfig,
    providers: ProviderConfig[],
    mode: 'inspect' | 'apply',
  ): ProviderSyncResult => {
    if (saved.modelSource !== 'provider') {
      return {
        active: false,
        ready: true,
        changed: false,
        provider: null,
        hasKey: false,
        compatibilityNote: null,
      }
    }

    const provider = providers.find((p) => p.name === saved.providerName) ?? null
    const settingsPath = posix.join(managedConfigDir, 'settings.json')
    const catalogPath = posix.join(managedConfigDir, 'model_catalog.json')
    const apply = mode === 'apply'

    if (!provider) {
      const changed = apply && clearManagedSecretSettings()
      return {
        active: true,
        ready: false,
        changed,
        provider: null,
        hasKey: false,
        compatibilityNote: saved.providerName
          ? `未找到公共 Provider「${saved.providerName}」（可能已被删除），请重新选择或切回登录模式。`
          : '尚未选择要复用的公共 Provider。',
      }
    }

    if (!CLAUDE_CAPABILITIES.supportedProviderApis.includes(provider.api)) {
      const changed = apply && clearManagedSecretSettings()
      return {
        active: true,
        ready: false,
        changed,
        provider,
        hasKey: false,
        compatibilityNote: `公共 Provider「${provider.displayName}」使用 ${provider.api} 协议，与 Claude Code CLI 不兼容（仅支持 anthropic-messages）。`,
      }
    }

    if (!normalizeClaudeBaseUrl(provider.baseURL)) {
      const changed = apply && clearManagedSecretSettings()
      return {
        active: true,
        ready: false,
        changed,
        provider,
        hasKey: false,
        compatibilityNote: `公共 Provider「${provider.displayName}」缺少 baseURL，无法生成 Claude Code 配置。`,
      }
    }

    const apiKey =
      provider.apiKeyEnv && deps.readProviderSecret ? deps.readProviderSecret(provider.apiKeyEnv) : null
    const hasKey = Boolean(apiKey?.trim())
    const effectiveModel = saved.model?.trim() || provider.models[0] || saved.catalogModels?.[0] || null
    const catalogModels = normalizeCatalogModelList(
      saved.catalogModels?.length ? saved.catalogModels : provider.models,
      effectiveModel,
    )
    const catalogPayload = buildClaudeModelCatalog({
      providerName: provider.name,
      providerDisplayName: provider.displayName,
      models: catalogModels,
      defaultModel: effectiveModel,
    })

    const nextSettingsObj = hasKey
      ? buildClaudeSettingsObject({ provider, model: effectiveModel, secretValue: apiKey })
      : {}
    const nextSettingsJson = `${JSON.stringify(nextSettingsObj, null, 2)}\n`

    if (apply) {
      deps.mkdir(managedConfigDir)
      deps.chmod?.(managedConfigDir, 0o700)
    }

    let changed = false
    const existingSettings = deps.readJson<Record<string, unknown>>(settingsPath)
    if (JSON.stringify(existingSettings ?? null) !== JSON.stringify(nextSettingsObj)) {
      if (apply) deps.writeText(settingsPath, nextSettingsJson, 0o600)
      changed = true
    }

    if (catalogPayload) {
      const nextCatalogJson = `${JSON.stringify(catalogPayload, null, 2)}\n`
      if (readFileIfExists(catalogPath) !== nextCatalogJson) {
        if (apply) deps.writeText(catalogPath, nextCatalogJson, 0o600)
        changed = true
      }
    }

    const compatibilityNote = !hasKey
      ? `公共 Provider「${provider.displayName}」尚未配置密钥 ${provider.apiKeyEnv || 'API_KEY'}，请前往「模型配置」补充密钥。`
      : !apply && changed
        ? '托管配置与公共 Provider 不一致，请重新保存配置或在启动项目时同步。'
        : null

    return {
      active: true,
      ready: hasKey && (apply || !changed),
      changed: apply && changed,
      provider,
      hasKey,
      compatibilityNote,
    }
  }

  const probeAuth = async (
    binPath: string | null,
    saved: LocalAgentSavedConfig,
    syncResult: ProviderSyncResult,
    explicitConfigHome?: string | null,
  ): Promise<LocalAgentAuthInfo> => {
    const cleanHome = explicitConfigHome?.trim() || ''
    const configHome =
      cleanHome ||
      (saved.modelSource === 'provider' ? managedConfigDir : posix.join(deps.runtimeHome, '.claude'))
    const stateJsonPath = cleanHome
      ? posix.join(cleanHome, '.claude.json')
      : posix.join(deps.runtimeHome, '.claude.json')
    const fileInfo = inspectClaudeAuthFiles(deps, configHome, stateJsonPath)

    const commandHint =
      saved.modelSource === 'provider'
        ? '# 当前为公共 Provider 复用模式；如需切回交互登录请切换认证方式后执行 claude auth login'
        : binPath
          ? `${binPath === cli.resolveManagedBin() ? cli.resolveManagedBin() : 'claude'} auth login`
          : 'claude auth login'

    const envStripNote =
      saved.modelSource === 'provider'
        ? `dsh-superagent 启动 Claude Code 子进程时会过滤 *KEY* / *TOKEN* / *SECRET* 变量。SuperAgent Studio 通过 DSH_SUPERAGENT_CLAUDE_HOME 指向受管 ${managedConfigDir}（映射为 CLAUDE_CONFIG_DIR）。`
        : 'dsh-superagent 启动 Claude Code 子进程时会过滤 *KEY* / *TOKEN* / *SECRET* 变量（例如宿主环境 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN 会被剥离），登录模式下请通过 claude auth login 完成持久化登录。'

    if (saved.modelSource === 'provider' && !cleanHome) {
      if (!syncResult.provider || !syncResult.ready) {
        return {
          status: 'unknown',
          method: syncResult.provider ? `Provider: ${syncResult.provider.displayName}` : null,
          detail: `CLI 登录状态需单独验证；${syncResult.compatibilityNote || '公共 Provider 模型配置尚未就绪'}`,
          configHome,
          authFileExists: fileInfo.exists,
          commandHint,
          envStripNote,
        }
      }
      const fieldName = resolveClaudeAuthEnvField(syncResult.provider)
      const modelText = saved.model || syncResult.provider.models[0] || '默认模型未指定'
      return {
        status: 'unknown',
        method: `Provider: ${syncResult.provider.displayName}（${fieldName}）`,
        detail: binPath
          ? `公共 Provider「${syncResult.provider.displayName}」（${modelText}）模型配置已就绪；Claude CLI 账号登录状态未单独验证。`
          : `公共 Provider 模型配置已就绪，但尚未检测到可用的 claude CLI，无法检查 CLI 登录状态`,
        configHome,
        authFileExists: fileInfo.exists,
        commandHint,
        envStripNote,
      }
    }

    if (!binPath) {
      return {
        status: fileInfo.exists && fileInfo.method ? 'logged_in' : 'logged_out',
        method: fileInfo.method,
        detail:
          fileInfo.exists && fileInfo.method
            ? `已检测到凭证文件 ${fileInfo.detailPath}，但当前缺少可用的 claude CLI`
            : '尚未检测到可用的 claude CLI，无法验证登录状态',
        configHome,
        authFileExists: fileInfo.exists,
        commandHint,
        envStripNote,
      }
    }

    const execEnv = cli.buildManagedExecEnv(cleanHome ? { CLAUDE_CONFIG_DIR: cleanHome } : undefined)
    const statusRes = await deps.run(binPath, ['auth', 'status'], 10_000, execEnv)
    const combined = [statusRes.stdout, statusRes.stderr].filter(Boolean).join('\n').replace(/\0/g, '').trim()
    const parsed = parseClaudeAuthStatusOutput(combined)

    let status: LocalAgentAuthStatus
    let method = fileInfo.method ?? parsed.method ?? null
    let detail: string

    if (parsed.recognized) {
      if (parsed.loggedIn) {
        status = 'logged_in'
        if (!method && parsed.method) method = parsed.method
        detail = parsed.summary || `已登录（${method ?? 'claude auth status'}）`
      } else if (fileInfo.method?.includes('settings.json')) {
        status = 'logged_in'
        detail = `已在 ${posix.join(configHome, 'settings.json')} 配置 ${fileInfo.method}`
      } else {
        status = 'logged_out'
        detail = parsed.summary || `未登录（${configHome} 尚未完成 claude auth login）`
      }
    } else if (fileInfo.exists && fileInfo.method) {
      const unknownSubcmd = /unknown command|unknown option|unrecognized/i.test(combined)
      status = statusRes.ok || unknownSubcmd ? 'logged_in' : 'unknown'
      detail =
        status === 'logged_in'
          ? `已检测到登录凭证（${fileInfo.method}）`
          : `存在凭证文件（${fileInfo.method}），但 auth status 返回异常：${combined.slice(0, 160)}`
    } else if (!fileInfo.exists) {
      status = 'logged_out'
      detail = `未登录（${posix.join(configHome, '.credentials.json')} 与 ~/.claude.json 均未授权）`
    } else {
      status = 'unknown'
      detail = combined.slice(0, 180) || '无法判断 Claude Code 登录状态'
    }

    return {
      status,
      method,
      detail,
      configHome,
      authFileExists: fileInfo.exists,
      commandHint,
      envStripNote,
    }
  }

  const probe = async (options?: LocalAgentProbeOptions): Promise<LocalAgentProbeOutcome> => {
    const sysEnv = cli.buildSystemProbeEnv()
    const candidates = await cli.collectSystemCandidates(options?.extraSystemCandidates)
    const candidateResults: LocalAgentCandidateProbe[] = []
    let systemHit: (LocalAgentCandidateProbe & { version?: string }) | null = null

    for (const candidate of candidates) {
      const result = await cli.probeBinary(candidate, sysEnv)
      candidateResults.push({
        path: result.path,
        ...(result.resolvedPath ? { resolvedPath: result.resolvedPath } : {}),
        usable: result.usable,
        ...(result.reason ? { reason: result.reason } : {}),
      })
      if (result.usable && !systemHit) {
        systemHit = result
      }
    }

    const managedBin = cli.resolveManagedBin()
    let managedInstalled = false
    let managedVersion: string | null = null
    const managedPresent = deps.exists(managedBin)
    if (managedPresent) {
      const managedProbe = await cli.probeBinary(managedBin, cli.buildManagedExecEnv())
      if (managedProbe.usable && managedProbe.version) {
        managedInstalled = true
        managedVersion = managedProbe.version
      }
    }

    const source = systemHit ? 'system' : managedInstalled ? 'managed' : 'none'
    const binPath = systemHit ? systemHit.path : managedInstalled ? managedBin : null
    const version = systemHit ? (systemHit.version ?? null) : managedInstalled ? managedVersion : null
    const available = Boolean(binPath && version)

    const saved = readLocalAgentConfig(deps, 'claude-code')
    const providers = deps.listProviders?.() ?? []
    const syncResult = providerConfig(saved, providers, 'inspect')
    const injectedHome =
      options?.explicitConfigHome?.trim() ||
      (available && saved.modelSource === 'provider' ? managedConfigDir : null)

    const [auth, updateInfo] = await Promise.all([
      probeAuth(binPath, saved, syncResult, options?.explicitConfigHome),
      options?.checkUpdate
        ? cli.checkLatestVersion()
        : Promise.resolve({ latestVersion: null as string | null, updateError: null as string | null }),
    ])

    const hasUpdate = Boolean(updateInfo.latestVersion && version && updateInfo.latestVersion !== version)
    const modelConfig: LocalAgentModelConfig = {
      modelSource: saved.modelSource,
      providerName: saved.modelSource === 'provider' ? saved.providerName : null,
      providerDisplayName: syncResult.provider?.displayName ?? null,
      providerApi: syncResult.provider?.api ?? null,
      model:
        saved.modelSource === 'provider'
          ? saved.model || syncResult.provider?.models[0] || saved.catalogModels?.[0] || null
          : saved.model,
      catalogModels:
        saved.modelSource === 'provider' && syncResult.provider
          ? normalizeCatalogModelList(
              saved.catalogModels?.length ? saved.catalogModels : syncResult.provider.models,
              saved.model || syncResult.provider.models[0] || saved.catalogModels?.[0] || null,
            )
          : null,
      configHome: auth.configHome,
      managedConfigDir: saved.modelSource === 'provider' ? managedConfigDir : null,
      configSyncedAt: syncResult.active && syncResult.ready ? saved.updatedAt : null,
      providerReady: saved.modelSource === 'provider' ? syncResult.ready : null,
      compatibilityNote: syncResult.compatibilityNote,
    }

    const env: Record<string, string | null> = {
      [CLAUDE_ENV_BIN]: binPath,
      [CLAUDE_ENV_HOME]: injectedHome,
    }
    const envBindings: LocalAgentEnvBinding[] = [
      {
        key: CLAUDE_ENV_BIN,
        value: binPath,
        description: '经真实探针验证的 Claude Code CLI 可执行文件绝对路径',
      },
      {
        key: CLAUDE_ENV_HOME,
        value: injectedHome,
        description:
          saved.modelSource === 'provider'
            ? 'SuperAgent Studio 托管的独立 CLAUDE_CONFIG_DIR（同步公共 Provider 的 settings.json 与 model_catalog.json）'
            : '可选扩展：登录模式下留空，默认沿用运行用户的 ~/.claude 与 ~/.claude.json',
      },
    ]

    return {
      id: 'claude-code',
      name: 'Claude Code CLI',
      description:
        'Anthropic Claude Code CLI（@anthropic-ai/claude-code），供 dsh-superagent 本地 Claude 执行驱动使用。',
      npmPackage: CLAUDE_NPM_PACKAGE,
      available,
      source,
      binPath,
      version,
      managedInstalled,
      managedBinPath: managedInstalled ? managedBin : null,
      managedVersion,
      systemCandidatesChecked: candidateResults,
      capabilities: CLAUDE_CAPABILITIES,
      modelConfig,
      auth,
      backups: toPublicBackupSummaries(listAgentBackups(deps, 'claude-code')),
      envBindings,
      env,
      latestVersion: updateInfo.latestVersion,
      hasUpdate,
      updateError: updateInfo.updateError,
      checkedAt: new Date().toISOString(),
      ...(managedPresent && !available
        ? { probeFailed: true, error: '托管 Claude Code CLI 版本检测失败，请重新检测' }
        : { error: null }),
    }
  }

  const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (mutationInFlight) throw new Error('Claude Code CLI 正在执行安装、升级、配置或卸载操作，请稍候')
    mutationInFlight = true
    try {
      return await fn()
    } finally {
      mutationInFlight = false
    }
  }

  return {
    id: 'claude-code',
    name: 'Claude Code CLI',
    description:
      'Anthropic Claude Code CLI（@anthropic-ai/claude-code），供 dsh-superagent 本地 Claude 执行驱动使用。',
    npmPackage: CLAUDE_NPM_PACKAGE,
    capabilities: CLAUDE_CAPABILITIES,
    injectedEnvKeys: [CLAUDE_ENV_BIN, CLAUDE_ENV_HOME],
    authenticationAdapter: {
      createTerminalSession: async (agent) => {
        if (!agent.available || !agent.binPath) return null
        const saved = readLocalAgentConfig(deps, 'claude-code')
        const useManagedHome = saved.modelSource === 'provider'
        return {
          command: agent.binPath,
          args: ['auth', 'login'],
          cwd: deps.runtimeHome,
          env: cli.buildManagedExecEnv(useManagedHome ? { CLAUDE_CONFIG_DIR: managedConfigDir } : undefined),
          instructions: useManagedHome
            ? 'Claude Code 正在 SuperAgent Studio 托管目录登录。登录后请再次运行模型测试；如果 CLI 改用账号认证而非 Provider API Key，请检查 Claude CLI 对两种凭据的优先级。'
            : 'Claude Code 正在 SuperAgent Studio 登录终端中运行。按 CLI 提示完成网页登录；认证完成后可退出终端。',
        }
      },
    },
    profileWorkspace: { skillDirectory: '.claude/skills', mcp: 'workspace-json' },
    profileConfigHome: { profileKey: 'claudeHome', envKey: CLAUDE_ENV_HOME },
    probe,
    install: (opts) =>
      withLock(async () => {
        const current = await probe({ checkUpdate: false })
        if (current.source === 'system' && current.binPath) {
          throw new Error(
            `宿主机已存在真实可用的系统 Claude Code CLI（${current.binPath}），按规则优先直接使用系统路径，禁止重复安装到 toolchain/claude-code`,
          )
        }
        if (current.managedInstalled) {
          return probe({ checkUpdate: opts?.checkUpdate })
        }
        await cli.runManagedNpmInstall()
        return probe({ checkUpdate: opts?.checkUpdate })
      }),
    upgrade: (opts) =>
      withLock(async () => {
        const current = await probe({ checkUpdate: false })
        if (!current.managedInstalled) {
          if (current.source === 'system' && current.binPath) {
            throw new Error(
              `当前使用的是系统原生 Claude Code CLI（${current.binPath}），SuperAgent Studio 仅负责升级托管在 toolchain/claude-code 下的副本`,
            )
          }
          throw new Error('尚未安装 SuperAgent Studio 托管的 Claude Code CLI 副本，请先执行安装')
        }
        await cli.runManagedNpmInstall()
        return probe({ checkUpdate: opts?.checkUpdate })
      }),
    uninstall: () =>
      withLock(async () => {
        const current = await probe({ checkUpdate: false })
        const hasManagedDir = deps.exists(cli.managedRoot)
        if (!hasManagedDir && !current.managedInstalled) {
          if (current.source === 'system' && current.binPath) {
            throw new Error(
              `当前仅检测到系统原生 Claude Code CLI（${current.binPath}），SuperAgent Studio 严禁卸载或删除用户系统路径下的 CLI`,
            )
          }
          throw new Error('未检测到 SuperAgent Studio 托管的 Claude Code CLI 副本')
        }
        if (!isInsideDir(cli.managedRoot, deps.paths.toolchain)) {
          throw new Error(`受限目录保护：拒绝删除非 toolchain 受管路径 ${cli.managedRoot}`)
        }
        await cli.removeManagedInstallation()
        return probe({ checkUpdate: false })
      }),
    configAdapter: {
      executionDefaults: {
        version: 1,
        fields: [
          modelField,
          choices('effort', '推理强度', ['low', 'medium', 'high', 'max']),
          choices(
            'permissionMode',
            '权限模式',
            [
              { value: 'acceptEdits', label: '自动接受编辑' },
              { value: 'dontAsk', label: '免确认执行' },
              { value: 'bypassPermissions', label: '跳过权限检查' },
            ],
            { control: 'segmented' },
          ),
        ],
      },
      configure: (input: LocalAgentConfigInput) =>
        withLock(async () => {
          const systemClaudeHome = posix.join(deps.runtimeHome, '.claude')
          await captureAgentBackup(deps, 'claude-code', {
            origin: 'system-baseline',
            label: '系统原生 ~/.claude 初始备份',
            sourceDir: systemClaudeHome,
            filenames: ['settings.json', '.credentials.json'],
            savedConfig: {
              modelSource: 'cli',
              providerName: null,
              model: null,
              catalogModels: null,
            },
            pinned: true,
          })

          const prevSaved = readLocalAgentConfig(deps, 'claude-code')
          if (prevSaved.modelSource === 'provider') {
            await captureAgentBackup(deps, 'claude-code', {
              origin: 'before-switch',
              label: `替换前快照（${prevSaved.providerName ?? 'Provider'}${prevSaved.model ? ` / ${prevSaved.model}` : ''}）`,
              sourceDir: managedConfigDir,
              filenames: ['settings.json', 'model_catalog.json'],
              savedConfig: prevSaved,
              pinned: false,
            })
          }

          const modelSource = input.modelSource ?? (input.authMode === 'provider' ? 'provider' : 'cli')
          if (modelSource === 'provider') {
            const providerName = input.providerName?.trim() || ''
            if (!providerName) {
              throw new Error('选择「复用公共 Provider」时必须指定一个 Provider')
            }
            const providers = deps.listProviders?.() ?? []
            const provider = providers.find((p) => p.name === providerName)
            if (!provider) {
              throw new Error(`找不到公共 Provider：${providerName}`)
            }
            if (!CLAUDE_CAPABILITIES.supportedProviderApis.includes(provider.api)) {
              throw new Error(
                `公共 Provider「${provider.displayName}」的协议 ${provider.api} 与 Claude Code CLI 不兼容（支持：${CLAUDE_CAPABILITIES.supportedProviderApis.join('、')}）`,
              )
            }
            const catalogModels = Array.isArray(input.catalogModels)
              ? normalizeCatalogModelList(input.catalogModels, input.model?.trim() || null)
              : null
            const model = input.model?.trim() || provider.models[0] || catalogModels?.[0] || null
            const saved = writeLocalAgentConfig(deps, 'claude-code', {
              modelSource: 'provider',
              providerName: provider.name,
              model,
              catalogModels: catalogModels?.length ? catalogModels : null,
            })
            providerConfig(saved, providers, 'apply')
          } else {
            writeLocalAgentConfig(deps, 'claude-code', {
              modelSource: 'cli',
              providerName: null,
              model: input.model?.trim() || null,
              catalogModels: null,
            })
          }
          return probe({ checkUpdate: false })
        }),
      restore: (backupId: string) =>
        withLock(async () => {
          const { manifest, files } = loadAgentBackup(deps, 'claude-code', backupId)
          const systemClaudeHome = posix.join(deps.runtimeHome, '.claude')
          await captureAgentBackup(deps, 'claude-code', {
            origin: 'system-baseline',
            label: '系统原生 ~/.claude 初始备份',
            sourceDir: systemClaudeHome,
            filenames: ['settings.json', '.credentials.json'],
            savedConfig: {
              modelSource: 'cli',
              providerName: null,
              model: null,
              catalogModels: null,
            },
            pinned: true,
          })

          const prevSaved = readLocalAgentConfig(deps, 'claude-code')
          if (prevSaved.modelSource === 'provider') {
            await captureAgentBackup(deps, 'claude-code', {
              origin: 'before-switch',
              label: `还原前快照（${prevSaved.providerName ?? 'Provider'}${prevSaved.model ? ` / ${prevSaved.model}` : ''}）`,
              sourceDir: managedConfigDir,
              filenames: ['settings.json', 'model_catalog.json'],
              savedConfig: prevSaved,
              pinned: false,
            })
          }

          if (manifest.origin === 'system-baseline') {
            deps.mkdir(systemClaudeHome)
            deps.chmod?.(systemClaudeHome, 0o700)
            for (const [name, content] of Object.entries(files)) {
              const target = posix.join(systemClaudeHome, name)
              if (readFileIfExists(target) !== content) {
                deps.writeText(target, content, 0o600)
              }
            }
            writeLocalAgentConfig(deps, 'claude-code', {
              modelSource: 'cli',
              providerName: null,
              model: null,
              catalogModels: null,
            })
          } else {
            deps.mkdir(managedConfigDir)
            deps.chmod?.(managedConfigDir, 0o700)
            for (const [name, content] of Object.entries(files)) {
              deps.writeText(posix.join(managedConfigDir, name), content, 0o600)
            }
            const restored = writeLocalAgentConfig(deps, 'claude-code', {
              modelSource: manifest.modelSource,
              providerName: manifest.providerName,
              model: manifest.model,
              catalogModels: manifest.catalogModels ?? null,
            })
            providerConfig(restored, deps.listProviders?.() ?? [], 'apply')
          }
          return probe({ checkUpdate: false })
        }),
      preview: async (input: LocalAgentConfigInput): Promise<LocalAgentConfigPreview> => {
        const modelSource = input.modelSource ?? (input.authMode === 'provider' ? 'provider' : 'cli')
        if (modelSource === 'cli') {
          const defaultHome = posix.join(deps.runtimeHome, '.claude')
          return {
            agentId: 'claude-code',
            providerName: null,
            providerDisplayName: null,
            defaultModel: null,
            models: [],
            configHome: defaultHome,
            files: [],
            compatibilityNote:
              '当前预览为「CLI 原生登录」模式，SuperAgent Studio 不生成也不修改个人 ~/.claude 与 ~/.claude.json 配置文件。',
          }
        }
        const providerName = input.providerName?.trim() || ''
        const providers = deps.listProviders?.() ?? []
        const provider = providers.find((p) => p.name === providerName) ?? null
        if (!provider) {
          throw new Error(providerName ? `找不到公共 Provider：${providerName}` : '请先选择一个公共 Provider')
        }
        const catalogInput =
          Array.isArray(input.catalogModels) && input.catalogModels.length
            ? input.catalogModels
            : provider.models
        const defaultModel = input.model?.trim() || provider.models[0] || catalogInput[0] || null
        const models = normalizeCatalogModelList(catalogInput, defaultModel)
        const settingsPath = posix.join(managedConfigDir, 'settings.json')
        const catalogPath = posix.join(managedConfigDir, 'model_catalog.json')
        const catalog = buildClaudeModelCatalog({
          providerName: provider.name,
          providerDisplayName: provider.displayName,
          models,
          defaultModel,
        })
        const apiKey =
          provider.apiKeyEnv && deps.readProviderSecret ? deps.readProviderSecret(provider.apiKeyEnv) : null
        const maskedSettings = apiKey
          ? buildClaudeSettingsObject({
              provider,
              model: defaultModel,
              secretValue: maskSecret(apiKey),
            })
          : {
              ...buildClaudeSettingsObject({
                provider,
                model: defaultModel,
                secretValue: null,
              }),
              missingKeyEnv: provider.apiKeyEnv,
            }

        const files: LocalAgentPreviewFile[] = [
          {
            filename: 'settings.json',
            path: settingsPath,
            language: 'json',
            content: `${JSON.stringify(maskedSettings, null, 2)}\n`,
            note: `注入 ${resolveClaudeAuthEnvField(provider)}（预览已脱敏，实际落盘为 0600 权限明文）与 ANTHROPIC_BASE_URL（自动去除末尾 /v1 后缀）`,
          },
        ]
        if (catalog) {
          files.push({
            filename: 'model_catalog.json',
            path: catalogPath,
            language: 'json',
            content: `${JSON.stringify(catalog, null, 2)}\n`,
            note: `共生成 ${catalog.models.length} 个 Claude Code 可选模型条目（供 dsh-superagent 模型探测与下拉使用）`,
          })
        }

        let compatibilityNote: string | null = null
        if (!CLAUDE_CAPABILITIES.supportedProviderApis.includes(provider.api)) {
          compatibilityNote = `公共 Provider「${provider.displayName}」协议 ${provider.api} 与 Claude Code CLI 不兼容（仅支持 anthropic-messages）。`
        } else if (!normalizeClaudeBaseUrl(provider.baseURL)) {
          compatibilityNote = `公共 Provider「${provider.displayName}」缺少 baseURL，无法生成 Claude Code 配置。`
        } else if (!apiKey) {
          compatibilityNote = `公共 Provider「${provider.displayName}」尚未配置密钥 ${provider.apiKeyEnv || 'API_KEY'}。`
        }

        return {
          agentId: 'claude-code',
          providerName: provider.name,
          providerDisplayName: provider.displayName,
          defaultModel,
          models,
          configHome: managedConfigDir,
          files,
          compatibilityNote,
        }
      },
      syncFromProviders: async () => {
        const saved = readLocalAgentConfig(deps, 'claude-code')
        if (saved.modelSource !== 'provider') return false
        const providers = deps.listProviders?.() ?? []
        const res = providerConfig(saved, providers, 'apply')
        if (res.changed) {
          writeLocalAgentConfig(deps, 'claude-code', {
            modelSource: saved.modelSource,
            providerName: saved.providerName,
            model: saved.model,
            catalogModels: saved.catalogModels ?? null,
          })
        }
        return res.changed
      },
    },
    resolveInjectedEnv: (outcome, profileOverrides) => {
      const env: Record<string, string> = {}
      if (outcome.available && outcome.binPath) {
        env[CLAUDE_ENV_BIN] = outcome.binPath
      }
      const overrideHome = profileOverrides?.[CLAUDE_ENV_HOME]?.trim() ?? ''
      if (overrideHome.startsWith('/')) {
        env[CLAUDE_ENV_HOME] = overrideHome
      } else if (outcome.env[CLAUDE_ENV_HOME]) {
        env[CLAUDE_ENV_HOME] = outcome.env[CLAUDE_ENV_HOME]!
      }
      return env
    },
  }
}
