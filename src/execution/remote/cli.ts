/**
 * Standalone `dsh-agent-host` remote execution client daemon:
 * connects to one or more `dsh-superagent` / Node Hub `/ws/nodes` WebSocket endpoints,
 * registers local providers (`codex`, `claude-code`), maintains a local SQLite ledger,
 * and bridges `AgentHost` with automatic exponential-backoff reconnection.
 */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, hostname, homedir, platform } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { DefaultAgentRegistry } from '../agent-host/agent-registry.ts'
import { AgentHost, LocalExecutionGateway } from '../agent-host/host.ts'
import type { ToolSchemaInfo } from '../agent-host/tool-service.ts'
import { ExecutionLedgerStore } from '../application/ledger.ts'
import type {
  AgentRuntime,
  AttemptRef,
  ExecutionCommand,
  ExecutionGateway,
  ExecutionTurn,
  RepositoryIdentity,
  ToolBinding,
  WorkerCallContext,
  WorkerControlCall,
} from '../contracts/hosted.ts'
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
const execFileAsync = promisify(execFile)

function buildCloneUrl(repo: RepositoryIdentity): string {
  if (/^(?:file:\/\/|\/|[A-Za-z]:[\\/])/.test(repo.site)) {
    const base = repo.site.replace(/[\\/]+$/, '')
    return repo.repository ? `${base}/${repo.repository.replace(/^\/+/, '')}` : base
  }
  const base = repo.site.startsWith('http://') || repo.site.startsWith('https://')
    ? repo.site.replace(/\/+$/, '')
    : `https://${repo.site.replace(/\/+$/, '')}`
  return `${base}/${repo.repository.replace(/^\/+/, '')}.git`
}

const mirrorLocks = new Map<string, Promise<void>>()

async function withMirrorLock<T>(mirrorDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = mirrorLocks.get(mirrorDir) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const tail = prev.then(() => gate, () => gate)
  mirrorLocks.set(mirrorDir, tail)
  await prev.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (mirrorLocks.get(mirrorDir) === tail) mirrorLocks.delete(mirrorDir)
  }
}

async function gitOk(args: string[]): Promise<boolean> {
  try {
    await execFileAsync('git', args, { windowsHide: true, timeout: 30_000 })
    return true
  } catch {
    return false
  }
}

/** Initializes an isolated remote ticket worktree from a shared bare mirror, fetched and branched from `baseBranch`. */
export async function ensureRemoteWorkspace(
  stateDir: string,
  ref: AttemptRef,
  controlDir: string,
  repository: RepositoryIdentity | null,
  baseBranch?: string,
): Promise<string> {
  const folder = basename(controlDir.replace(/\\/g, '/')) || `ticket-${ref.scope.ticketId.slice(0, 12)}`
  const workDir = join(stateDir, 'work', ref.scope.profileId, folder)
  if (existsSync(workDir)) return workDir

  mkdirSync(join(stateDir, 'work', ref.scope.profileId), { recursive: true })
  if (!repository) {
    mkdirSync(workDir, { recursive: true })
    return workDir
  }

  const cloneUrl = buildCloneUrl(repository)
  const repoSlug = `${repository.providerId}-${createHash('sha256').update(cloneUrl).digest('hex').slice(0, 12)}.git`
  const mirrorDir = join(stateDir, 'repos', ref.scope.profileId, repoSlug)

  await withMirrorLock(mirrorDir, async () => {
    if (existsSync(workDir)) return
    if (!existsSync(join(mirrorDir, 'HEAD'))) {
      mkdirSync(dirname(mirrorDir), { recursive: true })
      await execFileAsync('git', ['clone', '--bare', cloneUrl, mirrorDir], { windowsHide: true, timeout: 120_000 })
      await execFileAsync('git', ['-C', mirrorDir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], { windowsHide: true, timeout: 30_000 })
    }
    await execFileAsync('git', ['-C', mirrorDir, 'fetch', '--prune', 'origin'], { windowsHide: true, timeout: 120_000 })
    await gitOk(['-C', mirrorDir, 'worktree', 'prune'])

    const cleanBase = baseBranch?.trim()
    let startPoint = 'HEAD'
    if (cleanBase && await gitOk(['-C', mirrorDir, 'rev-parse', '--verify', `refs/remotes/origin/${cleanBase}`])) {
      startPoint = `refs/remotes/origin/${cleanBase}`
    } else if (await gitOk(['-C', mirrorDir, 'rev-parse', '--verify', 'refs/remotes/origin/HEAD'])) {
      startPoint = 'refs/remotes/origin/HEAD'
    }

    const branchName = `ticket/${folder}`
    await execFileAsync('git', ['-C', mirrorDir, 'worktree', 'add', '-B', branchName, workDir, startPoint], { windowsHide: true, timeout: 120_000 })
  })

  return workDir
}

