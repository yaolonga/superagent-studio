/** Manages isolated Model Provider configs on AgentHost without polluting user native CLI homes. */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { portableModel } from '@superagent-studio/contracts/agent-defaults'

export type AgentHostModelApi = 'openai-responses' | 'openai-completions' | 'anthropic-messages' | 'gemini-api'
export type AgentHostModelSourceMode = 'cli' | 'provider'

export interface ManagedModelProviderMeta {
  readonly id: 'codex' | 'claude-code' | 'codebuddy' | 'opencode' | 'qwen' | 'gemini' | 'kimi'
  readonly envKey: string
  readonly nativeEnvKey: string
  readonly nativeSubdir: string
  readonly supportedApis: readonly AgentHostModelApi[]
  readonly defaultApi: AgentHostModelApi
  readonly configFormatHint: string
  readonly note: string
}

export const MANAGED_MODEL_PROVIDER_SPECS: Readonly<Record<string, ManagedModelProviderMeta>> = {
  codex: {
    id: 'codex',
    envKey: 'DSH_SUPERAGENT_CODEX_HOME',
    nativeEnvKey: 'CODEX_HOME',
    nativeSubdir: '.codex',
    supportedApis: ['openai-responses', 'openai-completions'],
    defaultApi: 'openai-responses',
    configFormatHint: 'config.toml + model_catalog.json + auth.json',
    note: 'Codex CLI 使用 OpenAI Responses 协议（wire_api = "responses"）；隔离目录写入 config.toml、model_catalog.json 与 auth.json，不修改个人 ~/.codex。',
  },
  'claude-code': {
    id: 'claude-code',
    envKey: 'DSH_SUPERAGENT_CLAUDE_HOME',
    nativeEnvKey: 'CLAUDE_CONFIG_DIR',
    nativeSubdir: '.claude',
    supportedApis: ['anthropic-messages'],
    defaultApi: 'anthropic-messages',
    configFormatHint: 'settings.json + model_catalog.json',
    note: 'Claude Code 使用 Anthropic Messages 协议；隔离目录写入 settings.json 与 model_catalog.json，通过 CLAUDE_CONFIG_DIR 生效，不修改个人 ~/.claude。',
  },
  codebuddy: {
    id: 'codebuddy',
    envKey: 'DSH_SUPERAGENT_CODEBUDDY_HOME',
    nativeEnvKey: 'CODEBUDDY_CONFIG_DIR',
    nativeSubdir: '.codebuddy',
    supportedApis: ['openai-completions', 'openai-responses'],
    defaultApi: 'openai-completions',
    configFormatHint: 'settings.json + models.json',
    note: 'CodeBuddy 的第三方 Provider 模型与平台账号登录相互独立；隔离目录写入 settings.json 与 models.json，不修改个人 ~/.codebuddy。',
  },
  opencode: {
    id: 'opencode',
    envKey: 'DSH_SUPERAGENT_OPENCODE_HOME',
    nativeEnvKey: 'OPENCODE_CONFIG_DIR',
    nativeSubdir: join('.config', 'opencode'),
    supportedApis: ['openai-completions', 'openai-responses', 'anthropic-messages'],
    defaultApi: 'openai-completions',
    configFormatHint: 'opencode.json',
    note: 'OpenCode 通过 OPENCODE_CONFIG_DIR 读取隔离目录中的 opencode.json，支持 OpenAI 兼容、OpenAI Responses 与 Anthropic 协议，不修改个人 ~/.config/opencode。',
  },
  qwen: {
    id: 'qwen',
    envKey: 'DSH_SUPERAGENT_QWEN_HOME',
    nativeEnvKey: 'QWEN_HOME',
    nativeSubdir: '.qwen',
    supportedApis: ['openai-completions', 'anthropic-messages'],
    defaultApi: 'openai-completions',
    configFormatHint: 'settings.json + .env',
    note: 'Qwen Code 通过 QWEN_HOME 读取隔离目录中的 settings.json 与 .env，支持 OpenAI 兼容与 Anthropic 协议，不修改个人 ~/.qwen。',
  },
  gemini: {
    id: 'gemini',
    envKey: 'DSH_SUPERAGENT_GEMINI_HOME',
    nativeEnvKey: 'GEMINI_CLI_HOME',
    nativeSubdir: '.gemini',
    supportedApis: ['gemini-api'],
    defaultApi: 'gemini-api',
    configFormatHint: '.gemini/settings.json + .gemini/.env',
    note: 'Gemini CLI 通过 GEMINI_CLI_HOME 读取隔离目录中的 .gemini/settings.json 与 .gemini/.env（配置 GEMINI_API_KEY 与 GOOGLE_GEMINI_BASE_URL），不修改个人 ~/.gemini。',
  },
  kimi: {
    id: 'kimi',
    envKey: 'DSH_SUPERAGENT_KIMI_HOME',
    nativeEnvKey: 'KIMI_CODE_HOME',
    nativeSubdir: '.kimi-code',
    supportedApis: ['openai-completions', 'anthropic-messages'],
    defaultApi: 'openai-completions',
    configFormatHint: 'config.toml',
    note: 'Kimi Code 通过 KIMI_CODE_HOME 读取隔离目录中的 config.toml，支持自定义 OpenAI 兼容或 Anthropic 协议 Provider，不修改个人 ~/.kimi-code。',
  },
}

