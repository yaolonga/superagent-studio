#!/usr/bin/env node
/**
 * Standalone `dsh-agent-host` execution daemon:
 * listens for SuperAgent and/or connects to one or more SuperAgent endpoints and a Hub,
 * registers local native and ACP providers, maintains a local SQLite ledger,
 * and bridges `AgentHost` with automatic exponential-backoff reconnection.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { arch, hostname, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { AgentHost, LocalExecutionGateway } from '../agent-host/host.ts'
import { ExecutionLedgerStore } from '../application/ledger.ts'
import type { AttemptRef, ExecutionTurn, StartSpec } from '../contracts/hosted.ts'
import type { NodeLifecycleResult } from '../contracts/remote-protocol.ts'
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
import { activeAgentHostConfig } from './management/config.ts'
import { lockAgentHostState } from './management/state-lock.ts'
import { runAgentHostCommand } from './management/commands.ts'
import { runManagedAgentHost } from './management/managed-host.ts'
import { parseLegacyAgentHostArgs } from './management/legacy-config.ts'
import { createRemoteProviders } from './management/providers.ts'
import { NodeAgentConfigError, type AgentConfigAccess, type NodeAgentPolicies } from './management/agent-config-protocol.ts'
import { NodeAgentConfigStore } from './management/agent-config-store.ts'
import { NodeAgentConfigService, priorNodeRuntimeConfig } from './management/agent-config.ts'
import { defaultLocalProviderCatalog } from '../providers/registry.ts'
import { resolveNodeGitPolicy, type NodeGitPolicy } from '../../infra/git-policy.ts'

export { ensureRemoteWorkspace } from './workspace/git-worktree.ts'

export interface RemoteServerEndpoint {
  readonly url: string
  readonly token?: string
}

export interface RemoteAgentHostConfig {
  readonly nodeId: string
  readonly stateDir: string
  readonly servers: readonly RemoteServerEndpoint[]
  /** Configured connections are active by default for compatibility with existing nodes. */
  readonly serversEnabled?: boolean
  readonly listen?: { readonly enabled?: boolean; readonly host: string; readonly port: number; readonly token: string }
  readonly hub?: { readonly enabled?: boolean; readonly endpointUrl: string; readonly token: string;
    readonly agentConfigAccess?: AgentConfigAccess; readonly agentModelTestEnabled?: boolean }
  readonly providerPolicies?: NodeAgentPolicies
  readonly gitPolicy?: NodeGitPolicy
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
export async function startRemoteAgentHost(input: RemoteAgentHostConfig): Promise<RunningRemoteAgentHost> {
  const config = activeAgentHostConfig(input, { allowDynamicPort: true })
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
  const gitPolicy = resolveNodeGitPolicy(config.gitPolicy)
  const { registry, resolveRuntime, probeRuntime, probeGit, assertOptions, status } = createRemoteProviders(
    config.nodeId, resolvedStateDir, defaultLocalProviderCatalog, gitPolicy)
  const nodeAgentConfig = new NodeAgentConfigService(new NodeAgentConfigStore(db), defaultLocalProviderCatalog, config.providerPolicies, status)
  const nodeIncarnation = `inc-${randomUUID().slice(0, 12)}`
  const agentHostVersion = config.agentHostVersion ?? '0.2.0'
  recoverInterruptedAttempts(db, ledger, config.nodeId, nodeIncarnation)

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
        assertOptions(command.spec)
        const { nodeRuntimeConfig: _wireRuntime, ...spec } = command.spec
        let runtimeConfig: StartSpec['nodeRuntimeConfig']
        try {
          const prior = priorNodeRuntimeConfig(db, command.ref, spec)
          if (!prior && spec.nodeOptionOverrides && nodeAgentConfig.supports(spec.target.providerId) && spec.continuity.kind === 'resume'
            && (spec.continuity.conversation.nativeThreadId || spec.continuity.conversation.nativeSessionId)) {
            throw new Error('CONFIG_MISMATCH: 当前节点没有可用于恢复此会话的原始执行配置。')
          }
          runtimeConfig = nodeAgentConfig.resolve(spec, prior)
        } catch (error) {
          if (error instanceof NodeAgentConfigError) throw new Error(`CONFIG_MISMATCH: ${error.message}`)
          throw error
        }
        if (spec.workspace.repository && gitPolicy.mode === 'unavailable') {
          throw new Error('REMOTE_GIT_UNAVAILABLE: this AgentHost does not allow repository operations')
        }
        if (spec.workspace.repository && gitPolicy.mode === 'managed-scoped') {
          throw new Error('REMOTE_GIT_MANAGED_CREDENTIALS_UNIMPLEMENTED: managed-scoped credentials are not available on this AgentHost')
        }
        let preparedGit: { headBranch: string; baseBranch: string } | undefined
        const workDir = await ensureRemoteWorkspace(
          resolvedStateDir,
          command.ref,
          command.spec.workspace.directory,
          command.spec.workspace.repository,
          spec.workspace.baseBranch ?? spec.workspace.branch,
          { gitPolicy, headBranch: spec.workspace.headBranch, gitIdentity: spec.workspace.gitIdentity, onPrepared: binding => { preparedGit = binding } },
        )
        const initialTurn = await localizeTurnArtifacts(bridge, command.ref, workDir, command.initialTurn)
        return {
          ...command,
          spec: { ...spec, ...(runtimeConfig ? { runtimeOptions: runtimeConfig.values, nodeRuntimeConfig: runtimeConfig } : {}),
            workspace: { ...spec.workspace, ...preparedGit, directory: workDir },
          },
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
  const runningCount = () => agentHost.runningCount()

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
          nodeOptionOverridesVersion: 1,
          hostname: hostname(),
          platform: platform(),
          arch: arch(),
          agentHostVersion,
          stateDir: resolvedStateDir,
          gateway: remoteGateway,
          artifactInbox,
          runningCount,
          probeRuntime,
          probeGit,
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
          console.error('[dsh-agent-host] 主动连接的控制器不匹配，请使用 routes 核对已有绑定')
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
          nodeOptionOverridesVersion: 1,
          hostname: hostname(),
          platform: platform(),
          arch: arch(),
          agentHostVersion,
          stateDir: resolvedStateDir,
          gateway: remoteGateway,
          artifactInbox,
          runningCount,
          probeRuntime,
          probeGit,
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
    nodeAgentConfig,
    host: { nodeId: config.nodeId, nodeIncarnation, hostname: hostname(), platform: platform(), arch: arch(), nodeOptionOverridesVersion: 1,
      agentHostVersion, stateDir: resolvedStateDir, artifactInbox, probeRuntime, probeGit, runningCount },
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
      await stopHub?.()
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
  const entry = process.argv[1]!
  await runAgentHostCommand(argv, entry,
    (configPath, daemon, ui) => runManagedAgentHost(configPath, daemon, ui, entry, startRemoteAgentHost), parseLegacyAgentHostArgs)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(`[dsh-agent-host] ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1 })
}
