import { resolveConfigPath, writeAgentHostConfig } from './config.ts'
import { agentHostStatus, restartAgentHost, startAgentHost, stopAgentHost } from './process.ts'
import { manageAgentHostRoutes } from './routes.ts'
import { manageStopResolution } from './stop-resolution.ts'
import { startAgentHostWeb } from './web.ts'

type ForegroundRunner = (configPath: string, daemon: boolean) => Promise<void>
type LegacyConfigParser = (args: string[]) => unknown

export async function runAgentHostCommand(
  argv: string[],
  entryFile: string,
  runForeground: ForegroundRunner,
  parseLegacyConfig: LegacyConfigParser,
): Promise<void> {
  let command = argv[0]
  if (!command || command.startsWith('-')) command = 'start'
  const args = argv[0] === command ? argv.slice(1) : argv
  if (command === 'unconfirmed' || command === 'confirm-stopped') {
    console.log(JSON.stringify(await manageStopResolution(command, args), null, 2))
    return
  }
  const configAt = args.indexOf('--config')
  if (configAt >= 0 && (!args[configAt + 1]?.trim() || args[configAt + 1]!.startsWith('-'))) throw new Error('--config 必须指定配置文件路径')
  const configPath = resolveConfigPath(configAt >= 0 ? args[configAt + 1] : undefined)
  const detached = args.includes('-d') || args.includes('--detach')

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

  if (command === 'ui' || command === 'web') {
    const host = optionValue(args, '--host') ?? '127.0.0.1'
    const port = Number(optionValue(args, '--port') ?? '19831')
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port 必须为 1 到 65535 的整数')
    startAgentHostWeb(configPath, entryFile, host, port)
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
  if (command === 'restart') {
    if (detached) {
      const pid = await restartAgentHost(configPath, entryFile, true)
      console.log(`AgentHost 已在后台重启${pid ? `（PID ${pid}）` : ''}`)
    } else {
      await stopAgentHost(configPath)
      await runForeground(configPath, false)
    }
    return
  }
  if (command !== 'start') throw new Error('Usage: dsh-agent-host <start|restart|stop|status|routes|rebind|unconfirmed|confirm-stopped|ui> [--config <file> | --local-state-dir <dir>] [-d]')
  if (configAt < 0 && (args.includes('--server') || args.includes('--listen-port'))) {
    writeAgentHostConfig(parseLegacyConfig(args), configPath)
  }
  if (detached) {
    const pid = await startAgentHost(configPath, entryFile, true)
    console.log(`AgentHost 已在后台运行${pid ? `（PID ${pid}）` : ''}`)
    return
  }
  await runForeground(configPath, args.includes('--daemon'))
}

function optionValue(args: string[], key: string): string | undefined {
  const index = args.indexOf(key)
  return index >= 0 ? args[index + 1] : undefined
}
