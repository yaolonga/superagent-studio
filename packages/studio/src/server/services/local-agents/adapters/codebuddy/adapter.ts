import { posix } from 'node:path'
import type {
  LocalAgentCapabilities,
  LocalAgentConfigInput,
  LocalAgentConfigPreview,
  LocalAgentProbeOutcome,
  ProviderConfig,
} from '../../../../../shared/types.js'
import { shellEscape } from '../../../profile-env/values.js'
import { captureAgentBackup, listAgentBackups, loadAgentBackup, toPublicBackupSummaries } from '../../shared/backups.js'
import { readLocalAgentConfig, writeLocalAgentConfig } from '../../shared/config-store.js'
import { modelField } from '../../shared/execution-defaults.js'
import { normalizeCatalogModelList } from '../../shared/model-list.js'
import type { LocalAgentRuntimeDeps, LocalAgentSavedConfig, LocalAgentStrategy } from '../../types.js'
import { probeCodeBuddyAcp, readCodeBuddyConfiguredModels } from './acp-probe.js'

export const CODEBUDDY_ENV_HOME = 'DSH_SUPERAGENT_CODEBUDDY_HOME'
const ID = 'codebuddy'
const FILES = ['settings.json', 'models.json'] as const
const MANIFEST = '.manager-models.json'
const APIS = ['openai-completions', 'openai-responses']

