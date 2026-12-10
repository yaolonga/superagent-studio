/**
 * `RemoteHostBridge`: remote execution node client binding an `ExecutionGateway` (such as
 * `LocalExecutionGateway` / `AgentHost`) to a `RemoteTransport` over JSON-RPC 2.0.
 */
import type { ControlRequest, ControlResponse, ExecutionGateway } from '../contracts/hosted.ts'
import {
  REMOTE_PROTOCOL_VERSION,
  type ArtifactFetchResult,
  type ControlToHostRequests,
  type EventsBatchNotification,
  type HostToControlRequests,
  type NodeHelloParams,
  type NodeHelloResult,
  type RemoteAttemptSummary,
  type RemoteProviderSnapshot,
  type RemoteTransport,
  type RuntimeProbeParams,
} from '../contracts/remote-protocol.ts'
import { JsonRpcPeer } from './json-rpc-peer.ts'

export interface RemoteHostBridgeConfig {
  readonly nodeId: string
  readonly nodeIncarnation: string
  readonly hostname: string
  readonly platform: string
  readonly arch: string
  readonly agentHostVersion: string
  readonly stateDir?: string
  readonly gateway: ExecutionGateway
  readonly probeRuntime: (params: RuntimeProbeParams) => Promise<RemoteProviderSnapshot[]> | RemoteProviderSnapshot[]
  readonly listActiveAttempts?: () => RemoteAttemptSummary[]
}

/**
 * Runs on the remote execution machine, handles incoming `gateway.*` and `runtime.probe` RPCs,
 * sends `node.hello` on connect, and forwards `control.call` and `events.batch` to the control plane.
 */
export class RemoteHostBridge {
  readonly peer: JsonRpcPeer

  constructor(transport: RemoteTransport, private readonly config: RemoteHostBridgeConfig) {
    this.peer = new JsonRpcPeer(transport)

    this.peer.onRequest<ControlToHostRequests['gateway.dispatch']['params'], ControlToHostRequests['gateway.dispatch']['result']>(
      'gateway.dispatch',
      command => this.config.gateway.dispatch(command),
    )
    this.peer.onRequest<ControlToHostRequests['gateway.inspect']['params'], ControlToHostRequests['gateway.inspect']['result']>(
      'gateway.inspect',
      ({ ref }) => this.config.gateway.inspect(ref),
    )
    this.peer.onRequest<ControlToHostRequests['gateway.readEvents']['params'], ControlToHostRequests['gateway.readEvents']['result']>(
      'gateway.readEvents',
      ({ ref, afterSeq, limit }) => this.config.gateway.readEvents(ref, afterSeq, limit),
    )
    this.peer.onRequest<ControlToHostRequests['gateway.reconcile']['params'], ControlToHostRequests['gateway.reconcile']['result']>(
      'gateway.reconcile',
      ({ ref }) => this.config.gateway.reconcile(ref),
    )
    this.peer.onRequest<ControlToHostRequests['gateway.readTranscript']['params'], ControlToHostRequests['gateway.readTranscript']['result']>(
      'gateway.readTranscript',
      ({ ref, cursor }) => this.config.gateway.readTranscript(ref, cursor),
    )
    this.peer.onRequest<ControlToHostRequests['gateway.getCommand']['params'], ControlToHostRequests['gateway.getCommand']['result']>(
      'gateway.getCommand',
      async ({ commandId }) => (await this.config.gateway.getCommand?.(commandId)) ?? null,
    )
    this.peer.onRequest<ControlToHostRequests['runtime.probe']['params'], ControlToHostRequests['runtime.probe']['result']>(
      'runtime.probe',
      params => this.config.probeRuntime(params),
    )
  }

  async connectHandshake(): Promise<NodeHelloResult> {
    const providers = await this.config.probeRuntime({ refresh: true })
    const params: NodeHelloParams = {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      minSupportedVersion: REMOTE_PROTOCOL_VERSION,
      nodeId: this.config.nodeId,
      nodeIncarnation: this.config.nodeIncarnation,
      hostname: this.config.hostname,
      platform: this.config.platform,
      arch: this.config.arch,
      agentHostVersion: this.config.agentHostVersion,
      ...(this.config.stateDir ? { stateDir: this.config.stateDir } : {}),
      providers,
      activeAttempts: this.config.listActiveAttempts?.() ?? [],
    }
    return this.peer.request<HostToControlRequests['node.hello']['params'], HostToControlRequests['node.hello']['result']>(
      'node.hello',
      params,
    )
  }

  controlCall(request: ControlRequest, timeoutMs = 60_000): Promise<ControlResponse> {
    return this.peer.request('control.call', request, timeoutMs)
  }

  fetchArtifact(ref: import('../contracts/hosted.ts').AttemptRef, path: string, timeoutMs = 30_000): Promise<ArtifactFetchResult> {
    return this.peer.request('artifact.fetch', { ref, path }, timeoutMs)
  }

  pushEvents(batch: EventsBatchNotification): void {
    this.peer.notify('events.batch', batch)
  }

  close(code?: number, reason?: string): void {
    this.peer.close(code, reason)
  }
}
