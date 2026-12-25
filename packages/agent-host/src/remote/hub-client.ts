import { remoteNodeLoad, type RemoteNodeLoad, type RemoteNodeRecord } from '@superagent-studio/contracts/remote-protocol'
import type { RemoteNodeRegistry } from './node-registry.ts'
import { validNodeIp } from './network-address.ts'
import { connectWebSocketTransport } from './ws-transport.ts'

interface HubDiscoveryResponse {
  nodes?: Array<{
    nodeId?: string
    nodeConnected?: boolean
    relayVersion?: number
    controllerConnected?: boolean
    nodeSeenAt?: string | null
    createdAt?: string
    node?: RemoteNodeLoad & {
      nodeIncarnation?: string
      hostname?: string
      ip?: string
      platform?: string
      arch?: string
      agentHostVersion?: string
      stateDir?: string
      gitStatus?: RemoteNodeRecord['gitStatus']
      providers?: RemoteNodeRecord['providers']
      activeAttemptCount?: number
    } | null
  }>
}

export interface HubNodeInventoryItem {
  nodeId: string
  controllerConnected: boolean
  status: 'connected-here' | 'available' | 'connecting' | 'failed' | 'direct'
  error?: string
  node?: RemoteNodeRecord
}

interface HubClientOptions {
  readonly endpointUrl: string
  readonly token: string
  readonly registry: RemoteNodeRegistry
  readonly profileId?: string
  readonly pollIntervalMs?: number
  readonly handshakeTimeoutMs?: number
  readonly fetcher?: typeof fetch
  readonly connect?: typeof connectWebSocketTransport
}

/** Discovers online Hub nodes and binds one existing RemoteTransport to each node. */
export class HubDiscoveryClient {
  private readonly transports = new Map<string, Awaited<ReturnType<typeof connectWebSocketTransport>>>()
  private readonly connecting = new Set<string>()
  private readonly ready = new Set<string>()
  private readonly errors = new Map<string, string>()
  private discoveryError?: string
  private readonly retryAt = new Map<string, number>()
  private readonly retryCount = new Map<string, number>()
  private timer?: ReturnType<typeof setTimeout>
  private stopped = true
  private generation = 0
  private inventory: HubNodeInventoryItem[] = []

  listInventory(): HubNodeInventoryItem[] {
    if (this.discoveryError && !this.inventory.length) throw new Error(this.discoveryError)
    return this.inventory.map(item => {
      const nodeId = item.nodeId
      if (this.options.registry.hasDirectBinding(nodeId)) return { ...item, status: 'direct' }
      const error = this.errors.get(nodeId) ?? this.discoveryError
      const status = this.ready.has(nodeId) && this.options.registry.getPeer(nodeId) ? 'connected-here'
        : this.transports.has(nodeId) || this.connecting.has(nodeId) ? 'connecting' : error ? 'failed' : 'available'
      return { ...item, status, ...(error ? { error } : {}) }
    })
  }

