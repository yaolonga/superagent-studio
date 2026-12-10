/**
 * Standalone `dsh-agent-host` remote execution client daemon:
 * connects to one or more `dsh-superagent` / Node Hub `/ws/nodes` WebSocket endpoints,
 * registers local providers (`codex`, `claude-code`), maintains a local SQLite ledger,
 * and bridges `AgentHost` with automatic exponential-backoff reconnection.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { arch, hostname, homedir, platform } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { DefaultAgentRegistry } from '../agent-host/agent-registry.ts'
import { AgentHost, LocalExecutionGateway } from '../agent-host/host.ts'
import { ExecutionLedgerStore } from '../application/ledger.ts'
import type { AgentRuntime } from '../contracts/hosted.ts'
import type { RemoteProviderSnapshot } from '../contracts/remote-protocol.ts'
import { ClaudeAdapter } from '../providers/claude/adapter.ts'
import { discoverClaudeRuntime } from '../providers/claude/discovery.ts'
import { CodexAdapter } from '../providers/codex/adapter.ts'
import { discoverCodexRuntime } from '../providers/codex/discovery.ts'
import { RemoteHostBridge } from './host-bridge.ts'
import { connectWebSocketTransport } from './ws-transport.ts'

export interface RemoteServerEndpoint {
  readonly url: string
  readonly token?: string
}

export interface RemoteAgentHostConfig {
  readonly nodeId: string
  readonly stateDir: string
  readonly servers: readonly RemoteServerEndpoint[]
  readonly agentHostVersion?: string
  readonly reconnectDelaysMs?: readonly number[]
}

export interface RunningRemoteAgentHost {
  readonly nodeId: string
  readonly nodeIncarnation: string
  stop(): Promise<void>
}

const DEFAULT_RECONNECT_DELAYS = [1000, 2000, 5000, 10_000, 30_000] as const

/** Starts the standalone remote `AgentHost` daemon and connects to all configured server endpoints. */
export async function startRemoteAgentHost(config: RemoteAgentHostConfig): Promise<RunningRemoteAgentHost> {
  const resolvedStateDir = resolve(config.stateDir)
  mkdirSync(resolvedStateDir, { recursive: true })
  const db = new DatabaseSync(join(resolvedStateDir, 'agent-host.sqlite'))
  const ledger = new ExecutionLedgerStore(db)
  const registry = new DefaultAgentRegistry()
  const nodeIncarnation = `inc-${randomUUID().slice(0, 12)}`
  const agentHostVersion = config.agentHostVersion ?? '0.2.0'

  const adapterHost = {
    stateDir: resolvedStateDir,
    toolsForTicket: () => [],
    environmentForTicket: () => ({}),
  }
  const codexAdapter = new CodexAdapter(adapterHost)
  const claudeAdapter = new ClaudeAdapter(adapterHost)
  registry.register(codexAdapter)
  registry.register(claudeAdapter)

  const resolveRuntime = (runtimeId: string, spec: { target: { providerId: string } }): AgentRuntime | undefined => {
    if (spec.target.providerId === 'codex') {
      return {
        id: runtimeId,
        nodeId: config.nodeId,
        providerId: 'codex',
        connection: 'exec-jsonl',
        installationRef: 'codex',
        configRevision: 'remote-default',
        options: {},
      }
    }
    if (spec.target.providerId === 'claude-code') {
      return {
        id: runtimeId,
        nodeId: config.nodeId,
        providerId: 'claude-code',
        connection: 'exec-jsonl',
        installationRef: 'claude',
        configRevision: 'remote-default',
        options: {},
      }
    }
    return undefined
  }

  const agentHost = new AgentHost({
    nodeId: config.nodeId,
    nodeIncarnation,
    ledger,
    registry,
    toolService: {
      invoke: async () => ({
        callId: 'remote-unwired',
        state: 'error',
        error: { code: 'TOOL_FORWARD_REQUIRED', message: 'Tools must route via control.call', phase: 'tool', retryable: false },
      }),
    } as never,
    resolveRuntime,
    resolveBinding: (_ref, bindingId) => ({ bindingId, toolNames: [], schemaRevision: 'v1' }),
  })
  const gateway = new LocalExecutionGateway(agentHost)

  const probeRuntime = async (): Promise<RemoteProviderSnapshot[]> => {
    const [codex, claude] = await Promise.all([
      discoverCodexRuntime({ stateDir: resolvedStateDir }),
      discoverClaudeRuntime({ stateDir: resolvedStateDir }),
    ])
    const snapshots: RemoteProviderSnapshot[] = []
    if (codex.state === 'available' && codex.binaryPath) {
      const rt = resolveRuntime('codex-default', { target: { providerId: 'codex' } })!
      const probe = await codexAdapter.probe({ ...rt, installationRef: codex.binaryPath }, new AbortController().signal)
      snapshots.push({
        providerId: 'codex',
        adapterVersion: codexAdapter.describe().adapterVersion,
        binaryPath: codex.binaryPath,
        source: codex.source,
        ...(codex.codexHome ? { homeDir: codex.codexHome } : {}),
        ...(codex.defaultModel ? { defaultModel: codex.defaultModel } : {}),
        ...(codex.models?.length ? { models: codex.models.map(m => ({ ...m, ...(m.supportedReasoningLevels ? { supportedReasoningLevels: [...m.supportedReasoningLevels] } : {}) })) } : {}),
        probe: { ...probe, authentication: codex.authentication },
      })
    }
    if (claude.state === 'available' && claude.binaryPath) {
      const rt = resolveRuntime('claude-default', { target: { providerId: 'claude-code' } })!
      const probe = await claudeAdapter.probe({ ...rt, installationRef: claude.binaryPath }, new AbortController().signal)
      snapshots.push({
        providerId: 'claude-code',
        adapterVersion: claudeAdapter.describe().adapterVersion,
        binaryPath: claude.binaryPath,
        source: claude.source,
        ...(claude.claudeHome ? { homeDir: claude.claudeHome } : {}),
        ...(claude.defaultModel ? { defaultModel: claude.defaultModel } : {}),
        ...(claude.defaultEffort ? { defaultEffort: claude.defaultEffort } : {}),
        ...(claude.models?.length ? { models: claude.models.map(m => ({ ...m, ...(m.supportedEffortLevels ? { supportedEffortLevels: [...m.supportedEffortLevels] } : {}) })) } : {}),
        probe: { ...probe, authentication: claude.authentication },
      })
    }
    return snapshots
  }

  let stopped = false
  const bridges = new Set<RemoteHostBridge>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const delays = config.reconnectDelaysMs?.length ? config.reconnectDelaysMs : DEFAULT_RECONNECT_DELAYS

  const connectLoop = (endpoint: RemoteServerEndpoint, attempt = 0) => {
    if (stopped) return
    void (async () => {
      try {
        const transport = await connectWebSocketTransport(endpoint.url, endpoint.token)
        if (stopped) {
          transport.close(1000, 'Host stopping')
          return
        }
        const bridge = new RemoteHostBridge(transport, {
          nodeId: config.nodeId,
          nodeIncarnation,
          hostname: hostname(),
          platform: platform(),
          arch: arch(),
          agentHostVersion,
          stateDir: resolvedStateDir,
          gateway,
          probeRuntime,
        })
        bridges.add(bridge)
        const ack = await bridge.connectHandshake()
        if (!ack.accepted) {
          bridge.close(4002, ack.error.message)
          return
        }
        transport.onClose(() => {
          bridges.delete(bridge)
          if (!stopped) scheduleReconnect(endpoint, 0)
        })
      } catch {
        if (!stopped) scheduleReconnect(endpoint, attempt + 1)
      }
    })()
  }

  const scheduleReconnect = (endpoint: RemoteServerEndpoint, nextAttempt: number) => {
    const delay = delays[Math.min(nextAttempt, delays.length - 1)]!
    const timer = setTimeout(() => {
      timers.delete(timer)
      connectLoop(endpoint, nextAttempt)
    }, delay)
    timers.add(timer)
  }

  for (const endpoint of config.servers) {
    connectLoop(endpoint, 0)
  }

  return {
    nodeId: config.nodeId,
    nodeIncarnation,
    async stop() {
      stopped = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const bridge of bridges) bridge.close(1000, 'Daemon shutdown')
      bridges.clear()
      await agentHost.shutdown()
      db.close()
    },
  }
}