interface StoredAgentModelProvider {
  mode: AgentHostModelSourceMode
  providerName: string
  api: AgentHostModelApi
  baseURL: string
  apiKey: string
  model: string
  models: string[]
  updatedAt: string
}

interface StoredFileShape {
  version: 1
  agents: Record<string, StoredAgentModelProvider>
}

export interface AgentModelProviderPreviewFile {
  readonly filename: string
  readonly path: string
  readonly content: string
}

export interface AgentModelProviderView {
  readonly providerId: string
  readonly supported: boolean
  readonly mode: AgentHostModelSourceMode
  readonly providerName: string
  readonly api: AgentHostModelApi
  readonly supportedApis: readonly AgentHostModelApi[]
  readonly baseURL: string
  readonly hasApiKey: boolean
  readonly apiKeyPreview: string
  readonly model: string
  readonly models: readonly string[]
  readonly configHome: string
  readonly managedHome: string
  readonly configFormatHint: string
  readonly note: string
  readonly updatedAt: string | null
  readonly previewFiles: readonly AgentModelProviderPreviewFile[]
}

export interface SaveAgentModelProviderInput {
  readonly mode: AgentHostModelSourceMode
  readonly providerName?: string
  readonly api?: string
  readonly baseURL?: string
  readonly apiKey?: string
  readonly clearApiKey?: boolean
  readonly model?: string
  readonly models?: readonly string[]
}

const STORE_FILE = 'agent-provider-configs.json'
const CODEBUDDY_MANIFEST = '.agent-host-models.json'
const appliedManagedHomes = new Map<string, string>()

export function supportsAgentHostModelProvider(providerId: string): boolean {
  return Object.hasOwn(MANAGED_MODEL_PROVIDER_SPECS, providerId)
}

export function managedAgentHomeDir(stateDir: string, providerId: string): string {
  return join(resolve(stateDir), 'agent-homes', providerId)
}

function storePath(stateDir: string): string {
  return join(resolve(stateDir), STORE_FILE)
}

function readStore(stateDir: string): StoredFileShape {
  const path = storePath(stateDir)
  try {
    if (!existsSync(path)) return { version: 1, agents: {} }
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredFileShape>
    if (parsed && typeof parsed === 'object' && parsed.agents && typeof parsed.agents === 'object') {
      return { version: 1, agents: parsed.agents as Record<string, StoredAgentModelProvider> }
    }
  } catch { /* fallback to empty store */ }
  return { version: 1, agents: {} }
}

function writeSecretFile(filePath: string, content: string): void {
  const dir = resolve(filePath, '..')
  mkdirSync(dir, { recursive: true })
  try { chmodSync(dir, 0o700) } catch { /* Windows ignores POSIX mode */ }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content, { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* ignore */ }
  renameSync(tmp, filePath)
}

function writeStore(stateDir: string, store: StoredFileShape): void {
  writeSecretFile(storePath(stateDir), `${JSON.stringify(store, null, 2)}\n`)
}

