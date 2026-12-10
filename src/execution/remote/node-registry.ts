/**
 * Control-plane registry and service discovery for connected remote execution nodes
 * over JSON-RPC 2.0 WebSocket/loopback transports.
 */
import { randomUUID } from 'node:crypto'
import type { ControlRequest, ControlResponse } from '../contracts/hosted.ts'
import {
  REMOTE_ERROR_CODES,
  REMOTE_PROTOCOL_VERSION,
  type ArtifactFetchParams,
  type ArtifactFetchResult,
  type EventsBatchNotification,
  type NodeHelloParams,
  type NodeHelloResult,
  type RemoteNodeRecord,
  type RemoteTransport,
} from '../contracts/remote-protocol.ts'
import { JsonRpcPeer, JsonRpcRemoteError } from './json-rpc-peer.ts'

export interface RemoteNodeRegistryConfig {
  readonly controlPlaneIncarnation?: string
  readonly heartbeatIntervalMs?: number
  readonly heartbeatTimeoutMs?: number
  readonly authorizeNode?: (params: NodeHelloParams) => boolean
  readonly onControlCall?: (nodeId: string, request: ControlRequest) => Promise<ControlResponse>
  readonly onArtifactFetch?: (nodeId: string, params: ArtifactFetchParams) => Promise<ArtifactFetchResult>
  readonly onEventsBatch?: (nodeId: string, batch: EventsBatchNotification) => void
  readonly onNodeIncarnationChanged?: (nodeId: string, previousIncarnation: string, nextIncarnation: string) => void
}

const nowIso = (): string => new Date().toISOString()

/**
 * Control-plane service discovery registry tracking online/offline remote nodes,
 * validating `node.hello` handshakes, and multiplexing `control.call` / `events.batch`.
 */
export class RemoteNodeRegistry {
  private readonly nodes = new Map<string, RemoteNodeRecord>()
  private readonly peers = new Map<string, JsonRpcPeer>()
  private readonly incarnation: string

  constructor(private readonly config: RemoteNodeRegistryConfig = {}) {
    this.incarnation = config.controlPlaneIncarnation ?? `cp-${randomUUID().slice(0, 8)}`
  }

  /** Binds an authenticated transport to the registry and awaits its `node.hello` handshake. */
  bindTransport(transport: RemoteTransport): JsonRpcPeer {
    const peer = new JsonRpcPeer(transport)
    let boundNodeId: string | undefined

    peer.onRequest<NodeHelloParams, NodeHelloResult>('node.hello', params => {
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
      if (this.config.authorizeNode && !this.config.authorizeNode(params)) {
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

      const previous = this.nodes.get(params.nodeId)
      const prevPeer = this.peers.get(params.nodeId)
      if (prevPeer && prevPeer !== peer) prevPeer.close(4001, 'Superseded by new connection')

      boundNodeId = params.nodeId
      const now = nowIso()
      const record: RemoteNodeRecord = {
        nodeId: params.nodeId,
        nodeIncarnation: params.nodeIncarnation,
        hostname: params.hostname,
        platform: params.platform,
        arch: params.arch,
        agentHostVersion: params.agentHostVersion,
        ...(params.stateDir ? { stateDir: params.stateDir } : {}),
        status: 'online',
        connectedAt: now,
        lastSeenAt: now,
        providers: params.providers,
        activeAttempts: params.activeAttempts,
      }
      this.nodes.set(params.nodeId, record)
      this.peers.set(params.nodeId, peer)

      if (previous && previous.nodeIncarnation !== params.nodeIncarnation) {
        this.config.onNodeIncarnationChanged?.(params.nodeId, previous.nodeIncarnation, params.nodeIncarnation)
      }

      return {
        accepted: true,
        negotiatedVersion: REMOTE_PROTOCOL_VERSION,
        controlPlaneIncarnation: this.incarnation,
        serverTime: now,
        heartbeatIntervalMs: this.config.heartbeatIntervalMs ?? 15_000,
        heartbeatTimeoutMs: this.config.heartbeatTimeoutMs ?? 45_000,
      }
    })

    peer.onRequest<ControlRequest, ControlResponse>('control.call', async request => {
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
      this.touch(boundNodeId)
      if (!this.config.onControlCall) {
        return {
          callId: request.callId,
          state: 'error',
          error: { code: 'TOOL_SERVICE_UNAVAILABLE', message: 'No control tool handler registered', phase: 'tool', retryable: true },
        }
      }
      return this.config.onControlCall(boundNodeId, request)
    })

    peer.onRequest<ArtifactFetchParams, ArtifactFetchResult>('artifact.fetch', async params => {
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
      this.touch(boundNodeId)
      if (!this.config.onArtifactFetch) {
        throw new JsonRpcRemoteError({
          code: REMOTE_ERROR_CODES.INTERNAL_ERROR,
          message: 'No artifact.fetch handler registered',
          data: { code: 'ARTIFACT_UNAVAILABLE', message: 'No artifact.fetch handler registered', phase: 'input', retryable: false },
        })
      }
      return this.config.onArtifactFetch(boundNodeId, params)
    })

    peer.onNotification<EventsBatchNotification>('events.batch', batch => {
      if (!boundNodeId) return
      this.touch(boundNodeId)
      this.config.onEventsBatch?.(boundNodeId, batch)
    })

    peer.onNotification('heartbeat', () => {
      if (boundNodeId) this.touch(boundNodeId)
    })

    transport.onClose(() => {
      if (!boundNodeId) return
      if (this.peers.get(boundNodeId) === peer) {
        this.peers.delete(boundNodeId)
        const existing = this.nodes.get(boundNodeId)
        if (existing) {
          this.nodes.set(boundNodeId, {
            ...existing,
            status: 'offline',
            disconnectedAt: nowIso(),
          })
        }
      }
    })

    return peer
  }

  listNodes(): RemoteNodeRecord[] {
    return [...this.nodes.values()]
  }

  getNode(nodeId: string): RemoteNodeRecord | undefined {
    return this.nodes.get(nodeId)
  }

  getPeer(nodeId: string): JsonRpcPeer | undefined {
    return this.peers.get(nodeId)
  }

  /** Refreshes `providers` on an online node via `runtime.probe` RPC and updates the registry snapshot. */
  async refreshAllNodes(): Promise<RemoteNodeRecord[]> {
    const refreshes = [...this.peers.entries()].map(async ([nodeId, peer]) => {
      try {
        const providers = await peer.request<{ refresh: boolean }, RemoteNodeRecord['providers']>('runtime.probe', { refresh: true }, 10_000)
        const existing = this.nodes.get(nodeId)
        if (existing) {
          this.nodes.set(nodeId, { ...existing, providers, lastSeenAt: nowIso() })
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
    for (const peer of this.peers.values()) peer.close(1000, 'Registry shutdown')
    this.peers.clear()
  }

  clear(): void {
    this.closeAll()
    this.nodes.clear()
  }
}
