/**
 * Control-plane registry and service discovery for connected remote execution nodes
 * over JSON-RPC 2.0 WebSocket/loopback transports.
 */
import { randomUUID } from 'node:crypto'
import type { ControlRequest, ControlResponse } from '@superagent-studio/contracts/hosted'
import {
  REMOTE_ERROR_CODES,
  REMOTE_PROTOCOL_VERSION,
  type ArtifactFetchParams,
  type ArtifactFetchResult,
  type EventsBatchNotification,
  type GitCredentialRequestParams,
  type GitCredentialResult,
  type HeartbeatNotification,
  type NodeBoundNotification,
  type NodeHelloParams,
  type NodeHelloResult,
  type NodeGitStatus,
  type RemoteNodeRecord,
  type RemoteTransport,
  type WorkspaceRemoveParams,
  type WorkspaceRemoveResult,
} from '@superagent-studio/contracts/remote-protocol'
import { JsonRpcPeer, JsonRpcRemoteError } from './json-rpc-peer.ts'
import { collectManagementPreview, MANAGEMENT_PREVIEW_VERSION, requestManagementAction, type ManagementActionQuery, type ManagementPreviewQuery, type ManagementReply } from '@superagent-studio/contracts/management-preview'
import { validNodeIp } from './network-address.ts'
import { bindArtifactReceiver } from './artifacts/receiver.ts'
import { ARTIFACT_UPLOAD_VERSION, artifactError, type ArtifactDownloadRequest } from './artifacts/protocol.ts'
import { ArtifactSender, prepareArtifactFile } from './artifacts/sender.ts'
import type { ArtifactStore } from './artifacts/store.ts'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'

export interface RemoteNodeRegistryConfig {
  readonly controlPlaneIncarnation?: string
  /** Confirmed node IDs stay on their configured address across transport and Profile restarts. */
  readonly directBindings?: { initial: [string, string][]; save(entries: [string, string][]): void }
  readonly owner?: { controllerId: string; profileId: string }
  readonly heartbeatIntervalMs?: number
  readonly heartbeatTimeoutMs?: number
  /** Maximum decoded bytes returned by inline Base64 artifact.fetch. Must stay within the 4 MiB WebSocket frame budget. Defaults to 2 MiB. */
  readonly maxArtifactBytes?: number
  readonly authorizeNode?: (params: NodeHelloParams) => boolean
  readonly onControlCall?: (nodeId: string, request: ControlRequest, signal: AbortSignal) => Promise<ControlResponse>
  readonly onGitCredential?: (nodeId: string, params: GitCredentialRequestParams, signal: AbortSignal) => Promise<GitCredentialResult>
  readonly artifactUploads?: { store: ArtifactStore; authorize: (nodeId: string, ref: AttemptRef) => void }
  readonly resolveArtifactDownload?: (nodeId: string, params: ArtifactDownloadRequest) => string
  readonly onArtifactFetch?: (nodeId: string, params: ArtifactFetchParams, signal: AbortSignal) => Promise<ArtifactFetchResult>
  readonly onEventsBatch?: (nodeId: string, batch: EventsBatchNotification) => void
  readonly onNodeIncarnationChanged?: (nodeId: string, previousIncarnation: string, nextIncarnation: string) => void
}

export interface BindTransportOptions {
  /** Fingerprint of a configured outbound URL. Tokens are independent of the address identity. */
  readonly directClientId?: string
  readonly onStatus?: (state: 'handshaking' | 'online' | 'conflict', nodeId?: string) => void
}

const nowIso = (): string => new Date().toISOString()
const MAX_INLINE_ARTIFACT_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_ARTIFACT_BYTES = MAX_INLINE_ARTIFACT_BYTES

function runningCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function decodedBase64Bytes(value: string): number | undefined {
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return undefined
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return value.length / 4 * 3 - padding
}

/**
 * Control-plane service discovery registry tracking online/offline remote nodes,
 * validating `node.hello` handshakes, and multiplexing `control.call` / `events.batch`.
 */
