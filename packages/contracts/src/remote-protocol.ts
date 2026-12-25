/**
 * Stage 3 remote execution contracts: JSON-RPC 2.0 transport envelopes, `node.hello` handshake,
 * node discovery snapshots, `gateway.*` RPC mappings, `control.call` callbacks, and `events.batch` pushes.
 */
import type { TranscriptPage } from './index.js'
import type { CliConfigurationCapabilities } from './agent-defaults.js'
import type { GitCredentialMode, NodeGitPolicy } from './git-policy.js'
import type { ManagementCommand, ManagementReply, ManagementPreviewRequest, ManagementPreviewPage } from './management-preview.js'
import type {
  AttemptObservation,
  AttemptRef,
  CommandReceipt,
  CommandRecord,
  ControlRequest,
  ControlResponse,
  EventPage,
  ExecutionCommand,
  ExecutionError,
  ExecutionEvent,
  RecoveryObservation,
  RuntimeProbe,
  Timestamp,
} from './hosted.js'

export const REMOTE_PROTOCOL_VERSION = 1 as const

export const REMOTE_ERROR_CODES = {
  PROTOCOL_INCOMPATIBLE: -32001,
  UNAUTHORIZED: -32002,
  HANDSHAKE_REQUIRED: -32003,
  NODE_UNAVAILABLE: -32004,
  STALE_FENCE: -32005,
  COMMAND_CONFLICT: -32006,
  ATTEMPT_CANCELLED: -32007,
  WORKSPACE_LOCKED_UNKNOWN: -32008,
  UNSUPPORTED_CAPABILITY: -32009,
  REQUEST_TIMEOUT: -32010,
  ARTIFACT_TOO_LARGE: -32011,
  INTERNAL_ERROR: -32603,
} as const

export type JsonRpcId = string | number

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: ExecutionError
}

export interface JsonRpcRequest<TMethod extends string = string, TParams = unknown> {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: TMethod
  params: TParams
}

export interface JsonRpcNotification<TMethod extends string = string, TParams = unknown> {
  jsonrpc: '2.0'
  method: TMethod
  params: TParams
}

export type JsonRpcResponse<TResult = unknown> =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: TResult }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: JsonRpcErrorObject }

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse

export interface RemoteModelOption {
  slug: string
  displayName?: string
  description?: string
  defaultReasoningLevel?: string
  supportedReasoningLevels?: readonly string[]
  defaultEffortLevel?: string
  supportedEffortLevels?: readonly string[]
}

export interface RemoteProviderSnapshot {
  providerId: string
  adapterVersion: string
  binaryPath?: string
  source?: 'env-override' | 'system-path' | 'default-install' | 'none'
  homeDir?: string
  defaultModel?: string
  defaultEffort?: string
  models?: RemoteModelOption[]
  configuration?: CliConfigurationCapabilities
  probe: RuntimeProbe
}

export interface RemoteAttemptSummary {
  ref: AttemptRef
  state: AttemptObservation['state']
  lastEventSeq: number
  ownedWork: AttemptObservation['ownedWork']
}

/** Safe, read-only node capability facts. Credentials, origins and command logs stay on the node. */
export interface NodeGitStatus {
  git: { available: boolean; version?: string }
  lfs: { available: boolean; version?: string }
  mode: GitCredentialMode
  lfsPolicy: NodeGitPolicy['lfs']
  /** null means no allow-list is configured; zero means the allow-list is empty. */
  allowedOriginsCount: number | null
  checkedAt: Timestamp
}

/** Node-wide load across all direct and Hub connections. Missing limits identify older hosts. */
export interface RemoteNodeLoad {
  runningCount?: number
  maxConcurrentAttempts?: number
}

export function remoteNodeLoad(value: unknown): RemoteNodeLoad {
  if (!value || typeof value !== 'object') return {}
  const { runningCount, maxConcurrentAttempts } = value as RemoteNodeLoad
  const load: RemoteNodeLoad = {}
  if (typeof runningCount === 'number' && Number.isSafeInteger(runningCount) && runningCount >= 0) {
    load.runningCount = runningCount
  }
  if (typeof maxConcurrentAttempts === 'number' && Number.isSafeInteger(maxConcurrentAttempts) && maxConcurrentAttempts > 0) {
    load.maxConcurrentAttempts = maxConcurrentAttempts
  }
  return load
}

export interface NodeHelloParams extends RemoteNodeLoad {
  protocolVersion: number
  minSupportedVersion: number
  nodeId: string
  nodeIncarnation: string
  hostname: string
  ip?: string
  platform: string
  arch: string
  agentHostVersion: string
  /** Direct AgentHost sends node.bound only after the controller and Profile have been pinned. */
  directBindingVersion?: 1
  nodeOptionOverridesVersion?: 1
  gitCredentialBrokerVersion?: 1
  artifactUploadVersion?: number
  artifactDownloadVersion?: number
  managementPreviewVersion?: 1
  stateDir?: string
  gitStatus?: NodeGitStatus
  providers: RemoteProviderSnapshot[]
  activeAttempts: RemoteAttemptSummary[]
}

