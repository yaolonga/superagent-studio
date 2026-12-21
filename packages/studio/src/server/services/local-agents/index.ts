import type {
  LocalAgentActionResult,
  LocalAgentConfigInput,
  LocalAgentConfigPreview,
  LocalAgentId,
  LocalAgentProbeOutcome,
  LocalAgentsResponse,
} from '../../../shared/types.js'
import { listDir, management, readOverlay, readProject } from '../../infra/dsh-client.js'
import { PATHS, PROFILES, RUNTIME, isPortListening, proxyEnv, run } from '../../infra/exec.js'
import {
  RUNTIME_HOME,
  USES_WSL,
  WSL_INFO,
  rtChmod,
  rtExists,
  rtListDir,
  rtMkdir,
  rtReadJson,
  rtReadText,
  rtRemoveTree,
  rtWriteText,
  rtWriteTextAtomic,
} from '../../infra/runtime.js'
import { envHasKey, readProviderKey, readProviders } from '../catalog.js'
import { createLocalAgentStrategies } from './adapters/index.js'
import { buildActionMessage, createAgentRuntimeRegistry } from './registry.js'
import { withLocalModelTestCapability } from './model-test.js'
import type { LocalAgentRuntimeDeps } from './types.js'

function createDefaultRuntimeDeps(): LocalAgentRuntimeDeps {
  return {
    paths: PATHS,
    runtimeHome: RUNTIME_HOME,
    usesWsl: USES_WSL,
    run,
    exists: rtExists,
    readJson: rtReadJson,
    readText: rtReadText,
    writeText: rtWriteText,
    writeTextAtomic: rtWriteTextAtomic,
    chmod: rtChmod,
    mkdir: rtMkdir,
    moveDir: async (from, to) => {
      const res = await run('mv', ['--', from, to], 15_000)
      if (!res.ok) {
        throw new Error(`移动目录失败（${from} -> ${to}）：${res.stderr || res.stdout || res.code}`)
      }
    },
    removeTree: rtRemoveTree,
    listDirNames: (dir) =>
      rtListDir(dir)
        .filter((e) => e.isDirectory())
        .map((e) => e.name),
    proxyEnv,
    listProviders: () =>
      readProviders(RUNTIME).providers.map((provider) => ({
        ...provider,
        keyConfigured: envHasKey(RUNTIME, provider.apiKeyEnv),
      })),
    readProviderSecret: (envName) => readProviderKey(RUNTIME, envName),
  }
}

let defaultRegistry: ReturnType<typeof createAgentRuntimeRegistry> | undefined

export function getAgentRuntimeRegistry() {
  if (!defaultRegistry) {
    const deps = createDefaultRuntimeDeps()
    defaultRegistry = createAgentRuntimeRegistry(deps, createLocalAgentStrategies(deps))
  }
  return defaultRegistry
}

export function requireProfileExecutor(id = 'dsh') {
  const executor = getAgentRuntimeRegistry().profileExecutors().find(option => option.id === id)
  if (!executor) throw new Error('初始执行器或 Profile 挂载方式不受支持')
  return executor
}

export async function listLocalAgents(options?: { checkUpdates?: boolean }): Promise<LocalAgentsResponse> {
  const result = await getAgentRuntimeRegistry().list({ checkUpdate: Boolean(options?.checkUpdates) })
  const label = USES_WSL
    ? ['WSL', WSL_INFO.distro || process.env.WSL_DISTRO_NAME, WSL_INFO.user].filter(Boolean).join(' · ')
    : process.platform === 'darwin' ? 'macOS' : 'Linux'
  return { ...result, agents: await Promise.all(result.agents.map(withLocalModelTestCapability)), runtime: { label, root: PATHS.root } }
}

export async function probeLocalAgent(
  id: LocalAgentId | string,
  options?: { checkUpdate?: boolean; restartIdle?: boolean },
): Promise<LocalAgentProbeOutcome> {
  return getAgentRuntimeRegistry().get(id, { checkUpdate: Boolean(options?.checkUpdate) })
}

export async function syncLocalAgentsFromProviders(): Promise<{ changed: boolean }> {
  return getAgentRuntimeRegistry().syncFromProviders()
}

export async function previewLocalAgentConfig(
  id: LocalAgentId | string,
  input: LocalAgentConfigInput,
): Promise<LocalAgentConfigPreview> {
  return getAgentRuntimeRegistry().preview(id, input)
}

export async function resolveProfileAgentRuntimeEnv(profileName: string): Promise<Record<string, string>> {
  const project = readProject(profileName)
  const registry = getAgentRuntimeRegistry()
  const overrides = registry.profileEnvOverrides({ ...project })
  return registry.resolveProfileEnv(Object.keys(overrides).length ? overrides : null, {
    syncFile: true,
  })
}