export class RemoteNodeRegistry {
  private readonly nodes = new Map<string, RemoteNodeRecord>()
  private readonly peers = new Map<string, JsonRpcPeer>()
  private readonly pendingPeers = new Set<JsonRpcPeer>()
  /** Reserve every pending handshake. Active outbound sockets retain exclusive ownership. */
  private readonly claims = new Map<string, JsonRpcPeer>()
  private directBindings: Map<string, string>
  private readonly incarnation: string
  private readonly heartbeatSweep: ReturnType<typeof setInterval>

  constructor(private readonly config: RemoteNodeRegistryConfig = {}) {
    this.directBindings = new Map(config.directBindings?.initial)
    const artifactLimit = config.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES
    if (!Number.isSafeInteger(artifactLimit) || artifactLimit < 0 || artifactLimit > MAX_INLINE_ARTIFACT_BYTES) {
      throw new RangeError(`maxArtifactBytes must be a non-negative safe integer no greater than ${MAX_INLINE_ARTIFACT_BYTES}`)
    }
    this.incarnation = config.controlPlaneIncarnation ?? `cp-${randomUUID().slice(0, 8)}`
    const timeoutMs = config.heartbeatTimeoutMs ?? 45_000
    this.heartbeatSweep = setInterval(() => {
      const cutoff = Date.now() - timeoutMs
      for (const [nodeId, node] of this.nodes) {
        if (node.status === 'online' && Date.parse(node.lastSeenAt) <= cutoff) {
          this.peers.get(nodeId)?.close(4008, 'Heartbeat timeout')
        }
      }
    }, Math.max(1000, Math.min(timeoutMs / 3, 15_000)))
    this.heartbeatSweep.unref?.()
  }

  /** Removing or disabling a row releases its identity. Dropping a socket does not. */
  retainDirectClients(enabled: ReadonlySet<string>): void {
    const kept = [...this.directBindings].filter(([, clientId]) => enabled.has(clientId))
    if (kept.length === this.directBindings.size) return
    this.config.directBindings?.save(kept)
    this.directBindings = new Map(kept)
  }

  /** Hub discovery can skip an address-bound node before contacting the relay, even while offline. */
  hasDirectBinding(nodeId: string): boolean {
    return this.directBindings.has(nodeId)
  }

