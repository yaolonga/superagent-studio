import * as profileEnvironment from './profile/environment.js'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  CreateJobFailure,
  CreateJobState,
  CreateJobStep,
  ExecutorKind,
  OverviewResponse,
  PlatformInfoResponse,
  ProfileDetailResponse,
  ProfileSharedVar,
  ProfileSummary,
  ScopeConflict,
  SharedModelsInfo,
} from '../../shared/types.js'
import { isProfileUp } from '../../shared/types.js'
import {
  health,
  invalidatePanelToken,
  keyFromEnv,
  listDir,
  management,
  type OverlayInfo,
  type PanelTokenRecord,
  panelToken,
  panelTokens,
  readLiveSkillEnvFile,
  readOverlay,
  readProfilePackage,
  readProject,
  removePersistedPanelToken,
} from '../infra/dsh-client.js'
import {
  LOGS,
  MODELS,
  PATHS,
  PORT,
  PROFILES,
  PROJECTS,
  RUNTIME,
  getPanelProxyEnabled,
  isPortListening,
  proxyEnv,
  run,
  runStreaming,
} from '../infra/exec.js'
import {
  IS_WIN_HOST,
  USES_WSL,
  WSL_INFO,
  rtExists,
  rtMkdir,
  rtReadText,
  rtRemoveFileSync,
  rtRemoveTree,
  rtStat,
  rtWriteText,
  toHostPath,
} from '../infra/runtime.js'
import { extractArchive } from './archive.js'
import { bootstrapNodeStatus } from './bootstrap.js'
import {
  clearProfileModel,
  downloadPlugins,
  listDownloaded,
  specName,
  writeProfileModel,
  writeProfileProviders,
} from './catalog.js'
import {
  checkRepositoryAccess,
  getRepositoryIdentityToken,
  resolveGithubCli,
  resolveRepositoryIdentity,
} from './identity.js'
import { syncProfileMcpsAndEnv } from './mcps/bindings.js'
import { listMcps } from './mcps/definitions.js'
import { getAgentRuntimeRegistry, requireProfileExecutor, resolveProfileAgentRuntimeEnv } from './local-agents/index.js'
import { detectRepositoryCapabilities } from './repositories/capabilities.js'
import {
  type RepositoryMigrationInput,
  applyRepositoryMigration,
  previewRepositoryMigration,
} from './repositories/migration.js'
import { repositoryKey } from './repositories/normalize.js'
import { readRepositoryRef, redactRepositorySecrets } from './repositories/profile.js'
import { normalizeRepositoryRef, requireRepositoryStrategy } from './repositories/registry.js'
import { ensureProfileServiceLoadsSkillsEnv } from './profile-env/runtime.js'
import { syncProfileSkillsAndEnv } from './skills/bindings.js'
import { listSkills } from './skills/catalog.js'
import { ALL_SOURCE_STRATEGIES, getSourceStrategy } from './sources/registry.js'
import { bundledSourceAvailable } from './sources/availability.js'
import { assertSafeClonePath, getTemplate } from './templates.js'
import { syncExecutorPrepareRuntime } from './workflow-apply.js'
import { withProfileWorkflowMutation } from './release/service.js'
import {
  isProfileCreationPending, profileLifecycleController, profileWatchdogView, rememberCreatedProfile, superviseRuntimeProfiles,
  withProfileCreation,
} from './profile/lifecycle/runtime.js'
import type { ProfileServiceOptions } from './profile/lifecycle/controller.js'
import { stopProfileService } from './profile/lifecycle/control.js'
import { createProfileLifecycleTracker, readProfileLifecycleTrace } from './profile/lifecycle/progress.js'
import type { ProfileServiceResult } from './profile/lifecycle/types.js'

export { readProfileLifecycleTrace }
import { ensureProfileId } from './profile/machine-overlay.js'
import { initializeProfileAgentDefaults } from './profile/agent-defaults.js'
import { editSourcePolicy, normalizeSyncChat, putSetting, saveFeishuSettings } from './profile/source-settings.js'
import {
  CREATE_JOB_LOG_LIMIT,
  loadPersistedCreateJobs,
  persistCreateJob as persistCreateJobRecord,
  sanitizeCreateJobText,
  type StoredCreateJob,
} from './profile/create-job-store.js'

export function readModels(): SharedModelsInfo {
  if (!rtExists(MODELS)) return { provider: null, model: null, providers: [] }
  const text = rtReadText(MODELS)
  const block = /- id:\s*agent-default-model[\s\S]*?(?=\n- id: |\n# |$)/.exec(text)?.[0] ?? ''
  const provider = /^\s*provider:\s*(.+)$/m.exec(block)?.[1]?.trim() ?? null
  const model = /^\s*model:\s*(.+)$/m.exec(block)?.[1]?.trim() ?? null
  const providers = [...text.matchAll(/^ {6}([a-z0-9-]+):$/gm)].map((m) => m[1])
  return { provider, model, providers: [...new Set(providers)] }
}

export function writeDefaultModel(provider: string, model: string): void {
  const text = rtReadText(MODELS)
  const pattern = /(- id:\s*agent-default-model[\s\S]*?config:\s*\n)([\s\S]*?)(?=\n- id: |\n# |$)/
  if (!pattern.test(text)) throw new Error('agent-default-model block not found in models.patch.yml')
  const next = text.replace(
    pattern,
    (_match, head) => `${head}    provider: ${provider}\n    model: ${model}\n`,
  )
  rtWriteText(MODELS, next)
}

export async function detail(name: string, _panelHost = '127.0.0.1'): Promise<ProfileDetailResponse> {
  const overlay = readOverlay(name)
  const project = readProject(name)
  const repository = readRepositoryRef(project)
  const pkg = readProfilePackage(name)
  const client = overlay.port ? await management(overlay.port).catch(() => undefined) : undefined
  const result: ProfileDetailResponse = {
    name,
    alias: project.alias ?? null,
    port: overlay.port,
    feishu: overlay.feishu === true,
    dingtalk: overlay.dingtalk === true,
    panelUrl: client ? `/panel/${encodeURIComponent(name)}/?token=${client.token}` : null,
    directPanelUrl: client && overlay.port ? `http://127.0.0.1:${overlay.port}/?token=${client.token}` : null,
    repo: repository?.repo ?? null,
    repository,
    branch: repository?.branch ?? null,
    allow: project.allow ?? null,
    clone: project.clone ?? null,
    model: project.model ?? null,
    dependencies: pkg.dependencies,
    bundles: pkg.bundles,
    state: null,
    settings: null,
    sources: null,
    error: null,
  }
  if (!client) {
    result.error = '这个 profile 还没有可用的面板 token（先启动一次）'
    return result
  }
  try {
    result.state = await client.get('state')
  } catch (error: any) {
    result.error = String(error?.message ?? error)
  }
  try {
    result.settings = redactRepositorySecrets(await client.get('settings'))
  } catch {
    /* optional */
  }
  try {
    result.sources = redactRepositorySecrets(await client.get('sources'))
  } catch {
    /* optional */
  }
  return result
}

export async function fetchProviderModels(
  baseURL: string,
  apiKeyEnv: string,
  key: string,
  api = 'openai-completions',
) {
  const base = baseURL.replace(/\/+$/, '')
  if (!/^https?:\/\//.test(base)) throw new Error('baseURL 需要是 http(s) 地址')
  const fromEnv = key ? '' : keyFromEnv(apiKeyEnv)
  const token = key || fromEnv
  const keySource = key ? 'form' : fromEnv ? 'env.local' : 'none'
  const url = `${base}/models`

  const anthropicStyle = api === 'anthropic-messages'
  const headerSets: Record<string, string>[] = anthropicStyle
    ? [{ 'x-api-key': token, 'anthropic-version': '2023-06-01' }, { authorization: `Bearer ${token}` }]
    : [{ authorization: `Bearer ${token}` }, { 'x-api-key': token, 'anthropic-version': '2023-06-01' }]

  const attempts: string[] = []
  for (const style of headerSets) {
    const headers: Record<string, string> = { accept: 'application/json', ...style }
    if (!token) {
      delete headers.authorization
      delete headers['x-api-key']
    }
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) })
      if (response.ok) {
        const body = (await response.json()) as any
        const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
        const models: string[] = list
          .map((item: any) => (typeof item === 'string' ? item : (item?.id ?? item?.name)))
          .filter(Boolean)
        return {
          models: [...new Set(models)],
          errors: [],
          keySource,
          usedKey: Boolean(token),
          authStyle: headers.authorization ? 'bearer' : headers['x-api-key'] ? 'x-api-key' : 'none',
          retried: attempts.length > 0,
        }
      }
      attempts.push(
        `${url} → HTTP ${response.status}${response.status === 401 ? (token ? '（密钥被拒绝）' : '（没有可用密钥）') : ''}`,
      )
    } catch (error: any) {
      attempts.push(`${url} → ${String(error?.message ?? error).slice(0, 120)}`)
    }
  }
  return { models: [], errors: attempts, keySource, usedKey: Boolean(token) }
}