export type NodeHelloResult =
  | {
      accepted: true
      negotiatedVersion: number
      controlPlaneIncarnation: string
      serverTime: Timestamp
      heartbeatIntervalMs: number
      heartbeatTimeoutMs: number
      artifactUploadVersion?: number
      artifactDownloadVersion?: number
      managementPreviewVersion?: 1
      nodeOptionOverridesVersion?: 1
      gitCredentialBrokerVersion?: 1
      /** Stable owner of this direct connection, independent of process incarnation. */
      owner?: { controllerId: string; profileId: string }
    }
  | {
      accepted: false
      error: ExecutionError
    }

export interface RuntimeProbeParams {
  providerId?: string
  refresh?: boolean
}

export interface WorkspaceRemoveParams {
  controllerId: string
  profileId: string
  ticketId: string
  directory: string
  force?: boolean
}

export interface WorkspaceRemoveResult {
  readonly removed: boolean
  readonly directory: string
  readonly reason?: 'not-found' | 'active' | 'dirty' | 'forbidden' | 'failed'
  readonly message?: string
}

export interface NodeLifecycleResult {
  accepted: boolean
  action: 'start' | 'restart' | 'stop'
  state: 'running' | 'restarting' | 'stopping' | 'unavailable'
  message?: string
}

export interface EventsBatchNotification {
  ref: AttemptRef
  throughSeq: number
  events: ExecutionEvent[]
}

export interface EventsAckNotification {
  attemptId: string
  ackedSeq: number
}

export interface HeartbeatNotification extends RemoteNodeLoad {
  sentAt: Timestamp
}

export interface NodeBoundNotification {
  nodeId: string
  nodeIncarnation: string
  controlPlaneIncarnation: string
}

/** Control -> Host JSON-RPC requests. */
export interface ControlToHostRequests {
  'node.management.read': { params: ManagementPreviewRequest; result: ManagementPreviewPage }
  'node.management.act': { params: ManagementCommand; result: ManagementReply }
  'gateway.dispatch': { params: ExecutionCommand; result: CommandReceipt }
  'gateway.inspect': { params: { ref: AttemptRef }; result: AttemptObservation }
  'gateway.readEvents': { params: { ref: AttemptRef; afterSeq: number; limit: number }; result: EventPage }
  'gateway.reconcile': { params: { ref: AttemptRef }; result: RecoveryObservation }
  'gateway.readTranscript': { params: { ref: AttemptRef; cursor?: string }; result: TranscriptPage }
  'gateway.getCommand': { params: { commandId: string }; result: CommandRecord | null }
  'runtime.probe': { params: RuntimeProbeParams; result: RemoteProviderSnapshot[] }
  'node.gitStatus': { params: { refresh?: boolean }; result: NodeGitStatus | null }
  'workspace.remove': { params: WorkspaceRemoveParams; result: WorkspaceRemoveResult }
}

export interface ArtifactFetchParams {
  ref: AttemptRef
  path: string
}

export interface ArtifactFetchResult {
  fileName: string
  contentBase64: string
}

export interface GitCredentialRequestParams {
  ref: AttemptRef
  protocol: string
  host: string
  path: string
}

export interface GitCredentialResult {
  username: string
  password: string
  expiresAt?: Timestamp
}

/** Host -> Control JSON-RPC requests. */
export interface HostToControlRequests {
  'node.hello': { params: NodeHelloParams; result: NodeHelloResult }
  'control.call': { params: ControlRequest; result: ControlResponse }
  'artifact.fetch': { params: ArtifactFetchParams; result: ArtifactFetchResult }
  'git.credential': { params: GitCredentialRequestParams; result: GitCredentialResult }
}

export interface RemoteNotifications {
  'node.bound': NodeBoundNotification
  'hub.bound': NodeBoundNotification
  'events.batch': EventsBatchNotification
  'events.ack': EventsAckNotification
  heartbeat: HeartbeatNotification
}

export const REMOTE_BINARY_MESSAGE_LIMIT = 256 * 1024

/** Transport abstraction over WebSocket or in-memory loopback channels carrying JSON-RPC and optional binary messages. */
export interface RemoteTransport {
  send(message: JsonRpcMessage): void
  onMessage(handler: (message: JsonRpcMessage) => void): () => void
  /** Wire capability only; callers must negotiate and authorize each file transfer separately. */
  readonly binary?: {
    trySend(bytes: Uint8Array): boolean
    onMessage(handler: (bytes: Uint8Array) => void): () => void
  }
  onClose(handler: (code?: number, reason?: string) => void): () => void
  close(code?: number, reason?: string): void
}

export interface RemoteNodeRecord extends RemoteNodeLoad {
  nodeId: string
  nodeIncarnation: string
  hostname: string
  ip?: string
  platform: string
  arch: string
  agentHostVersion: string
  nodeOptionOverridesVersion?: 1
  gitCredentialBrokerVersion?: 1
  stateDir?: string
  gitStatus?: NodeGitStatus
  status: 'online' | 'offline'
  connectedAt: Timestamp
  lastSeenAt: Timestamp
  disconnectedAt?: Timestamp
  providers: RemoteProviderSnapshot[]
  activeAttempts: RemoteAttemptSummary[]
  /** Ephemeral identifier of this bound connection, invalidated on reconnect. */
  previewConnectionId?: string
}
