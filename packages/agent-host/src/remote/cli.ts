#!/usr/bin/env node
/**
 * Standalone `agent-host` execution daemon:
 * listens for SuperAgent and/or connects to one or more SuperAgent endpoints and a Hub,
 * registers local native and ACP providers, maintains a local SQLite ledger,
 * and bridges `AgentHost` with automatic exponential-backoff reconnection.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { arch, homedir, hostname, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { AgentHost, LocalExecutionGateway } from '../host.ts'
import { ExecutionLedgerStore } from '../ledger.ts'
import type { AttemptRef, ExecutionTurn, StartSpec } from '@superagent-studio/contracts/hosted'
import type { NodeLifecycleResult, RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import { remoteClientUrlKey } from '@superagent-studio/contracts/connection-config'
import type { ManagementAccess } from '@superagent-studio/contracts/management-preview'
import { RemoteHostBridge } from './host-bridge.ts'
import { detectNodeIp } from './network-address.ts'
import { recoverInterruptedAttempts } from './recover-interrupted.ts'
import { registerHubHost, type AgentHostHubConfig, type HubLinkStatus } from './hub-host.ts'
import { readAgentHostVersion, type AgentHostSelfUpdateResult } from './management/self-update.ts'
import { createRemoteControlToolService } from './control-tool-service.ts'
import { connectWebSocketTransport, RemoteWsServer } from './ws-transport.ts'
import { ensureRemoteWorkspace } from './workspace/git-worktree.ts'
import { cloneUrlForRepository, RemoteGitCredentialBroker } from './workspace/git-credential-broker.ts'
import { createEndpointGateway, createEndpointWorkspaceRemover, EndpointOwnership } from './endpoint-ownership.ts'
import { sameAttemptRef } from './ownership.ts'
import { ArtifactStore } from './artifacts/store.ts'
import { artifactError } from './artifacts/protocol.ts'
import { prepareArtifact, publishPreparedArtifact } from './artifacts/sender.ts'
import { activeAgentHostConfig, isLoopbackUiHost, managementActor, secureManagementEndpoint } from './management/config.ts'
import { lockAgentHostState } from './management/state-lock.ts'
import { runAgentHostCommand } from './management/commands.ts'
import { runManagedAgentHost } from './management/managed-host.ts'
import { parseLegacyAgentHostArgs } from './management/legacy-config.ts'
import { createRemoteProviders } from './management/providers.ts'
import { syncAgentHostManagedHomes } from './management/provider-model-config.ts'
import { NodeAgentConfigError, type NodeAgentPolicies } from './management/agent-config-protocol.ts'
import { NodeAgentConfigStore } from './management/agent-config-store.ts'
import { NodeAgentConfigService, priorNodeRuntimeConfig } from './management/agent-config.ts'
import { defaultLocalProviderCatalog } from '../providers/registry.ts'
import { resolveNodeGitPolicy, type NodeGitPolicy } from '@superagent-studio/contracts/git-policy'
import { createManagementPreview, withManagementAccess } from './management/preview.ts'

export { ensureRemoteWorkspace } from './workspace/git-worktree.ts'

export interface RemoteServerEndpoint {
  readonly name?: string
  readonly url: string
  readonly token?: string
  readonly enabled?: boolean
  readonly managementAccess?: ManagementAccess
}

export interface RemoteAgentHostConfig {
  readonly nodeId: string
  readonly stateDir: string
  /** All direct and Hub connections share this node-wide limit. Defaults to four. */
  readonly maxConcurrentAttempts?: number
  readonly servers: readonly RemoteServerEndpoint[]
  /** Configured connections are active by default for compatibility with existing nodes. */
  readonly serversEnabled?: boolean
  readonly listen?: { readonly enabled?: boolean; readonly host: string; readonly port: number; readonly token: string;
    readonly managementAccess?: ManagementAccess }
  readonly hub?: AgentHostHubConfig
  readonly providerPolicies?: NodeAgentPolicies
  readonly gitPolicy?: NodeGitPolicy
  readonly agentHostVersion?: string
  readonly reconnectDelaysMs?: readonly number[]
}

export type AgentHostLinkState = 'connecting' | 'connected' | 'reconnecting' | 'error'