/** OS-aware platform facts: reports Windows host + WSL bridge when running on Windows. */
export async function platformInfo(): Promise<PlatformInfoResponse> {
  const inWsl = USES_WSL
  const distro = IS_WIN_HOST ? WSL_INFO.distro : (process.env.WSL_DISTRO_NAME ?? null)
  const wslReady = IS_WIN_HOST ? WSL_INFO.available : inWsl
  const nodeRuntime = await bootstrapNodeStatus()
  const checks: { id: string; label: string; value: string; ok: boolean }[] = [
    {
      id: 'platform',
      label: '运行平台',
      value: IS_WIN_HOST
        ? `Windows 宿主机 + ${wslReady ? `WSL (${distro})` : '未安装 WSL2'}`
        : inWsl
          ? `WSL${distro ? `（${distro}）` : ''}`
          : process.platform,
      ok: wslReady || process.platform === 'linux' || process.platform === 'darwin',
    },
  ]
  if (USES_WSL) {
    checks.push({
      id: 'windows-interop',
      label: 'WSL 桥接',
      value: wslReady ? `已连接 (${distro ?? 'WSL'})` : '未检测到 WSL2',
      ok: wslReady,
    })
  }
  checks.push({ id: 'zip', label: '压缩包解压', value: '内置（纯 Node，支持 zip / tar.gz）', ok: true })
  checks.push({
    id: 'node', label: '内置 Node', value: nodeRuntime.version ?? (nodeRuntime.installed ? '无法运行' : '未安装'),
    ok: Boolean(nodeRuntime.version),
  })

  const binaries = [
    { bin: 'node', ok: Boolean(nodeRuntime.version) },
    { bin: 'dsh', ok: rtExists(posix.join(PATHS.dsh, 'bin', 'dsh')) },
    {
      bin: 'pnpm',
      ok:
        rtExists(posix.join(PATHS.dsh, 'bin', 'pnpm')) ||
        rtExists(posix.join(PATHS.dsh, 'lib', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')) ||
        rtExists(posix.join(PATHS.dsh, 'lib', 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')),
    },
    { bin: 'gh', ok: rtExists(posix.join(PATHS.gh, 'bin', 'gh')) || rtExists(posix.join(PATHS.bin, 'gh')) },
    { bin: 'lark-cli', ok: rtExists(posix.join(PATHS.lark, 'bin', 'lark-cli')) },
  ]

  const steps: { id: string; title: string; done: boolean; hint: string }[] = []
  if (USES_WSL) {
    steps.push({
      id: 'wsl',
      title: 'WSL2（Windows 必需）',
      done: wslReady,
      hint: 'Windows 上通过 WSL2 运行 Linux 版 DSH 运行时',
    })
  }
  steps.push(
    {
      id: 'node',
      title: '运行时（node / pnpm / dsh / gh）',
      done: binaries.every((item) => item.bin === 'lark-cli' || item.ok),
      hint: '运行 bash scripts/init.sh 安装到 toolchain/，不污染系统',
    },
    {
      id: 'lark',
      title: '飞书 CLI（可选）',
      done: rtExists(posix.join(PATHS.lark, 'bin', 'lark-cli')),
      hint: '只有启用飞书来源才需要',
    },
  )

  return {
    inWsl,
    distro,
    platform: process.platform,
    runtime: RUNTIME,
    nodeRuntime,
    steps,
    binaries,
    checks,
  }
}

export async function uploadPlugin(filename: string, buffer: Buffer) {
  const safe =
    String(filename ?? '')
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .slice(0, 80) || 'plugin.tar.gz'
  const destRuntime = posix.join(PATHS.pluginStore, 'vendor', safe.replace(/\.(zip|tar\.gz|tgz)$/i, ''))
  await rtRemoveTree(destRuntime)
  const extracted = extractArchive(buffer, safe, toHostPath(destRuntime))

  const findManifest = (dir: string): string | undefined => {
    if (rtExists(posix.join(dir, 'package.json'))) return dir
    for (const entry of listDir(dir).filter((item) => item.isDirectory())) {
      const nested = posix.join(dir, entry.name)
      if (rtExists(posix.join(nested, 'package.json'))) return nested
    }
    return undefined
  }
  const root = findManifest(destRuntime)
  if (!root) throw new Error('压缩包里没有找到 package.json')
  const pkg = JSON.parse(rtReadText(posix.join(root, 'package.json')))
  if (!pkg.name) throw new Error('package.json 缺少 name')
  const result = await downloadPlugins(RUNTIME, [`link:${root}`], 'upload')
  return {
    ...extracted,
    name: pkg.name,
    version: pkg.version ?? 'local',
    path: root,
    isDshPlugin: Boolean(pkg.dsh),
    ...result,
  }
}

function setOverlayRow(name: string, id: string, on: boolean): { enabled: boolean; changed: boolean } {
  const path = posix.join(PROJECTS, name, 'machine.patch.yml')
  if (!rtExists(path)) throw new Error(`${name} 没有 machine 覆盖层`)
  let text = rtReadText(path)
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const has = new RegExp(`- id:\\s*${escaped}`).test(text)
  let changed = false
  if (on && !has) {
    text = `${text.trimEnd()}\n- id: ${id}\n  disabled: false\n`
    rtWriteText(path, text)
    changed = true
  } else if (!on && has) {
    text = text.replace(new RegExp(`\\n- id:\\s*${escaped}[\\s\\S]*?(?=\\n- id: |\\n# |$)`), '')
    rtWriteText(path, text)
    changed = true
  }
  return { enabled: on, changed }
}

export function setSourceOverlayRow(
  name: string,
  sourceId: string,
  on: boolean,
): { enabled: boolean; changed: boolean } {
  const strategy = getSourceStrategy(sourceId)
  if (!strategy) throw new Error(`未知来源 ${sourceId}`)
  return setOverlayRow(name, strategy.descriptor.overlayId, on)
}

async function updateSourcePolicy(
  port: number | undefined,
  sourceId: string,
  expectedRevision: number | undefined,
  mutate: (section: Record<string, any>) => void,
): Promise<void> {
  const client = port ? await management(port) : undefined
  if (!client) throw new Error('这个 profile 的管理 API 不可用，先启动服务')

  const view = await client.get('settings')
  const change = editSourcePolicy(view.blocks?.policy, sourceId, expectedRevision, mutate)
  await putSetting(client, 'policy', change)
}

export async function saveFeishuSyncChat(
  _name: string,
  port: number | undefined,
  syncChat: string,
  revision?: number,
) {
  const value = normalizeSyncChat(syncChat)
  await updateSourcePolicy(port, 'feishu', revision, (section) => {
    section.syncChat = value
  })
  return { syncChat: value, saved: true }
}

export async function saveSourceAllowed(
  _name: string,
  port: number | undefined,
  sourceId: string,
  allowed: { id: string; name?: string }[],
  revision?: number,
) {
  const clean = allowed
    .map((u) => ({ id: String(u.id ?? '').trim(), ...(u.name ? { name: String(u.name).trim() } : {}) }))
    .filter((u) => u.id)
  if (clean.some((user) => !/^[A-Za-z0-9._-]+$/.test(user.id)))
    throw new Error('允许名单仅支持字母、数字、点、下划线和横线')
  await updateSourcePolicy(port, sourceId, revision, (section) => {
    section.allowed = clean
  })
  return { allowed: clean, saved: true }
}

export function assertNoSourceScopeConflict(
  profileName: string,
  sourceId: string,
  incoming: { identityRef?: string; chatIds: string[]; directMessages: boolean; broad: boolean },
): void {
  const strategy = getSourceStrategy(sourceId)
  if (!strategy) return
  const label = strategy.descriptor.label
  const incomingIdentity = incoming.identityRef || 'default'
  const others = listDir(PROJECTS)
    .filter((e) => e.isDirectory() && e.name !== profileName)
    .map((e) => e.name)

  for (const other of others) {
    const overlay = readOverlay(other)
    const project = readProject(other)
    const isEnabled = overlay.sources?.[sourceId] ?? Boolean((project as any)[sourceId])
    if (!isEnabled) continue
    const otherScope = strategy.extractConflictScope(project)
    if ((otherScope.identityRef || 'default') !== incomingIdentity) continue
    for (const chatId of incoming.chatIds) {
      if (otherScope.chatIds.includes(chatId)) {
        throw new Error(`${label}群 ${chatId} 已被 ${other} 使用；同一个群只能配置给一个 profile`)
      }
    }
    if (incoming.directMessages && otherScope.directMessages) {
      throw new Error(`${label}私聊已被 ${other} 开启；同一个机器人私聊只能配置给一个 profile`)
    }
    if (incoming.broad && otherScope.broad) {
      throw new Error(
        `「${strategy.descriptor.broadConflictLabel}」已被 ${other} 开启，不能在多个 profile 同时开启`,
      )
    }
    if (incoming.broad && otherScope.chatIds.length) {
      throw new Error(
        `「${strategy.descriptor.broadConflictLabel}」会与 ${other} 指定的群（${otherScope.chatIds.join('、')}）重叠`,
      )
    }
    if (incoming.chatIds.length && otherScope.broad) {
      throw new Error(`「${strategy.descriptor.broadConflictLabel}」已在 ${other} 开启，会与当前指定群重叠`)
    }
  }
}

export function validateSourcePayload(name: string, payload: any, creating = false): void {
  const id = String(payload?.id ?? '')
  if (!id) throw new Error('缺少来源 id')
  if (payload?.value?.enabled === false) return
  if (id === 'feishu' && typeof payload.syncChat === 'string') normalizeSyncChat(payload.syncChat)
  const strategy = getSourceStrategy(id)
  if (strategy && payload?.value?.config) {
    const draft = JSON.parse(JSON.stringify(payload.value.config))
    if (!creating) {
      const sid = strategy.descriptor.id
      if (sid === 'feishu' || sid === 'dingtalk') {
        draft.identityRef ??= readProject(name)[sid]?.identityRef
      }
    }
    const scope = strategy.extractConfigScope(draft)
    strategy.prepareConfig(draft, { runtime: RUNTIME })
    assertNoSourceScopeConflict(name, id, scope)
  }
}

export async function profileSource(name: string, port: number | undefined, payload?: any, creating = false) {
  const project = readProject(name)

  if (!payload) {
    const view = port ? await management(port).then(client => client?.get('settings')).catch(() => undefined) : undefined
    const sources = (view?.sources ?? []).map((source: any) => ({
      id: source.id,
      enabled: source.enabled,
      revision: source.revision,
    }))
    return { sources, project: { ...project, repository: readRepositoryRef(project) }, reachable: Boolean(view), settings: redactRepositorySecrets(view) }
  }

  const client = port ? await management(port) : undefined
  if (!client) throw new Error('这个 profile 的管理 API 不可用，先启动服务')
  const id = String(payload.id ?? '')
  if (!id) throw new Error('缺少来源 id')
  const strategy = getSourceStrategy(id)
  const view = await client.get('settings')
  const entry = (view.sources ?? []).find((source: any) => source.id === id)
  if (!entry) throw new Error(`这个 profile 里没有 ${id} 来源（插件未安装或已停用）`)
  if (payload.revision !== undefined && Number(payload.revision) !== Number(entry.revision)) {
    throw new Error('来源配置已被其他页面修改，请重新加载后再保存（revision conflict）')
  }
  const existingValue = entry.value ?? {}
  const incomingValue = payload.value ?? {}
  const existingConfig = existingValue.config ?? {}
  const incomingConfig = incomingValue.config ?? {}
  const mergedConfig = { ...existingConfig, ...incomingConfig }
  for (const key of ['token', 'clientSecret', 'appSecret', 'password']) {
    const incoming = incomingConfig[key]
    if (incoming === undefined || incoming === null || incoming === '' || incoming === '••••••') {
      if (existingConfig[key] !== undefined) mergedConfig[key] = existingConfig[key]
    }
  }
  if (strategy && incomingValue.enabled !== false) {
    const sid = strategy.descriptor.id
    if (sid === 'feishu' || sid === 'dingtalk') {
      mergedConfig.identityRef ??= project[sid]?.identityRef
    }
  }
  const scope = strategy?.extractConfigScope(mergedConfig)
  if (strategy && scope && incomingValue.enabled !== false) {
    strategy.prepareConfig(mergedConfig, { runtime: RUNTIME })
    assertNoSourceScopeConflict(name, id, scope)
  }
  const value = { ...existingValue, ...incomingValue, config: mergedConfig }
  let nextRepository: ReturnType<typeof normalizeRepositoryRef> | undefined
  if (id === 'github') {
    const currentRepository = readRepositoryRef(project)
    nextRepository = normalizeRepositoryRef({
      provider: value.config.provider ?? currentRepository?.provider,
      baseUrl: value.config.baseUrl ?? currentRepository?.baseUrl,
      repo: value.config.repository ?? currentRepository?.repo ?? '',
      branch: currentRepository?.branch ?? value.config.baseBranch,
      identityRef: payload.meta?.repository?.identityRef ?? currentRepository?.identityRef,
    })
    if (
      currentRepository &&
      repositoryKey(currentRepository.provider, currentRepository.baseUrl, currentRepository.repo) !==
        repositoryKey(nextRepository.provider, nextRepository.baseUrl, nextRepository.repo)
    ) {
      throw new Error(
        '已有 Profile 的代码库身份不能直接修改。请新建独立 Profile 并选择要复制的配置，原实例与历史会保留。',
      )
    }
  }
  if (id === 'github' && value.enabled !== false && value.config?.provider === 'gitea') {
    const capabilities = detectRepositoryCapabilities(view, 'gitea')
    if (!capabilities.installed || !capabilities.supported) throw new Error(capabilities.detail)
    const baseUrl = new URL(String(value.config.baseUrl ?? '')).pathname
    if (baseUrl !== '/' && !capabilities.subpathSupported) throw new Error(capabilities.detail)
  }

  const commitMetadata = () => {
    const next = { ...readProject(name) }
    if (strategy && scope) {
      const meta = {
        identityRef: scope.identityRef,
        chats: (mergedConfig.chats ?? []).map(({ chatId, name, listen }: { chatId: string; name?: string; listen?: string }) => ({ chatId, name, listen })),
        directMessages: scope.directMessages,
        otherChats: scope.broad ? 'mentions' : 'none',
      }
      if (id === 'feishu') next.feishu = { ...meta, syncChat: (payload.syncChat ?? view.blocks?.policy?.value?.sources?.feishu?.syncChat)?.trim() || null }
      else if (id === 'dingtalk') next.dingtalk = meta
    } else if (nextRepository) {
      next.repository = { ...nextRepository, branch: next.repository?.branch ?? nextRepository.branch }
      if (typeof payload.meta?.allow === 'string') next.allow = payload.meta.allow
    }
    rtWriteText(posix.join(PROJECTS, name, 'project.json'), `${JSON.stringify(next, null, 2)}\n`)
  }
  if (id === 'feishu' && typeof payload.syncChat === 'string') {
    const result = await saveFeishuSettings(client, entry, value, view.blocks?.policy, {
      creating, syncChat: payload.syncChat, policyRevision: payload.policyRevision,
    }, commitMetadata)
    return redactRepositorySecrets(result)
  }
  const body = await putSetting(client, `source:${id}`, { value, revision: entry.revision })
  commitMetadata()
  return redactRepositorySecrets(body)
}

/**
 * Lists currently listening profiles affected by a shared model/provider change so callers can
 * prompt the user to restart them manually instead of restarting automatically.
 */
export function listAffectedRunningProfiles(
  affectedOrOpts?:
    | string[]
    | { affected?: string[]; onlyInheritingDefault?: boolean; includeAllRunning?: boolean },
): string[] {
  const names = listDir(PROFILES)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
  const shared = readModels()
  const opts = Array.isArray(affectedOrOpts) ? { affected: affectedOrOpts } : (affectedOrOpts ?? {})
  const changed = Array.isArray(opts.affected) && opts.affected.length ? opts.affected : null
  const onlyInheriting = Boolean(opts.onlyInheritingDefault)
  const includeAllRunning = Boolean(opts.includeAllRunning)
  const pending: string[] = []

  for (const name of names) {
    try {
      const overlay = readOverlay(name)
      if (!overlay.port || !isPortListening(overlay.port)) continue
      if (includeAllRunning) {
        pending.push(name)
        continue
      }
      const project = readProject(name)
      const customProvider = project.model?.provider
      if (onlyInheriting && customProvider) continue
      if (changed) {
        const synced = project.providers
        const inheritsAllProviders = synced === null || synced === undefined
        const usesDefaultProvider = customProvider ?? shared?.provider ?? null
        const usesChanged =
          inheritsAllProviders ||
          (Array.isArray(synced) && changed.some((item) => synced.includes(item))) ||
          Boolean(usesDefaultProvider && changed.includes(usesDefaultProvider))
        if (!usesChanged) continue
      }
      pending.push(name)
    } catch {
      /* ignore broken profile metadata when computing pending restart notice */
    }
  }
  return pending
}

export async function restartIdleProfiles(
  affectedOrOpts?: string[] | { affected?: string[]; onlyInheritingDefault?: boolean },
) {
  const names = listDir(PROFILES)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
  const shared = readModels()
  const opts = Array.isArray(affectedOrOpts) ? { affected: affectedOrOpts } : (affectedOrOpts ?? {})
  const changed = Array.isArray(opts.affected) && opts.affected.length ? opts.affected : null
  const onlyInheriting = Boolean(opts.onlyInheritingDefault)
  const restarted: string[] = []
  const skipped: { name: string; reason: string }[] = []
  for (const name of names) {
    try {
      const overlay = readOverlay(name)
      if (!overlay.port) {
        skipped.push({ name, reason: '未运行' })
        continue
      }
      const customProvider = readProject(name).model?.provider
      if (onlyInheriting && customProvider) {
        skipped.push({ name, reason: `已单独指定 ${customProvider}` })
        continue
      }
      const uses = customProvider ?? shared?.provider ?? null
      if (changed && uses && !changed.includes(uses)) {
        skipped.push({ name, reason: `用的是 ${uses}，与本次改动无关` })
        continue
      }
      const client = await management(overlay.port).catch(() => undefined)
      if (!client) {
        skipped.push({ name, reason: '管理 API 不可用' })
        continue
      }
      const state = await client.get('state').catch(() => undefined)
      const running = state?.load?.running
      if (typeof running !== 'number') {
        skipped.push({ name, reason: '状态未知（跳过自动重启）' })
        continue
      }
      if (running > 0) {
        skipped.push({ name, reason: `有 ${running} 个任务在跑` })
        continue
      }
      const result = await serviceAction(name, 'restart')
      if (result.ok && !result.skipped) restarted.push(name)
      else skipped.push({ name, reason: result.error || (result.skipped ? result.output : '') || '重启失败' })
    } catch (error: any) {
      skipped.push({ name, reason: String(error?.message ?? error).slice(0, 80) })
    }
  }
  return { restarted, skipped }
}

export async function waitReady(name: string, timeoutMs = 90_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const client = await management(readOverlay(name).port)
      const state = await client?.get('state')
      if (state?.health?.runtime?.state === 'ready') return true
    } catch {
      /* booting */
    }
    const remaining = deadline - Date.now()
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(2000, remaining)))
  }
  return false
}