async function localizeTurnArtifacts(
  bridge: RemoteHostBridge,
  ref: AttemptRef,
  workDir: string,
  turn: ExecutionTurn,
): Promise<ExecutionTurn> {
  const cache = new Map<string, string>()
  const fetchLocalPath = async (remotePath: string): Promise<string> => {
    const cached = cache.get(remotePath)
    if (cached) return cached
    if (existsSync(remotePath)) {
      cache.set(remotePath, remotePath)
      return remotePath
    }
    const fetched = await bridge.fetchArtifact(ref, remotePath)
    const attachDir = join(workDir, '.dsh-attachments')
    mkdirSync(attachDir, { recursive: true })
    const localPath = join(attachDir, basename(fetched.fileName) || basename(remotePath))
    writeFileSync(localPath, Buffer.from(fetched.contentBase64, 'base64'))
    cache.set(remotePath, localPath)
    return localPath
  }

  const inputs = await Promise.all(turn.inputs.map(async input => {
    const rewrittenPaths: Array<[string, string]> = []
    const content = await Promise.all(input.content.map(async block => {
      if (block.kind === 'image') {
        const localPath = await fetchLocalPath(block.path)
        if (localPath !== block.path) rewrittenPaths.push([block.path, localPath])
        return { ...block, path: localPath }
      }
      return block
    }))
    const finalContent = content.map(block => {
      if (block.kind !== 'text' || !rewrittenPaths.length) return block
      let text = block.text
      for (const [from, to] of rewrittenPaths) {
        text = text.replaceAll(from, to)
      }
      return { ...block, text }
    })
    return { ...input, content: finalContent }
  }))

  return { ...turn, inputs }
}