function maskSecret(secret: string): string {
  const trimmed = secret.trim()
  if (!trimmed) return ''
  if (trimmed.length <= 8) return '***'
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-3)}`
}

function normalizeModelList(rawModels: readonly string[] | undefined, defaultModel: string): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const push = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) return
    const valid = portableModel.safeParse(trimmed).data
    if (!valid || seen.has(valid)) return
    seen.add(valid)
    result.push(valid)
  }
  if (defaultModel) push(defaultModel)
  for (const item of rawModels ?? []) {
    if (typeof item === 'string') push(item)
  }
  return result.slice(0, 100)
}

function validateBaseUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new Error('请输入有效的 HTTP 或 HTTPS Base URL')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new Error('Base URL 必须是不包含凭据和锚点的 HTTP(S) 地址')
  }
  return parsed.toString().replace(/\/+$/, '')
}

export class ProviderEndpointChanged extends Error {
  constructor() { super('模型服务地址或协议已变化，请重新填写 API Key。') }
}

/** Keep the credential and its endpoint bound to the same read of the store. */
function resolveProviderKey(previous: StoredAgentModelProvider | undefined, api: AgentHostModelApi, baseURL: string, input?: string) {
  const supplied = input?.trim()
  if (supplied) return supplied
  if (!previous?.apiKey) return ''
  if (previous.api !== api || previous.baseURL !== baseURL) throw new ProviderEndpointChanged()
  return previous.apiKey
}

function sanitizeProviderSlug(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || 'custom-provider'
}

function formatTomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)
}

function normalizeClaudeBaseUrl(baseURL: string): string {
  try {
    const parsed = new URL(baseURL)
    const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '')
    return `${parsed.origin}${cleanPath}${parsed.search}${parsed.hash}`
  } catch {
    return baseURL.replace(/\/+$/, '').replace(/\/v1$/i, '')
  }
}

function normalizeCodeBuddyEndpoint(baseURL: string, api: AgentHostModelApi): string {
  const url = new URL(baseURL)
  url.pathname = url.pathname.replace(/\/+$/, '') || '/'
  if (api === 'openai-completions' && !url.pathname.endsWith('/chat/completions')) {
    url.pathname = `${url.pathname.replace(/\/$/, '')}/chat/completions`
  }
  return url.toString().replace(/\/$/, '')
}

function buildCodexFiles(home: string, cfg: StoredAgentModelProvider, masked: boolean): AgentModelProviderPreviewFile[] {
  const slug = sanitizeProviderSlug(cfg.providerName)
  const catalogPath = join(home, 'model_catalog.json')
  const configLines = [
    `# Auto-generated by agent-host for provider "${cfg.providerName || slug}"`,
    `model_provider = ${JSON.stringify(slug)}`,
    ...(cfg.model ? [`model = ${JSON.stringify(cfg.model)}`] : []),
    `model_catalog_json = ${JSON.stringify(catalogPath)}`,
    '',
    `[model_providers.${formatTomlKey(slug)}]`,
    `name = ${JSON.stringify(cfg.providerName || slug)}`,
    `base_url = ${JSON.stringify(cfg.baseURL)}`,
    'wire_api = "responses"',
    'requires_openai_auth = true',
    '',
  ]
  const catalog = {
    models: cfg.models.map((modelSlug, idx) => ({
      slug: modelSlug,
      display_name: modelSlug,
      description: `${modelSlug} via ${cfg.providerName || slug}`,
      default_reasoning_level: 'high',
      supported_reasoning_levels: [
        { effort: 'low', description: '' },
        { effort: 'medium', description: '' },
        { effort: 'high', description: '' },
        { effort: 'xhigh', description: '' },
      ],
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: idx + 1,
      support_verbosity: false,
      default_verbosity: null,
      apply_patch_tool_type: 'freeform',
      truncation_policy: { mode: 'tokens', limit: 10_000 },
      experimental_supported_tools: [],
      input_modalities: ['text', 'image'],
      context_window: 256_000,
      effective_context_window_percent: 95,
      supports_search_tool: true,
      supports_parallel_tool_calls: true,
      supports_reasoning_summaries: true,
    })),
  }
  const auth = { OPENAI_API_KEY: masked ? maskSecret(cfg.apiKey) : cfg.apiKey }
  return [
    { filename: 'config.toml', path: join(home, 'config.toml'), content: configLines.join('\n') },
    { filename: 'model_catalog.json', path: catalogPath, content: `${JSON.stringify(catalog, null, 2)}\n` },
    { filename: 'auth.json', path: join(home, 'auth.json'), content: `${JSON.stringify(auth, null, 2)}\n` },
  ]
}