export async function sourceConflicts(): Promise<ScopeConflict[]> {
  const names = listDir(PROJECTS)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
  const buckets = new Map<ScopeConflict['kind'], Map<string | number, string[]>>([
    ['repo', new Map()],
    ['clone', new Map()],
    ['port', new Map()],
    ...ALL_SOURCE_STRATEGIES.map((s) => [s.descriptor.chatConflictKind, new Map()] as const),
  ])
  const broadOwners = new Map<string, { kind: ScopeConflict['kind']; label: string; owners: string[] }>()
  const directOwners = new Map<string, { kind: ScopeConflict['kind']; label: string; owners: string[] }>()
  const chatOwnersByIdentity = new Map<
    string,
    { kind: ScopeConflict['kind']; label: string; sourceKey: string; owners: string[] }
  >()
  const push = (kind: ScopeConflict['kind'], value: string | number | undefined | null, name: string) => {
    if (!value) return
    const map = buckets.get(kind)
    if (!map) return
    const list = map.get(value) ?? []
    list.push(name)
    map.set(value, list)
  }
  for (const name of names) {
    const project = readProject(name)
    const overlay = readOverlay(name)
    const repository = readRepositoryRef(project)
    if (repository) push('repo', repositoryKey(repository.provider, repository.baseUrl, repository.repo), name)
    push('clone', project.clone, name)
    push('port', overlay.port, name)
    for (const strategy of ALL_SOURCE_STRATEGIES) {
      const id = strategy.descriptor.id
      if (!(overlay.sources?.[id] ?? Boolean((project as any)[id]))) continue
      const scope = strategy.extractConflictScope(project)
      const identityKey = `${id}:${scope.identityRef || 'default'}`
      for (const chatId of scope.chatIds) {
        push(strategy.descriptor.chatConflictKind, `${chatId} (${scope.identityRef})`, name)
        const chatEntry = chatOwnersByIdentity.get(identityKey) ?? {
          kind: strategy.descriptor.broadConflictKind,
          label: strategy.descriptor.broadConflictLabel,
          sourceKey: identityKey,
          owners: [],
        }
        chatEntry.owners.push(name)
        chatOwnersByIdentity.set(identityKey, chatEntry)
      }
      if (scope.broad) {
        const key = `${strategy.descriptor.broadConflictKind}:${scope.identityRef || 'default'}`
        const entry = broadOwners.get(key) ?? {
          kind: strategy.descriptor.broadConflictKind,
          label: strategy.descriptor.broadConflictLabel,
          owners: [],
        }
        entry.owners.push(name)
        broadOwners.set(key, entry)
      }
      if (scope.directMessages) {
        const key = `${strategy.descriptor.directConflictKind}:${scope.identityRef || 'default'}`
        const entry = directOwners.get(key) ?? {
          kind: strategy.descriptor.directConflictKind,
          label: strategy.descriptor.directConflictLabel,
          owners: [],
        }
        entry.owners.push(name)
        directOwners.set(key, entry)
      }
    }
  }
  const out: ScopeConflict[] = []
  for (const [kind, map] of buckets) {
    for (const [value, owners] of map) {
      if (owners.length > 1) out.push({ kind, value, profiles: owners })
    }
  }
  for (const { kind, label, owners } of broadOwners.values()) {
    if (owners.length > 1) out.push({ kind, value: label, profiles: owners })
  }
  for (const { kind, label, owners } of directOwners.values()) {
    if (owners.length > 1) out.push({ kind, value: label, profiles: owners })
  }
  for (const [key, entry] of broadOwners) {
    const [, identityRef = 'default'] = key.split(':')
    const sourceId = entry.kind.replace(/-broad$/, '')
    const chats = chatOwnersByIdentity.get(`${sourceId}:${identityRef}`)?.owners ?? []
    if (entry.owners.length && chats.length) {
      const combined = [...new Set([...entry.owners, ...chats])]
      if (combined.length > 1) {
        out.push({
          kind: entry.kind,
          value: `${entry.label} 与指定群重叠`,
          profiles: combined,
        })
      }
    }
  }
  return out
}