/** Starts the standalone remote `AgentHost` daemon and connects to all configured server endpoints. */
export async function startRemoteAgentHost(config: RemoteAgentHostConfig): Promise<RunningRemoteAgentHost> {
  const resolvedStateDir = resolve(config.stateDir)
  mkdirSync(resolvedStateDir, { recursive: true })
  const db = new DatabaseSync(join(resolvedStateDir, 'agent-host.sqlite'))
  const ledger = new ExecutionLedgerStore(db)
  const registry = new DefaultAgentRegistry()
  const nodeIncarnation = `inc-${randomUUID().slice(0, 12)}`
  const agentHostVersion = config.agentHostVersion ?? '0.2.0'

  const toolSchemasByTicket = new Map<string, ToolSchemaInfo[]>()
  const bindingsByAttempt = new Map<string, ToolBinding>()

  const adapterHost = {
    stateDir: resolvedStateDir,
    toolsForTicket: (ticketId: string) => toolSchemasByTicket.get(ticketId) ?? [],
    environmentForTicket: () => ({}),
  }
  const codexAdapter = new CodexAdapter(adapterHost)
  const claudeAdapter = new ClaudeAdapter(adapterHost)
  registry.register(codexAdapter)
  registry.register(claudeAdapter)

  const discoveredBinaries = new Map<string, string>()

  const resolveRuntime = (runtimeId: string, spec: { target: { providerId: string } }): AgentRuntime | undefined => {
    if (spec.target.providerId === 'codex') {
      return {
        id: runtimeId,
        nodeId: config.nodeId,
        providerId: 'codex',
        connection: 'exec-jsonl',
        installationRef: discoveredBinaries.get('codex') ?? 'codex',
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
        installationRef: discoveredBinaries.get('claude-code') ?? 'claude',
        configRevision: 'remote-default',
        options: {},
      }
    }
    return undefined
  }

  const bridges = new Set<RemoteHostBridge>()
  const bridgeByAttempt = new Map<string, RemoteHostBridge>()

  const agentHost = new AgentHost({
    nodeId: config.nodeId,
    nodeIncarnation,
    ledger,
    registry,
    toolService: {
      invoke: async (ctx: WorkerCallContext, _binding: ToolBinding, call: WorkerControlCall, signal: AbortSignal) => {
        const bridge = (ctx.kind === 'agent-host' ? bridgeByAttempt.get(ctx.ref.attemptId) : undefined) ?? [...bridges][0]
        if (!bridge || ctx.kind !== 'agent-host') {
          return {
            callId: call.callId,
            state: 'error',
            error: { code: 'TOOL_FORWARD_REQUIRED', message: 'No active control-plane WebSocket bridge', phase: 'tool', retryable: true },
          }
        }
        const deadline = ctx.deadline || new Date(Date.now() + 60_000).toISOString()
        const ac = new AbortController()
        const onAbort = () => ac.abort()
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          return await bridge.controlCall({
            version: 1,
            callId: call.callId,
            ref: ctx.ref,
            ...(call.turnId ? { turnId: call.turnId } : {}),
            deadline,
            ...(call.kind === 'tool'
              ? { kind: 'tool' as const, name: call.name, arguments: call.arguments }
              : { kind: 'approval' as const, category: call.category, description: call.description, details: call.details }),
          })
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      },
    } as never,
    resolveRuntime,
    resolveBinding: (ref, bindingId) => {
      const stored = bindingsByAttempt.get(ref.attemptId) ?? ledger.getAttempt(ref.attemptId)?.startSpec?.tools
      if (stored) return stored
      return { bindingId, toolNames: [], schemaRevision: 'v1' }
    },
  })
  const localGateway = new LocalExecutionGateway(agentHost)

  const probeRuntime = async (): Promise<RemoteProviderSnapshot[]> => {
    const [codex, claude] = await Promise.all([
      discoverCodexRuntime({ stateDir: resolvedStateDir }),
      discoverClaudeRuntime({ stateDir: resolvedStateDir }),
    ])
    const snapshots: RemoteProviderSnapshot[] = []
    if (codex.state === 'available' && codex.binaryPath) {
      discoveredBinaries.set('codex', codex.binaryPath)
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
      discoveredBinaries.set('claude-code', claude.binaryPath)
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
        let bridge!: RemoteHostBridge
        const remoteGateway: ExecutionGateway = {
          async dispatch(command: ExecutionCommand) {
            bridgeByAttempt.set(command.ref.attemptId, bridge)
            if (command.kind === 'start') {
              bindingsByAttempt.set(command.ref.attemptId, command.spec.tools)
              if (command.spec.tools.toolSchemas?.length) {
                toolSchemasByTicket.set(
                  command.ref.scope.ticketId,
                  command.spec.tools.toolSchemas.map(s => ({
                    name: s.name,
                    description: s.description,
                    parameters: (s.parameters ?? {}) as Record<string, unknown>,
                  })),
                )
              }
              const workDir = await ensureRemoteWorkspace(
                resolvedStateDir,
                command.ref,
                command.spec.workspace.directory,
                command.spec.workspace.repository,
                command.spec.workspace.branch,
              )
              const initialTurn = await localizeTurnArtifacts(bridge, command.ref, workDir, command.initialTurn)
              return localGateway.dispatch({
                ...command,
                spec: {
                  ...command.spec,
                  workspace: { ...command.spec.workspace, directory: workDir },
                },
                initialTurn,
              })
            }
            if (command.kind === 'submit') {
              const attemptRecord = ledger.getAttempt(command.ref.attemptId)
              const workDir = attemptRecord?.startSpec?.workspace.directory
                ?? join(resolvedStateDir, 'work', command.ref.scope.profileId, `ticket-${command.ref.scope.ticketId.slice(0, 12)}`)
              const turn = await localizeTurnArtifacts(bridge, command.ref, workDir, command.turn)
              return localGateway.dispatch({ ...command, turn })
            }
            return localGateway.dispatch(command)
          },
          inspect: ref => localGateway.inspect(ref),
          readEvents: (ref, afterSeq, limit) => localGateway.readEvents(ref, afterSeq, limit),
          reconcile: ref => localGateway.reconcile(ref),
          readTranscript: (ref, cursor) => localGateway.readTranscript(ref, cursor),
          getCommand: commandId => localGateway.getCommand(commandId),
        }
        bridge = new RemoteHostBridge(transport, {
          nodeId: config.nodeId,
          nodeIncarnation,
          hostname: hostname(),
          platform: platform(),
          arch: arch(),
          agentHostVersion,
          stateDir: resolvedStateDir,
          gateway: remoteGateway,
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
