import { key } from '@superagent-studio/contracts/ids'
import type { RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import { remoteClientEndpoints, remoteClientUrlKey, remoteConnectionFlags, type RemoteClientStatus, type RemoteConnectionConfig } from '@superagent-studio/contracts/connection-config'
import type { RemoteNodeRegistry } from '../node-registry.ts'
import { connectWebSocketTransport } from '../ws-transport.ts'

const RETRY_DELAYS = [1000, 2000, 5000, 10_000, 30_000]

/** A connection owns its socket and timers, including while its first handshake is pending. */
class DirectConnection {
  private state: RemoteClientStatus['state'] = 'connecting'
  private nodeId?: string
  private transport?: RemoteTransport
  private retryTimer?: ReturnType<typeof setTimeout>
  private stableTimer?: ReturnType<typeof setTimeout>
  private failures = 0
  private stopped = false

  constructor(private readonly registry: RemoteNodeRegistry, private readonly lifetime: AbortSignal,
    private readonly url: string, readonly token: string) {}

  status(index: number): RemoteClientStatus {
    return { index, state: this.state, ...(this.nodeId ? { nodeId: this.nodeId } : {}) }
  }

  async connect(): Promise<void> {
    if (this.stopped || this.lifetime.aborted) return
    this.state = 'connecting'
    this.nodeId = undefined
    let transport: RemoteTransport
    try {
      transport = await connectWebSocketTransport(this.url, this.token || undefined)
    } catch {
      this.retry()
      return
    }
    if (this.stopped || this.lifetime.aborted) return transport.close(1000, 'Stopping')
    this.transport = transport
    this.state = 'handshaking'
    transport.onClose(() => {
      if (this.transport !== transport) return
      this.transport = undefined
      clearTimeout(this.stableTimer)
      this.retry()
    })
    try {
      this.registry.bindTransport(transport, undefined, undefined, {
        directClientId: key(this.url),
        onStatus: (state, nodeId) => {
          if (this.stopped || this.transport !== transport) return
          this.state = state
          this.nodeId = nodeId
          if (state === 'online') {
            // A repeatedly flapping node must not reset backoff on every handshake.
            clearTimeout(this.stableTimer)
            this.stableTimer = setTimeout(() => { this.failures = 0 }, 45_000)
            this.stableTimer.unref?.()
          }
        },
      })
    } catch {
      transport.close(1011, 'Node binding failed')
    }
  }

  private retry(): void {
    if (this.stopped || this.lifetime.aborted) return
    if (this.state !== 'conflict') this.state = 'retrying'
    const delay = RETRY_DELAYS[Math.min(this.failures++, RETRY_DELAYS.length - 1)]!
    this.retryTimer = setTimeout(() => void this.connect(), delay)
    this.retryTimer.unref?.()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.retryTimer)
    clearTimeout(this.stableTimer)
    this.transport?.close(1000, 'Config changed')
  }
}

/** Reconcile by address, never by array position. A reordered list keeps all healthy peers. */
export class DirectClientPool {
  private readonly clients = new Map<string, DirectConnection>()

  constructor(private readonly registry: RemoteNodeRegistry, private readonly lifetime: AbortSignal) {}

  sync(config?: RemoteConnectionConfig): void {
    const desired = new Map<string, string>()
    if (remoteConnectionFlags(config).client && !this.lifetime.aborted) {
      for (const client of remoteClientEndpoints(config)) {
        const url = remoteClientUrlKey(client.url)
        if (url && client.enabled) desired.set(url, client.token)
      }
    }
    for (const [url, client] of this.clients) {
      if (desired.get(url) === client.token) continue
      this.clients.delete(url)
      client.stop()
    }
    this.registry.retainDirectClients(new Set([...desired.keys()].map(url => key(url))))
    for (const [url, token] of desired) {
      if (this.clients.has(url)) continue
      const client = new DirectConnection(this.registry, this.lifetime, url, token)
      this.clients.set(url, client)
      void client.connect()
    }
  }

  statuses(config?: RemoteConnectionConfig): RemoteClientStatus[] {
    if (!remoteConnectionFlags(config).client) return []
    return remoteClientEndpoints(config).flatMap((endpoint, index) => {
      const url = endpoint.enabled && remoteClientUrlKey(endpoint.url)
      const client = url ? this.clients.get(url) : undefined
      return client && client.token === endpoint.token ? [client.status(index)] : []
    })
  }

  stop(): void {
    for (const client of this.clients.values()) client.stop()
    this.clients.clear()
  }
}
