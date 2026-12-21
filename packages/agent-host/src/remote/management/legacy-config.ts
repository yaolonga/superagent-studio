import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import type { RemoteAgentHostConfig, RemoteServerEndpoint } from '../cli.ts'
import { expandAgentHostPath, readAgentHostConfig } from './config.ts'

/** Reads the original one-shot CLI flags and converts them to the managed config shape. */
export function parseLegacyAgentHostArgs(argv: string[]): RemoteAgentHostConfig {
  const servers: RemoteServerEndpoint[] = []
  let nodeId = hostname()
  let stateDir = join(homedir(), '.superagent-studio/agent-host')
  let pendingToken: string | undefined
  let listenHost = ''
  let listenPort = 0
  let listenToken = ''

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (['--server', '--token', '--listen-host', '--listen-port', '--listen-token'].includes(arg)
      && (!argv[i + 1]?.trim() || argv[i + 1]!.startsWith('--'))) throw new Error(`${arg} 必须指定值`)
    if (arg === '--config' && argv[i + 1]) return readAgentHostConfig(argv[++i]!)
    if (arg === '--node-id' && argv[i + 1]) nodeId = argv[++i]!
    else if (arg === '--state-dir' && argv[i + 1]) stateDir = argv[++i]!
    else if (arg === '--token' && argv[i + 1]) {
      const token = argv[++i]!
      if (pendingToken) throw new Error('每个 --server 只能配置一个 --token')
      if (servers.length && !servers.at(-1)!.token) servers[servers.length - 1] = { ...servers.at(-1)!, token }
      else pendingToken = token
    }
    else if (arg === '--listen-host' && argv[i + 1]) listenHost = argv[++i]!
    else if (arg === '--listen-port' && argv[i + 1]) listenPort = Number(argv[++i]!)
    else if (arg === '--listen-token' && argv[i + 1]) listenToken = argv[++i]!
    else if (arg === '--server' && argv[i + 1]) {
      servers.push({ url: argv[++i]!, ...(pendingToken ? { token: pendingToken } : {}) })
      pendingToken = undefined
    }
  }
  if (pendingToken) throw new Error('--token 需要搭配 --server 使用')
  const wantsListen = argv.some(arg => ['--listen-host', '--listen-port', '--listen-token'].includes(arg))
  if (wantsListen && (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535 || !listenToken.trim())) {
    throw new Error('启用直连服务端请指定 --listen-port（1 至 65535）和 --listen-token')
  }
  const listen = wantsListen ? { host: listenHost || '127.0.0.1', port: listenPort, token: listenToken } : undefined
  if (!servers.length && !listen) {
    throw new Error('Usage: agent-host [--server <ws://.../ws/nodes> [--token <token>]]... [--listen-host <host> --listen-port <port> --listen-token <token>] [--node-id <id>] [--state-dir <dir>] | --config <file.json>')
  }
  return { nodeId, stateDir: expandAgentHostPath(stateDir), servers, ...(listen ? { listen } : {}) }
}