async function readProjectSummary(name: string, overlay: OverlayInfo, found?: PanelTokenRecord): Promise<ProfileSummary> {
  const project = readProject(name)
  const repository = readRepositoryRef(project)
  const pkg = readProfilePackage(name)
  const orphan = !rtExists(posix.join(PROJECTS, name, 'project.json'))
  return {
    name,
    alias: project.alias ?? null,
    orphan,
    port: overlay.port,
    panelUrl: found ? `/panel/${encodeURIComponent(name)}/?token=${found.token}` : null,
    directPanelUrl:
      found && overlay.port ? `http://127.0.0.1:${overlay.port}/?token=${found.token}` : null,
    feishu: overlay.feishu === true,
    dingtalk: overlay.dingtalk === true,
    enabledSources: overlay.sources,
    repo: repository?.repo ?? null,
    repository,
    branch: repository?.branch ?? null,
    allow: project.allow ?? null,
    baseClone: project.clone ?? null,
    model: project.model ?? null,
    providers: Array.isArray(project.providers) ? project.providers : null,
    plugins: Object.keys(pkg.dependencies).length,
    bundles: pkg.bundles.length,
    ...(!orphan && overlay.port ? profileWatchdogView(name) : {}),
    health: orphan
      ? { state: 'orphan', detail: '缺少 project.json：像是删除只完成了一半，删掉它重新创建即可' }
      : await health(overlay.port, found ?? null),
  }
}

export async function projectSummary(name: string): Promise<ProfileSummary | undefined> {
  // Keep the same directory membership as overview, including orphaned projects.
  if (!listDir(PROFILES).some(entry => entry.name === name && entry.isDirectory())) return
  const overlay = readOverlay(name)
  return readProjectSummary(name, overlay, panelToken(overlay.port))
}

export async function overview(_panelHost = '127.0.0.1'): Promise<OverviewResponse> {
  const projects = listDir(PROFILES)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map(name => ({ name, overlay: readOverlay(name) }))
  const tokens = panelTokens(projects.map(({ overlay }) => overlay.port))
  const profiles = await Promise.all(projects.map(({ name, overlay }) =>
    readProjectSummary(name, overlay, overlay.port ? tokens.get(overlay.port) : undefined)))
  return {
    runtime: RUNTIME,
    port: PORT,
    panelProxyEnabled: getPanelProxyEnabled(),
    models: readModels(),
    profiles,
  }
}

/* ---------- create job ---------- */

type InternalCreateJob = StoredCreateJob

const createJobs = new Map<string, InternalCreateJob>(loadPersistedCreateJobs().map((job) => [job.id, job]))
const lastCreateJobPersistedAt = new Map<string, number>()
const CREATE_JOB_PERSIST_INTERVAL_MS = 1000

export const hasRunningProfileCreation = () => [...createJobs.values()].some((job) => job.status === 'running')

function persistCreateJob(job: InternalCreateJob, force = false): void {
  const now = Date.now()
  if (!force && now - (lastCreateJobPersistedAt.get(job.id) ?? 0) < CREATE_JOB_PERSIST_INTERVAL_MS) return
  try {
    persistCreateJobRecord(job)
    lastCreateJobPersistedAt.set(job.id, now)
  } catch {
    // Diagnostic persistence must not interrupt or roll back the actual creation workflow.
  }
}

function trimCreateJobs(): void {
  const completed = [...createJobs.values()]
    .filter((job) => job.status !== 'running')
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  while (createJobs.size > 20 && completed.length) {
    const oldest = completed.shift()!
    createJobs.delete(oldest.id)
    lastCreateJobPersistedAt.delete(oldest.id)
  }
}

function reportStep(job: InternalCreateJob | undefined, key: string, title: string) {
  if (!job) return
  const active = job.steps.find((step) => step.status === 'active')
  if (active) active.status = 'done'
  job.steps.push({ key, title, status: 'active' })
  persistCreateJob(job)
}

function parseCreateFailure(output: string): CreateJobFailure | null {
  const matches = [...output.matchAll(/^\[CREATE_FAILURE\] exit=(-?\d+) line=(\d+) stage=(.*?) command=(.*)$/gm)]
  const latest = matches.at(-1)
  if (!latest) return null
  return {
    exitCode: Number(latest[1]),
    line: Number(latest[2]),
    stage: sanitizeCreateJobText(latest[3]).slice(0, 160),
    command: sanitizeCreateJobText(latest[4]).slice(0, 500) || null,
  }
}

function sanitizeCreateResult(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  const safe = { ...(result as Record<string, unknown>) }
  if (typeof safe.output === 'string') safe.output = sanitizeCreateJobText(safe.output).slice(-CREATE_JOB_LOG_LIMIT)
  return safe
}

export function startCreateProfile(body: any): { id: string } {
  const id = randomBytes(6).toString('hex')
  const job: InternalCreateJob = {
    id,
    name: String(body.name ?? ''),
    status: 'running',
    steps: [],
    log: '',
    startedAt: new Date().toISOString(),
    error: null,
    result: null,
  }
  createJobs.set(id, job)
  trimCreateJobs()
  persistCreateJob(job, true)
  ;(async () => {
    try {
      job.result = sanitizeCreateResult(await createProfile(body, job))
      job.status = 'done'
      for (const step of job.steps) if (step.status !== 'failed') step.status = 'done'
    } catch (error: any) {
      job.status = 'failed'
      job.error = sanitizeCreateJobText(error?.message ?? String(error))
      const active = job.steps.find((step) => step.status === 'active')
      if (active) active.status = 'failed'
      if (!job.failure) {
        job.failure = {
          stage: active?.title ?? '创建流程',
          line: null,
          command: null,
          exitCode: null,
        }
      }
    } finally {
      job.finishedAt = new Date().toISOString()
      persistCreateJob(job, true)
    }
  })()
  return { id }
}

export function readCreateJob(id: string): CreateJobState {
  const job = createJobs.get(id)
  if (!job) return { status: 'unknown' }
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    steps: job.steps.map((step) => ({ key: step.key, title: step.title, status: step.status })),
    log: job.log,
    error: job.error,
    result: job.result,
    ...(job.warning ? { warning: job.warning } : {}),
    ...(job.failure ? { failure: { ...job.failure } } : {}),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt ?? null,
  }
}

const activeCreateLocks = {
  names: new Set<string>(),
  repos: new Set<string>(),
  ports: new Set<number>(),
}

