/**
 * `RemoteHostBridge`: remote execution node client binding an `ExecutionGateway` (such as
 * `LocalExecutionGateway` / `AgentHost`) to a `RemoteTransport` over JSON-RPC 2.0.
 */
import type { ControlRequest, ControlResponse, ExecutionGateway } from '@superagent-studio/contracts/hosted'
import {
  REMOTE_PROTOCOL_VERSION,
  type ArtifactFetchResult,
  type ControlToHostRequests,
  type EventsBatchNotification,
  type GitCredentialRequestParams,
  type GitCredentialResult,
  type HeartbeatNotification,
  type HostToControlRequests,
  type NodeBoundNotification,
  type NodeHelloParams,
  type NodeHelloResult,
  type NodeGitStatus,
  type NodeLifecycleResult,
  type RemoteAttemptSummary,
  type RemoteProviderSnapshot,
  type RemoteTransport,
  type RuntimeProbeParams,
  type WorkspaceRemoveParams,
  type WorkspaceRemoveResult,
} from '@superagent-studio/contracts/remote-protocol'
import { JsonRpcPeer } from './json-rpc-peer.ts'
import { MANAGEMENT_PREVIEW_VERSION } from '@superagent-studio/contracts/management-preview'
import type { BindManagementPreview } from './management/preview.ts'
import { ARTIFACT_UPLOAD_VERSION } from './artifacts/protocol.ts'
import { ArtifactSender } from './artifacts/sender.ts'
import { ArtifactDownloader } from './artifacts/downloader.ts'
import type { ArtifactStore } from './artifacts/store.ts'

export interface RemoteHostBridgeConfig {
  readonly nodeId: string
  readonly nodeIncarnation: string
  readonly hostname: string
  readonly ip?: string
  readonly platform: string
  readonly arch: string
  readonly agentHostVersion: string
  readonly directBindingVersion?: 1
  readonly nodeOptionOverridesVersion?: 1
  readonly gitCredentialBrokerVersion?: 1
  readonly stateDir?: string
  readonly gateway: ExecutionGateway
  readonly artifactInbox?: ArtifactStore
  readonly probeRuntime: (params: RuntimeProbeParams) => Promise<RemoteProviderSnapshot[]> | RemoteProviderSnapshot[]
  readonly probeGit?: (refresh?: boolean) => Promise<NodeGitStatus> | NodeGitStatus
  readonly listActiveAttempts?: () => RemoteAttemptSummary[]
  readonly runningCount?: () => number
  readonly maxConcurrentAttempts?: number
  readonly removeWorkspace?: (params: WorkspaceRemoveParams) => Promise<WorkspaceRemoveResult> | WorkspaceRemoveResult
  readonly lifecycle?: (action: 'start' | 'restart' | 'stop') => Promise<NodeLifecycleResult> | NodeLifecycleResult
  readonly preview?: BindManagementPreview
}

/**
 * Runs on the remote execution machine, handles incoming `gateway.*` and `runtime.probe` RPCs,
 * sends `node.hello` on connect, and forwards `control.call` and `events.batch` to the control plane.
 */
export class RemoteHostBridge {
  readonly peer: JsonRpcPeer
  artifacts?: ArtifactSender
  downloads?: ArtifactDownloader
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private nodeOptionOverridesNegotiated = false
  private _gitCredentialBrokerNegotiated = false
  private previewHandshake?: Extract<NodeHelloResult, { accepted: true }> | undefined

  get gitCredentialBrokerNegotiated(): boolean {
    return this._gitCredentialBrokerNegotiated
  }