export interface AgentHostServerStatus {
  readonly name?: string
  readonly url: string
  readonly state: AgentHostLinkState
  readonly connectedAt?: string
  readonly error?: string
}

export interface AgentHostListenStatus {
  readonly state: 'listening' | 'connected'
  readonly host: string
  readonly port: number
  readonly connectedAt?: string
}

export interface AgentHostHubStatus {
  readonly url: string
  readonly state: AgentHostLinkState
  readonly connectedAt?: string
  readonly error?: string
}

export interface AgentHostConnectionsStatus {
  readonly listen?: AgentHostListenStatus
  readonly servers: readonly AgentHostServerStatus[]
  readonly hub?: AgentHostHubStatus
}

export interface RunningRemoteAgentHost {
  readonly nodeId: string
  readonly nodeIncarnation: string
  readonly listening?: { readonly host: string; readonly port: number }
  connectionsStatus?(): AgentHostConnectionsStatus
  reconfigureConnections?(next: Pick<RemoteAgentHostConfig, 'listen' | 'servers' | 'serversEnabled' | 'hub'>): Promise<void>
  reconnectServer?(url: string): Promise<boolean>
  refreshProviders?(): Promise<void>
  runningCount?(): number
  stop(): Promise<void>
  setLifecycleHandler(handler: (action: 'start' | 'restart' | 'stop') => Promise<NodeLifecycleResult>): void
  setSelfUpdateHandler?(handler: (input: { version?: string; registry?: string }) => Promise<AgentHostSelfUpdateResult>): void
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
  syncAgentHostManagedHomes(resolvedStateDir)
  const { maxConcurrentAttempts } = config
  const ledger = new ExecutionLedgerStore(db, maxConcurrentAttempts)
  const artifactInbox = new ArtifactStore(db, join(resolvedStateDir, 'inbound-artifacts'))
  const ownership = new EndpointOwnership(db)
  const gitPolicy = resolveNodeGitPolicy(config.gitPolicy)
  const bridges = new Set<RemoteHostBridge>()
  const bridgesByEndpoint = new Map<string, RemoteHostBridge>()
  const bridgeForAttempt = (ref: AttemptRef): RemoteHostBridge | undefined => {
    const endpoint = ownership.endpointFor(ref)
    return endpoint ? bridgesByEndpoint.get(endpoint) : undefined
  }
  let gitBroker: RemoteGitCredentialBroker | undefined
  if (gitPolicy.mode === 'managed-scoped') {
    gitBroker = new RemoteGitCredentialBroker({
      stateDir: resolvedStateDir,
      gitPolicy,
      isAttemptActive: ref => {
        const attempt = ledger.getAttempt(ref.attemptId)
        return !!attempt && sameAttemptRef(attempt, ref) && attempt.observation.state !== 'terminal' && ledger.isCurrentAttempt(ref)
      },
      requestCredential: async (request, signal) => {
        const bridge = bridgeForAttempt(request.ref)
        if (!bridge || !bridge.gitCredentialBrokerNegotiated) {
          throw new Error('REMOTE_GIT_CREDENTIAL_BROKER_UNSUPPORTED: Control plane connection is unavailable or does not support scoped Git credentials')
        }
        return bridge.requestGitCredential(request, 15_000, signal)
      },
    })
    await gitBroker.start()
  }
  const gitCredentialBrokerVersion = gitBroker ? (1 as const) : undefined
  const { registry, resolveRuntime, probeRuntime, probeGit, assertOptions, registrations, status } = createRemoteProviders(
    config.nodeId, resolvedStateDir, defaultLocalProviderCatalog, gitPolicy,
    ref => gitBroker?.environmentForAttempt(ref.attemptId) ?? {},
  )
  const nodeAgentConfig = new NodeAgentConfigService(new NodeAgentConfigStore(db), defaultLocalProviderCatalog, config.providerPolicies, status)
  const nodeIncarnation = `inc-${randomUUID().slice(0, 12)}`
  const agentHostVersion = config.agentHostVersion ?? readAgentHostVersion()
  const nodeIp = detectNodeIp()
  recoverInterruptedAttempts(db, ledger, config.nodeId, nodeIncarnation)

  let lifecycleHandler: ((action: 'start' | 'restart' | 'stop') => Promise<NodeLifecycleResult>) | undefined
  let selfUpdateHandler: ((input: { version?: string; registry?: string }) => Promise<AgentHostSelfUpdateResult>) | undefined

