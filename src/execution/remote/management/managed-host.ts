import { once } from 'node:events'
import type { NodeLifecycleResult } from '../../contracts/remote-protocol.ts'
import type { RemoteAgentHostConfig, RunningRemoteAgentHost } from '../cli.ts'
import { agentHostUiUrl, readAgentHostStartupConfig, readAgentHostStateDir, readAgentHostUi, type AgentHostUiAddress } from './config.ts'
import { spawnDetachedAgentHost, waitForDetachedAgentHost } from './process.ts'
import { registerAgentHostProcess, type AgentHostExecutionState } from './process-control.ts'
import { startAgentHostWeb } from './web.ts'

export async function runManagedAgentHost(configPath: string, daemon: boolean, ui: AgentHostUiAddress, entryFile: string,
  startRemote: (config: RemoteAgentHostConfig) => Promise<RunningRemoteAgentHost>): Promise<void> {
  const registration = await registerAgentHostProcess(configPath)
  let runtime: RunningRemoteAgentHost | undefined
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
      runtime = await startRemote(config)
      activeStateDir = config.stateDir
      runtime.setLifecycleHandler(onRemoteAction)
      execution = 'running'
      console.log(`[dsh-agent-host] node=${runtime.nodeId} incarnation=${runtime.nodeIncarnation}${daemon ? ' (daemon)' : ''}`)
      if (runtime.listening) {
        const { host, port } = runtime.listening
        console.log(`[dsh-agent-host] listening=ws://${host.includes(':') ? `[${host}]` : host}:${port}/ws/nodes`)
      }
    })()
    try { await changing }
    catch (error) { execution = 'failed'; lastError = message(error); throw error }
    finally { changing = undefined }
  }

  const stopExecution = () => shuttingDown ??= (async () => {
    await changing?.catch(() => {})
    await runtime?.stop()
    runtime = undefined
  })().catch(error => { shuttingDown = undefined; throw error })

  const web = startAgentHostWeb(configPath, ui, {
    start: () => startExecution(false),
    restart: () => startExecution(true),
    stop: stopExecution,
    afterStop: () => { void finishStop().catch(exitFailure) },
    executionError: () => lastError,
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
    console.error(`[dsh-agent-host] 停止或重启失败：${message(error)}`)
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
            console.error(`[dsh-agent-host] 远程重启失败：${lastError}`)
          })
          .finally(() => { remoteAction = undefined })
        return
      }
      void finishStop(restartUi).catch(exitFailure)
    }, 200).unref()
    return remoteAction
  }

  console.log(`[dsh-agent-host] 管理界面：${agentHostUiUrl(ui)}`)
  const shutdown = () => { void finishStop().catch(exitFailure) }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  try { await startExecution(false) }
  catch (error) {
    lastError = message(error)
    console.error(`[dsh-agent-host] ${lastError}`)
  }
  registration.ready(stop, () => process.exit(0), () => ({ ui, execution }))
}