function parseCliArgs(argv: string[]): RemoteAgentHostConfig {
  const servers: RemoteServerEndpoint[] = []
  let nodeId = hostname()
  let stateDir = join(homedir(), '.dsh-agent-host')
  let pendingToken: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--config' && argv[i + 1]) {
      return JSON.parse(readFileSync(argv[++i]!, 'utf8')) as RemoteAgentHostConfig
    }
    if (arg === '--node-id' && argv[i + 1]) nodeId = argv[++i]!
    else if (arg === '--state-dir' && argv[i + 1]) stateDir = argv[++i]!
    else if (arg === '--token' && argv[i + 1]) pendingToken = argv[++i]!
    else if (arg === '--server' && argv[i + 1]) {
      servers.push({ url: argv[++i]!, ...(pendingToken ? { token: pendingToken } : {}) })
      pendingToken = undefined
    }
  }
  if (pendingToken && servers.length === 1) {
    servers[0] = { ...servers[0]!, token: pendingToken }
  }
  if (!servers.length) {
    throw new Error('Usage: dsh-agent-host --server <ws://.../ws/nodes> [--token <token>] [--node-id <id>] [--state-dir <dir>] | --config <file.json>')
  }
  return { nodeId, stateDir, servers }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = parseCliArgs(process.argv.slice(2))
  const running = await startRemoteAgentHost(cfg)
  const shutdown = () => { void running.stop().finally(() => process.exit(0)) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