  const agentHost = new AgentHost({
    nodeId: config.nodeId,
    nodeIncarnation,
    ledger,
    registry,
    onAttemptFinished: attemptId => { gitBroker?.revokeAttempt(attemptId) },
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
        let gitEnv: Record<string, string | undefined> | undefined
        if (spec.workspace.repository && gitPolicy.mode === 'managed-scoped') {
          if (!gitBroker) {
            throw new Error('REMOTE_GIT_MANAGED_CREDENTIALS_UNAVAILABLE: Git credential broker is not running on this AgentHost')
          }
          const originUrl = cloneUrlForRepository(spec.workspace.repository)
          if (/^https?:\/\//i.test(originUrl) && !bridge?.gitCredentialBrokerNegotiated) {
            throw new Error('REMOTE_GIT_CREDENTIAL_BROKER_UNSUPPORTED: The connected SuperAgent control plane does not support managed-scoped Git credentials')
          }
          gitEnv = gitBroker.issueLease(command.ref, spec.workspace.repository)
        }
        let preparedGit: { headBranch: string; baseBranch: string } | undefined
        try {
          const workDir = await ensureRemoteWorkspace(
            resolvedStateDir,
            command.ref,
            command.spec.workspace.directory,
            command.spec.workspace.repository,
            spec.workspace.baseBranch ?? spec.workspace.branch,
            { gitPolicy, gitEnv, headBranch: spec.workspace.headBranch, gitIdentity: spec.workspace.gitIdentity, onPrepared: binding => { preparedGit = binding } },
          )
          const initialTurn = await localizeTurnArtifacts(bridge, command.ref, workDir, command.initialTurn)
          return {
            ...command,
            spec: { ...spec, ...(runtimeConfig ? { runtimeOptions: runtimeConfig.values, nodeRuntimeConfig: runtimeConfig } : {}),
              workspace: { ...spec.workspace, ...preparedGit, directory: workDir },
            },
            initialTurn,
          }
        } catch (error) {
          gitBroker?.revokeAttempt(command.ref.attemptId)
          throw error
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
  const preview = createManagementPreview({ stateDir: resolvedStateDir, registrations, status, probeGit, runningCount,
    nodeAgentConfig, refresh: async () => { await probeRuntime({ refresh: true }) },
    nodeId: config.nodeId, hostname: hostname(), platform: platform(), arch: arch(), agentHostVersion })

  let stopped = false
  const delays = config.reconnectDelaysMs?.length ? config.reconnectDelaysMs : DEFAULT_RECONNECT_DELAYS
  const sanitizeConnectionError = (error: unknown, secret?: string): string | undefined => {
    const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    if (!raw) return undefined
    const cleaned = secret ? raw.replaceAll(secret, '[redacted]') : raw
    return cleaned.replace(/\s+/g, ' ').trim().slice(0, 160) || undefined
  }

  interface ServerHandle {
    endpoint: RemoteServerEndpoint
    readonly urlKey: string
    stopped: boolean
    reconnectAttempts: number
    reconnectTimer?: ReturnType<typeof setTimeout>
    stableTimer?: ReturnType<typeof setTimeout>
    transport?: RemoteTransport
    bridge?: RemoteHostBridge
    status: AgentHostServerStatus
    stop(reason?: string): void
  }

  const serverHandles = new Map<string, ServerHandle>()
  let activeServerOrder: string[] = []

  const serverUrlKey = (url: string) => remoteClientUrlKey(url) ?? url

  const createServerHandle = (endpoint: RemoteServerEndpoint): ServerHandle => {
    const urlKey = serverUrlKey(endpoint.url)
    const handle: ServerHandle = {
      endpoint,
      urlKey,
      stopped: false,
      reconnectAttempts: 0,
      status: {
        ...(endpoint.name ? { name: endpoint.name } : {}),
        url: endpoint.url,
        state: 'connecting',
      },
      stop(reason = 'Connection disabled') {
        if (handle.stopped) return
        handle.stopped = true
        if (handle.reconnectTimer) {
          clearTimeout(handle.reconnectTimer)
          handle.reconnectTimer = undefined
        }
        if (handle.stableTimer) {
          clearTimeout(handle.stableTimer)
          handle.stableTimer = undefined
        }
        if (handle.bridge) {
          const closingBridge = handle.bridge
          handle.bridge = undefined
          bridges.delete(closingBridge)
          if (bridgesByEndpoint.get(handle.endpoint.url) === closingBridge) {
            bridgesByEndpoint.delete(handle.endpoint.url)
          }
          closingBridge.close(1000, reason)
        } else if (handle.transport) {
          const closingTransport = handle.transport
          handle.transport = undefined
          closingTransport.close(1000, reason)
        }
      },
    }

    const setStatus = (patch: { state: AgentHostLinkState; connectedAt?: string; error?: string }) => {
      handle.status = {
        ...(handle.endpoint.name ? { name: handle.endpoint.name } : {}),
        url: handle.endpoint.url,
        state: patch.state,
        ...(patch.connectedAt ? { connectedAt: patch.connectedAt } : {}),
        ...(patch.error ? { error: patch.error } : {}),
      }
    }

    const scheduleReconnect = (nextAttempt: number) => {
      if (stopped || handle.stopped || handle.reconnectTimer) return
      handle.reconnectAttempts = nextAttempt
      const delay = delays[Math.min(Math.max(0, nextAttempt - 1), delays.length - 1)]!
      handle.reconnectTimer = setTimeout(() => {
        handle.reconnectTimer = undefined
        connectLoop(nextAttempt)
      }, delay)
    }

    const connectLoop = (attempt = 0) => {
      if (stopped || handle.stopped) return
      void (async () => {
        let bridge: RemoteHostBridge | undefined
        const currentEndpoint = handle.endpoint
        const prevError = handle.status.error
        setStatus({
          state: attempt > 0 ? 'reconnecting' : 'connecting',
          ...(attempt > 0 && prevError ? { error: prevError } : {}),
        })
        try {
          const transport = await connectWebSocketTransport(currentEndpoint.url, currentEndpoint.token)
          if (stopped || handle.stopped) {
            transport.close(1000, stopped ? 'Host stopping' : 'Connection disabled')
            return
          }
          handle.transport = transport
          let ready = false
          const remoteGateway = createEndpointGateway({
            endpoint: currentEndpoint.url, nodeId: config.nodeId, ownership, ledger, local: localGateway,
            ready: () => ready && !handle.stopped,
            accept: command => agentHost.accept(command),
          })
          bridge = new RemoteHostBridge(transport, {
            nodeId: config.nodeId,
            nodeIncarnation,
            directBindingVersion: 1,
            nodeOptionOverridesVersion: 1,
            ...(gitCredentialBrokerVersion ? { gitCredentialBrokerVersion } : {}),
            hostname: hostname(),
            ...(nodeIp ? { ip: nodeIp } : {}),
            platform: platform(),
            arch: arch(),
            agentHostVersion,
            stateDir: resolvedStateDir,
            gateway: remoteGateway,
            artifactInbox,
            runningCount,
            maxConcurrentAttempts,
            probeRuntime,
            probeGit,
            removeWorkspace: createEndpointWorkspaceRemover({
              endpoint: currentEndpoint.url,
              ownership,
              ready: () => ready && !handle.stopped,
              stateDir: resolvedStateDir,
            }),
            lifecycle: action => lifecycleHandler?.(action) ?? Promise.resolve({
              accepted: false, action, state: 'unavailable', message: 'No local process supervisor is configured',
            }),
            preview: withManagementAccess(preview, {
              access: currentEndpoint.managementAccess, secure: secureManagementEndpoint(currentEndpoint.url),
              actor: managementActor(currentEndpoint.url, currentEndpoint.token),
            }),
          })
          handle.bridge = bridge
          bridges.add(bridge)
          const ack = await bridge.connectHandshake()
          if (stopped || handle.stopped) {
            bridges.delete(bridge)
            if (bridgesByEndpoint.get(currentEndpoint.url) === bridge) bridgesByEndpoint.delete(currentEndpoint.url)
            bridge.close(1000, stopped ? 'Host stopping' : 'Connection disabled')
            return
          }
          if (!ack.accepted) {
            bridges.delete(bridge)
            if (bridgesByEndpoint.get(currentEndpoint.url) === bridge) bridgesByEndpoint.delete(currentEndpoint.url)
            if (handle.bridge === bridge) handle.bridge = undefined
            if (handle.transport === transport) handle.transport = undefined
            bridge.close(4002, ack.error.message)
            console.error(`[agent-host] Handshake rejected for node ${config.nodeId}: ${ack.error.code}: ${ack.error.message}`)
            const errorDetail = sanitizeConnectionError(`${ack.error.code}: ${ack.error.message}`, currentEndpoint.token)
            if (ack.error.retryable) {
              setStatus({ state: 'reconnecting', error: errorDetail })
              scheduleReconnect(Math.max(attempt, handle.reconnectAttempts) + 1)
            } else {
              setStatus({ state: 'error', error: errorDetail })
            }
            return
          }
          if (!ack.owner || !ownership.pin(currentEndpoint.url, ack.owner)) {
            bridges.delete(bridge)
            if (handle.bridge === bridge) handle.bridge = undefined
            if (handle.transport === transport) handle.transport = undefined
            bridge.close(4003, 'Control-plane owner mismatch')
            console.error('[agent-host] 主动连接的控制器不匹配，请使用 routes 核对已有绑定')
            setStatus({ state: 'error', error: '控制器归属不匹配，请核对路由绑定' })
            return
          }
          ready = true
          bridgesByEndpoint.set(currentEndpoint.url, bridge)
          setStatus({ state: 'connected', connectedAt: new Date().toISOString() })
          if (handle.stableTimer) clearTimeout(handle.stableTimer)
          handle.stableTimer = setTimeout(() => {
            handle.stableTimer = undefined
            handle.reconnectAttempts = 0
          }, Math.max(ack.heartbeatTimeoutMs, 1000))
          handle.stableTimer.unref?.()
          transport.onClose(() => {
            ready = false
            bridges.delete(bridge!)
            if (bridgesByEndpoint.get(currentEndpoint.url) === bridge) bridgesByEndpoint.delete(currentEndpoint.url)
            if (handle.bridge === bridge) handle.bridge = undefined
            if (handle.transport === transport) handle.transport = undefined
            if (handle.stableTimer) {
              clearTimeout(handle.stableTimer)
              handle.stableTimer = undefined
            }
            if (!stopped && !handle.stopped) {
              setStatus({ state: 'reconnecting', error: '连接已断开，正在重连' })
              scheduleReconnect(Math.max(attempt, handle.reconnectAttempts) + 1)
            }
          })
          bridge.confirmBinding(ack.controlPlaneIncarnation, () => ready && !handle.stopped && bridgesByEndpoint.get(currentEndpoint.url) === bridge)
        } catch (error) {
          if (bridge) {
            bridges.delete(bridge)
            if (bridgesByEndpoint.get(currentEndpoint.url) === bridge) bridgesByEndpoint.delete(currentEndpoint.url)
            if (handle.bridge === bridge) handle.bridge = undefined
            bridge.close(1011, 'Connection setup failed')
          }
          handle.transport = undefined
          if (!stopped && !handle.stopped) {
            setStatus({
              state: 'reconnecting',
              error: sanitizeConnectionError(error, currentEndpoint.token) ?? '连接失败',
            })
            scheduleReconnect(Math.max(attempt, handle.reconnectAttempts) + 1)
          }
        }
      })()
    }

    connectLoop(0)
    return handle
  }

  const applyServers = (nextServers: readonly RemoteServerEndpoint[]) => {
    const desired = new Map<string, RemoteServerEndpoint>()
    const order: string[] = []
    for (const endpoint of nextServers) {
      const key = serverUrlKey(endpoint.url)
      desired.set(key, endpoint)
      order.push(key)
    }
    for (const [key, handle] of serverHandles) {
      const next = desired.get(key)
      if (!next) {
        handle.stop('Connection disabled')
        serverHandles.delete(key)
        continue
      }
      if (handle.endpoint.url !== next.url || (handle.endpoint.token ?? '') !== (next.token ?? '')
        || (handle.endpoint.managementAccess ?? 'read') !== (next.managementAccess ?? 'read')) {
        handle.stop('Connection updated')
        serverHandles.delete(key)
      } else {
        handle.endpoint = next
        handle.status = {
          ...(next.name ? { name: next.name } : {}),
          url: handle.status.url,
          state: handle.status.state,
          ...(handle.status.connectedAt ? { connectedAt: handle.status.connectedAt } : {}),
          ...(handle.status.error ? { error: handle.status.error } : {}),
        }
      }
    }
    for (const [key, endpoint] of desired) {
      if (!serverHandles.has(key)) {
        serverHandles.set(key, createServerHandle(endpoint))
      }
    }
    activeServerOrder = order
  }

  let listener: RemoteWsServer | undefined
  let listening: { host: string; port: number } | undefined
  let activeListenConfig: NonNullable<RemoteAgentHostConfig['listen']> | undefined
  let listenConnectedAt: string | undefined
  let listenGen = 0
  const listenBridges = new Set<RemoteHostBridge>()

  const stopListen = async () => {
    listenGen += 1
    const endpoint = activeListenConfig ? `direct://${activeListenConfig.host}:${activeListenConfig.port}` : undefined
    activeListenConfig = undefined
    listening = undefined
    listenConnectedAt = undefined
    for (const bridge of listenBridges) {
      bridges.delete(bridge)
      if (endpoint && bridgesByEndpoint.get(endpoint) === bridge) bridgesByEndpoint.delete(endpoint)
      bridge.close(1000, 'Listener stopped')
    }
    listenBridges.clear()
    const current = listener
    listener = undefined
    await current?.stop()
  }

  const startListen = async (listenCfg: NonNullable<RemoteAgentHostConfig['listen']>) => {
    const gen = ++listenGen
    const endpoint = `direct://${listenCfg.host}:${listenCfg.port}`
    const nextListener = new RemoteWsServer({
      host: listenCfg.host,
      port: listenCfg.port,
      authTokens: [listenCfg.token],
      onTransport: (transport, authorizedNodeId) => {
        if (stopped || listenGen !== gen) return transport.close(1001, 'AgentHost listener stopped')
        if (authorizedNodeId && authorizedNodeId !== config.nodeId) return transport.close(4003, 'Node credential mismatch')
        let bridge: RemoteHostBridge | undefined
        const remoteGateway = createEndpointGateway({
          endpoint, nodeId: config.nodeId, ownership, ledger, local: localGateway,
          ready: () => !!bridge && listenGen === gen && bridgesByEndpoint.get(endpoint) === bridge,
          accept: command => agentHost.accept(command),
        })
        bridge = new RemoteHostBridge(transport, {
          nodeId: config.nodeId,
          nodeIncarnation,
          directBindingVersion: 1,
          nodeOptionOverridesVersion: 1,
          ...(gitCredentialBrokerVersion ? { gitCredentialBrokerVersion } : {}),
          hostname: hostname(),
          ...(nodeIp ? { ip: nodeIp } : {}),
          platform: platform(),
          arch: arch(),
          agentHostVersion,
          stateDir: resolvedStateDir,
          gateway: remoteGateway,
          artifactInbox,
          runningCount,
          maxConcurrentAttempts,
          probeRuntime,
          probeGit,
          removeWorkspace: createEndpointWorkspaceRemover({
            endpoint,
            ownership,
            ready: () => !!bridge && listenGen === gen && bridgesByEndpoint.get(endpoint) === bridge,
            stateDir: resolvedStateDir,
          }),
          lifecycle: action => lifecycleHandler?.(action) ?? Promise.resolve({
            accepted: false, action, state: 'unavailable', message: 'No local process supervisor is configured',
          }),
          preview: withManagementAccess(preview, {
            access: listenCfg.managementAccess, secure: isLoopbackUiHost(listenCfg.host),
            actor: managementActor(endpoint, listenCfg.token),
          }),
        })
        bridges.add(bridge)
        listenBridges.add(bridge)
        void bridge.connectHandshake().then(ack => {
          if (stopped || listenGen !== gen) {
            bridges.delete(bridge!)
            listenBridges.delete(bridge!)
            bridge!.close(1001, 'AgentHost listener stopped')
            return
          }
          if (!ack.accepted) {
            bridges.delete(bridge!)
            listenBridges.delete(bridge!)
            bridge!.close(4002, ack.error.message)
            return
          }
          if (!ack.owner || !ownership.pin(endpoint, ack.owner)) {
            bridges.delete(bridge!)
            listenBridges.delete(bridge!)
            bridge!.close(4003, 'Control-plane owner mismatch')
            return
          }
          const superseded = bridgesByEndpoint.get(endpoint)
          if (superseded && superseded !== bridge) {
            bridges.delete(superseded)
            listenBridges.delete(superseded)
            superseded.close(4008, 'Replaced by a newer authenticated connection')
          }
          bridgesByEndpoint.set(endpoint, bridge!)
          listenConnectedAt = new Date().toISOString()
          transport.onClose(() => {
            bridges.delete(bridge!)
            listenBridges.delete(bridge!)
            if (bridgesByEndpoint.get(endpoint) === bridge) {
              bridgesByEndpoint.delete(endpoint)
              listenConnectedAt = undefined
            }
          })
          bridge!.confirmBinding(ack.controlPlaneIncarnation, () => bridgesByEndpoint.get(endpoint) === bridge)
        }).catch(() => {
          bridges.delete(bridge!)
          listenBridges.delete(bridge!)
          bridge!.close(1011, 'Handshake failed')
        })
      },
    })
    listening = await nextListener.start()
    listener = nextListener
    activeListenConfig = { ...listenCfg }
  }

  const applyListen = async (nextListen: RemoteAgentHostConfig['listen']) => {
    const same = !!activeListenConfig && !!nextListen
      && activeListenConfig.host === nextListen.host
      && activeListenConfig.port === nextListen.port
      && activeListenConfig.token === nextListen.token
      && (activeListenConfig.managementAccess ?? 'read') === (nextListen.managementAccess ?? 'read')
    if (same) return
    await stopListen()
    if (nextListen) await startListen(nextListen)
  }

  type NormalizedHubConfig = NonNullable<RemoteAgentHostConfig['hub']>
  let activeHubConfig: NormalizedHubConfig | undefined
  let stopHubFn: (() => Promise<void>) | undefined
  let hubStatus: HubLinkStatus | undefined
  let hubGen = 0

  const normalizeHubConfig = (hubCfg: RemoteAgentHostConfig['hub']): NormalizedHubConfig | undefined =>
    hubCfg ? { ...hubCfg, endpointUrl: new URL('/ws/execution-hub/node', hubCfg.endpointUrl).toString() } : undefined

  const stopHub = async () => {
    hubGen += 1
    activeHubConfig = undefined
    hubStatus = undefined
    const current = stopHubFn
    stopHubFn = undefined
    await current?.()
  }

  const startHub = (hubCfg: NormalizedHubConfig) => {
    const gen = ++hubGen
    activeHubConfig = hubCfg
    hubStatus = { state: 'connecting' }
    stopHubFn = registerHubHost({
      hub: hubCfg, delays, bridges: bridgesByEndpoint, ledger, ownership, local: localGateway,
      accept: command => agentHost.accept(command),
      nodeAgentConfig,
      onStatus: status => { if (hubGen === gen) hubStatus = status },
      host: { nodeId: config.nodeId, nodeIncarnation, hostname: hostname(), ...(nodeIp ? { ip: nodeIp } : {}), platform: platform(), arch: arch(), nodeOptionOverridesVersion: 1,
        ...(gitCredentialBrokerVersion ? { gitCredentialBrokerVersion } : {}),
        agentHostVersion, stateDir: resolvedStateDir, artifactInbox, probeRuntime, probeGit, runningCount, maxConcurrentAttempts, preview },
      lifecycle: action => lifecycleHandler?.(action) ?? Promise.resolve({
        accepted: false, action, state: 'unavailable', message: 'No local process supervisor is configured',
      }),
      ...(selfUpdateHandler ? { selfUpdate: input => selfUpdateHandler!(input) } : {}),
    })
  }

  const applyHub = async (nextHubRaw: RemoteAgentHostConfig['hub']) => {
    const nextHub = normalizeHubConfig(nextHubRaw)
    const same = !!activeHubConfig && !!nextHub
      && activeHubConfig.endpointUrl === nextHub.endpointUrl
      && activeHubConfig.token === nextHub.token
      && (activeHubConfig.managementAccess ?? 'read') === (nextHub.managementAccess ?? 'read')
      && (activeHubConfig.projectManagementAccess ?? 'read') === (nextHub.projectManagementAccess ?? 'read')
      && (activeHubConfig.agentConfigAccess ?? undefined) === (nextHub.agentConfigAccess ?? undefined)
      && (activeHubConfig.agentModelTestEnabled !== false) === (nextHub.agentModelTestEnabled !== false)
    if (same) return
    await stopHub()
    if (nextHub) startHub(nextHub)
  }

  try {
    if (config.listen) await startListen(config.listen)
    if (config.hub) startHub(normalizeHubConfig(config.hub)!)
    applyServers(config.servers)
  } catch (error) {
    await gitBroker?.close()
    throw error
  }

  let reconfiguring = Promise.resolve()
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const task = reconfiguring.then(fn, fn)
    reconfiguring = task.then(() => undefined, () => undefined)
    return task
  }

  const connectionsStatus = (): AgentHostConnectionsStatus => {
    const listenEndpoint = activeListenConfig ? `direct://${activeListenConfig.host}:${activeListenConfig.port}` : undefined
    const listenConnected = !!listenEndpoint && bridgesByEndpoint.has(listenEndpoint)
    return {
      ...(listening ? {
        listen: {
          state: listenConnected ? 'connected' : 'listening',
          host: listening.host,
          port: listening.port,
          ...(listenConnected && listenConnectedAt ? { connectedAt: listenConnectedAt } : {}),
        },
      } : {}),
      servers: activeServerOrder
        .map(key => serverHandles.get(key)?.status)
        .filter((item): item is AgentHostServerStatus => !!item),
      ...(activeHubConfig && hubStatus ? {
        hub: {
          url: activeHubConfig.endpointUrl,
          state: hubStatus.state,
          ...(hubStatus.connectedAt ? { connectedAt: hubStatus.connectedAt } : {}),
          ...(hubStatus.error ? { error: hubStatus.error } : {}),
        },
      } : {}),
    }
  }

  return {
    nodeId: config.nodeId,
    nodeIncarnation,
    get listening() { return listening },
    connectionsStatus,
    reconfigureConnections(next) {
      return runSerialized(async () => {
        if (stopped) throw new Error('AgentHost 已停止')
        const resolved = activeAgentHostConfig({
          ...config,
          listen: next.listen,
          servers: next.servers,
          serversEnabled: next.serversEnabled,
          hub: next.hub,
        }, { allowDynamicPort: true })
        await applyListen(resolved.listen)
        applyServers(resolved.servers)
        await applyHub(resolved.hub)
      })
    },
    reconnectServer(url) {
      return runSerialized(async () => {
        if (stopped) return false
        const key = serverUrlKey(url)
        const existing = serverHandles.get(key)
        if (!existing) return false
        const endpoint = existing.endpoint
        existing.stop('Manual reconnect')
        serverHandles.set(key, createServerHandle(endpoint))
        return true
      })
    },
    refreshProviders() {
      return runSerialized(async () => {
        if (stopped) return
        await probeRuntime({ refresh: true })
        if (activeHubConfig && runningCount() === 0) {
          const hubCfg = activeHubConfig
          await stopHub()
          if (!stopped) startHub(hubCfg)
        }
      })
    },
    async stop() {
      stopped = true
      await reconfiguring.catch(() => {})
      await stopHub()
      for (const handle of serverHandles.values()) handle.stop('Daemon shutdown')
      serverHandles.clear()
      activeServerOrder = []
      await stopListen()
      for (const bridge of bridges) bridge.close(1000, 'Daemon shutdown')
      bridges.clear()
      bridgesByEndpoint.clear()
      await agentHost.shutdown()
      await gitBroker?.close()
      db.close()
      release()
    },
    runningCount,
    setLifecycleHandler(handler) {
      lifecycleHandler = handler
    },
    setSelfUpdateHandler(handler) {
      selfUpdateHandler = handler
    },
  }
}

async function main(argv: string[]): Promise<void> {
  if (process.platform !== 'win32' && !process.env.HOME?.trim()) {
    const resolved = homedir()
    if (resolved) process.env.HOME = resolved
  }
  const entry = process.argv[1]!
  await runAgentHostCommand(argv, entry,
    (configPath, daemon, ui) => runManagedAgentHost(configPath, daemon, ui, entry, startRemoteAgentHost), parseLegacyAgentHostArgs)
}

// Package managers may launch this file through a symlink; ESM resolves its real path.
if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error(`[agent-host] ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1 })
}