function buildClaudeFiles(home: string, cfg: StoredAgentModelProvider, masked: boolean): AgentModelProviderPreviewFile[] {
  const baseURL = normalizeClaudeBaseUrl(cfg.baseURL)
  const keyField = /^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(baseURL)
    ? 'ANTHROPIC_API_KEY'
    : 'ANTHROPIC_AUTH_TOKEN'
  const env: Record<string, string> = {
    ...(baseURL ? { ANTHROPIC_BASE_URL: baseURL } : {}),
    ...(cfg.apiKey ? { [keyField]: masked ? maskSecret(cfg.apiKey) : cfg.apiKey } : {}),
    ...(cfg.model ? { ANTHROPIC_MODEL: cfg.model } : {}),
  }
  const catalog = {
    defaultModel: cfg.model || cfg.models[0] || null,
    models: cfg.models.map(slug => ({
      slug,
      displayName: slug,
      description: `${slug} via ${cfg.providerName || 'Custom Provider'}`,
    })),
  }
  return [
    { filename: 'settings.json', path: join(home, 'settings.json'), content: `${JSON.stringify({ env }, null, 2)}\n` },
    { filename: 'model_catalog.json', path: join(home, 'model_catalog.json'), content: `${JSON.stringify(catalog, null, 2)}\n` },
  ]
}

function readExistingJsonObject(filePath: string): Record<string, unknown> {
  try {
    if (!existsSync(filePath)) return {}
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function buildCodeBuddyFiles(home: string, cfg: StoredAgentModelProvider, masked: boolean): {
  files: AgentModelProviderPreviewFile[]
  manifest: { models: string[] }
} {
  const settings = readExistingJsonObject(join(home, 'settings.json'))
  const modelsFile = readExistingJsonObject(join(home, 'models.json'))
  const previousManifest = readExistingJsonObject(join(home, CODEBUDDY_MANIFEST))
  const oldIds = new Set(Array.isArray(previousManifest.models) ? previousManifest.models.filter((x): x is string => typeof x === 'string') : [])
  const newIds = new Set(cfg.models)
  const existingModels = Array.isArray(modelsFile.models) ? modelsFile.models : []
  const preserved = existingModels.filter(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return true
    const id = (item as Record<string, unknown>).id
    return typeof id !== 'string' || (!oldIds.has(id) && !newIds.has(id))
  })
  const endpoint = normalizeCodeBuddyEndpoint(cfg.baseURL, cfg.api)
  const managedEntries = cfg.models.map(id => ({
    id,
    name: id,
    vendor: cfg.providerName || 'Custom Provider',
    ...(cfg.api === 'openai-responses' ? { api: 'openai-responses' } : {}),
    url: endpoint,
    apiKey: masked ? maskSecret(cfg.apiKey) : cfg.apiKey,
    supportsToolCall: true,
  }))
  const nextSettings = { ...settings, ...(cfg.model ? { model: cfg.model } : {}) }
  const nextModels = { ...modelsFile, models: [...preserved, ...managedEntries] }
  return {
    files: [
      { filename: 'settings.json', path: join(home, 'settings.json'), content: `${JSON.stringify(nextSettings, null, 2)}\n` },
      { filename: 'models.json', path: join(home, 'models.json'), content: `${JSON.stringify(nextModels, null, 2)}\n` },
    ],
    manifest: { models: [...cfg.models] },
  }
}

function formatDotEnvLine(key: string, value: string): string {
  return `${key}=${JSON.stringify(value)}`
}

function buildOpenCodeFiles(home: string, cfg: StoredAgentModelProvider, masked: boolean): AgentModelProviderPreviewFile[] {
  const slug = sanitizeProviderSlug(cfg.providerName)
  const npmAdapter = cfg.api === 'anthropic-messages'
    ? '@ai-sdk/anthropic'
    : cfg.api === 'openai-responses'
      ? '@ai-sdk/openai'
      : '@ai-sdk/openai-compatible'
  const modelsMap: Record<string, { name: string }> = {}
  for (const modelId of cfg.models) {
    modelsMap[modelId] = { name: modelId }
  }
  const doc = {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      [slug]: {
        npm: npmAdapter,
        name: cfg.providerName || slug,
        options: {
          baseURL: cfg.api === 'anthropic-messages' ? normalizeClaudeBaseUrl(cfg.baseURL) : cfg.baseURL,
          apiKey: masked ? maskSecret(cfg.apiKey) : cfg.apiKey,
        },
        models: modelsMap,
      },
    },
    ...(cfg.model ? { model: `${slug}/${cfg.model}` } : {}),
  }
  return [
    { filename: 'opencode.json', path: join(home, 'opencode.json'), content: `${JSON.stringify(doc, null, 2)}\n` },
  ]
}

