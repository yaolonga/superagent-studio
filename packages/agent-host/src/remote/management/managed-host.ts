import { once } from 'node:events'
import type { NodeLifecycleResult } from '@superagent-studio/contracts/remote-protocol'
import type { RemoteAgentHostConfig, RunningRemoteAgentHost } from '../cli.ts'
import { agentHostUiUrl, defaultMaxConcurrentAttempts, readAgentHostConfig, readAgentHostStartupConfig, readAgentHostStateDir, readAgentHostUi, type AgentHostUiAddress } from './config.ts'
import { spawnDetachedAgentHost, waitForDetachedAgentHost } from './process.ts'
import { registerAgentHostProcess, type AgentHostExecutionState } from './process-control.ts'
import { startAgentHostWeb } from './web.ts'
import { installAgentHostUpdate, readAgentHostVersion } from './self-update.ts'

export async function runManagedAgentHost(configPath: string, daemon: boolean, ui: AgentHostUiAddress, entryFile: string,
  startRemote: (config: RemoteAgentHostConfig) => Promise<RunningRemoteAgentHost>): Promise<void> {
  const registration = await registerAgentHostProcess(configPath)
  let runtime: RunningRemoteAgentHost | undefined
  let activeRuntimeConfig: RemoteAgentHostConfig | undefined
  let activeStateDir: string | undefined
  let execution: AgentHostExecutionState = 'needs-config'
  let lastError: string | undefined
  let changing: Promise<void> | undefined
  let shuttingDown: Promise<void> | undefined
  let closingWeb: Promise<void> | undefined
  let finishing: Promise<void> | undefined
  let remoteAction: NodeLifecycleResult | undefined

  const lifecycleBusy = () => !!(changing || shuttingDown || remoteAction)
  const message = (error: unknown) => error instanceof Error ? error.message : String(error)

  async function startExecution(restart: boolean, allowRemote = false) {
    if (changing || shuttingDown || (!allowRemote && remoteAction)) {
      throw new Error('AgentHost 正在执行其他启停操作，请稍后重试。')
    }
    if (runtime && !restart && execution === 'running') throw new Error('执行器已在运行中，请使用「重启」或「停止」。')
    if (restart && execution !== 'running') throw new Error('执行器尚未运行，请直接点击「启动」。')
    // Validate the new settings before stopping working execution connections.
    const config = readAgentHostStartupConfig(configPath)
    execution = 'starting'
    lastError = undefined
    changing = (async () => {
      await runtime?.stop()
      runtime = undefined
      activeRuntimeConfig = undefined
      runtime = await startRemote(config)
      activeRuntimeConfig = config
      activeStateDir = config.stateDir
      runtime.setLifecycleHandler(onRemoteAction)
      runtime.setSelfUpdateHandler?.(input => applySelfUpdate(input))
      execution = 'running'
      console.log(`[agent-host] node=${runtime.nodeId} incarnation=${runtime.nodeIncarnation}${daemon ? ' (daemon)' : ''}`)
      if (runtime.listening) {
        const { host, port } = runtime.listening
        console.log(`[agent-host] listening=ws://${host.includes(':') ? `[${host}]` : host}:${port}/ws/nodes`)
      }
    })()
    try { await changing }
    catch (error) { execution = 'failed'; lastError = message(error); throw error }
    finally { changing = undefined }
  }

  const stopExecutionOnly = async () => {
    if (changing || shuttingDown || remoteAction) {
      throw new Error('AgentHost 正在执行其他启停操作，请稍后重试。')
    }
    if (!runtime || execution !== 'running') throw new Error('执行器当前未运行。')
    changing = (async () => {
      await runtime?.stop()
      runtime = undefined
      activeRuntimeConfig = undefined
      execution = 'stopped'
      lastError = undefined
    })()
    try { await changing }
    finally { changing = undefined }
  }

  const applyConnections = async () => {
    if (changing || shuttingDown || remoteAction) {
      throw new Error('AgentHost 正在执行其他启停操作，请稍后重试。')
    }
    if (!runtime || execution !== 'running' || !activeRuntimeConfig || !runtime.reconfigureConnections) {
      return { applied: false, requiresRestart: false, message: '执行器未运行，配置已保存，请启动执行器使其生效' }
    }
    const { ui: _ui, ...saved } = readAgentHostConfig(configPath)
    const coreChanged = saved.nodeId !== activeRuntimeConfig.nodeId
      || saved.stateDir !== activeRuntimeConfig.stateDir
      || (saved.maxConcurrentAttempts ?? defaultMaxConcurrentAttempts) !== activeRuntimeConfig.maxConcurrentAttempts
      || JSON.stringify(saved.gitPolicy ?? null) !== JSON.stringify(activeRuntimeConfig.gitPolicy ?? null)
      || JSON.stringify(saved.providerPolicies ?? null) !== JSON.stringify(activeRuntimeConfig.providerPolicies ?? null)
    if (coreChanged) {
      return { applied: false, requiresRestart: true, message: '节点 ID、State 目录、并发上限或策略已变更，请重启执行器使其生效' }
    }
    await runtime.reconfigureConnections({
      listen: saved.listen,
      servers: saved.servers,
      serversEnabled: saved.serversEnabled,
      hub: saved.hub,
    })
    activeRuntimeConfig = {
      ...activeRuntimeConfig,
      listen: saved.listen,
      servers: saved.servers,
      serversEnabled: saved.serversEnabled,
      hub: saved.hub,
    }
    return { applied: true, requiresRestart: false, message: '连接配置已热生效（仅更新变更通道）' }
  }

  const reconnectServer = async (url: string) => {
    if (!runtime || execution !== 'running' || !runtime.reconnectServer) return false
    return runtime.reconnectServer(url)
  }

  const stopExecution = () => shuttingDown ??= (async () => {
    await changing?.catch(() => {})
    await runtime?.stop()
    runtime = undefined
    activeRuntimeConfig = undefined
  })().catch(error => { shuttingDown = undefined; throw error })

  const applySelfUpdate = (input: { version?: string; registry?: string }) => {
    if (lifecycleBusy()) throw new Error('AgentHost 正在执行其他启停操作，请稍后重试。')
    return installAgentHostUpdate({
      currentVersion: readAgentHostVersion(),
      activeCount: runtime?.runningCount?.() ?? 0,
      ...(input.version ? { targetVersion: input.version } : {}),
      ...(input.registry ? { registry: input.registry } : {}),
      scheduleRestart: () => { void finishStop(ui).catch(exitFailure) },
    })
  }

  const web = startAgentHostWeb(configPath, ui, {
    start: () => startExecution(false),
    restart: () => startExecution(true),
    stopExecution: stopExecutionOnly,
    stop: stopExecution,
    afterStop: () => { void finishStop().catch(exitFailure) },
    executionError: () => lastError,
    connectionsStatus: () => runtime?.connectionsStatus?.(),
    applyConnections,
    reconnectServer,
    runningCount: () => runtime?.runningCount?.() ?? 0,
    selfUpdate: applySelfUpdate,
    refreshProviders: async () => {
      if (runtime && execution === 'running' && runtime.refreshProviders) {
        await runtime.refreshProviders()
      }
    },
    workspaceStateDir: () => runtime && activeStateDir ? activeStateDir : readAgentHostStateDir(configPath),
  })
  try { await once(web, 'listening') }
  catch (error) {
    await registration.release(true)
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error(`管理界面地址 ${agentHostUiUrl(ui)} 已被占用。请修改 ui.port 或使用 --ui-port 指定其他端口。`)
    }
    throw error
  }

  const closeWeb = () => closingWeb ??= new Promise<void>(resolve => {
    web.close(() => resolve())
    web.closeAllConnections()
  })
  const stop = async () => { await stopExecution(); await closeWeb() }
  const exitFailure = (error: unknown) => {
    console.error(`[agent-host] 停止或重启失败：${message(error)}`)
    process.exit(1)
  }

  function finishStop(restartUi?: AgentHostUiAddress) {
    return finishing ??= (async () => {
      await stop()
      await registration.release(true)
      if (restartUi) {
        const child = spawnDetachedAgentHost(configPath, entryFile, restartUi)
        await waitForDetachedAgentHost(child, configPath, restartUi)
      }
      process.exit(0)
    })()
  }

  async function onRemoteAction(action: NodeLifecycleResult['action']): Promise<NodeLifecycleResult> {
    if (lifecycleBusy()) return { accepted: false, action, state: 'unavailable', message: 'AgentHost 正在执行其他启停操作。' }
    if (action === 'start') return { accepted: true, action, state: 'running' }
    if (action !== 'restart' && action !== 'stop') return { accepted: false, action, state: 'unavailable' }
    let restartUi: AgentHostUiAddress | undefined
    if (action === 'restart') {
      try {
        readAgentHostStartupConfig(configPath)
        restartUi = readAgentHostUi(configPath, {}, ui)
      }
      catch (error) { return { accepted: false, action, state: 'unavailable', message: message(error) } }
    }
    remoteAction = { accepted: true, action, state: action === 'stop' ? 'stopping' : 'restarting' }
    const sameUi = restartUi && restartUi.host === ui.host && restartUi.port === ui.port
    // Send the Hub or SuperAgent reply before closing that connection.
    setTimeout(() => {
      if (sameUi) {
        void startExecution(true, true)
          .catch(error => {
            lastError = message(error)
            console.error(`[agent-host] 远程重启失败：${lastError}`)
          })
          .finally(() => { remoteAction = undefined })
        return
      }
      void finishStop(restartUi).catch(exitFailure)
    }, 200).unref()
    return remoteAction
  }

  console.log(`[agent-host] 管理界面：${agentHostUiUrl(ui)}`)
  const shutdown = () => { void finishStop().catch(exitFailure) }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  try { await startExecution(false) }
  catch (error) {
    lastError = message(error)
    console.error(`[agent-host] ${lastError}`)
  }
  registration.ready(stop, () => process.exit(0), () => ({ ui, execution }))
}