function endpoint(provider: ProviderConfig): string {
  let url: URL
  try {
    url = new URL(provider.baseURL?.trim() || '')
  } catch {
    throw new Error(`公共 Provider「${provider.displayName}」的地址无效`)
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error(`公共 Provider「${provider.displayName}」必须使用不含凭据的 HTTP(S) 地址`)
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/'
  if (provider.api === 'openai-completions' && !url.pathname.endsWith('/chat/completions')) {
    url.pathname = `${url.pathname.replace(/\/$/, '')}/chat/completions`
  }
  return url.toString().replace(/\/$/, '')
}

function providerData(deps: LocalAgentRuntimeDeps, saved: LocalAgentSavedConfig) {
  const provider = deps.listProviders?.().find((item) => item.name === saved.providerName) ?? null
  if (!provider) throw new Error(saved.providerName ? `找不到公共 Provider：${saved.providerName}` : '请先选择公共 Provider')
  if (!APIS.includes(provider.api)) throw new Error(`公共 Provider「${provider.displayName}」的协议 ${provider.api} 与 CodeBuddy 不兼容`)
  const url = endpoint(provider)
  const model = saved.model || provider.models[0] || saved.catalogModels?.[0] || null
  if (!model) throw new Error('请指定 CodeBuddy 默认模型或在公共 Provider 中添加模型')
  const models = normalizeCatalogModelList(saved.catalogModels?.length ? saved.catalogModels : provider.models, model)
  const key = provider.apiKeyEnv && deps.readProviderSecret ? deps.readProviderSecret(provider.apiKeyEnv)?.trim() || '' : ''
  return { provider, model, models, url, key }
}

function modelEntries(data: ReturnType<typeof providerData>, key: string) {
  return data.models.map((id) => ({
    id,
    name: id,
    vendor: data.provider.displayName || data.provider.name,
    ...(data.provider.api === 'openai-responses' ? { api: 'openai-responses' } : {}),
    url: data.url,
    apiKey: key,
    supportsToolCall: true,
  }))
}

function maskSecret(secret: string): string {
  return secret.length > 8 ? `${secret.slice(0, 4)}***${secret.slice(-3)}` : secret ? '***' : ''
}

/** Extends the common CLI lifecycle with CodeBuddy's isolated native configuration. */
export function createCodeBuddyAgentAdapter(deps: LocalAgentRuntimeDeps, base: LocalAgentStrategy): LocalAgentStrategy {
  const home = posix.join(deps.paths.agentsDir, ID, 'home')
  const nativeHome = posix.join(deps.runtimeHome, '.codebuddy')
  const capabilities: LocalAgentCapabilities = {
    ...base.capabilities,
    supportedModelSources: ['cli', 'provider'],
    supportedAuthModes: ['login', 'provider'],
    supportedProviderApis: APIS,
    preferredProviderApis: APIS,
    supportsDefaultModel: true,
    configHomeSubdir: 'toolchain/agents/codebuddy/home',
    configFormatHint: 'settings.json + models.json',
    modelCatalogFilename: 'models.json',
    authentication: {
      managerTerminal: true,
      withProviderModel: 'independent',
      note: 'CodeBuddy 的账号登录凭据与 models.json 中的 Provider API 凭据分开管理。',
    },
    providerProtocolNote: '复用公共 Provider 只配置模型服务地址、模型和 API 密钥，不会代替 CodeBuddy CLI 的账号登录。两者可以同时使用；如 CLI 要求登录，请在下方显示的托管配置目录中完成 /login。项目级配置和会话选模可能覆盖默认模型。',
  }
  let busy = false

  async function locked<T>(action: () => Promise<T>): Promise<T> {
    if (busy) throw new Error('CodeBuddy 正在执行安装或配置操作，请稍候')
    busy = true
    try { return await action() } finally { busy = false }
  }

  function readObject(name: string): Record<string, unknown> {
    const path = posix.join(home, name)
    if (!deps.exists(path)) return {}
    const value = deps.readJson<unknown>(path)
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`CodeBuddy 托管配置 ${name} 不是有效的 JSON 对象，已停止同步，请先修复文件。`)
    }
    return value as Record<string, unknown>
  }

  function render(data: ReturnType<typeof providerData> | null, key: string) {
    const settings = readObject('settings.json')
    const modelsFile = readObject('models.json')
    const manifest = readObject(MANIFEST)
    if (modelsFile.models !== undefined && !Array.isArray(modelsFile.models)) {
      throw new Error('CodeBuddy 托管配置 models.json 的 models 必须是数组，已停止同步。')
    }
    if (manifest.models !== undefined && (!Array.isArray(manifest.models) || manifest.models.some((id) => typeof id !== 'string'))) {
      throw new Error('CodeBuddy 托管模型记录已损坏，已停止同步。')
    }
    if (manifest.addedAvailableModels !== undefined && (!Array.isArray(manifest.addedAvailableModels) || manifest.addedAvailableModels.some((id) => typeof id !== 'string'))) {
      throw new Error('CodeBuddy 托管模型列表记录已损坏，已停止同步。')
    }
    if (modelsFile.availableModels !== undefined && (!Array.isArray(modelsFile.availableModels) || modelsFile.availableModels.some((id) => typeof id !== 'string'))) {
      throw new Error('CodeBuddy 托管配置 models.json 的 availableModels 必须是字符串数组，已停止同步。')
    }
    const oldIds = new Set((manifest.models ?? []) as string[])
    const newIds = new Set(data?.models ?? [])
    const existingModels = (modelsFile.models ?? []) as unknown[]
    const conflict = existingModels.find((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false
      const id = (item as Record<string, unknown>).id
      return typeof id === 'string' && newIds.has(id) && !oldIds.has(id)
    }) as Record<string, unknown> | undefined
    if (conflict) throw new Error(`CodeBuddy 已有非托管的同名模型「${String(conflict.id)}」，请先处理冲突。`)
    const otherModels = existingModels.filter((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true
      const id = (item as Record<string, unknown>).id
      return typeof id !== 'string' || (!oldIds.has(id) && !newIds.has(id))
    })
    if (data) settings.model = data.model
    else if (typeof settings.model === 'string' && oldIds.has(settings.model)) settings.model = undefined
    modelsFile.models = [...otherModels, ...(data ? modelEntries(data, key) : [])]
    const addedBefore = new Set((manifest.addedAvailableModels ?? []) as string[])
    const availableBefore = modelsFile.availableModels as string[] | undefined
    const available = availableBefore?.filter((id) => !addedBefore.has(id))
    const addedAvailableModels: string[] = []
    if (available && (available.length || addedBefore.size)) {
      for (const id of data?.models ?? []) {
        if (!available.includes(id)) { available.push(id); addedAvailableModels.push(id) }
      }
      modelsFile.availableModels = available
    }
    return { 'settings.json': settings, 'models.json': modelsFile,
      [MANIFEST]: { models: data?.models ?? [], addedAvailableModels } }
  }

  function sync(saved: LocalAgentSavedConfig, apply: boolean) {
    if (saved.modelSource !== 'provider') return { changed: false, ready: false, note: null, data: null }
    let data: ReturnType<typeof providerData> | null = null
    let note: string | null = null
    try { data = providerData(deps, saved) } catch (error) { note = String(error instanceof Error ? error.message : error) }
    const files = render(data, data?.key ?? '')
    const names = [...FILES, MANIFEST] as const
    const changed = names.some((name) => JSON.stringify(deps.readJson(posix.join(home, name)) ?? null) !== JSON.stringify(files[name]))
    if (apply && changed) {
      deps.mkdir(home)
      deps.chmod?.(home, 0o700)
      for (const name of names) deps.writeText(posix.join(home, name), `${JSON.stringify(files[name], null, 2)}\n`, 0o600)
    }
    if (data && !data.key) note = `公共 Provider「${data.provider.displayName}」尚未配置密钥 ${data.provider.apiKeyEnv || 'API_KEY'}。`
    else if (data && changed && !apply) note = '托管配置与公共 Provider 不一致，请重新保存或在启动项目时同步。'
    return { changed: apply && changed, ready: Boolean(data?.key && (apply || !changed)), note, data }
  }

  async function resolveRuntime() {
    const current = await base.probe()
    const saved = readLocalAgentConfig(deps, ID)
    const managed = saved.modelSource === 'provider'
    const injectedHome = managed && current.available ? home : null
    const env = { ...current.env, [CODEBUDDY_ENV_HOME]: injectedHome }
    return { saved, managed, binding: { ...current, env } }
  }

  async function probe(): Promise<LocalAgentProbeOutcome> {
    const { saved, managed, binding: current } = await resolveRuntime()
    const injectedHome = current.env[CODEBUDDY_ENV_HOME]
    const result = sync(saved, false)
    const data = result.data
    const configHome = managed ? home : nativeHome
    const acp = current.available && current.binPath
      ? await probeCodeBuddyAcp(deps, current.binPath, configHome)
      : { authenticated: null, models: [] }
    const configuredModels = readCodeBuddyConfiguredModels(deps, configHome)
    const catalogModels = normalizeCatalogModelList([
      ...(data?.models ?? []),
      ...acp.models,
      ...configuredModels,
      ...(saved.catalogModels ?? []),
    ], managed ? data?.model ?? saved.model : null)
    const authStatus = acp.authenticated === true
      ? 'logged_in'
      : acp.authenticated === false ? 'logged_out' : 'unknown'
    const authDetail = acp.authenticated === true
      ? '已通过 CodeBuddy CLI 认证接口确认当前配置目录已登录。'
      : acp.authenticated === false
        ? 'CodeBuddy CLI 已确认当前配置目录尚未登录。'
        : current.available
          ? 'CodeBuddy CLI 未返回可识别的账号状态；请重新检测，或在 SuperAgent Studio 登录终端确认。'
          : 'CodeBuddy CLI 尚未安装或不可用，无法检查账号登录状态。'
    const command = shellEscape(current.binPath || 'codebuddy')
    const loginCommand = managed ? `CODEBUDDY_CONFIG_DIR=${shellEscape(home)} ${command}` : command
    return {
      ...current,
      capabilities,
      description: '管理 CodeBuddy Code 的安装、原生登录和第三方模型配置。',
      modelConfig: {
        modelSource: saved.modelSource,
        providerName: managed ? saved.providerName : null,
        providerDisplayName: data?.provider.displayName ?? null,
        providerApi: data?.provider.api ?? null,
        model: managed ? data?.model ?? saved.model : null,
        catalogModels: catalogModels.length ? catalogModels : null,
        configHome,
        managedConfigDir: managed ? home : null,
        configSyncedAt: result.ready ? saved.updatedAt : null,
        compatibilityNote: result.note,
        providerReady: managed ? result.ready : null,
      },
      auth: {
        // Provider readiness describes model configuration, not CodeBuddy's platform login state.
        status: authStatus,
        method: acp.authenticated === null ? null : 'CodeBuddy CLI 账号登录',
        detail: authDetail,
        configHome,
        authFileExists: false,
        commandHint: loginCommand,
        envStripNote: '执行器会过滤密钥类环境变量，暂不支持通过环境变量直接注入平台 API Key 或 Token。',
      },
      backups: toPublicBackupSummaries(listAgentBackups(deps, ID)),
      envBindings: [...current.envBindings, { key: CODEBUDDY_ENV_HOME, value: injectedHome, description: 'CodeBuddy 独立配置目录；仅传给本机 CodeBuddy 执行进程' }],
    }
  }

  async function backup(saved: LocalAgentSavedConfig) {
    if (saved.modelSource !== 'provider') return
    await captureAgentBackup(deps, ID, {
      origin: 'before-switch', label: `替换前快照（${saved.providerName || 'Provider'}${saved.model ? ` / ${saved.model}` : ''}）`,
      sourceDir: home, filenames: [...FILES, MANIFEST], savedConfig: saved,
    })
  }

  function nextConfig(input: LocalAgentConfigInput): LocalAgentSavedConfig {
    if ((input.modelSource ?? (input.authMode === 'provider' ? 'provider' : 'cli')) !== 'provider') return { modelSource: 'cli', providerName: null, model: null, catalogModels: null, updatedAt: null }
    const next: LocalAgentSavedConfig = {
      modelSource: 'provider',
      providerName: input.providerName?.trim() || null,
      model: input.model?.trim() || null,
      catalogModels: Array.isArray(input.catalogModels) ? normalizeCatalogModelList(input.catalogModels, input.model?.trim() || null) : null,
      updatedAt: null,
    }
    const data = providerData(deps, next)
    return { ...next, model: data.model }
  }

  return {
    ...base,
    capabilities,
    injectedEnvKeys: [...base.injectedEnvKeys, CODEBUDDY_ENV_HOME],
    authenticationAdapter: {
      createTerminalSession: async (agent) => {
        if (!agent.available || !agent.binPath) return null
        const useManagedHome = readLocalAgentConfig(deps, ID).modelSource === 'provider'
        return {
          command: agent.binPath,
          args: [],
          cwd: deps.runtimeHome,
          env: useManagedHome ? { CODEBUDDY_CONFIG_DIR: home } : {},
          instructions: useManagedHome
            ? '这是 SuperAgent Studio 托管的 CodeBuddy 配置目录。CLI 启动后输入 /login，按屏幕提示完成账号登录；不要在终端粘贴 API 密钥。登录结果由 CodeBuddy 写入该目录。'
            : '这是当前运行用户的 CodeBuddy 配置目录。CLI 启动后输入 /login，按屏幕提示完成账号登录；登录结果由 CodeBuddy 自己保存。',
        }
      },
    },
    probe,
    probeRuntime: async () => (await resolveRuntime()).binding,
    install: (options) => locked(async () => { await base.install(options); return probe() }),
    upgrade: (options) => locked(async () => { await base.upgrade(options); return probe() }),
    uninstall: () => locked(async () => { await base.uninstall(); return probe() }),
    configAdapter: {
      executionDefaults: {
        version: 1,
        fields: [
          { ...modelField, hint: '填写 CodeBuddy 支持的模型 ID 或别名。留空时使用执行环境的 CodeBuddy 配置。' },
          {
            key: 'permissionMode', label: '权限模式', kind: 'select',
            options: [
              { value: 'default', label: '按需审批' },
              { value: 'acceptEdits', label: '自动批准文件编辑' },
              { value: 'auto', label: 'CodeBuddy 自动审批' },
              { value: 'dontAsk', label: '仅执行已允许的操作' },
              { value: 'plan', label: '只读计划模式' },
              { value: 'bypassPermissions', label: '跳过 CodeBuddy 权限确认' },
            ],
          },
        ],
      },
      configure: (input) => locked(async () => {
        const next = nextConfig(input)
        await backup(readLocalAgentConfig(deps, ID))
        if (next.modelSource === 'provider') sync(next, true)
        writeLocalAgentConfig(deps, ID, next)
        return probe()
      }),
      preview: async (input): Promise<LocalAgentConfigPreview> => {
        if ((input.modelSource ?? (input.authMode === 'provider' ? 'provider' : 'cli')) !== 'provider') return {
          agentId: ID, providerName: null, providerDisplayName: null, defaultModel: null, models: [],
          configHome: nativeHome, files: [], compatibilityNote: '原生认证模式不修改个人 CodeBuddy 配置。',
        }
        const data = providerData(deps, nextConfig(input))
        render(data, data.key)
        const previewUrl = new URL(data.url)
        for (const key of previewUrl.searchParams.keys()) previewUrl.searchParams.set(key, '***')
        const files = { 'settings.json': { model: data.model },
          'models.json': { models: modelEntries({ ...data, url: previewUrl.toString() }, maskSecret(data.key)) } }
        return {
          agentId: ID, providerName: data.provider.name, providerDisplayName: data.provider.displayName,
          defaultModel: data.model, models: data.models, configHome: home,
          files: FILES.map((name) => ({ filename: name, path: posix.join(home, name), language: 'json',
            content: `${JSON.stringify(files[name], null, 2)}\n`,
            note: name === 'models.json' ? '仅预览受管条目，密钥已脱敏；实际文件权限为 0600' : '仅预览默认模型，保留其他设置' })),
          compatibilityNote: data.key ? null : `公共 Provider 尚未配置密钥 ${data.provider.apiKeyEnv || 'API_KEY'}。`,
        }
      },
      restore: (id) => locked(async () => {
        const { manifest } = loadAgentBackup(deps, ID, id)
        if (manifest.modelSource !== 'provider') throw new Error('该备份不是 CodeBuddy 托管 Provider 配置')
        const next = nextConfig({ modelSource: 'provider', providerName: manifest.providerName, model: manifest.model, catalogModels: manifest.catalogModels })
        await backup(readLocalAgentConfig(deps, ID))
        sync(next, true)
        writeLocalAgentConfig(deps, ID, next)
        return probe()
      }),
      syncFromProviders: async () => {
        const saved = readLocalAgentConfig(deps, ID)
        return saved.modelSource === 'provider' ? sync(saved, true).changed : false
      },
    },
    resolveInjectedEnv: (outcome, overrides) => {
      const env = base.resolveInjectedEnv(outcome, overrides)
      if (outcome.env[CODEBUDDY_ENV_HOME]) env[CODEBUDDY_ENV_HOME] = outcome.env[CODEBUDDY_ENV_HOME]!
      return env
    },
  }
}