function buildQwenFiles(home: string, cfg: StoredAgentModelProvider, masked: boolean): AgentModelProviderPreviewFile[] {
  const isAnthropic = cfg.api === 'anthropic-messages'
  const apiKeyValue = masked ? maskSecret(cfg.apiKey) : cfg.apiKey
  const baseUrl = isAnthropic ? normalizeClaudeBaseUrl(cfg.baseURL) : cfg.baseURL
  const envKeyName = isAnthropic ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'
  const baseUrlKeyName = isAnthropic ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL'
  const modelKeyName = isAnthropic ? 'ANTHROPIC_MODEL' : 'OPENAI_MODEL'
  const providerBucket = isAnthropic ? 'anthropic' : 'openai'
  const settings = {
    security: { auth: { selectedType: providerBucket } },
    ...(cfg.model ? { model: { name: cfg.model } } : {}),
    modelProviders: {
      [providerBucket]: cfg.models.map(id => ({
        id,
        name: id,
        baseUrl,
        envKey: envKeyName,
      })),
    },
    env: {
      [baseUrlKeyName]: baseUrl,
      [envKeyName]: apiKeyValue,
      ...(cfg.model ? { [modelKeyName]: cfg.model } : {}),
    },
  }
  const envLines = [
    formatDotEnvLine(baseUrlKeyName, baseUrl),
    formatDotEnvLine(envKeyName, apiKeyValue),
    ...(cfg.model ? [formatDotEnvLine(modelKeyName, cfg.model)] : []),
    '',
  ]
  return [
    { filename: 'settings.json', path: join(home, 'settings.json'), content: `${JSON.stringify(settings, null, 2)}\n` },
    { filename: '.env', path: join(home, '.env'), content: envLines.join('\n') },
  ]
}

function buildGeminiFiles(home: string, cfg: StoredAgentModelProvider, masked: boolean): AgentModelProviderPreviewFile[] {
  const geminiDir = join(home, '.gemini')
  const apiKeyValue = masked ? maskSecret(cfg.apiKey) : cfg.apiKey
  const settings = {
    security: { auth: { selectedType: 'gemini-api-key' } },
    ...(cfg.model ? { model: { name: cfg.model } } : {}),
  }
  const envLines = [
    formatDotEnvLine('GEMINI_API_KEY', apiKeyValue),
    formatDotEnvLine('GOOGLE_GEMINI_BASE_URL', cfg.baseURL),
    '',
  ]
  return [
    { filename: '.gemini/settings.json', path: join(geminiDir, 'settings.json'), content: `${JSON.stringify(settings, null, 2)}\n` },
    { filename: '.gemini/.env', path: join(geminiDir, '.env'), content: envLines.join('\n') },
  ]
}

function buildKimiFiles(home: string, cfg: StoredAgentModelProvider, masked: boolean): AgentModelProviderPreviewFile[] {
  const slug = sanitizeProviderSlug(cfg.providerName)
  const providerType = cfg.api === 'anthropic-messages' ? 'anthropic' : 'openai'
  const apiKeyValue = masked ? maskSecret(cfg.apiKey) : cfg.apiKey
  const lines = [
    `# Auto-generated by agent-host for provider "${cfg.providerName || slug}"`,
    ...(cfg.model ? [`default_model = ${JSON.stringify(`${slug}/${cfg.model}`)}`] : []),
    '',
    `[providers.${formatTomlKey(slug)}]`,
    `type = ${JSON.stringify(providerType)}`,
    `base_url = ${JSON.stringify(cfg.api === 'anthropic-messages' ? normalizeClaudeBaseUrl(cfg.baseURL) : cfg.baseURL)}`,
    `api_key = ${JSON.stringify(apiKeyValue)}`,
    '',
  ]
  for (const modelId of cfg.models) {
    lines.push(
      `[models.${JSON.stringify(`${slug}/${modelId}`)}]`,
      `provider = ${JSON.stringify(slug)}`,
      `model = ${JSON.stringify(modelId)}`,
      'max_context_size = 131072',
      '',
    )
  }
  return [
    { filename: 'config.toml', path: join(home, 'config.toml'), content: lines.join('\n') },
  ]
}

