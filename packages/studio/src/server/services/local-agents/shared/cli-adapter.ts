import { posix } from 'node:path'
import type { LocalAgentCapabilities, LocalAgentProbeOutcome } from '../../../../shared/types.js'
import type { LocalAgentRuntimeDeps, LocalAgentStrategy } from '../types.js'
import { type CliDefinition, checkCliProgram, cliEnvKey } from '../distributions/cli.js'
import { assertSafeManagedPath, createInventory } from '../distributions/discovery.js'
import { stageAndReplace } from '../distributions/install.js'

function createAdapter(
  deps: LocalAgentRuntimeDeps,
  definition: CliDefinition,
  inspect: ReturnType<typeof createInventory>,
): LocalAgentStrategy {
  const { id, name, command, companion, npm } = definition
  const key = cliEnvKey(id)
  const managedSubdir = `toolchain/agents/${id}/cli`
  const root = posix.join(deps.paths.agentsDir, id, 'cli')
  const installSource = definition.binary?.label ?? `npm · ${[npm, companion?.npm].filter(Boolean).join(' + ')}`
  const capabilities: LocalAgentCapabilities = {
    managedSubdir,
    executable: command,
    installSource,
    supportsDefaultModel: false,
    supportedModelSources: [],
    supportedProviderApis: [],
    configHomeSubdir: null,
  }
  const description = companion
    ? `与 ${companion.command} 主程序一起安装。请在插件所在环境完成登录。`
    : '使用执行环境中的 CLI 登录状态。模型与执行权限请在项目的 SuperAgent 面板查看。'
  const metadata = { id, name, description, npmPackage: npm ?? '', capabilities }
  let modifying = false

  async function read(refresh = false, runtimeOnly = false): Promise<LocalAgentProbeOutcome> {
    const detected = await inspect(id, refresh)
    let system = detected.system
    let compatibilityWarning: string | undefined
    let systemVersion: string | undefined
    // 启动 Profile 时只需确认可执行文件路径并注入环境变量，跳过逐个拉起 --version/--help 子进程。
    if (system && !runtimeOnly) {
      const result = await checkCliProgram(deps, definition, system, 'system')
      systemVersion = result.version
      compatibilityWarning = result.error
      if (result.error) system = undefined
    }
    const usableSystem = system && !detected.missingCompanion ? system : undefined
    const managedUsable = Boolean(detected.managed)
    const source = usableSystem ? 'system' : managedUsable ? 'managed' : 'none'
    const binPath = usableSystem || (managedUsable ? detected.managed : null) || null
    const error = detected.broken ? '托管目录已存在，程序或安装记录不完整，可重新安装修复' : null
    if (!compatibilityWarning && detected.missingCompanion && !managedUsable) {
      compatibilityWarning = `系统程序缺少配套程序 ${detected.missingCompanion}`
    }
    const available = !!binPath
    const env = available && binPath ? { [key]: binPath } : {}
    const auth = '登录状态由执行端确认'
    return {
      ...metadata,
      source,
      binPath,
      available,
      error,
      ...(compatibilityWarning && !managedUsable ? { compatibilityWarning } : {}),
      runtimePathDirs:
        source === 'system' && detected.companionPath ? [posix.dirname(detected.companionPath)] : [],
      version: source === 'managed' ? (detected.version ?? null) : (systemVersion ?? null),
      managedInstalled: !!detected.managed,
      managedBinPath: detected.managed ?? null,
      managedVersion: detected.version ?? null,
      systemCandidatesChecked: detected.system
        ? [
            {
              path: detected.system,
              usable: !!usableSystem,
              ...(usableSystem
                ? {}
                : { reason: compatibilityWarning || `缺少配套程序 ${detected.missingCompanion || ''}` }),
            },
          ]
        : [],
      modelConfig: {
        modelSource: 'cli',
        providerName: null,
        model: null,
        configHome: '',
        managedConfigDir: null,
        configSyncedAt: null,
      },
      auth: {
        status: 'unknown',
        method: null,
        detail: auth,
        configHome: '',
        authFileExists: false,
        commandHint: '',
        envStripNote: '',
      },
      backups: [],
      envBindings: [{ key, value: env[key] ?? null, description: '本机 CLI 入口' }],
      env,
      latestVersion: null,
      hasUpdate: false,
      updateError: null,
      checkedAt: new Date().toISOString(),
    }
  }

  async function change(action: 'install' | 'upgrade' | 'uninstall') {
    if (modifying) throw new Error(`${name} 正在变更，请稍候`)
    modifying = true
    try {
      const current = await read(true)
      if (action === 'install' && current.available && current.source === 'system')
        throw new Error(`${name} 已由系统安装`)
      if (action === 'install' && current.managedInstalled) return current
      if (action !== 'install' && !current.managedInstalled) throw new Error(`未找到 ${name} 的托管副本`)
      if (action === 'uninstall') {
        await assertSafeManagedPath(deps, root)
        await deps.removeTree(root)
      } else {
        await stageAndReplace(deps, definition, root, action === 'upgrade' || Boolean(current.error))
      }
      const next = await read(true)
      if (next.managedInstalled === (action === 'uninstall'))
        throw new Error(`无法确认 ${name} 的托管状态，请重新检测`)
      return next
    } finally {
      modifying = false
    }
  }

  return {
    ...metadata,
    injectedEnvKeys: [key],
    probe: () => read(),
    probeRuntime: () => read(false, true),
    install: () => change('install'),
    upgrade: () => change('upgrade'),
    uninstall: () => change('uninstall'),
    resolveInjectedEnv: (outcome) => (outcome.available && outcome.binPath ? { [key]: outcome.binPath } : {}),
  }
}

export function createCliAgentAdapters(deps: LocalAgentRuntimeDeps, catalog: readonly CliDefinition[]) {
  const inspect = createInventory(deps, catalog)
  return catalog.map((entry) => {
    const base = createAdapter(deps, entry, inspect)
    if (!entry.extend) return base
    const adapter = entry.extend(deps, base)
    // Base lifecycle methods close over the unextended metadata. Keep adapted features after install and upgrade.
    const decorate = async (result: Promise<LocalAgentProbeOutcome>) => {
      const outcome = await result
      return { ...outcome, description: adapter.description, capabilities: { ...adapter.capabilities,
        ...(outcome.capabilities === base.capabilities ? {} : outcome.capabilities) } }
    }
    return {
      ...adapter,
      probe: options => decorate(adapter.probe(options)),
      install: options => decorate(adapter.install(options)),
      upgrade: options => decorate(adapter.upgrade(options)),
      uninstall: () => decorate(adapter.uninstall()),
    } satisfies LocalAgentStrategy
  })
}