  constructor(private readonly transport: RemoteTransport, private readonly config: RemoteHostBridgeConfig) {
    this.peer = new JsonRpcPeer(transport)
    transport.onClose(() => this.stopHeartbeat())

    this.peer.onRequest<ControlToHostRequests['gateway.dispatch']['params'], ControlToHostRequests['gateway.dispatch']['result']>(
      'gateway.dispatch',
      command => {
        if (command.kind !== 'start') return this.config.gateway.dispatch(command)
        const { nodeOptionOverrides, nodeRuntimeConfig: _untrusted, ...spec } = command.spec
        const overrides = this.nodeOptionOverridesNegotiated && nodeOptionOverrides ? { nodeOptionOverrides } : {}
        return this.config.gateway.dispatch({ ...command, spec: { ...spec, ...overrides } })
      },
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
    this.peer.onRequest<ControlToHostRequests['node.gitStatus']['params'], ControlToHostRequests['node.gitStatus']['result']>(
      'node.gitStatus',
      ({ refresh }) => this.config.probeGit?.(refresh) ?? null,
    )
    this.peer.onRequest<ControlToHostRequests['workspace.remove']['params'], ControlToHostRequests['workspace.remove']['result']>(
      'workspace.remove',
      params => this.config.removeWorkspace?.(params) ?? {
        removed: false,
        directory: params?.directory ?? '',
        reason: 'failed',
        message: 'Workspace cleanup handler is not configured on this AgentHost',
      },
    )
    this.peer.onRequest<{ action: 'start' | 'restart' | 'stop'; requestId: string }, NodeLifecycleResult>(
      'node.lifecycle',
      ({ action }) => this.config.lifecycle?.(action) ?? {
        accepted: false, action, state: 'unavailable', message: 'AgentHost lifecycle supervisor is not configured',
      },
    )
  }

  async connectHandshake(snapshot?: RemoteProviderSnapshot[]): Promise<NodeHelloResult> {
    const [providers, gitStatus] = await Promise.all([
      snapshot ?? this.config.probeRuntime({ refresh: true }),
      this.config.probeGit?.(),
    ])
    const params: NodeHelloParams = {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      minSupportedVersion: REMOTE_PROTOCOL_VERSION,
      nodeId: this.config.nodeId,
      nodeIncarnation: this.config.nodeIncarnation,
      hostname: this.config.hostname,
      ...(this.config.ip ? { ip: this.config.ip } : {}),
      platform: this.config.platform,
      arch: this.config.arch,
      agentHostVersion: this.config.agentHostVersion,
      ...(this.config.directBindingVersion ? { directBindingVersion: this.config.directBindingVersion } : {}),
      ...(this.config.nodeOptionOverridesVersion ? { nodeOptionOverridesVersion: this.config.nodeOptionOverridesVersion } : {}),
      ...(this.config.gitCredentialBrokerVersion ? { gitCredentialBrokerVersion: this.config.gitCredentialBrokerVersion } : {}),
      ...(this.config.stateDir ? { stateDir: this.config.stateDir } : {}),
      ...(this.config.preview ? { managementPreviewVersion: MANAGEMENT_PREVIEW_VERSION } : {}),
      ...(gitStatus ? { gitStatus } : {}),
      providers,
      ...(this.transport.binary && this.config.artifactInbox ? { artifactDownloadVersion: ARTIFACT_UPLOAD_VERSION } : {}),
      ...(this.transport.binary ? { artifactUploadVersion: ARTIFACT_UPLOAD_VERSION } : {}),
      activeAttempts: this.config.listActiveAttempts?.() ?? [],
      runningCount: this.config.runningCount?.(),
      maxConcurrentAttempts: this.config.maxConcurrentAttempts,
    }
    const result = await this.peer.request<HostToControlRequests['node.hello']['params'], HostToControlRequests['node.hello']['result']>(
      'node.hello',
      params,
    )
    if (result.accepted) {
      if (result.owner && result.managementPreviewVersion === MANAGEMENT_PREVIEW_VERSION) this.previewHandshake = result
      this.nodeOptionOverridesNegotiated = this.config.nodeOptionOverridesVersion === 1 && result.nodeOptionOverridesVersion === 1
      this._gitCredentialBrokerNegotiated = this.config.gitCredentialBrokerVersion === 1 && result.gitCredentialBrokerVersion === 1
      if (result.owner && result.artifactUploadVersion === ARTIFACT_UPLOAD_VERSION && this.transport.binary) {
        this.artifacts = new ArtifactSender(this.peer, this.transport.binary)
      }
      if (result.owner && result.artifactDownloadVersion === ARTIFACT_UPLOAD_VERSION && this.transport.binary && this.config.artifactInbox) {
        this.downloads = new ArtifactDownloader(this.peer, this.transport, this.config.artifactInbox)
      }
      this.stopHeartbeat()
      this.heartbeatTimer = setInterval(() => {
        try {
          this.peer.notify<HeartbeatNotification>('heartbeat', {
            sentAt: new Date().toISOString(),
            runningCount: this.config.runningCount?.(),
            maxConcurrentAttempts: this.config.maxConcurrentAttempts,
          })
        } catch {
          this.close(1011, 'Heartbeat send failed')
        }
      }, result.heartbeatIntervalMs)
      this.heartbeatTimer.unref?.()
    }
    return result
  }

  /** Publish readiness on the same transport that received the owner, after installing its callback route. */
  confirmBinding(controlPlaneIncarnation: string, current: () => boolean = () => true): void {
    const { nodeId, nodeIncarnation, directBindingVersion } = this.config
    const handshake = this.previewHandshake
    this.previewHandshake = undefined
    if (handshake?.owner && handshake.controlPlaneIncarnation === controlPlaneIncarnation) {
      const { controllerId, profileId } = handshake.owner
      this.config.preview?.(this.peer, this.transport, { kind: 'project', current,
        allows: owner => owner.controllerId === controllerId && owner.profileId === profileId })
    }
    this.peer.notify<NodeBoundNotification>(directBindingVersion ? 'node.bound' : 'hub.bound', {
      nodeId, nodeIncarnation, controlPlaneIncarnation,
    })
  }

  controlCall(request: ControlRequest, timeoutMs = 60_000, signal?: AbortSignal): Promise<ControlResponse> {
    return this.peer.request('control.call', request, timeoutMs, signal)
  }

  fetchArtifact(ref: import('@superagent-studio/contracts/hosted').AttemptRef, path: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<ArtifactFetchResult> {
    return this.peer.request('artifact.fetch', { ref, path }, timeoutMs, signal)
  }

  requestGitCredential(params: GitCredentialRequestParams, timeoutMs = 15_000, signal?: AbortSignal): Promise<GitCredentialResult> {
    return this.peer.request('git.credential', params, timeoutMs, signal)
  }

  pushEvents(batch: EventsBatchNotification): void {
    this.peer.notify('events.batch', batch)
  }

  close(code?: number, reason?: string): void {
    this.stopHeartbeat()
    this.peer.close(code, reason)
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
  }
}