function syncTemplateScripts(names: string[]): void {
  const here = dirname(fileURLToPath(import.meta.url))
  const templateDir = [
    resolve(here, '../../../templates/bin'),
    resolve(here, '../../templates/bin'),
    resolve(here, '../templates/bin'),
    resolve(process.cwd(), 'templates/bin'),
  ].find((dir) => existsSync(dir))
  if (!templateDir) return
  for (const file of names) {
    const src = resolve(templateDir, file)
    if (!existsSync(src)) continue
    const rendered = readFileSync(src, 'utf8')
      .replaceAll('\r\n', '\n')
      .replaceAll('@ROOT@', PATHS.root)
      .replaceAll('@DSH_HOME@', PATHS.dshHome)
    const dest = posix.join(PATHS.bin, file)
    if (!rtExists(dest) || rtReadText(dest) !== rendered) {
      rtWriteText(dest, rendered, 0o755)
    }
  }
}

const environmentDeps: profileEnvironment.ProfileEnvironmentDeps = {
  ensureScript: () => syncTemplateScripts(['dsh', 'prepare-profile-workspace']), serviceAction, waitReady,
}

export const getProfileSharedEnvState = profileEnvironment.getProfileSharedEnvState
export const applyWorkflowTemplateToProfile = (
  name: string, input: Parameters<typeof profileEnvironment.applyWorkflowTemplateToProfile>[1],
) => profileEnvironment.applyWorkflowTemplateToProfile(name, input, environmentDeps)
export const saveProfileSharedEnv = (
  name: string, input: Parameters<typeof profileEnvironment.saveProfileSharedEnv>[1],
) => profileEnvironment.saveProfileSharedEnv(name, input, environmentDeps)
export const saveProfileSkillsConfig = (
  name: string, input: Parameters<typeof profileEnvironment.saveProfileSkillsConfig>[1],
) => profileEnvironment.saveProfileSkillsConfig(name, input, environmentDeps)
export const saveProfileMcpsConfig = (
  name: string, input: Parameters<typeof profileEnvironment.saveProfileMcpsConfig>[1],
) => profileEnvironment.saveProfileMcpsConfig(name, input, environmentDeps)

export async function createProfile(body: any, job?: InternalCreateJob) {
  return withProfileCreation(String(body.name ?? '').trim(), () => createProfileImpl(body, job))
}