  constructor(private readonly options: HubClientOptions) {}

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    void this.discover(++this.generation)
  }

  stop(): void {
    this.stopped = true
    this.generation++
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    for (const transport of this.transports.values()) transport.close(1000, 'Hub client stopped')
    this.transports.clear()
    this.connecting.clear()
    this.ready.clear()
    this.errors.clear()
    this.discoveryError = undefined
    this.retryAt.clear()
    this.retryCount.clear()
    this.inventory = []
  }

  private current(generation: number): boolean { return !this.stopped && generation === this.generation }

  private async discover(generation: number): Promise<void> {
    if (!this.current(generation)) return
    try {
      const hubUrl = new URL(this.options.endpointUrl)
      const apiUrl = new URL('/api/execution-hub/nodes', hubUrl)
      apiUrl.protocol = apiUrl.protocol === 'wss:' ? 'https:' : apiUrl.protocol === 'ws:' ? 'http:' : apiUrl.protocol
      const response = await (this.options.fetcher ?? fetch)(apiUrl, {
        headers: { authorization: `Bearer ${this.options.token}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!this.current(generation)) return
      if (!response.ok) {
        this.discoveryError = [401, 403].includes(response.status)
          ? `Hub 认证失败（HTTP ${response.status}），请检查 SuperAgent 客户端 Token。`
          : `Hub 发现失败（HTTP ${response.status}），请检查 Manager 地址。`
        return
      }
      const body = await response.json() as HubDiscoveryResponse
      if (!this.current(generation)) return
      if (!Array.isArray(body.nodes)) throw new Error('Invalid Hub inventory')
      this.discoveryError = undefined
      const hubNodes = body.nodes.filter((node): node is typeof node & { nodeId: string } => !!node.nodeId && node.nodeConnected !== false)
      this.inventory = hubNodes.map(node => {
        const snapshot = node.node
        const snapshotIp = validNodeIp(snapshot?.ip)
        const detail = snapshot && snapshot.nodeIncarnation && snapshot.hostname && snapshot.platform && snapshot.arch
          && snapshot.agentHostVersion && Array.isArray(snapshot.providers)
          ? {
              nodeId: node.nodeId,
              nodeIncarnation: snapshot.nodeIncarnation,
              hostname: snapshot.hostname,
              ...(snapshotIp ? { ip: snapshotIp } : {}),
              platform: snapshot.platform,
              arch: snapshot.arch,
              agentHostVersion: snapshot.agentHostVersion,
              ...(snapshot.stateDir ? { stateDir: snapshot.stateDir } : {}),
              ...(snapshot.gitStatus ? { gitStatus: snapshot.gitStatus } : {}),
              status: 'online' as const,
              connectedAt: node.createdAt ?? node.nodeSeenAt ?? new Date(0).toISOString(),
              lastSeenAt: node.nodeSeenAt ?? node.createdAt ?? new Date(0).toISOString(),
              providers: snapshot.providers,
              activeAttempts: [],
              ...remoteNodeLoad(snapshot),
            }
          : undefined
        return { nodeId: node.nodeId, controllerConnected: !!node.controllerConnected, status: 'available', ...(detail ? { node: detail } : {}) }
      })
      const available = new Set(hubNodes.filter(node => node.relayVersion === 2).map(node => node.nodeId))
      for (const node of hubNodes) {
        if (!available.has(node.nodeId)) this.errors.set(node.nodeId, 'Hub 协议版本不匹配，请同步更新 Manager 和 AgentHost。')
      }

      for (const [nodeId, transport] of this.transports) {
        if (!available.has(nodeId)) {
          this.transports.delete(nodeId)
          this.ready.delete(nodeId)
          transport.close(4004, 'Node is no longer available')
        }
      }
      await Promise.all([...available].map(nodeId => this.connectNode(nodeId, generation)))
    } catch {
      if (this.current(generation)) this.discoveryError = 'Hub 发现失败，请检查网络、Manager 地址和服务状态。'
    } finally {
      if (this.current(generation)) {
        this.timer = setTimeout(() => void this.discover(generation), this.options.pollIntervalMs ?? 5000)
        this.timer.unref?.()
      }
    }
  }

  private async connectNode(nodeId: string, generation: number): Promise<void> {
    // A pinned direct node keeps its route through outages and Profile restarts.
    if (this.options.registry.hasDirectBinding(nodeId) || this.options.registry.getNode(nodeId)?.status === 'online') return
    if (!this.current(generation) || this.transports.has(nodeId) || this.connecting.has(nodeId)
      || Date.now() < (this.retryAt.get(nodeId) ?? 0)) return
    this.connecting.add(nodeId)
    let transport: Awaited<ReturnType<typeof connectWebSocketTransport>> | undefined
    try {
      const endpoint = new URL('/ws/execution-hub/controller', this.options.endpointUrl)
      endpoint.searchParams.set('nodeId', nodeId)
      endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : endpoint.protocol === 'http:' ? 'ws:' : endpoint.protocol
      transport = await (this.options.connect ?? connectWebSocketTransport)(endpoint.toString(), this.options.token)
      if (!this.current(generation)) return transport.close(1000, 'Hub client stopped')
      // A direct route can complete its handshake while the Hub socket opens.
      if (this.options.registry.hasDirectBinding(nodeId) || this.options.registry.getNode(nodeId)?.status === 'online') {
        transport.close(1000, 'Node already connected directly')
        return
      }
      this.transports.set(nodeId, transport)
      const deadline = setTimeout(() => transport?.close(4008, 'Hub handshake timeout'), this.options.handshakeTimeoutMs ?? 25_000)
      deadline.unref?.()
      transport.onClose((code, reason) => {
        clearTimeout(deadline)
        if (!this.current(generation) || this.transports.get(nodeId) !== transport) return
        this.ready.delete(nodeId)
        this.transports.delete(nodeId)
        this.errors.set(nodeId, reason === 'Owner mismatch' || code === 4003 ? '执行归属不匹配，请检查 profileId 和客户端身份。'
          : code === 4008 ? 'Hub 握手超时，将自动重试。' : 'Hub 执行通道已断开，将自动重试。')
        this.deferRetry(nodeId)
      })
      this.options.registry.bindTransport(transport, nodeId, () => {
        if (!this.current(generation) || this.transports.get(nodeId) !== transport) return
        clearTimeout(deadline)
        this.ready.add(nodeId)
        this.errors.delete(nodeId)
        this.retryAt.delete(nodeId)
        this.retryCount.delete(nodeId)
      })
      const profileId = this.options.profileId?.trim()
      transport.send({ jsonrpc: '2.0', method: 'hub.ready', params: { nodeId, version: 2, ...(profileId ? { profileId } : {}) } })
    } catch {
      if (transport) {
        if (this.transports.get(nodeId) === transport) this.transports.delete(nodeId)
        transport.close(4002, 'Hub node binding failed')
      }
      if (this.current(generation)) {
        this.errors.set(nodeId, 'Hub 执行通道连接失败，请检查 WebSocket 服务。')
        this.deferRetry(nodeId)
      }
    } finally {
      if (this.current(generation)) this.connecting.delete(nodeId)
    }
  }

  private deferRetry(nodeId: string): void {
    const attempts = (this.retryCount.get(nodeId) ?? 0) + 1
    this.retryCount.set(nodeId, attempts)
    const delays = [1000, 2000, 5000, 10_000, 30_000]
    this.retryAt.set(nodeId, Date.now() + delays[Math.min(attempts - 1, delays.length - 1)]!)
  }
}