  /** Binds an authenticated transport to the registry and awaits its `node.hello` handshake. */
  bindTransport(transport: RemoteTransport, authorizedNodeId?: string, onHubReady?: () => void, options: BindTransportOptions = {}): JsonRpcPeer {
    const peer = new JsonRpcPeer(transport)
    // Heartbeats cover registered nodes only. Hub connections have their own deadline through hub.bound.
    const helloDeadline = onHubReady ? undefined : setTimeout(() => peer.close(4008, 'Node handshake timeout'), 25_000)
    helloDeadline?.unref?.()
    this.pendingPeers.add(peer)
    const finishHandshake = () => {
      clearTimeout(helloDeadline)
      this.pendingPeers.delete(peer)
    }
    let pending: RemoteNodeRecord | undefined
    let boundNodeId: string | undefined
    let boundNodeIncarnation: string | undefined
    const { directClientId } = options
    const outbound = !!directClientId || !!onHubReady
    const conflicts = (nodeId: string) => {
      const pinned = this.directBindings.get(nodeId)
      if (pinned && pinned !== directClientId) return true
      if (directClientId && !pinned && [...this.directBindings.values()].includes(directClientId)) return true
      const claim = this.claims.get(nodeId)
      const active = this.peers.get(nodeId)
      return (claim && claim !== peer) || (outbound && active && active !== peer)
    }
    let artifactNegotiated = false
    let downloadNegotiated = false
    let gitCredentialNegotiated = false
    const sender = this.config.resolveArtifactDownload && transport.binary ? new ArtifactSender(peer, transport.binary) : undefined
    let connected = true
    const uploads = this.config.artifactUploads
    if (uploads && transport.binary) {
      bindArtifactReceiver(peer, transport.binary, uploads.store, (ref, requestKey) => {
        if (requestKey !== undefined) throw artifactError('ARTIFACT_INVALID', 'Unexpected download request key on upload')
        if (!connected || !boundNodeId || !artifactNegotiated || this.peers.get(boundNodeId) !== peer) {
          throw artifactError('ARTIFACT_CONNECTION_REQUIRED', 'Upload requires the current negotiated connection', true)
        }
        uploads.authorize(boundNodeId, ref)
      })
    }

    const register = (record: RemoteNodeRecord) => {
      if (directClientId && !this.directBindings.has(record.nodeId)) {
        const entry: [string, string] = [record.nodeId, directClientId]
        try { this.config.directBindings?.save([...this.directBindings, entry]) }
        catch {
          peer.close(4011, 'Cannot save direct connection identity')
          return
        }
        this.directBindings.set(...entry)
      }
      finishHandshake()
      const previous = this.nodes.get(record.nodeId)
      const prevPeer = this.peers.get(record.nodeId)
      if (prevPeer && prevPeer !== peer) prevPeer.close(4001, 'Superseded by new connection')
      this.nodes.set(record.nodeId, record)
      this.peers.set(record.nodeId, peer)
      // A replacement incoming socket may now prove ownership before superseding this one.
      if (!outbound && this.claims.get(record.nodeId) === peer) this.claims.delete(record.nodeId)
      options.onStatus?.('online', record.nodeId)
      if (previous && previous.nodeIncarnation !== record.nodeIncarnation) {
        this.config.onNodeIncarnationChanged?.(record.nodeId, previous.nodeIncarnation, record.nodeIncarnation)
      }
    }
    peer.onNotification<NodeBoundNotification>(onHubReady ? 'hub.bound' : 'node.bound', proof => {
      if (!connected || !pending || proof?.nodeId !== pending.nodeId || proof.nodeIncarnation !== pending.nodeIncarnation
        || proof.controlPlaneIncarnation !== this.incarnation || conflicts(pending.nodeId)) {
        peer.close(4003, 'Invalid channel confirmation')
        return
      }
      register({ ...pending, lastSeenAt: nowIso() })
      pending = undefined
      onHubReady?.()
    })
    peer.onRequest<NodeHelloParams, NodeHelloResult>('node.hello', params => {
      const needsBinding = !!onHubReady || params.directBindingVersion === 1
      if (needsBinding && (!this.config.owner?.profileId.trim() || !this.config.owner.controllerId.trim())) {
        return { accepted: false, error: { code: 'REMOTE_PROFILE_ID_REQUIRED', phase: 'configuration',
          message: 'Binding requires a stable controller and Profile identity', retryable: false } }
      }
      if (!params.nodeId?.trim() || params.nodeId !== params.nodeId.trim() || params.nodeId === 'self' || !params.nodeIncarnation?.trim()) {
        return {
          accepted: false,
          error: { code: 'INVALID_NODE_IDENTITY', message: 'A remote node needs a nonempty identity and incarnation. self is reserved.', phase: 'configuration', retryable: false },
        }
      }
      if (boundNodeId && (pending || needsBinding || params.nodeId !== boundNodeId || params.nodeIncarnation !== boundNodeIncarnation)) {
        const result: NodeHelloResult = {
          accepted: false,
          error: {
            code: 'CONNECTION_IDENTITY_CHANGED',
            message: 'A transport connection cannot change its nodeId or nodeIncarnation after handshake',
            phase: 'configuration',
            retryable: false,
          },
        }
        setTimeout(() => peer.close(4003, 'Connection identity changed'), 20)
        return result
      }
      if (params.minSupportedVersion > REMOTE_PROTOCOL_VERSION || params.protocolVersion < REMOTE_PROTOCOL_VERSION) {
        const result: NodeHelloResult = {
          accepted: false,
          error: {
            code: 'PROTOCOL_INCOMPATIBLE',
            message: `Unsupported protocol version ${params.protocolVersion} (expected ${REMOTE_PROTOCOL_VERSION})`,
            phase: 'configuration',
            retryable: false,
          },
        }
        setTimeout(() => peer.close(4002, 'Protocol incompatible'), 20)
        return result
      }
      if ((authorizedNodeId !== undefined && params.nodeId !== authorizedNodeId)
        || (this.config.authorizeNode && !this.config.authorizeNode(params))) {
        const result: NodeHelloResult = {
          accepted: false,
          error: {
            code: 'UNAUTHORIZED',
            message: `Node ${params.nodeId} is not authorized`,
            phase: 'configuration',
            retryable: false,
          },
        }
        setTimeout(() => peer.close(4003, 'Unauthorized node'), 20)
        return result
      }

      if (conflicts(params.nodeId)) {
        const result: NodeHelloResult = {
          accepted: false,
          error: {
            code: 'NODE_IDENTITY_CONFLICT',
            message: `Node ${params.nodeId} conflicts with another configured or active connection`,
            phase: 'configuration',
            retryable: true,
          },
        }
        options.onStatus?.('conflict', params.nodeId)
        setTimeout(() => peer.close(4003, 'Node identity already connected'), 20)
        return result
      }

      artifactNegotiated = !!(uploads && transport.binary && this.config.owner && params.artifactUploadVersion === ARTIFACT_UPLOAD_VERSION)
      downloadNegotiated = !!(sender && this.config.owner && params.artifactDownloadVersion === ARTIFACT_UPLOAD_VERSION)
      gitCredentialNegotiated = !!(this.config.onGitCredential && this.config.owner && params.gitCredentialBrokerVersion === 1)
      boundNodeId = params.nodeId
      boundNodeIncarnation = params.nodeIncarnation
      if (outbound || needsBinding) this.claims.set(params.nodeId, peer)
      const now = nowIso()
      const nodeIp = validNodeIp(params.ip)
      const record: RemoteNodeRecord = {
        nodeId: params.nodeId,
        nodeIncarnation: params.nodeIncarnation,
        hostname: params.hostname,
        ...(nodeIp ? { ip: nodeIp } : {}),
        platform: params.platform,
        arch: params.arch,
        agentHostVersion: params.agentHostVersion,
        ...(params.nodeOptionOverridesVersion === 1 ? { nodeOptionOverridesVersion: 1 } : {}),
        ...(params.gitCredentialBrokerVersion === 1 ? { gitCredentialBrokerVersion: 1 } : {}),
        ...(needsBinding && this.config.owner && params.managementPreviewVersion === MANAGEMENT_PREVIEW_VERSION
          ? { previewConnectionId: randomUUID() } : {}),
        ...(params.stateDir ? { stateDir: params.stateDir } : {}),
        ...(params.gitStatus ? { gitStatus: params.gitStatus } : {}),
        status: 'online',
        connectedAt: now,
        lastSeenAt: now,
        providers: params.providers,
        activeAttempts: params.activeAttempts,
        runningCount: runningCount(params.runningCount),
      }
      // Until the AgentHost confirms it has pinned this route, it must not receive any gateway calls.
      if (needsBinding) {
        pending = record
        options.onStatus?.('handshaking', record.nodeId)
      } else register(record)

      return {
        accepted: true,
        negotiatedVersion: REMOTE_PROTOCOL_VERSION,
        controlPlaneIncarnation: this.incarnation,
        serverTime: now,
        ...(artifactNegotiated ? { artifactUploadVersion: ARTIFACT_UPLOAD_VERSION } : {}),
        ...(downloadNegotiated ? { artifactDownloadVersion: ARTIFACT_UPLOAD_VERSION } : {}),
        ...(params.nodeOptionOverridesVersion === 1 ? { nodeOptionOverridesVersion: 1 } : {}),
        ...(gitCredentialNegotiated ? { gitCredentialBrokerVersion: 1 } : {}),
        ...(record.previewConnectionId ? { managementPreviewVersion: MANAGEMENT_PREVIEW_VERSION } : {}),
        heartbeatIntervalMs: this.config.heartbeatIntervalMs ?? 15_000,
        heartbeatTimeoutMs: this.config.heartbeatTimeoutMs ?? 45_000,
        ...(this.config.owner ? { owner: this.config.owner } : {}),
      }
    })

    peer.onRequest<ControlRequest, ControlResponse>('control.call', async (request, signal) => {
      if (!boundNodeId) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.HANDSHAKE_REQUIRED,
          message: 'Handshake (node.hello) required before control.call',
          data: {
            code: 'HANDSHAKE_REQUIRED',
            message: 'Handshake (node.hello) required before control.call',
            phase: 'tool',
            retryable: false,
          },
        })
      }
      if (!connected || this.peers.get(boundNodeId) !== peer) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.NODE_UNAVAILABLE,
          message: 'Remote transport is no longer the current connection',
          data: { code: 'NODE_UNAVAILABLE', message: 'Remote transport is no longer the current connection', phase: 'observe', retryable: true },
        })
      }
      this.touch(boundNodeId)
      if (!this.config.onControlCall) {
        return {
          callId: request.callId,
          state: 'error',
          error: { code: 'TOOL_SERVICE_UNAVAILABLE', message: 'No control tool handler registered', phase: 'tool', retryable: true },
        }
      }
      return this.config.onControlCall(boundNodeId, request, signal)
    })

    peer.onRequest<GitCredentialRequestParams, GitCredentialResult>('git.credential', async (params, signal) => {
      if (!boundNodeId) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.HANDSHAKE_REQUIRED,
          message: 'Handshake (node.hello) required before git.credential',
          data: { code: 'HANDSHAKE_REQUIRED', message: 'Handshake (node.hello) required before git.credential', phase: 'prepare', retryable: false },
        })
      }
      if (!connected || this.peers.get(boundNodeId) !== peer) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.NODE_UNAVAILABLE,
          message: 'Remote transport is no longer the current connection',
          data: { code: 'NODE_UNAVAILABLE', message: 'Remote transport is no longer the current connection', phase: 'observe', retryable: true },
        })
      }
      if (!gitCredentialNegotiated || !this.config.onGitCredential) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.UNSUPPORTED_CAPABILITY,
          message: 'Scoped Git credential broker is not enabled on this control plane',
          data: { code: 'UNSUPPORTED_CAPABILITY', message: 'Scoped Git credential broker is not enabled on this control plane', phase: 'prepare', retryable: false },
        })
      }
      if (!params?.ref?.scope || typeof params.protocol !== 'string' || typeof params.host !== 'string' || typeof params.path !== 'string') {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.UNAUTHORIZED,
          message: 'Invalid Git credential request',
          data: { code: 'GIT_CREDENTIAL_INVALID', message: 'Invalid Git credential request', phase: 'prepare', retryable: false },
        })
      }
      this.touch(boundNodeId)
      return this.config.onGitCredential(boundNodeId, params, signal)
    })

    peer.onRequest('artifact.fetchBinary', async (params: ArtifactDownloadRequest, signal) => {
      const node = boundNodeId
      const resolvePath = this.config.resolveArtifactDownload
      if (!connected || !node || this.peers.get(node) !== peer || !downloadNegotiated || !sender || !resolvePath) {
        throw artifactError('ARTIFACT_CONNECTION_REQUIRED', 'Download requires the current negotiated connection', true)
      }
      if (!params?.ref?.scope || typeof params.path !== 'string' || !/^[a-f0-9]{64}$/.test(params.transferKey)) {
        throw artifactError('ARTIFACT_INVALID', 'Invalid download request')
      }
      const path = resolvePath(node, params)
      const source = await prepareArtifactFile(params.ref, path, path, undefined, signal, params.transferKey)
      const authorize = () => {
        if (!connected || this.peers.get(node) !== peer) throw artifactError('NODE_UNAVAILABLE', 'Download disconnected', true)
        resolvePath(node, params)
      }
      return sender.upload(source, signal, authorize)
    })

    peer.onRequest<ArtifactFetchParams, ArtifactFetchResult>('artifact.fetch', async (params, signal) => {
      if (!boundNodeId) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.HANDSHAKE_REQUIRED,
          message: 'Handshake (node.hello) required before artifact.fetch',
          data: {
            code: 'HANDSHAKE_REQUIRED',
            message: 'Handshake (node.hello) required before artifact.fetch',
            phase: 'input',
            retryable: false,
          },
        })
      }
      if (!connected || this.peers.get(boundNodeId) !== peer) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.NODE_UNAVAILABLE,
          message: 'Remote transport is no longer the current connection',
          data: { code: 'NODE_UNAVAILABLE', message: 'Remote transport is no longer the current connection', phase: 'observe', retryable: true },
        })
      }
      this.touch(boundNodeId)
      if (!this.config.onArtifactFetch) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.INTERNAL_ERROR,
          message: 'No artifact.fetch handler registered',
          data: { code: 'ARTIFACT_UNAVAILABLE', message: 'No artifact.fetch handler registered', phase: 'input', retryable: false },
        })
      }
      const result = await this.config.onArtifactFetch(boundNodeId, params, signal)
      const byteLength = typeof result?.contentBase64 === 'string' ? decodedBase64Bytes(result.contentBase64) : undefined
      const maxBytes = this.config.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES
      if (!result || typeof result.fileName !== 'string' || !result.fileName || /[\\/\0]/.test(result.fileName) || result.fileName === '.' || result.fileName === '..' || byteLength === undefined) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.INTERNAL_ERROR,
          message: 'Artifact fetch handler returned an invalid inline artifact',
          data: { code: 'INVALID_ARTIFACT', message: 'Artifact fetch handler returned an invalid inline artifact', phase: 'input', retryable: false },
        })
      }
      if (byteLength > maxBytes) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.ARTIFACT_TOO_LARGE,
          message: `Artifact exceeds the inline transfer limit of ${maxBytes} bytes`,
          data: { code: 'ARTIFACT_TOO_LARGE', message: `Artifact exceeds the inline transfer limit of ${maxBytes} bytes`, phase: 'input', retryable: false },
        })
      }
      return result
    })

    peer.onNotification<EventsBatchNotification>('events.batch', batch => {
      if (!connected || !boundNodeId || this.peers.get(boundNodeId) !== peer) return
      this.touch(boundNodeId)
      this.config.onEventsBatch?.(boundNodeId, batch)
    })

    peer.onNotification<HeartbeatNotification>('heartbeat', heartbeat => {
      if (!connected || !boundNodeId || this.peers.get(boundNodeId) !== peer) return
      const existing = this.nodes.get(boundNodeId)
      if (existing) this.nodes.set(boundNodeId, { ...existing, lastSeenAt: nowIso(), runningCount: runningCount(heartbeat?.runningCount) })
    })

    transport.onClose(() => {
      finishHandshake()
      connected = false
      if (!boundNodeId) return
      if (this.peers.get(boundNodeId) === peer) {
        this.peers.delete(boundNodeId)
        const existing = this.nodes.get(boundNodeId)
        if (existing) {
          this.nodes.set(boundNodeId, {
            ...existing,
            status: 'offline',
            previewConnectionId: undefined,
            runningCount: undefined,
            disconnectedAt: nowIso(),
          })
        }
      }
      if (this.claims.get(boundNodeId) === peer) this.claims.delete(boundNodeId)
    })

    return peer
  }

  listNodes(): RemoteNodeRecord[] {
    return [...this.nodes.values()]
  }

  getNode(nodeId: string): RemoteNodeRecord | undefined {
    return this.nodes.get(nodeId)
  }

  liveNode(nodeId: string): RemoteNodeRecord | undefined {
    const node = this.nodes.get(nodeId)
    return node?.status === 'online' && this.peers.has(nodeId)
      && Date.parse(node.lastSeenAt) > Date.now() - (this.config.heartbeatTimeoutMs ?? 45_000) ? node : undefined
  }

  getPeer(nodeId: string): JsonRpcPeer | undefined {
    return this.peers.get(nodeId)
  }

  actOnManagement(query: ManagementActionQuery, signal: AbortSignal): Promise<ManagementReply> {
    const { nodeId, connection } = query
    const peer = this.peers.get(nodeId)
    return requestManagementAction(peer, query, signal,
      () => !!peer && this.peers.get(nodeId) === peer && this.liveNode(nodeId)?.previewConnectionId === connection,
      () => this.readManagementPreview({ nodeId, connection, resource: 'status' }, signal),
      (command, timeout) => peer!.request('node.management.act', command, timeout, signal))
  }

  readManagementPreview({ nodeId, connection, resource }: ManagementPreviewQuery, signal: AbortSignal) {
    const peer = this.peers.get(nodeId)
    return collectManagementPreview(resource, signal,
      () => !!peer && this.peers.get(nodeId) === peer && this.liveNode(nodeId)?.previewConnectionId === connection,
      (params, deadline) => peer!.request('node.management.read', params, 30_000, deadline))
  }

  async removeWorkspace(nodeId: string, params: WorkspaceRemoveParams, timeoutMs = 30_000): Promise<WorkspaceRemoveResult> {
    const peer = this.peers.get(nodeId)
    if (!peer) {
      return { removed: false, directory: params.directory, reason: 'failed', message: `Remote node ${nodeId} is offline` }
    }
    return peer.request<WorkspaceRemoveParams, WorkspaceRemoveResult>('workspace.remove', params, timeoutMs)
  }

  /** Refreshes `providers` on an online node via `runtime.probe` RPC and updates the registry snapshot. */
  async refreshAllNodes(): Promise<RemoteNodeRecord[]> {
    const refreshes = [...this.peers.entries()].map(async ([nodeId, peer]) => {
      const previous = this.nodes.get(nodeId)
      try {
        const [providerResult, gitResult] = await Promise.allSettled([
          peer.request<{ refresh: boolean }, RemoteNodeRecord['providers']>('runtime.probe', { refresh: true }, 18_000),
          previous?.gitStatus
            ? peer.request<{ refresh: boolean }, NodeGitStatus | null>('node.gitStatus', { refresh: true }, 8000)
            : Promise.resolve(null),
        ])
        const existing = this.nodes.get(nodeId)
        if (existing && this.peers.get(nodeId) === peer
          && (providerResult.status === 'fulfilled' || (gitResult.status === 'fulfilled' && gitResult.value))) {
          this.nodes.set(nodeId, { ...existing,
            ...(providerResult.status === 'fulfilled' ? { providers: providerResult.value } : {}),
            ...(gitResult.status === 'fulfilled' && gitResult.value ? { gitStatus: gitResult.value } : {}),
            lastSeenAt: nowIso(),
          })
        }
      } catch {
        // Keep existing cached snapshot when probe fails or times out
      }
    })
    await Promise.allSettled(refreshes)
    return this.listNodes()
  }

  private touch(nodeId: string): void {
    const existing = this.nodes.get(nodeId)
    if (existing) {
      this.nodes.set(nodeId, { ...existing, lastSeenAt: nowIso() })
    }
  }

  closeAll(): void {
    clearInterval(this.heartbeatSweep)
    for (const peer of this.pendingPeers) peer.close(1000, 'Registry shutdown')
    this.pendingPeers.clear()
    for (const peer of this.peers.values()) peer.close(1000, 'Registry shutdown')
    this.peers.clear()
    this.claims.clear()
  }


  clear(): void {
    this.closeAll()
    this.nodes.clear()
  }
}