async function createProfileImpl(body: any, job?: InternalCreateJob) {
  const name = String(body.name ?? '').trim()
  const templateId = body.templateId ? String(body.templateId).trim() : null
  const selectedTemplate = templateId ? getTemplate(templateId) : null
  const executor = requireProfileExecutor(body.executorType ?? 'dsh')
  const executorType: ExecutorKind = executor.id
  const agentConfigHomes = getAgentRuntimeRegistry().profileConfigHomes(body)
  const selectedSkills: string[] = Array.isArray(body.skills)
    ? body.skills.map(String)
    : selectedTemplate
      ? selectedTemplate.skills
      : []
  if (selectedSkills.length) {
    const knownSkillIds = new Set(listSkills().map((s) => s.id))
    const missing = [...new Set(selectedSkills)].filter((id) => !knownSkillIds.has(id))
    if (missing.length) {
      throw new Error(`选中的技能在统一技能库中不存在：${missing.join('、')}`)
    }
  }
  const selectedMcps: string[] = Array.isArray(body.mcps)
    ? body.mcps.map(String)
    : selectedTemplate?.mcps
      ? selectedTemplate.mcps
      : []
  if (selectedMcps.length) {
    const knownMcpIds = new Set(listMcps().map((m) => m.id))
    const missingMcps = [...new Set(selectedMcps)].filter((id) => !knownMcpIds.has(id))
    if (missingMcps.length) {
      throw new Error(`选中的 MCP 服务不存在：${missingMcps.join('、')}`)
    }
  }
  const migrationSource = body.migration?.from ? readProject(String(body.migration.from)) : {}
  const aliasValue = body.migration?.copyAlias ? migrationSource.alias : body.alias
  const alias =
    String(aliasValue ?? '')
      .trim()
      .slice(0, 60) || null
  const port = Number(body.port)
  const repo = String(body.repo ?? '').trim()
  const rawBranch = String(body.branch ?? '').trim() || selectedTemplate?.workflow.baseBranch || ''
  if (rawBranch && (!/^[A-Za-z0-9._/-]+$/.test(rawBranch) || rawBranch.includes('..'))) throw new Error('基准分支格式不合法')
  const repository = normalizeRepositoryRef({
    provider: body.repository?.provider,
    baseUrl: body.repository?.baseUrl,
    repo,
    identityRef: body.repository?.identityRef,
    branch: rawBranch,
  })
  const repositoryIdentity = resolveRepositoryIdentity(
    repository.provider,
    repository.baseUrl,
    repository.identityRef,
  )
  if (repository.provider === 'gitea' && !repositoryIdentity?.token) {
    throw new Error(`未找到 ${repository.baseUrl} 的 Gitea 身份，请先在「机器人身份」页配置 PAT`)
  }
  if (repositoryIdentity && repository.identityRef !== repositoryIdentity.id) {
    repository.identityRef = repositoryIdentity.id
  }
  if (repository.provider === 'gitea') {
    const access = await checkRepositoryAccess({
      provider: repository.provider,
      baseUrl: repository.baseUrl,
      repo: repository.repo,
      identityRef: repository.identityRef,
    })
    if (!access.ok || access.canPush !== true) throw new Error(`Gitea 仓库权限校验失败：${access.detail}`)
  }
  const provider = body.provider ? String(body.provider) : ''
  const model = body.model ? String(body.model) : ''
  const branch = repository.branch
  const allowValue = body.migration?.copyAllow ? migrationSource.allow : body.allow
  const allow = String(allowValue ?? '').trim()
  // dsh-superagent requires loopback (127.0.0.1); remote access is handled by manager's panel-proxy
  const bindHost = '127.0.0.1'
  const coreNames = new Set(
    listDownloaded(RUNTIME)
      .filter((item) => item.core)
      .map((item) => item.name),
  )
  const pluginSelection = body.migration?.copyPlugins ? migrationSource.plugins : body.plugins
  const plugins: string[] = (Array.isArray(pluginSelection) ? pluginSelection.map(String) : []).filter(
    (spec: string) => !coreNames.has(specName(spec)),
  )
  const initialSource = body.source && typeof body.source === 'object' && body.source.id ? body.source : null
  if (initialSource) {
    const sourceStrategy = getSourceStrategy(String(initialSource.id))
    if (sourceStrategy) {
      const downloaded = listDownloaded(RUNTIME)
      // Catalog records can outlive a failed or manually removed install. Only
      // treat a physically present plugin as an installable source overlay; a
      // stale `present: false` record must fail before clone/new-project.
      const neededSpec = downloaded.find(
        (item) => item.name === sourceStrategy.descriptor.overlayId && item.present && item.spec,
      )?.spec
      if (neededSpec && !plugins.some((spec) => specName(spec) === sourceStrategy.descriptor.overlayId)) {
        plugins.push(neededSpec)
      }
      if (!neededSpec && !bundledSourceAvailable(RUNTIME, sourceStrategy.descriptor)) {
        throw new Error(
          `${sourceStrategy.descriptor.label}来源不可用：未找到 ${sourceStrategy.descriptor.overlayId} 插件或当前 dsh-superagent bundle 的来源入口，请先更新或构建运行包`,
        )
      }
    }
    validateSourcePayload(name, initialSource, true)
  }
  if (!/^[a-z][a-z0-9-]{0,127}$/.test(name))
    throw new Error('profile 名只能是「小写字母开头 + 小写字母/数字/横线」，最多 128 个字符')
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('端口需要 1024-65535 之间的整数')
  if (!allow) throw new Error('请明确填写允许名单账号；不会自动把仓库组织名当作用户账号')
  if (!/^[A-Za-z0-9._-]+$/.test(allow)) throw new Error('允许名单账号仅支持字母、数字、点、下划线和横线')
  requireRepositoryStrategy(repository.provider)
  if (activeCreateLocks.names.has(name)) throw new Error(`profile ${name} 正在创建中，请勿重复提交`)
  const repoLock = repositoryKey(repository.provider, repository.baseUrl, repository.repo)
  if (activeCreateLocks.repos.has(repoLock))
    throw new Error(`仓库 ${repository.repo} 正在被另一个创建任务使用`)
  if (activeCreateLocks.ports.has(port)) throw new Error(`端口 ${port} 正在被另一个创建任务占用`)

  activeCreateLocks.names.add(name)
  activeCreateLocks.repos.add(repoLock)
  activeCreateLocks.ports.add(port)
  const marker = posix.join(PROJECTS, name, '.manager-creation')
  const creationId = randomBytes(16).toString('hex')
  const ownsProject = () => rtExists(marker) && rtReadText(marker).trim() === creationId
  let creationStarted = false
  try {
    if (rtExists(posix.join(PROFILES, name))) throw new Error(`profile ${name} 已存在`)
    if (rtExists(posix.join(PROJECTS, name))) throw new Error(`项目数据目录 ${name} 已存在，已保留原数据`)
    if (['cli', 'service'].some(kind => rtExists(posix.join(PATHS.bin, `superagent-${kind}-${name}`))))
      throw new Error(`profile ${name} 的启动脚本已存在，已保留原文件`)
    reportStep(job, 'validate', '校验参数与作用域')

    const available = new Set(
      listDownloaded(RUNTIME).filter((item) => item.present).map((item) => item.name),
    )
    const missing = plugins.filter((spec) => !available.has(specName(spec)))
    if (missing.length)
      throw new Error(`这些插件还没下载，请先在「插件 → 已下载」里添加：${missing.join('、')}`)

    const existingNames = listDir(PROJECTS)
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
    const owners = existingNames.filter((other) => {
      const existing = readRepositoryRef(readProject(other))
      return existing ? repositoryKey(existing.provider, existing.baseUrl, existing.repo) === repoLock : false
    })
    if (owners.length) {
      throw new Error(`仓库 ${repo} 已被 ${owners.join('、')} 使用；一个仓库只能对应一个 profile`)
    }

    const customClone = String(body.clone ?? '').trim()
    let cloneDir = posix.join(PROJECTS, name, 'repo')
    if (customClone) {
      cloneDir = assertSafeClonePath(customClone)
    }
    const managedProjectDir = posix.join(PROJECTS, name)
    if (
      customClone &&
      rtExists(cloneDir) &&
      (cloneDir === managedProjectDir || cloneDir.startsWith(`${managedProjectDir}/`))
    ) {
      throw new Error(
        '已有 clone 位于新 Profile 的受管目录内，失败清理会删除该目录；请选择受管目录外的 clone 路径',
      )
    }

    const portOwners = existingNames.filter((other) => readOverlay(other).port === port)
    if (portOwners.length) throw new Error(`端口 ${port} 已被 ${portOwners.join('、')} 使用，请换一个`)
    if (isPortListening(port)) throw new Error(`端口 ${port} 已被别的进程占用`)

    syncTemplateScripts(['dsh', 'new-project', 'configure-project.py', 'prepare-profile-workspace'])
    const agentEnv = await resolveProfileAgentRuntimeEnv(name).catch(() => ({}))
    const ghAgentBin = repository.provider === 'github' ? resolveGithubCli(repository.identityRef) : ''
    reportStep(job, 'new-project', `创建 ${requireRepositoryStrategy(repository.provider).title} Profile`)
    creationStarted = true
    const result = await runStreaming(
      posix.join(PATHS.bin, 'new-project'),
      [name, String(port), repository.repo, branch, executorType],
      15 * 60_000,
      {
        ...proxyEnv(),
        ...agentEnv,
        PROFILE_SKILL_DIRECTORY: executor.skillDirectory,
        PROFILE_MCP_LAYOUT: executor.mcp,
        MANAGER_CREATION_ID: creationId,
        PLUGINS: plugins.join(' '),
        CLONE_DIR: cloneDir,
        ALLOW: allow,
        BIND_HOST: bindHost,
        REPOSITORY_PROVIDER: repository.provider,
        REPOSITORY_BASE_URL: repository.baseUrl,
        REPOSITORY_IDENTITY_REF: repository.identityRef ?? '',
        ...(ghAgentBin ? { GH_AGENT_BIN: ghAgentBin } : {}),
        REPOSITORY_TOKEN:
          repositoryIdentity?.token ?? getRepositoryIdentityToken(repository.identityRef) ?? '',
      },
      (chunk) => {
        if (!job) return
        job.log = sanitizeCreateJobText(job.log + chunk).slice(-CREATE_JOB_LOG_LIMIT)
        const section = /^==\s*(\d+)\.\s*(.+?)\s*==\s*$/gm
        let match: RegExpExecArray | null
        while ((match = section.exec(chunk)) !== null) {
          reportStep(job, `s${match[1]}`, `${match[1]}. ${match[2]}`)
        }
        persistCreateJob(job)
      },
    )
    if (!result.ok) {
      const combined = [result.stderr, result.stdout].filter(Boolean).join('\n')
      const active = job?.steps.find((step) => step.status === 'active')
      const exitCode = typeof result.code === 'number' && Number.isFinite(result.code) ? result.code : null
      if (job) {
        job.failure = parseCreateFailure(combined) ?? {
          stage: active?.title ?? 'new-project',
          line: null,
          command: null,
          exitCode,
        }
      }
      const detail = sanitizeCreateJobText(combined).trim().slice(-2_000)
      throw new Error(`new-project 失败（退出码 ${exitCode ?? '未知'}）；${detail || '请查看任务日志。'}`)
    }
    if (!ownsProject()) throw new Error('无法确认新项目目录的归属，已停止写入')

    reportStep(job, 'metadata', '写入 profile 元数据')
    rtMkdir(posix.join(PROJECTS, name))
    rtWriteText(
      posix.join(PROJECTS, name, 'project.json'),
      JSON.stringify(
        {
          ...agentConfigHomes,
          alias,
          repository,
          allow,
          clone: cloneDir,
          createdBy: 'profile-manager',
          plugins,
          templateId,
          executorType,
          skills: selectedSkills,
          mcps: selectedMcps,
          model: provider && model ? { provider, model } : null,
          ...(body.migration?.from ? { migratedFrom: String(body.migration.from) } : {}),
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    )
    if (provider && model) {
      reportStep(job, 'model', `应用模型 ${provider} / ${model}`)
      writeProfileModel(RUNTIME, name, provider, model)
      const restartRes = await serviceAction(name, 'restart')
      if (!restartRes.ok) {
        throw new Error(`profile 已创建，但应用模型后重启失败：${restartRes.error || '未知错误'}`)
      }
    }
    if (body.migration?.from) {
      try {
        reportStep(job, 'migration-config', '复制明确选择的配置')
        const overlayChanged = await applyRepositoryMigration(
          String(body.migration.from),
          name,
          body.migration,
        )
        if (overlayChanged) {
          const restarted = await serviceAction(name, 'restart')
          if (!restarted.ok) throw new Error(restarted.error || '启用已复制的消息来源失败')
          await waitReady(name, 30_000)
        }
      } catch (error: any) {
        throw new Error(`迁移配置失败，旧 Profile 未改动：${String(error?.message ?? error)}`)
      }
    }
    if (initialSource) {
      const sourceId = String(initialSource.id)
      reportStep(job, 'source', `配置${getSourceStrategy(sourceId)?.descriptor.label ?? sourceId}消息来源`)
      const { changed } = setSourceOverlayRow(name, sourceId, true)
      if (changed || !isPortListening(port)) {
        const svc = await serviceAction(
          name,
          changed && isPortListening(port) ? 'restart' : isPortListening(port) ? 'restart' : 'start',
        )
        if (!svc.ok) throw new Error(svc.error || '启用消息来源时重启服务失败')
      }
      const ready = await waitReady(name, 30_000)
      if (!ready) throw new Error('服务启动后未就绪，未提交消息来源配置')
      await profileSource(name, port, initialSource, true)
    }
    const initialBaseBranch = branch === 'HEAD' ? '' : branch
    const applyExecutor = Boolean(selectedTemplate || selectedSkills.length || selectedMcps.length ||
      body.reviewGate !== undefined)
    if (
      applyExecutor ||
      (Array.isArray(body.sharedEnv) && body.sharedEnv.length) ||
      (body.skillEnv && Object.keys(body.skillEnv).length) ||
      (body.mcpEnv && Object.keys(body.mcpEnv).length) ||
      Boolean(initialBaseBranch)
    ) {
      reportStep(job, 'workflow-skills', '装配工作流模板、技能库与 MCP')
      const skillsEnvPath = posix.join(PROJECTS, name, 'skills.env')
      const prevSkillsEnv = rtExists(skillsEnvPath) ? rtReadText(skillsEnvPath) : ''
      if (applyExecutor) {
        await applyWorkflowTemplateToProfile(name, {
          templateId: selectedTemplate?.id ?? null,
          baseBranch: initialBaseBranch,
          branchPrefix: selectedTemplate?.workflow.branchPrefix ?? 'agent',
          linkNodeModules: Boolean(selectedTemplate?.workflow.linkNodeModules),
          reviewGate:
            body.reviewGate !== undefined
              ? Boolean(body.reviewGate)
              : Boolean(selectedTemplate?.executorDefaults.reviewGate),
        })
      }
      const sharedInput = Array.isArray(body.sharedEnv) ? (body.sharedEnv as ProfileSharedVar[]) : undefined
      const synced = await syncProfileSkillsAndEnv(name, {
        skills: selectedSkills,
        skillEnvInput: body.skillEnv && typeof body.skillEnv === 'object' ? body.skillEnv : undefined,
        skillEnvRefsInput:
          body.skillEnvRefs && typeof body.skillEnvRefs === 'object' ? body.skillEnvRefs : undefined,
        sharedEnvInput: sharedInput,
        skipConflictIds: Array.isArray(body.skipConflictIds) ? body.skipConflictIds.map(String) : undefined,
        executorType,
        templateId,
        baseBranch: initialBaseBranch,
        strictDependencies: selectedSkills.length > 0,
      })
      const mcpSynced = await syncProfileMcpsAndEnv(name, {
        mcps: selectedMcps,
        mcpEnvInput: body.mcpEnv && typeof body.mcpEnv === 'object' ? body.mcpEnv : undefined,
        mcpEnvRefsInput: body.mcpEnvRefs && typeof body.mcpEnvRefs === 'object' ? body.mcpEnvRefs : undefined,
        sharedEnvInput: sharedInput,
        executorType,
        strictDependencies: selectedMcps.length > 0,
      })
      const nextSkillsEnv = rtExists(skillsEnvPath) ? rtReadText(skillsEnvPath) : ''
      if (
        synced.envChanged ||
        mcpSynced.envChanged ||
        mcpSynced.overlayChanged ||
        mcpSynced.mcpJsonChanged ||
        nextSkillsEnv !== prevSkillsEnv
      ) {
        ensureProfileServiceLoadsSkillsEnv(name)
        const restarted = await serviceAction(name, 'restart')
        if (restarted.ok) await waitReady(name, 30_000).catch(() => {})
      }
    }
    if (!ownsProject()) throw new Error('项目已更换，已停止登记自动恢复')
    const warning = await initializeProfileAgentDefaults(name)
    if (job && warning) job.warning = warning
    if (!ownsProject()) throw new Error('项目已更换，已停止登记自动恢复')
    creationStarted = false
    rtRemoveFileSync(marker)
    await rememberCreatedProfile(name, profileLifecycle())
    reportStep(job, 'done', '完成')
    return { name, plugins, model: provider && model ? { provider, model } : null, output: result.stdout, ...(warning ? { warning } : {}) }
  } catch (error) {
    if (creationStarted && ownsProject()) {
      try {
        await discardCreatedProfile(name, ownsProject)
      } catch (rollbackError) {
        throw new Error(`${String(error)}；新实例清理未完成：${String(rollbackError)}`)
      }
    }
    throw error
  } finally {
    activeCreateLocks.names.delete(name)
    activeCreateLocks.repos.delete(repoLock)
    activeCreateLocks.ports.delete(port)
  }
}

export function repositoryMigrationPreview(sourceName: string, input: RepositoryMigrationInput) {
  return previewRepositoryMigration(sourceName, input)
}

async function stopAndVerify(name: string, port: number | undefined): Promise<void> {
  if (!port) return
  const res = await runProfileService(name, 'stop')
  if (!res.ok) throw new Error(res.error || `停止 ${name} 失败`)
  const deadline = Date.now() + 15_000
  while (isPortListening(port) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  if (isPortListening(port)) {
    throw new Error(`停止 ${name} 失败，端口 ${port} 仍在监听`)
  }
}

async function discardCreatedProfile(name: string, ownsProject: () => boolean) {
  const verifyOwner = () => {
    if (!ownsProject()) throw new Error('项目已更换，取消清理')
  }
  return profileLifecycle().remove(name, async () => {
    verifyOwner()
    const overlay = readOverlay(name)
    if (overlay.port) await stopAndVerify(name, overlay.port)
    verifyOwner()
    removePersistedPanelToken(overlay.port)
    for (const target of [
      posix.join(PROFILES, name),
      posix.join(PATHS.bin, `superagent-cli-${name}`),
      posix.join(PATHS.bin, `superagent-service-${name}`),
      posix.join(PROJECTS, name),
    ]) {
      verifyOwner()
      await rtRemoveTree(target)
    }
  }, { allowIncomplete: true })
}

export function pruneLogs(keep = 30): number {
  try {
    if (!rtExists(LOGS)) return 0
    const files = listDir(LOGS)
      .filter((e) => e.isFile() && e.name.endsWith('.log'))
      .map((e) => ({ name: e.name, at: rtStat(posix.join(LOGS, e.name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
    let removed = 0
    for (const file of files.slice(keep)) {
      rtRemoveFileSync(posix.join(LOGS, file.name))
      removed++
    }
    return removed
  } catch {
    return 0
  }
}

function syncMachineOverlay(name: string): void {
  const path = posix.join(PROJECTS, name, 'machine.patch.yml')
  if (!rtExists(path)) return
  const text = rtReadText(path)
  const next = ensureProfileId(text, name).replace(
    /(- id:\s*webserver\s*\n\s*config:\s*\n\s*host:\s*)\S+/, '$1127.0.0.1',
  )
  if (next !== text) rtWriteText(path, next)
}

function readLatestStartupError(name: string, sinceMs: number): string | null {
  try {
    const files = listDir(LOGS)
      .filter((e) => e.isFile() && e.name.includes(`-${name}-`) && e.name.endsWith('.log'))
      .map((e) => ({ name: e.name, at: rtStat(posix.join(LOGS, e.name)).mtimeMs }))
      .filter((f) => f.at >= sinceMs - 3000)
      .sort((a, b) => b.at - a.at)
    const latest = files[0]
    if (!latest) return null
    const text = rtReadText(posix.join(LOGS, latest.name))
    if (!/(startup failed|Error:|EADDRINUSE|EACCES|ENOENT)/i.test(text)) return null
    const lines = text
      .split('\n')
      .map((l) => l.trimEnd())
      .filter(Boolean)
    const errIdx = lines.findIndex((l) => /Error:|startup failed/i.test(l))
    const slice = errIdx >= 0 ? lines.slice(errIdx, errIdx + 8) : lines.slice(-8)
    return slice.join('\n').slice(0, 800)
  } catch {
    return null
  }
}

let lifecycle: ReturnType<typeof profileLifecycleController> | undefined
function profileLifecycle() {
  return lifecycle ??= profileLifecycleController(runProfileService)
}

export function serviceAction(name: string, action: string, options?: ProfileServiceOptions): Promise<ProfileServiceResult> {
  if (options?.origin === 'user' && isProfileCreationPending(name)) {
    return Promise.reject(new Error('项目正在创建，请完成后再操作服务'))
  }
  return profileLifecycle().execute(name, action, options)
}

export function superviseRunningProfiles(signal: AbortSignal) {
  return superviseRuntimeProfiles(profileLifecycle(), signal)
}

async function runProfileService(name: string, action: string, respectStop = false): Promise<ProfileServiceResult> {
  if (!['start', 'stop', 'restart', 'status'].includes(action)) throw new Error('unknown action')
  const overlay = readOverlay(name)
  if (!overlay.port) throw new Error('这台设备的 machine 覆盖层里没有端口')
  const tracker = action === 'status' ? null : createProfileLifecycleTracker(name, action as 'start' | 'stop' | 'restart')
  if (action === 'stop') {
    const stopStep = tracker?.beginStep('stop', `停止项目进程（端口 ${overlay.port}）`)
    const res = await stopProfileService({ profile: name, port: overlay.port })
    if (res.output) tracker?.log(res.output)
    if (res.ok && res.verified !== false) {
      stopStep?.done('进程已确认停止')
      tracker?.finish(true)
    } else {
      stopStep?.fail(res.error || '停止未确认')
      tracker?.finish(false, res.error || '停止未确认')
    }
    return res
  }
  if (action === 'start') {
    if (isPortListening(overlay.port)) {
      const msg = `profile ${name} 已在运行中，请使用「重启」或「停止」`
      tracker?.finish(false, msg)
      throw new Error(msg)
    }
  }
  if (action === 'start' || action === 'restart') {
    const cfgStep = tracker?.beginStep('config', '同步项目配置与启动脚本')
    try {
      syncMachineOverlay(name)
      syncTemplateScripts(['dsh', 'prepare-profile-workspace'])
      ensureProfileServiceLoadsSkillsEnv(name)
      cfgStep?.done(`端口 ${overlay.port}`)
    } catch (error: any) {
      const msg = String(error?.message ?? error)
      cfgStep?.fail(msg)
      tracker?.finish(false, msg)
      throw error
    }
  }
  const startedAt = Date.now()
  const dshScript = posix.join(PATHS.root, 'bundles', 'dsh-superagent', 'scripts', 'dsh-superagent')
  const baseArgs = ['--profile', name, '--url', `http://127.0.0.1:${overlay.port}`]
  if (respectStop) baseArgs.push('--respect-stop')
  const envStep = action === 'start' || action === 'restart' ? tracker?.beginStep('agent-env', '解析本机执行器环境') : null
  const agentEnv =
    action === 'start' || action === 'restart'
      ? await resolveProfileAgentRuntimeEnv(name).catch(() => ({}))
      : {}
  envStep?.done(
    Object.keys(agentEnv).length ? `注入 ${Object.keys(agentEnv).length} 个变量（${Object.keys(agentEnv).join(', ')}）` : '沿用默认环境',
  )
  // Never route local loopback health checks (http://127.0.0.1:<port>) through an inherited HTTP proxy.
  const localControlEnv: Record<string, string> = {
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    ALL_PROXY: '',
    all_proxy: '',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...agentEnv,
  }
  const scriptStep = tracker?.beginStep('script', `执行 dsh-superagent ${action}`)
  scriptStep?.log(`命令：python3 ${dshScript} ${baseArgs.join(' ')} ${action}`)
  const port = overlay.port
  const heartbeatStart = Date.now()
  let lastListening: boolean | null = null
  const heartbeat = tracker
    ? setInterval(() => {
        const elapsed = Math.round((Date.now() - heartbeatStart) / 1000)
        const listening = isPortListening(port)
        if (listening !== lastListening) {
          lastListening = listening
          scriptStep?.log(
            listening
              ? `端口 ${port} 已开始监听，等待编排接口就绪…（已 ${elapsed}s）`
              : `正在等待 DSH 服务启动并监听端口 ${port}…（已 ${elapsed}s）`,
          )
        } else if (elapsed > 0 && elapsed % 6 === 0) {
          scriptStep?.log(
            listening
              ? `端口 ${port} 监听中，继续等待 /orchestrator/api/state 就绪…（已 ${elapsed}s）`
              : `DSH 进程启动初始化中…（已 ${elapsed}s）`,
          )
        }
      }, 2_000)
    : null
  let result: Awaited<ReturnType<typeof run>>
  try {
    result = await run('python3', [dshScript, ...baseArgs, action], 6 * 60_000, localControlEnv)
  } finally {
    if (heartbeat) clearInterval(heartbeat)
  }
  let output = [result.stdout, result.stderr].filter(Boolean).join('\n').slice(-4000)
  if (output) scriptStep?.log(output)

  // Guard against tmux session-teardown race during `restart`: stop() exits the last window,
  // `tmux has-session` returns true right before tmux reaps the session, and `tmux new-window` fails
  // before spawning DSH. If the port is down and no startup log error exists, run a clean `start`.
  if (
    !result.ok &&
    action === 'restart' &&
    !isPortListening(overlay.port) &&
    !readLatestStartupError(name, startedAt)
  ) {
    scriptStep?.log('检测到 restart 期间 tmux 会话回收竞态，400ms 后改用 start 重试…')
    await new Promise((resolve) => setTimeout(resolve, 400))
    const retry = await run('python3', [dshScript, ...baseArgs, 'start'], 6 * 60_000, localControlEnv)
    const retryOut = [retry.stdout, retry.stderr].filter(Boolean).join('\n').slice(-4000)
    if (retryOut) scriptStep?.log(retryOut)
    output = [output, retryOut].filter(Boolean).join('\n').slice(-4000)
    if (retry.ok) result = retry
  }
  if (action === 'start' || action === 'restart') invalidatePanelToken(overlay.port)
  if (result.ok) {
    scriptStep?.done(`退出码 ${result.code ?? 0}`)
    if (action === 'start' || action === 'restart') {
      const finalizeStep = tracker?.beginStep('finalize', '获取面板令牌与收尾检查')
      const token = panelToken(overlay.port)
      finalizeStep?.log(token ? '已读取面板访问令牌' : '暂未读取到面板令牌，稍后刷新可重新获取')
      if (readProject(name).pendingExecutorSync) {
        finalizeStep?.log('检测到待同步执行器脚本，等待服务就绪后同步…')
        await waitReady(name, 30_000).catch(() => {})
        await syncExecutorPrepareRuntime(name, () =>
          syncTemplateScripts(['dsh', 'prepare-profile-workspace']),
        ).catch(() => {})
      }
      finalizeStep?.done()
    }
    tracker?.finish(true, '服务已就绪')
    return { action, ok: true, output }
  }
  scriptStep?.fail(`退出码 ${result.code ?? '未知'}`)

  if (action === 'start' || action === 'restart') {
    const fatal = readLatestStartupError(name, startedAt)
    if (fatal) {
      tracker?.finish(false, fatal)
      return { action, ok: false, error: fatal, output, state: 'down' }
    }
  }

  const probeStep = tracker?.beginStep('health-wait', '脚本未立即返回就绪，继续轮询健康状态（最长 25s）')
  const deadline = Date.now() + 25_000
  let state = await health(overlay.port)
  probeStep?.log(`当前状态：${state.state}${state.detail ? `（${state.detail}）` : ''}`)
  while (Date.now() < deadline && state.state !== 'ready') {
    if (action === 'start' || action === 'restart') {
      const fatal = readLatestStartupError(name, startedAt)
      if (fatal) {
        probeStep?.fail(fatal)
        tracker?.finish(false, fatal)
        return { action, ok: false, error: fatal, output, state: 'down' }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
    state = await health(overlay.port)
    probeStep?.log(`当前状态：${state.state}${state.detail ? `（${state.detail}）` : ''}`)
  }
  if (state.state === 'ready') {
    probeStep?.done('服务已就绪')
    if (action === 'start' || action === 'restart') {
      panelToken(overlay.port)
      if (readProject(name).pendingExecutorSync) {
        await syncExecutorPrepareRuntime(name, () =>
          syncTemplateScripts(['dsh', 'prepare-profile-workspace']),
        ).catch(() => {})
      }
    }
    tracker?.finish(true, '服务已就绪')
    return { action, ok: true, output, verified: true, state: state.state }
  }
  const latestErr = readLatestStartupError(name, startedAt)
  const error =
    latestErr || output.trim() || state.detail || `${action} 超时未就绪（当前状态：${state.state}）`
  probeStep?.fail(error)
  tracker?.finish(false, error)
  return { action, ok: false, error, output, state: state.state }
}

export async function syncPlugins(name: string, reference?: string) {
  let specs: string[]
  let source: string
  if (reference) {
    const ref = readProfilePackage(reference)
    source = reference
    specs = Object.entries(ref.dependencies)
      .filter(([dep]) => dep !== 'dsh-superagent')
      .map(([dep, version]) =>
        String(version).startsWith('link:') ? `link:${String(version).slice(5)}` : `${dep}@${version}`,
      )
  } else {
    source = 'downloaded'
    specs = listDownloaded(RUNTIME).map((item) => item.spec)
  }
  if (!specs.length) throw new Error(reference ? `${reference} 没有可同步的插件` : '还没有已下载的插件')
  const result = await run(
    posix.join(PATHS.dsh, 'bin', 'dsh'),
    ['plugin', '--profile', name, 'add', ...specs],
    10 * 60_000,
  )
  return { source, specs, ok: result.ok, output: (result.stdout || result.stderr).slice(-4000) }
}

export async function removeProfile(name: string, confirm: string) {
  if (confirm !== name) throw new Error('删除需要在 confirm 里原样填写 profile 名')
  if (isProfileCreationPending(name)) throw new Error('项目正在创建，请完成后再删除')
  return profileLifecycle().remove(name, () => archiveProfileFiles(name))
}

async function archiveProfileFiles(name: string) {
  const overlay = readOverlay(name)
  if (overlay.port) {
    await stopAndVerify(name, overlay.port)
  }
  removePersistedPanelToken(overlay.port)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const archive = posix.join(PATHS.archive, `${name}-${stamp}`)
  rtMkdir(archive)
  for (const [source, target, sentinel] of [
    [posix.join(PROJECTS, name), 'project', 'project.json'],
    [posix.join(PROFILES, name), 'profile', 'package.json'],
  ] as const) {
    if (!rtExists(source)) continue
    const dest = posix.join(archive, target)
    const mvRes = await run('mv', [source, dest])
    if (!mvRes.ok) {
      const cpRes = await run('cp', ['-a', source, dest])
      const sentinelOk = !rtExists(posix.join(source, sentinel)) || rtExists(posix.join(dest, sentinel))
      if (!cpRes.ok || !rtExists(dest) || !sentinelOk) {
        if (rtExists(dest)) await rtRemoveTree(dest).catch(() => {})
        const detail = (cpRes.stderr || cpRes.stdout || mvRes.stderr || mvRes.stdout || '复制失败').slice(
          0,
          300,
        )
        throw new Error(`归档 ${target} 失败（已保留原数据）：${detail}`)
      }
      await rtRemoveTree(source)
    }
  }
  for (const wrapper of [
    posix.join(PATHS.bin, `superagent-cli-${name}`),
    posix.join(PATHS.bin, `superagent-service-${name}`),
  ]) {
    if (rtExists(wrapper)) rtRemoveFileSync(wrapper)
  }
  return { archived: archive }
}

export function saveProfileModel(name: string, provider?: string, model?: string) {
  const p = String(provider ?? '').trim()
  const m = String(model ?? '').trim()
  const project = readProject(name)
  if (!p && !m) {
    clearProfileModel(RUNTIME, name)
    rtWriteText(
      posix.join(PROJECTS, name, 'project.json'),
      `${JSON.stringify({ ...project, model: null }, null, 2)}\n`,
    )
    return { saved: true, model: null }
  }
  if (!p || !m) throw new Error('单独指定模型时，provider 和 model 都要填')
  writeProfileModel(RUNTIME, name, p, m)
  rtWriteText(
    posix.join(PROJECTS, name, 'project.json'),
    `${JSON.stringify({ ...project, model: { provider: p, model: m } }, null, 2)}\n`,
  )
  return { saved: true, model: { provider: p, model: m } }
}

/**
 * Stores which shared providers a profile syncs and rewrites its overlay to match.
 * `providers = null` syncs all of them, including ones added later.
 */
export function saveProfileProviders(name: string, providers?: unknown) {
  const project = readProject(name)
  if (!rtExists(posix.join(PROJECTS, name, 'project.json'))) throw new Error(`profile ${name} 不存在`)
  let selected: string[] | null = null
  if (Array.isArray(providers)) {
    selected = [...new Set(providers.map((item) => String(item ?? '').trim()).filter(Boolean))]
    for (const item of selected) {
      if (!/^[a-z0-9-]+$/.test(item)) throw new Error(`provider 名不合法：${item}`)
    }
  } else if (providers !== null && providers !== undefined) {
    throw new Error('providers 必须是数组或 null')
  }
  const required = project.model?.provider ?? readModels().provider
  const synced = writeProfileProviders(RUNTIME, name, selected, required)
  rtWriteText(
    posix.join(PROJECTS, name, 'project.json'),
    `${JSON.stringify({ ...project, providers: synced }, null, 2)}\n`,
  )
  return { saved: true, providers: synced }
}

/** Re-copies shared provider blocks into every profile that syncs a subset, after a shared change. */
export function refreshProfileProviders() {
  for (const entry of listDir(PROJECTS)) {
    if (!entry.isDirectory()) continue
    const project = readProject(entry.name)
    if (!Array.isArray(project.providers)) continue
    try {
      saveProfileProviders(entry.name, project.providers)
    } catch {
      /* a broken profile must not block shared provider edits */
    }
  }
}

export function saveProfileAlias(name: string, alias?: string) {
  const dir = posix.join(PROJECTS, name)
  if (!rtExists(dir)) throw new Error(`profile ${name} 不存在`)
  const value =
    String(alias ?? '')
      .trim()
      .slice(0, 60) || null
  const project = readProject(name)
  rtWriteText(posix.join(dir, 'project.json'), `${JSON.stringify({ ...project, alias: value }, null, 2)}\n`)
  return { saved: true, name, alias: value }
}

export async function pruneArchive(days = 7) {
  const maxAgeDays = Math.max(0, Number(days) || 7)
  const cutoff = Date.now() - maxAgeDays * 86_400_000
  const entries = listDir(PATHS.archive).filter((entry) => entry.isDirectory())
  let removed = 0
  let kept = 0
  for (const entry of entries) {
    const full = posix.join(PATHS.archive, entry.name)
    try {
      if (rtStat(full).mtimeMs < cutoff) {
        await rtRemoveTree(full)
        removed++
      } else {
        kept++
      }
    } catch {
      kept++
    }
  }
  return { removed, kept, days: maxAgeDays }
}
