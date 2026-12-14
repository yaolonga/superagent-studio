import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import type { RemoteAgentHostConfig, RemoteServerEndpoint } from '../cli.ts'
import { expandAgentHostPath, readAgentHostConfig, stableAgentHostNodeId } from './config.ts'

/** Reads the original one-shot CLI flags and converts them to the managed config shape. */
export function parseLegacyAgentHostArgs(argv: string[]): RemoteAgentHostConfig {
  const servers: RemoteServerEndpoint[] = []
  let nodeId = hostname()
  let stateDir = join(homedir(), '.dsh-agent-host')
  let pendingToken: string | undefined
  let listenHost = ''
  let listenPort = 0
  let listenToken = ''

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--config' && argv[i + 1]) {
      const parsed = readAgentHostConfig(argv[++i]!) as Partial<RemoteAgentHostConfig>
      const configuredStateDir = expandAgentHostPath(parsed.stateDir?.trim() || stateDir)
      return {
        ...parsed,
        nodeId: parsed.nodeId?.trim() || stableAgentHostNodeId(configuredStateDir),
        stateDir: configuredStateDir,
        servers: parsed.servers ?? [],
      }
    }
    if (arg === '--node-id' && argv[i + 1]) nodeId = argv[++i]!
    else if (arg === '--state-dir' && argv[i + 1]) stateDir = argv[++i]!
    else if (arg === '--token' && argv[i + 1]) pendingToken = argv[++i]!
    else if (arg === '--listen-host' && argv[i + 1]) listenHost = argv[++i]!
    else if (arg === '--listen-port' && argv[i + 1]) listenPort = Number(argv[++i]!)
    else if (arg === '--listen-token' && argv[i + 1]) listenToken = argv[++i]!
    else if (arg === '--server' && argv[i + 1]) {
      servers.push({ url: argv[++i]!, ...(pendingToken ? { token: pendingToken } : {}) })
      pendingToken = undefined
    }
  }
  if (pendingToken && servers.length === 1) servers[0] = { ...servers[0]!, token: pendingToken }
  const listen = listenPort > 0 && listenToken ? { host: listenHost || '127.0.0.1', port: listenPort, token: listenToken } : undefined
  if (!servers.length && !listen) {
    throw new Error('Usage: dsh-agent-host (--server <ws://.../ws/nodes> [--token <token>] | --listen-host <host> --listen-port <port> --listen-token <token>) [--node-id <id>] [--state-dir <dir>] | --config <file.json>')
  }
  return { nodeId, stateDir: expandAgentHostPath(stateDir), servers, ...(listen ? { listen } : {}) }
}
