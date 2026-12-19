import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { agentHostUiUrl, readAgentHostStateDir, readAgentHostUi, resolveConfigPath, writeAgentHostConfig, type AgentHostUiAddress } from './config.ts'
import { agentHostStatus, prepareAgentHostRestart, startDetachedAgentHost, stopAgentHost } from './process.ts'
import { discoverAgentHostProviders } from './providers.ts'
import { manageAgentHostRoutes } from './routes.ts'
import { manageStopResolution } from './stop-resolution.ts'
import { NodeAgentConfigStore } from './agent-config-store.ts'
import { lockAgentHostState } from './state-lock.ts'
import { runAgentModelTestCommand } from './model-test-command.ts'

type ForegroundRunner = (configPath: string, daemon: boolean, ui: AgentHostUiAddress) => Promise<void>
type LegacyConfigParser = (args: string[]) => unknown

const usage = `用法  dsh-agent-host <命令> [--config <文件>]
  providers                检测本机可用的 CLI 执行器，输出 JSON
  start | restart [-d]     启动或重启执行器与管理页，-d 表示后台运行
    [--ui-host IP] [--ui-port N]  临时覆盖配置文件中的 ui.host / ui.port，默认 127.0.0.1:19831
  stop | status            停止执行器与管理页，或查看运行状态
  routes | rebind          查看或迁移已绑定的连接
  rekey-config-store      恢复状态库备份后更新智能体配置的存储身份
  unconfirmed | confirm-stopped  核验尚未确认停止的执行记录，也可指定 --local-state-dir <目录>`

export async function runAgentHostCommand(
  argv: string[],
  entryFile: string,
  runForeground: ForegroundRunner,
  parseLegacyConfig: LegacyConfigParser,
): Promise<void> {
  if (argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) {
    console.log(usage)
    return
  }
  let command = argv[0]
  if (!command || command.startsWith('-')) command = 'start'
  const args = argv[0] === command ? argv.slice(1) : argv
  if (command === 'model-test') return runAgentModelTestCommand(args)
  if (command === 'unconfirmed' || command === 'confirm-stopped') {
    console.log(JSON.stringify(await manageStopResolution(command, args), null, 2))
    return
  }
  const configAt = args.indexOf('--config')
  if (configAt >= 0 && (!args[configAt + 1]?.trim() || args[configAt + 1]!.startsWith('-'))) throw new Error('--config 必须指定配置文件路径')
  const configPath = resolveConfigPath(configAt >= 0 ? args[configAt + 1] : undefined)
  const detached = args.includes('-d') || args.includes('--detach')

  if (command === 'providers') {
    if (args.length && (args.length !== 2 || configAt !== 0)) throw new Error('用法  dsh-agent-host providers [--config <文件>]')
    const { providers } = await discoverAgentHostProviders(readAgentHostStateDir(configPath))
    console.log(JSON.stringify({ providers }, null, 2))
    return
  }

  if (command === 'rekey-config-store') {
    if (args.length !== 2 || configAt !== 0 || !existsSync(configPath)) {
      throw new Error('用法  dsh-agent-host rekey-config-store --config <现有配置文件>')
    }
    const stateDir = readAgentHostStateDir(configPath)
    const file = join(stateDir, 'agent-host.sqlite')
    if (!existsSync(file)) throw new Error('状态目录没有 AgentHost 数据库，请核对 stateDir')
    const release = lockAgentHostState(stateDir)
    try {
      const db = new DatabaseSync(file)
      try { new NodeAgentConfigStore(db).rekey() }
      finally { db.close() }
      console.log('智能体配置的存储身份已更新，请重新打开配置页面。')
    } finally { release() }
    return
  }

  if (command === 'routes' || command === 'rebind') {
    const allowed = new Set(command === 'routes' ? ['--config'] : ['--config', '--from', '--to', '--client'])
    for (let i = 0; i < args.length; i += 2) {
      if (!allowed.delete(args[i]!) || !args[i + 1]?.trim() || args[i + 1]!.startsWith('-')) {
        throw new Error(`${command} 参数无效，请核对参数和值`)
      }
    }
    const from = optionValue(args, '--from')
    const to = optionValue(args, '--to')
    if (command === 'rebind' && (!from || !to)) {
      throw new Error('Usage: dsh-agent-host rebind --from <routeId> --to <hub|listen|server:N> [--client <id>] [--config <file>]')
    }
    const result = await manageAgentHostRoutes(configPath, from && to ? { from, to, client: optionValue(args, '--client') } : undefined)
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (command === 'status') {
    console.log(JSON.stringify(await agentHostStatus(configPath), null, 2))
    return
  }
  if (command === 'stop') {
    console.log(await stopAgentHost(configPath) ? 'AgentHost 已停止' : 'AgentHost 当前未运行')
    return
  }
  if (command !== 'start' && command !== 'restart') throw new Error(usage)
  const overrides: Partial<AgentHostUiAddress> = {}
  const uiHost = requiredOptionValue(args, '--ui-host')
  const uiPort = requiredOptionValue(args, '--ui-port')
  if (uiHost !== undefined) overrides.host = uiHost
  if (uiPort !== undefined) overrides.port = /^\d+$/.test(uiPort) ? Number(uiPort) : NaN
  const ui = command === 'restart'
    ? await prepareAgentHostRestart(configPath, overrides)
    : readAgentHostUi(configPath, overrides)
  if (command === 'start' && configAt < 0 && args.some(arg => ['--server', '--listen-host', '--listen-port', '--listen-token'].includes(arg))) {
    writeAgentHostConfig(parseLegacyConfig(args), configPath)
  }
  const status = detached ? await startDetachedAgentHost(configPath, entryFile, ui) : await agentHostStatus(configPath)
  if (status.running) {
    console.log(`AgentHost 已运行${status.pid ? `（PID ${status.pid}）` : ''}`)
    if (status.ui) console.log(`管理界面：${agentHostUiUrl(status.ui)}`)
    else console.log('当前实例未提供管理页地址，可用 restart 启用管理页。')
    if (status.execution === 'needs-config') console.log('请在管理页配置连接并启动执行器。')
    if (status.execution === 'failed') throw new Error('执行器启动失败，管理页仍可访问，可在页面查看原因。')
  } else {
    await runForeground(configPath, args.includes('--daemon'), ui)
  }
}

function optionValue(args: string[], key: string): string | undefined {
  const index = args.indexOf(key)
  return index >= 0 ? args[index + 1] : undefined
}

function requiredOptionValue(args: string[], key: string): string | undefined {
  if (!args.includes(key)) return undefined
  const value = optionValue(args, key)?.trim()
  if (!value || value.startsWith('-')) throw new Error(`${key} 必须指定值`)
  return value
}
