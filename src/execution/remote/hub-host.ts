import type { ExecutionLedgerStore } from '../application/ledger.ts'
import type { ExecutionCommand, ExecutionGateway } from '../contracts/hosted.ts'
import type { NodeLifecycleResult, RemoteTransport } from '../contracts/remote-protocol.ts'
import { createEndpointGateway, type EndpointOwnership } from './endpoint-ownership.ts'
import { RemoteHostBridge, type RemoteHostBridgeConfig } from './host-bridge.ts'
import { JsonRpcPeer } from './json-rpc-peer.ts'
import { connectWebSocketTransport } from './ws-transport.ts'

interface RegistrationOptions {
  hub: { endpointUrl: string; token: string }
  host: Omit<RemoteHostBridgeConfig, 'gateway' | 'lifecycle'>
  lifecycle: (action: 'start' | 'restart' | 'stop') => Promise<NodeLifecycleResult>
  bridges: Map<string, RemoteHostBridge>
  ownership: EndpointOwnership
  ledger: ExecutionLedgerStore
  local: ExecutionGateway
  accept: (command: ExecutionCommand) => Awaited<ReturnType<ExecutionGateway['dispatch']>>
  delays: readonly number[]
}

interface Attachment { channelId: string; clientId: string }

export function registerHubHost(options: RegistrationOptions): () => void {
  const { host, hub, ownership, bridges, delays } = options
  const endpoint = new URL('/ws/execution-hub/node', hub.endpointUrl).toString()
  let stopped = false
  let registration: RemoteTransport | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let failures = 0
  const channels = new Set<RemoteTransport>()

  const disconnect = () => {
    registration = undefined
    clearInterval(heartbeat)
    for (const channel of channels) channel.close(4004, 'Hub disconnected')
    channels.clear()
    if (stopped || retry) return
    retry = setTimeout(() => { retry = undefined; void connect() }, delays[Math.min(failures++, delays.length - 1)])
  }

  async function connect() {
    let transport: RemoteTransport | undefined
    try {
      const providers = await host.probeRuntime({ refresh: true })
      if (stopped) return
      transport = await connectWebSocketTransport(endpoint, hub.token)
      if (stopped) return transport.close(1000, 'AgentHost stopped')
      registration = transport
      transport.onClose(() => { if (registration === transport) disconnect() })
      const peer = new JsonRpcPeer(transport)
      peer.onRequest<{ action: 'start' | 'restart' | 'stop' }, NodeLifecycleResult>('node.lifecycle', ({ action }) => options.lifecycle(action))
      peer.onNotification<Attachment>('hub.attach', attachment => {
        if (attachment?.clientId && attachment.channelId && transport && transport === registration) {
          void attach(transport, attachment, providers)
        }
      })
      const { nodeId, nodeIncarnation, hostname, platform, arch, agentHostVersion, stateDir } = host
      const ack = await peer.request<unknown, { version: number }>('hub.register', {
        version: 2, nodeId, nodeIncarnation, hostname, platform, arch, agentHostVersion, stateDir, providers,
      }, 10_000)
      if (ack?.version !== 2) throw new Error('Unsupported Hub version')
      if (transport !== registration) return
      failures = 0
      heartbeat = setInterval(() => {
        void peer.request('hub.ping', {}, 10_000).catch(() => {
          if (transport === registration) peer.close(4008, 'Hub heartbeat timeout')
        })
      }, 15_000)
      heartbeat.unref?.()
    } catch {
      if (stopped || (transport && transport !== registration)) return
      console.error('[dsh-agent-host] Hub 注册失败，将重试。请检查地址、执行器 Token 和 Manager 版本。')
      if (transport) transport.close(4002, 'Registration failed')
      else disconnect()
    }
  }

  async function attach(parent: RemoteTransport, { channelId, clientId }: Attachment,
    providers: Awaited<ReturnType<RemoteHostBridgeConfig['probeRuntime']>>) {
    let channel: RemoteTransport | undefined
    try {
      const url = new URL('/ws/execution-hub/channel', endpoint)
      url.searchParams.set('nodeId', host.nodeId)
      url.searchParams.set('channelId', channelId)
      channel = await connectWebSocketTransport(url.toString(), hub.token)
      if (stopped || parent !== registration) return channel.close(4004, 'Registration changed')
      channels.add(channel)
      let route: string | undefined
      const gateway = createEndpointGateway({
        endpoint: () => route, nodeId: host.nodeId, ownership, ledger: options.ledger, local: options.local,
        ready: () => !!route && bridges.get(route) === bridge, accept: options.accept,
      })
      const bridge = new RemoteHostBridge(channel, { ...host, gateway })
      channel.onClose(() => {
        channels.delete(channel!)
        if (route && bridges.get(route) === bridge) bridges.delete(route)
      })
      const ack = await bridge.connectHandshake(providers)
      if (!channels.has(channel) || parent !== registration) return
      if (!ack.accepted || !ack.owner) return bridge.close(4003, 'Missing controller owner')
      route = ownership.pinHub(endpoint, clientId, ack.owner)
      if (!route) return bridge.close(4003, 'Owner mismatch')
      const previous = bridges.get(route)
      bridges.set(route, bridge)
      previous?.close(4008, 'Controller reconnected')
      bridge.confirmBinding(ack.controlPlaneIncarnation)
    } catch {
      channel?.close(4002, 'Channel setup failed')
      if (registration === parent) console.error('[dsh-agent-host] Hub 执行通道握手失败。')
    }
  }

  void connect()
  return () => {
    stopped = true
    clearTimeout(retry)
    registration?.close(1000, 'AgentHost stopped')
    disconnect()
  }
}