export interface RestartProfilesDeps {
  restartProfile: (
    name: string,
  ) => Promise<{ ok: boolean; error?: string; skipped?: boolean; output?: string }>
}

async function restartAffectedRunningProfiles(deps?: RestartProfilesDeps): Promise<{
  restartedProfiles: string[]
  skippedProfiles: Array<{ name: string; reason: string }>
  pendingRestartProfiles: string[]
}> {
  const restartedProfiles: string[] = []
  const skippedProfiles: Array<{ name: string; reason: string }> = []
  const pendingRestartProfiles: string[] = []

  const names = listDir(PROFILES)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()

  for (const name of names) {
    const overlay = readOverlay(name)
    if (!overlay.port || !isPortListening(overlay.port)) continue

    if (!deps) {
      pendingRestartProfiles.push(name)
      skippedProfiles.push({ name, reason: '未触发自动重启' })
      continue
    }

    const client = await management(overlay.port).catch(() => undefined)
    if (!client) {
      pendingRestartProfiles.push(name)
      skippedProfiles.push({ name, reason: '管理 API 暂不可用，请手动重启' })
      continue
    }
    const state = await client.get('state').catch(() => undefined)
    const running = state?.load?.running
    if (typeof running !== 'number') {
      pendingRestartProfiles.push(name)
      skippedProfiles.push({ name, reason: '无法确认运行中任务数，请手动重启' })
      continue
    }
    if (running > 0) {
      pendingRestartProfiles.push(name)
      skippedProfiles.push({ name, reason: `当前有 ${running} 个任务正在执行，请任务完成后重启` })
      continue
    }

    try {
      const res = await deps.restartProfile(name)
      if (res.ok && !res.skipped) {
        restartedProfiles.push(name)
      } else {
        pendingRestartProfiles.push(name)
        skippedProfiles.push({
          name,
          reason: res.error || (res.skipped ? res.output : '') || '重启失败，请手动重启',
        })
      }
    } catch (error: any) {
      pendingRestartProfiles.push(name)
      skippedProfiles.push({ name, reason: String(error?.message ?? error) })
    }
  }

  return { restartedProfiles, skippedProfiles, pendingRestartProfiles }
}

export async function runLocalAgentAction(
  action: 'probe' | 'install' | 'upgrade' | 'uninstall' | 'configure' | 'restore',
  id: LocalAgentId | string,
  options?: {
    checkUpdate?: boolean
    restartIdle?: boolean
    restartDeps?: RestartProfilesDeps
    configInput?: LocalAgentConfigInput
    backupId?: string
  },
): Promise<LocalAgentActionResult> {
  const registry = getAgentRuntimeRegistry()
  const prevAgentsEnv = rtExists(PATHS.agentsEnvFile) ? rtReadText(PATHS.agentsEnvFile) : ''
  let agent: LocalAgentProbeOutcome
  if (action === 'probe') {
    agent = await registry.get(id, { checkUpdate: Boolean(options?.checkUpdate) })
  } else if (action === 'install') {
    agent = await registry.install(id, { checkUpdate: options?.checkUpdate !== false })
  } else if (action === 'upgrade') {
    agent = await registry.upgrade(id, { checkUpdate: options?.checkUpdate !== false })
  } else if (action === 'configure') {
    if (!options?.configInput) {
      throw new Error('缺少智能体配置参数')
    }
    agent = await registry.configure(id, options.configInput)
  } else if (action === 'restore') {
    if (!options?.backupId) {
      throw new Error('缺少要还原的备份标识')
    }
    agent = await registry.restore(id, options.backupId)
  } else {
    agent = await registry.uninstall(id)
  }

  const nextAgentsEnv = rtExists(PATHS.agentsEnvFile) ? rtReadText(PATHS.agentsEnvFile) : ''
  const shouldReload = action !== 'probe' && (
    action === 'upgrade' || action === 'configure' || action === 'restore' || prevAgentsEnv !== nextAgentsEnv
  )
  const restartSummary = !shouldReload
    ? { restartedProfiles: [], skippedProfiles: [], pendingRestartProfiles: [] }
    : options?.restartIdle === false
      ? await restartAffectedRunningProfiles(undefined)
      : await restartAffectedRunningProfiles(options?.restartDeps)

  return {
    ok: true,
    action,
    agent: await withLocalModelTestCapability(agent),
    ...restartSummary,
    message: buildActionMessage(
      action,
      agent,
      restartSummary.restartedProfiles,
      restartSummary.pendingRestartProfiles,
    ),
  }
}