function buildFilesForProvider(
  providerId: ManagedModelProviderMeta['id'],
  home: string,
  cfg: StoredAgentModelProvider,
  masked: boolean,
): { files: AgentModelProviderPreviewFile[]; manifest?: { models: string[] } } {
  switch (providerId) {
    case 'codex': return { files: buildCodexFiles(home, cfg, masked) }
    case 'claude-code': return { files: buildClaudeFiles(home, cfg, masked) }
    case 'codebuddy': return buildCodeBuddyFiles(home, cfg, masked)
    case 'opencode': return { files: buildOpenCodeFiles(home, cfg, masked) }
    case 'qwen': return { files: buildQwenFiles(home, cfg, masked) }
    case 'gemini': return { files: buildGeminiFiles(home, cfg, masked) }
    case 'kimi': return { files: buildKimiFiles(home, cfg, masked) }
  }
}

function writeManagedAgentHomeFiles(stateDir: string, providerId: ManagedModelProviderMeta['id'], cfg: StoredAgentModelProvider): void {
  const home = managedAgentHomeDir(stateDir, providerId)
  mkdirSync(home, { recursive: true })
  try { chmodSync(home, 0o700) } catch { /* ignore on Windows */ }

  const { files, manifest } = buildFilesForProvider(providerId, home, cfg, false)
  for (const file of files) {
    writeSecretFile(file.path, file.content)
  }
  if (manifest) {
    writeSecretFile(join(home, CODEBUDDY_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)
  }
}

/** Syncs active AgentHost-managed isolated config homes into the target env object. */
export function syncAgentHostManagedHomes(stateDir: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const store = readStore(stateDir)
  const active: Record<string, string> = {}
  for (const spec of Object.values(MANAGED_MODEL_PROVIDER_SPECS)) {
    const saved = store.agents[spec.id]
    const home = managedAgentHomeDir(stateDir, spec.id)
    if (saved?.mode === 'provider' && saved.baseURL && saved.model) {
      env[spec.envKey] = home
      appliedManagedHomes.set(spec.envKey, home)
      active[spec.envKey] = home
    } else if (appliedManagedHomes.get(spec.envKey) === env[spec.envKey] || env[spec.envKey] === home) {
      delete env[spec.envKey]
      appliedManagedHomes.delete(spec.envKey)
    }
  }
  return active
}

export function getAgentModelProviderView(
  stateDir: string,
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): AgentModelProviderView {
  const spec = MANAGED_MODEL_PROVIDER_SPECS[providerId]
  if (!spec) {
    throw new Error(`智能体 ${providerId} 暂不支持在 AgentHost 配置自定义模型 Provider`)
  }
  const store = readStore(stateDir)
  const saved = store.agents[providerId]
  const managedHome = managedAgentHomeDir(stateDir, providerId)
  const mode: AgentHostModelSourceMode = saved?.mode === 'provider' ? 'provider' : 'cli'
  const nativeHome = env[spec.nativeEnvKey]?.trim() || join(homedir(), spec.nativeSubdir)
  const configHome = mode === 'provider' ? managedHome : nativeHome

  let previewFiles: AgentModelProviderPreviewFile[] = []
  if (mode === 'provider' && saved && saved.baseURL && saved.model) {
    previewFiles = buildFilesForProvider(spec.id, managedHome, saved, true).files
  }

  return {
    providerId,
    supported: true,
    mode,
    providerName: saved?.providerName ?? '',
    api: saved?.api ?? spec.defaultApi,
    supportedApis: spec.supportedApis,
    baseURL: saved?.baseURL ?? '',
    hasApiKey: Boolean(saved?.apiKey),
    apiKeyPreview: saved?.apiKey ? maskSecret(saved.apiKey) : '',
    model: saved?.model ?? '',
    models: saved?.models ?? [],
    configHome,
    managedHome,
    configFormatHint: spec.configFormatHint,
    note: spec.note,
    updatedAt: saved?.updatedAt ?? null,
    previewFiles,
  }
}

export function saveAgentModelProviderConfig(
  stateDir: string,
  providerId: string,
  input: SaveAgentModelProviderInput,
  env: NodeJS.ProcessEnv = process.env,
): AgentModelProviderView {
  const spec = MANAGED_MODEL_PROVIDER_SPECS[providerId]
  if (!spec) {
    throw new Error(`智能体 ${providerId} 暂不支持在 AgentHost 配置自定义模型 Provider`)
  }
  if (input.mode !== 'cli' && input.mode !== 'provider') {
    throw new Error('配置模式必须是 cli 或 provider')
  }
  const store = readStore(stateDir)
  const previous = store.agents[providerId]

  if (input.mode === 'cli') {
    store.agents[providerId] = {
      mode: 'cli',
      providerName: previous?.providerName ?? '',
      api: previous?.api ?? spec.defaultApi,
      baseURL: previous?.baseURL ?? '',
      apiKey: input.clearApiKey ? '' : (previous?.apiKey ?? ''),
      model: previous?.model ?? '',
      models: previous?.models ?? [],
      updatedAt: new Date().toISOString(),
    }
    writeStore(stateDir, store)
    syncAgentHostManagedHomes(stateDir, env)
    return getAgentModelProviderView(stateDir, providerId, env)
  }

  const api = (input.api ?? spec.defaultApi) as AgentHostModelApi
  if (!spec.supportedApis.includes(api)) {
    throw new Error(`不支持的 API 协议：${api}（允许：${spec.supportedApis.join(' / ')}）`)
  }
  const baseURL = validateBaseUrl(input.baseURL ?? '')
  const rawModel = (input.model ?? '').trim()
  const model = portableModel.safeParse(rawModel).data
  if (!model) {
    throw new Error('请输入有效的默认模型名称（仅支持字母、数字及 . _ : / @ + ~ -）')
  }
  const models = normalizeModelList(input.models, model)
  const providerName = (input.providerName ?? '').trim().slice(0, 80) || 'custom-provider'
  if (/[\r\n]/.test(providerName)) throw new Error('模型服务名称不能包含换行符')
  const apiKey = input.clearApiKey ? '' : resolveProviderKey(previous, api, baseURL, input.apiKey)
  if (!apiKey) {
    throw new Error('请填写 API Key')
  }

  const next: StoredAgentModelProvider = {
    mode: 'provider',
    providerName,
    api,
    baseURL,
    apiKey,
    model,
    models,
    updatedAt: new Date().toISOString(),
  }
  writeManagedAgentHomeFiles(stateDir, spec.id, next)
  store.agents[providerId] = next
  writeStore(stateDir, store)
  syncAgentHostManagedHomes(stateDir, env)
  return getAgentModelProviderView(stateDir, providerId, env)
}

export interface FetchAgentModelProviderModelsInput {
  readonly api?: string
  readonly baseURL?: string
  readonly apiKey?: string
}

export interface FetchAgentModelProviderModelsResult {
  readonly models: readonly string[]
  readonly endpoint: string
}

function parseModelIdsFromPayload(payload: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return
    const cleaned = raw.trim().replace(/^models\//i, '')
    if (!cleaned) return
    const valid = portableModel.safeParse(cleaned).data
    if (!valid || seen.has(valid)) return
    seen.add(valid)
    out.push(valid)
  }
  const inspectList = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (out.length >= 300) break
      if (typeof item === 'string') {
        push(item)
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>
        push(rec.id ?? rec.name ?? rec.model ?? rec.slug)
      }
    }
  }
  if (Array.isArray(payload)) {
    inspectList(payload)
  } else if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>
    inspectList(rec.data)
    inspectList(rec.models)
    inspectList(rec.items)
  }
  return out
}

