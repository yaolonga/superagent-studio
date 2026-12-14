#!/usr/bin/env node
/**
 * Standalone `dsh-agent-host` remote execution client daemon:
 * connects to one or more `dsh-superagent` / Node Hub `/ws/nodes` WebSocket endpoints,
 * registers local providers (`codex`, `claude-code`), maintains a local SQLite ledger,
 * and bridges `AgentHost` with automatic exponential-backoff reconnection.
 */
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { arch, hostname, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { DefaultAgentRegistry } from '../agent-host/agent-registry.ts'
import { AgentHost, LocalExecutionGateway } from '../agent-host/host.ts'
import { ExecutionLedgerStore } from '../application/ledger.ts'
import type {
  AgentRuntime,
  AttemptRef,
  ExecutionTurn,
} from '../contracts/hosted.ts'
import type { NodeLifecycleResult, RemoteProviderSnapshot } from '../contracts/remote-protocol.ts'
import { ClaudeAdapter } from '../providers/claude/adapter.ts'
import { discoverClaudeRuntime } from '../providers/claude/discovery.ts'
import { CodexAdapter } from '../providers/codex/adapter.ts'
import { discoverCodexRuntime } from '../providers/codex/discovery.ts'
import { RemoteHostBridge } from './host-bridge.ts'
import { recoverInterruptedAttempts } from './recover-interrupted.ts'
import { registerHubHost } from './hub-host.ts'
import { createRemoteControlToolService } from './control-tool-service.ts'
import { connectWebSocketTransport, RemoteWsServer } from './ws-transport.ts'
import { ensureRemoteWorkspace } from './workspace/git-worktree.ts'
import { createEndpointGateway, EndpointOwnership } from './endpoint-ownership.ts'
import { sameAttemptRef } from './ownership.ts'
import { ArtifactStore } from './artifacts/store.ts'
import { artifactError } from './artifacts/protocol.ts'
import { prepareArtifact, publishPreparedArtifact } from './artifacts/sender.ts'
import { readAgentHostConfig } from './management/config.ts'
import { registerAgentHostProcess } from './management/process.ts'
import { lockAgentHostState } from './management/state-lock.ts'
import { runAgentHostCommand } from './management/commands.ts'
import { parseLegacyAgentHostArgs } from './management/legacy-config.ts'

export { ensureRemoteWorkspace } from './workspace/git-worktree.ts'

export interface RemoteServerEndpoint {
  readonly url: string
  readonly token?: string
}

export interface RemoteAgentHostConfig {
  readonly nodeId: string
  readonly stateDir: string
  readonly servers: readonly RemoteServerEndpoint[]
  /** Optional direct-listener mode: a SuperAgent control plane connects to this AgentHost. */
  readonly listen?: { readonly host: string; readonly port: number; readonly token: string }
  readonly hub?: { readonly endpointUrl: string; readonly token: string }
  readonly agentHostVersion?: string
  readonly reconnectDelaysMs?: readonly number[]
}

export interface RunningRemoteAgentHost {
  readonly nodeId: string
  readonly nodeIncarnation: string
  readonly listening?: { readonly host: string; readonly port: number }
  stop(): Promise<void>
  setLifecycleHandler(handler: (action: 'start' | 'restart' | 'stop') => Promise<NodeLifecycleResult>): void
}

const DEFAULT_RECONNECT_DELAYS = [1000, 2000, 5000, 10_000, 30_000] as const

/**
 * Stable routing key for one execution attempt. A bare `attemptId` is deliberately
 * insufficient: profiles can reuse it and a new fence must never inherit an old
 * connection or tool binding. Both the controller and target node qualify it.
 */
export function remoteAttemptRouteKey(ref: AttemptRef): string {
  return JSON.stringify([
    ref.scope.profileId,
    ref.scope.controllerId ?? '',
    ref.scope.nodeId ?? '',
    ref.scope.ticketId,
    ref.scope.assignmentId,
    ref.runId,
    ref.attemptId,
    ref.attemptNumber,
    ref.fence,
  ])
}

/** Resolves only the exact persisted route. There is intentionally no single-connection fallback. */
export function resolveRemoteAttemptEndpoint(
  ref: AttemptRef,
  endpointByAttempt: ReadonlyMap<string, string>,
): string | undefined {
  return endpointByAttempt.get(remoteAttemptRouteKey(ref))
}

/** Resolves an active bridge for the exact ref; an absent or offline route stays unresolved. */
export function resolveRemoteAttemptBridge<T>(
  ref: AttemptRef,
  endpointByAttempt: ReadonlyMap<string, string>,
  bridgesByEndpoint: ReadonlyMap<string, T>,
): T | undefined {
  const endpoint = resolveRemoteAttemptEndpoint(ref, endpointByAttempt)
  return endpoint === undefined ? undefined : bridgesByEndpoint.get(endpoint)
}

/** Binds a ref to one connection and rejects an attempt to claim it from another connection. */
export function bindRemoteAttemptEndpoint(
  ref: AttemptRef,
  endpoint: string,
  endpointByAttempt: Map<string, string>,
): boolean {
  const routeKey = remoteAttemptRouteKey(ref)
  const existing = endpointByAttempt.get(routeKey)
  if (existing && existing !== endpoint) return false
  endpointByAttempt.set(routeKey, endpoint)
  return true
}

async function localizeTurnArtifacts(
  bridge: RemoteHostBridge | undefined,
  ref: AttemptRef,
  workDir: string,
  turn: ExecutionTurn,
): Promise<ExecutionTurn> {
  const cache = new Map<string, Promise<string>>()
  const fetchLocalPath = (remotePath: string): Promise<string> => {
    const cached = cache.get(remotePath)
    if (cached) return cached
    const pending = (async () => {
      if (!bridge) throw new Error('Cannot fetch remote artifact while disconnected from the control plane')
      if (bridge.downloads) {
        return bridge.downloads.fetch(ref, remotePath, join(dirname(workDir), 'input-attachments'), AbortSignal.timeout(120_000))
      }
      const fetched = await bridge.fetchArtifact(ref, remotePath)
      const name = fetched.fileName.split(/[\\/]/).at(-1) ?? ''
      const safeName = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(name) ? name : 'attachment'
      const localPath = join(mkdtempSync(join(dirname(workDir), 'attachment-')), safeName)
      writeFileSync(localPath, Buffer.from(fetched.contentBase64, 'base64'), { flag: 'wx' })
      return localPath
    })()
    cache.set(remotePath, pending)
    return pending
  }

  const inputs = await Promise.all(turn.inputs.map(async input => {
    const rewrittenPaths: Array<[string, string]> = []
    const content = await Promise.all(input.content.map(async block => {
      if (block.kind === 'image' || block.kind === 'file') {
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
  const release = lockAgentHostState(resolvedStateDir)
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(join(resolvedStateDir, 'agent-host.sqlite'))
    return await runLockedAgentHost(config, resolvedStateDir, db, release)
  } catch (error) {
    try { db?.close() } finally { release() }
    throw error
  }
}

async function runLockedAgentHost(config: RemoteAgentHostConfig, resolvedStateDir: string, db: DatabaseSync,
  release: () => void): Promise<RunningRemoteAgentHost> {
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  const ledger = new ExecutionLedgerStore(db)
  const artifactInbox = new ArtifactStore(db, join(resolvedStateDir, 'inbound-artifacts'))
  const ownership = new EndpointOwnership(db)
  const registry = new DefaultAgentRegistry()
  const nodeIncarnation = `inc-${randomUUID().slice(0, 12)}`
  const agentHostVersion = config.agentHostVersion ?? '0.2.0'
  recoverInterruptedAttempts(db, ledger, config.nodeId, nodeIncarnation)

  const adapterHost = {
    stateDir: resolvedStateDir,
    toolsForTicket: () => [],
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
  const bridgesByEndpoint = new Map<string, RemoteHostBridge>()
  let listener: RemoteWsServer | undefined
  let lifecycleHandler: ((action: 'start' | 'restart' | 'stop') => Promise<NodeLifecycleResult>) | undefined
  const endpointKey = (endpoint: RemoteServerEndpoint) => `${endpoint.url}\0${endpoint.token ?? ''}`
  const bridgeForAttempt = (ref: AttemptRef): RemoteHostBridge | undefined => {
    const endpoint = ownership.endpointFor(ref)
    return endpoint ? bridgesByEndpoint.get(endpoint) : undefined
  }

  const agentHost = new AgentHost({
    nodeId: config.nodeId,
    nodeIncarnation,
    ledger,
    registry,
    toolService: createRemoteControlToolService(
      ctx => ctx.kind === 'agent-host' ? bridgeForAttempt(ctx.ref) : undefined,
      async ({ ref }, input, signal) => {
        const attempt = ledger.getAttempt(ref.attemptId)
        const workspace = attempt?.startSpec?.workspace.directory
        if (!attempt || !workspace || !ownership.endpointFor(ref) || !sameAttemptRef(attempt, ref) || !ledger.isCurrentAttempt(ref)) {
          throw artifactError('ATTEMPT_INVALID', 'This Attempt cannot publish artifacts')
        }
        const source = await prepareArtifact(ref, workspace, input, signal)
        return publishPreparedArtifact(source, () => bridgeForAttempt(ref), signal)
      },
    ),
    prepareCommand: async command => {
      const bridge = bridgeForAttempt(command.ref)
      if (command.kind === 'start') {
        const workDir = await ensureRemoteWorkspace(
          resolvedStateDir,
          command.ref,
          command.spec.workspace.directory,
          command.spec.workspace.repository,
          command.spec.workspace.branch,
        )
        const initialTurn = await localizeTurnArtifacts(bridge, command.ref, workDir, command.initialTurn)
        return {
          ...command,
          spec: { ...command.spec, workspace: { ...command.spec.workspace, directory: workDir } },
          initialTurn,
        }
      }
      if (command.kind === 'submit') {
        const attempt = ledger.getAttempt(command.ref.attemptId)
        const workDir = attempt && sameAttemptRef(attempt, command.ref)
          ? attempt.startSpec?.workspace.directory
          : undefined
        if (!workDir) throw new Error('REMOTE_WORKSPACE_INVALID: the Attempt does not have a workspace on this node')
        const turn = await localizeTurnArtifacts(bridge, command.ref, workDir, command.turn)
        return { ...command, turn }
      }
      return command
    },
    resolveRuntime,
    resolveBinding: (ref, bindingId) => {
      const ledgerAttempt = ledger.getAttempt(ref.attemptId)
      const persistedBinding = ledgerAttempt && sameAttemptRef(ledgerAttempt, ref)
        ? ledgerAttempt.startSpec?.tools
        : undefined
      if (persistedBinding) return persistedBinding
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
  const scheduledEndpoints = new Set<string>()
  const reconnectAttempts = new Map<string, number>()
  const stableConnections = new Map<string, ReturnType<typeof setTimeout>>()
  const delays = config.reconnectDelaysMs?.length ? config.reconnectDelaysMs : DEFAULT_RECONNECT_DELAYS

  const connectLoop = (endpoint: RemoteServerEndpoint, attempt = 0) => {
    if (stopped) return
    void (async () => {
      let bridge: RemoteHostBridge | undefined
      const key = endpointKey(endpoint)
      try {
        const transport = await connectWebSocketTransport(endpoint.url, endpoint.token)
        if (stopped) {
          transport.close(1000, 'Host stopping')
          return
        }
        let ready = false
        const remoteGateway = createEndpointGateway({
          endpoint: endpoint.url, nodeId: config.nodeId, ownership, ledger, local: localGateway,
          ready: () => ready,
          accept: command => agentHost.accept(command),
        })
        bridge = new RemoteHostBridge(transport, {
          nodeId: config.nodeId,
          nodeIncarnation,
          directBindingVersion: 1,
          hostname: hostname(),
          platform: platform(),
          arch: arch(),
          agentHostVersion,
          stateDir: resolvedStateDir,
          gateway: remoteGateway,
          artifactInbox,
          probeRuntime,
          lifecycle: action => lifecycleHandler?.(action) ?? Promise.resolve({
            accepted: false, action, state: 'unavailable', message: 'No local process supervisor is configured',
          }),
        })
        bridges.add(bridge)
        const ack = await bridge.connectHandshake()
        if (stopped) return
        if (!ack.accepted) {
          bridges.delete(bridge)
          if (bridgesByEndpoint.get(endpoint.url) === bridge) bridgesByEndpoint.delete(endpoint.url)
          bridge.close(4002, ack.error.message)
          console.error(`[dsh-agent-host] Handshake rejected for node ${config.nodeId}: ${ack.error.code}: ${ack.error.message}`)
          if (ack.error.retryable) {
            scheduleReconnect(endpoint, Math.max(attempt, reconnectAttempts.get(key) ?? 0) + 1)
          }
          return
        }
        if (!ack.owner || !ownership.pin(endpoint.url, ack.owner)) {
          bridges.delete(bridge)
          bridge.close(4003, 'Control-plane owner mismatch')
          console.error(`[dsh-agent-host] Owner changed for configured endpoint ${endpoint.url}`)
          return
        }
        ready = true
        bridgesByEndpoint.set(endpoint.url, bridge)
        const stableTimer = setTimeout(() => {
          stableConnections.delete(key)
          reconnectAttempts.set(key, 0)
        }, Math.max(ack.heartbeatTimeoutMs, 1000))
        stableTimer.unref?.()
        stableConnections.set(key, stableTimer)
        transport.onClose(() => {
          ready = false
          bridges.delete(bridge!)
          if (bridgesByEndpoint.get(endpoint.url) === bridge) bridgesByEndpoint.delete(endpoint.url)
          const stable = stableConnections.get(key)
          if (stable) clearTimeout(stable)
          stableConnections.delete(key)
          if (!stopped) scheduleReconnect(endpoint, (reconnectAttempts.get(key) ?? attempt) + 1)
        })
        bridge.confirmBinding(ack.controlPlaneIncarnation)
      } catch {
        if (bridge) {
          bridges.delete(bridge)
          if (bridgesByEndpoint.get(endpoint.url) === bridge) bridgesByEndpoint.delete(endpoint.url)
          bridge.close(1011, 'Connection setup failed')
        }
        if (!stopped) scheduleReconnect(endpoint, Math.max(attempt, reconnectAttempts.get(key) ?? 0) + 1)
      }
    })()
  }

  const scheduleReconnect = (endpoint: RemoteServerEndpoint, nextAttempt: number) => {
    const key = endpointKey(endpoint)
    if (stopped || scheduledEndpoints.has(key)) return
    reconnectAttempts.set(key, nextAttempt)
    scheduledEndpoints.add(key)
    const delay = delays[Math.min(Math.max(0, nextAttempt - 1), delays.length - 1)]!
    const timer = setTimeout(() => {
      timers.delete(timer)
      scheduledEndpoints.delete(key)
      connectLoop(endpoint, nextAttempt)
    }, delay)
    timers.add(timer)
  }

  const hub = config.hub ? { ...config.hub, endpointUrl: new URL('/ws/execution-hub/node', config.hub.endpointUrl).toString() } : undefined
  let listening: { host: string; port: number } | undefined
  if (config.listen) {
    listener = new RemoteWsServer({
      host: config.listen.host,
      port: config.listen.port,
      authTokens: [config.listen.token],
      onTransport: (transport, authorizedNodeId) => {
        if (stopped) return transport.close(1001, 'AgentHost stopping')
        if (authorizedNodeId && authorizedNodeId !== config.nodeId) return transport.close(4003, 'Node credential mismatch')
        const endpoint = `direct://${config.listen!.host}:${config.listen!.port}`
        let bridge: RemoteHostBridge | undefined
        const remoteGateway = createEndpointGateway({
          endpoint, nodeId: config.nodeId, ownership, ledger, local: localGateway,
          ready: () => !!bridge && bridgesByEndpoint.get(endpoint) === bridge,
          accept: command => agentHost.accept(command),
        })
        bridge = new RemoteHostBridge(transport, {
          nodeId: config.nodeId,
          nodeIncarnation,
          directBindingVersion: 1,
          hostname: hostname(),
          platform: platform(),
          arch: arch(),
          agentHostVersion,
          stateDir: resolvedStateDir,
          gateway: remoteGateway,
          artifactInbox,
          probeRuntime,
          lifecycle: action => lifecycleHandler?.(action) ?? Promise.resolve({
            accepted: false, action, state: 'unavailable', message: 'No local process supervisor is configured',
          }),
        })
        bridges.add(bridge)
        void bridge.connectHandshake().then(ack => {
          if (stopped) return
          if (!ack.accepted) {
            bridges.delete(bridge)
            bridge.close(4002, ack.error.message)
            return
          }
          if (!ack.owner || !ownership.pin(endpoint, ack.owner)) {
            bridges.delete(bridge)
            bridge.close(4003, 'Control-plane owner mismatch')
            return
          }
          const superseded = bridgesByEndpoint.get(endpoint)
          if (superseded && superseded !== bridge) {
            bridges.delete(superseded)
            superseded.close(4008, 'Replaced by a newer authenticated connection')
          }
          bridgesByEndpoint.set(endpoint, bridge)
          transport.onClose(() => {
            bridges.delete(bridge!)
            if (bridgesByEndpoint.get(endpoint) === bridge) bridgesByEndpoint.delete(endpoint)
          })
          bridge.confirmBinding(ack.controlPlaneIncarnation)
        }).catch(() => {
          bridges.delete(bridge!)
          bridge.close(1011, 'Handshake failed')
        })
      },
    })
    listening = await listener.start()
  }

  const stopHub = hub && registerHubHost({
    hub, delays, bridges: bridgesByEndpoint, ledger, ownership, local: localGateway,
    accept: command => agentHost.accept(command),
    host: { nodeId: config.nodeId, nodeIncarnation, hostname: hostname(), platform: platform(), arch: arch(),
      agentHostVersion, stateDir: resolvedStateDir, artifactInbox, probeRuntime },
    lifecycle: action => lifecycleHandler?.(action) ?? Promise.resolve({
      accepted: false, action, state: 'unavailable', message: 'No local process supervisor is configured',
    }),
  })
  for (const endpoint of config.servers) connectLoop(endpoint, 0)

  return {
    nodeId: config.nodeId,
    nodeIncarnation,
    ...(listening ? { listening } : {}),
    async stop() {
      stopped = true
      stopHub?.()
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const timer of stableConnections.values()) clearTimeout(timer)
      stableConnections.clear()
      reconnectAttempts.clear()
      scheduledEndpoints.clear()
      for (const bridge of bridges) bridge.close(1000, 'Daemon shutdown')
      bridges.clear()
      bridgesByEndpoint.clear()
      await listener?.stop()
      await agentHost.shutdown()
      db.close()
      release()
    },
    setLifecycleHandler(handler) {
      lifecycleHandler = handler
    },
  }
}

async function main(argv: string[]): Promise<void> {
  await runAgentHostCommand(argv, process.argv[1]!, runAgentHost, parseLegacyAgentHostArgs)
}

async function runAgentHost(configPath: string, daemon: boolean): Promise<void> {
  const cfg = readAgentHostConfig(configPath)
  if (!cfg.servers.length && !cfg.hub && !cfg.listen) {
    throw new Error(`AgentHost 尚未配置连接。运行 \`dsh-agent-host ui --config "${configPath}"\` 编辑配置。`)
  }
  const registration = await registerAgentHostProcess(configPath)
  const running = await startRemoteAgentHost(cfg).catch(error => { registration.release(); throw error })
  let stopping: Promise<void> | undefined
  const stop = () => stopping ??= running.stop()
  registration.ready(stop, () => process.exit(0))
  running.setLifecycleHandler(async action => {
    if (action === 'start') return { accepted: true, action, state: 'running' }
    setTimeout(() => {
      void stop().then(() => {
        registration.release()
        if (action === 'restart') spawn(process.execPath, [process.argv[1]!, '--daemon', '--config', configPath], {
          cwd: dirname(configPath), detached: true, stdio: 'ignore', windowsHide: true,
        }).unref()
        process.exit(0)
      }).catch(error => { console.error('[dsh-agent-host] lifecycle command failed', error); process.exit(1) })
    }, 200).unref()
    return { accepted: true, action, state: action === 'stop' ? 'stopping' : 'restarting' }
  })
  console.log(`[dsh-agent-host] node=${running.nodeId} incarnation=${running.nodeIncarnation}${daemon ? ' (daemon)' : ''}`)
  const shutdown = () => { void stop().then(() => process.exit(0), () => process.exit(1)) }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(`[dsh-agent-host] ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1 })
}
