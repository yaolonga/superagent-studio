import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { readAgentHostConfig, resolveConfigPath } from './config.ts'
import { agentHostStatus, stopAgentHost } from './process-control.ts'
export { agentHostStatus, registerAgentHostProcess, stopAgentHost } from './process-control.ts'

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export async function startAgentHost(configPathInput: string | undefined, entryFile: string, detached: boolean): Promise<number | undefined> {
  const configPath = resolveConfigPath(configPathInput)
  const status = await agentHostStatus(configPath)
  if (status.running) return status.pid ?? undefined
  if (status.pid) throw new Error('AgentHost 正在启动或停止，请稍后重试')
  const config = readAgentHostConfig(configPath)
  if (!config.servers.length && !config.hub && !config.listen) throw new Error('请先在 Web 管理界面配置 servers、Hub 或直连监听')
  if (!detached) return undefined
  mkdirSync(dirname(config.stateDir), { recursive: true })
  const child = spawn(process.execPath, [entryFile, '--daemon', '--config', configPath], {
    cwd: dirname(configPath), detached: true, stdio: 'ignore', windowsHide: true,
  })
  let failed: Error | undefined
  child.once('error', error => { failed = error })
  child.unref()
  for (let i = 0; i < 50; i++) {
    await delay(100)
    if (failed) throw failed
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('AgentHost 后台进程提前退出，请检查配置')
    const running = await agentHostStatus(configPath)
    if (running.running) return running.pid ?? child.pid
  }
  throw new Error('AgentHost 后台启动超时，请检查配置及系统日志')
}

export async function restartAgentHost(configPath: string | undefined, entryFile: string, detached: boolean): Promise<number | undefined> {
  await stopAgentHost(configPath)
  return startAgentHost(configPath, entryFile, detached)
}