function modelListCandidates(
  api: AgentHostModelApi,
  baseURL: string,
  apiKey: string,
): Array<{ url: string; headers: Record<string, string> }> {
  const clean = baseURL.replace(/\/+$/, '')
  if (api === 'gemini-api') {
    const root = clean.replace(/\/v1beta$/i, '').replace(/\/v1$/i, '')
    return [
      { url: `${root}/v1beta/models`, headers: { accept: 'application/json', 'x-goog-api-key': apiKey } },
      { url: `${clean}/models`, headers: { accept: 'application/json', 'x-goog-api-key': apiKey, authorization: `Bearer ${apiKey}` } },
    ]
  }
  if (api === 'anthropic-messages') {
    const root = normalizeClaudeBaseUrl(clean.replace(/\/messages$/i, ''))
    const headers: Record<string, string> = {
      accept: 'application/json',
      'x-api-key': apiKey,
      authorization: `Bearer ${apiKey}`,
      'anthropic-version': '2023-06-01',
    }
    const candidates = [{ url: `${root}/v1/models`, headers }]
    if (`${clean}/models` !== `${root}/v1/models`) candidates.push({ url: `${clean}/models`, headers })
    return candidates
  }
  const root = clean.replace(/\/chat\/completions$/i, '').replace(/\/responses$/i, '')
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${apiKey}`,
  }
  const candidates = [{ url: `${root}/models`, headers }]
  if (!/\/v\d+(?:alpha|beta)?$/i.test(root)) {
    candidates.push({ url: `${root}/v1/models`, headers })
  }
  return candidates
}

export async function fetchAgentModelProviderModels(
  stateDir: string,
  providerId: string,
  input: FetchAgentModelProviderModelsInput,
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<FetchAgentModelProviderModelsResult> {
  const spec = MANAGED_MODEL_PROVIDER_SPECS[providerId]
  if (!spec) {
    throw new Error(`智能体 ${providerId} 暂不支持配置自定义模型 Provider`)
  }
  const store = readStore(stateDir)
  const previous = store.agents[providerId]
  const api = (input.api ?? previous?.api ?? spec.defaultApi) as AgentHostModelApi
  if (!spec.supportedApis.includes(api)) {
    throw new Error(`不支持的 API 协议：${api}`)
  }
  const baseURL = validateBaseUrl(input.baseURL?.trim() || previous?.baseURL || '')
  const apiKey = resolveProviderKey(previous, api, baseURL, input.apiKey)
  if (!apiKey) {
    throw new Error('请先填写 API Key（或先保存过密钥）再获取模型列表')
  }

  const candidates = modelListCandidates(api, baseURL, apiKey)
  let lastError = '未获取到可用模型列表'
  for (const candidate of candidates) {
    signal?.throwIfAborted()
    try {
      const timeout = AbortSignal.timeout(12_000)
      const response = await fetchImpl(candidate.url, {
        method: 'GET',
        redirect: 'error',
        headers: candidate.headers,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (!response.ok) {
        const bodyText = await response.text().catch(() => '')
        const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 140)
        const safeSnippet = snippet ? snippet.replaceAll(apiKey, '[redacted]') : ''
        lastError = `HTTP ${response.status}${safeSnippet ? `：${safeSnippet}` : ''}`
        if (response.status === 401 || response.status === 403) break
        continue
      }
      const payload = await response.json() as unknown
      const models = parseModelIdsFromPayload(payload).filter(model => model !== apiKey)
      if (models.length > 0) {
        return { models, endpoint: candidate.url }
      }
      lastError = '接口返回成功但未解析到可用模型 ID'
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      lastError = msg.replaceAll(apiKey, '[redacted]').slice(0, 180)
    }
  }
  throw new Error(`拉取模型列表失败（${lastError}），请检查 Base URL、协议与 API Key，或手动填写模型 ID`)
}

function formatEffectiveProviderModel(
  providerId: ManagedModelProviderMeta['id'],
  providerName: string,
  modelId: string,
): string {
  const clean = modelId.trim()
  if (!clean) return ''
  if (providerId === 'opencode' || providerId === 'kimi') {
    const slug = sanitizeProviderSlug(providerName)
    return clean.startsWith(`${slug}/`) ? clean : `${slug}/${clean}`
  }
  return clean
}

export function summarizeAgentModelProvider(stateDir: string, providerId: string): {
  supported: boolean
  mode?: AgentHostModelSourceMode
  providerName?: string
  model?: string
  effectiveModel?: string
  effectiveModels?: readonly string[]
} {
  if (!supportsAgentHostModelProvider(providerId)) return { supported: false }
  const spec = MANAGED_MODEL_PROVIDER_SPECS[providerId]!
  const saved = readStore(stateDir).agents[providerId]
  if (!saved || saved.mode !== 'provider') return { supported: true, mode: 'cli' }
  const providerName = saved.providerName || 'custom-provider'
  const effectiveModel = saved.model ? formatEffectiveProviderModel(spec.id, providerName, saved.model) : undefined
  const effectiveModels = (saved.models ?? [])
    .map(m => formatEffectiveProviderModel(spec.id, providerName, m))
    .filter(Boolean)
  return {
    supported: true,
    mode: 'provider',
    ...(saved.providerName ? { providerName: saved.providerName } : {}),
    ...(saved.model ? { model: saved.model } : {}),
    ...(effectiveModel ? { effectiveModel } : {}),
    ...(effectiveModels.length ? { effectiveModels } : {}),
  }
}
