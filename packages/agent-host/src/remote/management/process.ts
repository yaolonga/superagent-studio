import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { agentHostUiUrl, readAgentHostStartupConfig, readAgentHostUi, resolveConfigPath, type AgentHostUiAddress } from './config.ts'
import { agentHostStatus, stopAgentHost, type AgentHostProcessStatus } from './process-control.ts'
export { agentHostStatus, registerAgentHostProcess, stopAgentHost } from './process-control.ts'

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const startupTimeoutMs = 15_000

export function spawnDetachedAgentHost(configPath: string, entryFile: string, ui: AgentHostUiAddress) {
  return spawn(process.execPath, [...process.execArgv, entryFile, 'start', '--daemon', '--config', configPath,
    '--ui-host', ui.host, '--ui-port', String(ui.port)], {
    cwd: dirname(configPath), detached: true, stdio: 'ignore', windowsHide: true,
  })
}

export async function waitForDetachedAgentHost(
  child: ReturnType<typeof spawnDetachedAgentHost>,
  configPath: string,
  ui: AgentHostUiAddress,
): Promise<AgentHostProcessStatus> {
  let failed: Error | undefined
  child.once('error', error => { failed = error })
  child.unref()
  const deadline = Date.now() + startupTimeoutMs
  while (Date.now() < deadline) {
    await delay(100)
    if (failed) throw failed
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`AgentHost 后台进程提前退出。请确认 ${agentHostUiUrl(ui)} 的端口可用，或用前台 start 查看报错。`)
    }
    const running = await agentHostStatus(configPath)
    if (running.running) return running
  }
  throw new Error('AgentHost 后台启动超时，请检查配置及系统日志')
}

export async function startDetachedAgentHost(configPathInput: string | undefined, entryFile: string, ui: AgentHostUiAddress): Promise<AgentHostProcessStatus> {
  const configPath = resolveConfigPath(configPathInput)
  const status = await agentHostStatus(configPath)
  if (status.running) return status
  if (status.pid) throw new Error('AgentHost 正在启动或停止，请稍后重试')
  mkdirSync(dirname(configPath), { recursive: true })
  const child = spawnDetachedAgentHost(configPath, entryFile, ui)
  return waitForDetachedAgentHost(child, configPath, ui)
}

export async function prepareAgentHostRestart(configPath: string, overrides: Partial<AgentHostUiAddress>): Promise<AgentHostUiAddress> {
  const status = await agentHostStatus(configPath)
  const ui = readAgentHostUi(configPath, overrides, status.ui)
  // Keep an existing execution runtime online if the replacement configuration is incomplete.
  if (status.running && (status.execution === undefined || status.execution === 'running' || status.execution === 'starting')) {
    readAgentHostStartupConfig(configPath)
  }
  if (status.pid) await stopAgentHost(configPath)
  return ui
}
