// 2026-12-07：讨论用契约草案，只有类型声明；并非已实现或已发布的 API。
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export type Timestamp = string
export type Digest = string
export type Placement = 'embedded' | 'local' | 'remote'
export type AgentConnection = 'dsh-api' | 'exec-jsonl' | 'official-sdk' | 'app-server' | 'acp'
export type InputMode = 'next-turn' | 'live-queue' | 'live-steer' | 'context-inject'
export type ResumeMode = 'none' | 'host-context' | 'native-session'
export type EvidenceLevel = 'host-queued' | 'process-started' | 'turn-observed' | 'provider-accepted' | 'consumed'

export interface ExecutionCapabilities {
  inputModes: InputMode[]
  inputEvidence: EvidenceLevel[]
  resume: ResumeMode[]
  reattach: boolean
  cancellation: 'native-with-owned-work' | 'process-tree' | 'none'
  toolBridges: Array<'dsh-tools' | 'mcp' | 'native-callback'>
  images: Array<'local-file' | 'content-block' | 'url'>
  promptUpdate: 'next-model-request' | 'next-turn' | 'next-run'
  background: 'none' | 'owned' | 'explicit-handoff'
  subagents: 'none' | 'bounded' | 'uncontrolled'
  usage: Array<'tokens' | 'estimated-cost'>
}

export interface CapabilityRequirements {
  inputMode: InputMode
  resume: ResumeMode
  requireConsumedEvidence: boolean
  requireImages: boolean
  requireOwnedCancellation: boolean
  allowInternalSubagents: boolean
}

export interface ExecutionTarget {
  id: string
  placement: Placement
  nodeId: string
  providerId: string
  runtimeId: string
  configRevision: string
}

export interface AgentProvider {
  id: string
  title: string
  adapterVersion: string
  configSchemaVersion: number
  configSchema: JsonValue
  connections: AgentConnection[]
}

export interface AgentRuntime {
  id: string
  nodeId: string
  providerId: string
  connection: AgentConnection
  installationRef: string
  credentialRef?: string
  configRevision: string
  options: JsonValue
}

export interface RuntimeProbe {
  runtimeId: string
  state: 'available' | 'missing' | 'incompatible' | 'misconfigured' | 'unknown'
  binaryVersion?: string
  adapterVersion: string
  configDigest: Digest
  authentication: 'known-valid' | 'required' | 'unknown'
  capabilities: ExecutionCapabilities
  checkedAt: Timestamp
  error?: ExecutionError
}

export interface ExecutionNode {
  id: string
  incarnation: string
  label: string
  platform: 'windows' | 'linux' | 'macos' | 'other'
  connection: 'online' | 'offline' | 'unknown'
  runtimes: RuntimeProbe[]
}

export interface ExecutionScope {
  profileId: string
  ticketId: string
  assignmentId: string
}

export interface RunRef {
  scope: ExecutionScope
  runId: string
}

export interface AttemptRef extends RunRef {
  // 执行所有权 epoch；正常 next-turn 新建 CLI 子进程不增加 attempt/fence。
  attemptId: string
  attemptNumber: number
  fence: number
}

export interface ConversationRef {
  key: string
  providerId: string
  nodeId: string
  runtimeId: string
  continuity: ResumeMode
  nativeSessionId?: string
  nativeThreadId?: string
}

export interface RepositoryIdentity {
  providerId: string
  site: string
  repository: string
}

export interface WorkspaceRef {
  nodeId: string
  workspaceId: string
  repository: RepositoryIdentity | null
}

export interface WorkspaceBinding extends WorkspaceRef {
  directory: string
  baseCommit?: string
  branch?: string
  verifiedAt: Timestamp
}

export interface ObjectRef {
  nodeId: string
  objectId: string
  sha256: Digest
  bytes: number
  mediaType: string
}

export type ContentBlock =
  | { kind: 'text'; text: string }
  | { kind: 'resource'; uri: string; digest?: Digest }
  | { kind: 'object'; ref: ObjectRef; purpose: 'file' | 'image' | 'context' }

export interface ExecutionInput {
  id: string
  ticketSeq: number
  source: 'request' | 'followup' | 'context' | 'interaction-answer' | 'system-note'
  triggerId?: string
  replyToInputId?: string
  content: ContentBlock[]
}

export interface ExecutionBrief {
  title: string
  assignment: string
  acceptanceCriteria: string[]
  mandate: { digest: Digest; policyVersion: string; strength: 'explicit' | 'inferred'; scope: string }
  prompt: { revision: string; digest: Digest; content: ContentBlock[] }
  skills: Array<{ name: string; revision: string; content: ContentBlock[] }>
}

export interface ToolBinding {
  bindingId: string
  toolNames: string[]
  schemaRevision: string
}

export interface ExecutionBudget {
  maxTurnMs: number
  maxRunMs?: number
  maxTurns?: number
  maxEstimatedCost?: { currency: string; amount: number }
}

export interface OwnershipLease {
  id: string
  nodeIncarnation: string
  ownerEpoch: string
  expiresAt: Timestamp
  onExpiry: 'stop-owned-work'
}

export interface ExecutionRun extends RunRef {
  target: ExecutionTarget
  createdAt: Timestamp
  configDigest: Digest
  currentAttemptId?: string
  conversation?: ConversationRef
}

export interface ExecutionAttempt extends AttemptRef {
  nodeIncarnation: string
  createdAt: Timestamp
  adapterVersion: string
  binaryVersion?: string
  observation: AttemptObservation
  lease?: OwnershipLease
}

export interface StartSpec {
  target: ExecutionTarget
  effectiveConfigDigest: Digest
  workspace: WorkspaceRef
  brief: ExecutionBrief
  requirements: CapabilityRequirements
  negotiated: ExecutionCapabilities
  tools: ToolBinding
  budget: ExecutionBudget
  lease?: OwnershipLease
  continuity:
    | { kind: 'new'; conversationKey: string }
    | { kind: 'resume'; conversation: ConversationRef }
    | { kind: 'rebuild'; conversationKey: string; context: ContentBlock[] }
}

export interface ExecutionTurn {
  id: string
  mode: InputMode
  inputs: ExecutionInput[]
  providedThroughSeq: number
  contextUpdate?: {
    prompt: ExecutionBrief['prompt']
    skills: ExecutionBrief['skills']
  }
}

export type ExecutionCommand = {
  version: 1
  commandId: string
  ordinal: number
  ref: AttemptRef
  issuedAt: Timestamp
} & (
  | { kind: 'start'; spec: StartSpec; initialTurn: ExecutionTurn }
  | { kind: 'submit'; turn: ExecutionTurn }
  | { kind: 'cancel'; reason: string; deadline: Timestamp }
)

export interface ExecutionError {
  code: string
  message: string
  phase: 'configuration' | 'prepare' | 'start' | 'input' | 'tool' | 'observe' | 'stop' | 'recover'
  retryable: boolean
  providerCode?: string
  rawRef?: ObjectRef
}

export type CommandReceipt = {
  commandId: string
  ref: AttemptRef
  requestDigest: Digest
} & (
  | { state: 'durably-accepted'; recordedAt: Timestamp }
  | { state: 'rejected'; error: ExecutionError }
)

export interface InputReceipt {
  turnId: string
  inputIds: string[]
  evidence: EvidenceLevel
  nativeMessageIds?: string[]
  at: Timestamp
}

export interface AttemptObservation {
  ref: AttemptRef
  nodeIncarnation: string
  state: 'starting' | 'running' | 'idle' | 'stopping' | 'terminal' | 'unknown'
  lastEventSeq: number
  conversation?: ConversationRef
  ownedWork: 'active' | 'confirmed-stopped' | 'unknown'
  exit?: { kind: 'success' | 'failure' | 'cancelled'; at: Timestamp; error?: ExecutionError }
}

export interface ArtifactRef {
  id: string
  kind: 'file' | 'commit' | 'pull-request'
  object?: ObjectRef
  repository?: RepositoryIdentity
  revision?: string
  url?: string
  verification: 'agent-claimed' | 'host-verified'
}

export type ExecutionEventPayload =
  | { kind: 'attempt.started'; conversation: ConversationRef }
  | { kind: 'attempt.status'; observation: AttemptObservation }
  | { kind: 'attempt.terminal'; observation: AttemptObservation }
  | { kind: 'input.evidence'; receipt: InputReceipt }
  | { kind: 'turn.started'; turnId: string; nativeTurnId?: string }
  | { kind: 'turn.ended'; turnId: string; status: 'completed' | 'failed' | 'interrupted'; error?: ExecutionError }
  | { kind: 'progress'; text: string; nativeKind?: string }
  | { kind: 'result.candidate'; turnId: string; content: ContentBlock[] }
  | { kind: 'artifact'; artifact: ArtifactRef }
  | { kind: 'usage'; metricId: string; basis: 'delta' | 'cumulative'; tokens?: JsonValue; cost?: JsonValue }
  | { kind: 'control.pending'; callId: string; category: 'tool' | 'approval' }
  | { kind: 'control.settled'; callId: string }
  | { kind: 'warning'; error: ExecutionError }

export interface ExecutionEvent {
  version: 1
  eventId: string
  ref: AttemptRef
  seq: number
  occurredAt: Timestamp
  recordedAt: Timestamp
  nativeEventId?: string
  rawRef?: ObjectRef
  payload: ExecutionEventPayload
}

export interface EventPage {
  ref: AttemptRef
  firstAvailableSeq: number
  throughSeq: number
  hasMore: boolean
  events: ExecutionEvent[]
}

export interface TranscriptEntry {
  id: string
  at: Timestamp
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: ContentBlock[]
  turnId?: string
}

export interface TranscriptPage {
  entries: TranscriptEntry[]
  nextCursor?: string
}

export interface PromptBinding {
  revision: string
  digest: Digest
  effectiveAt: Timestamp
  boundary: ExecutionCapabilities['promptUpdate']
}

// 仅由宿主生成；不能直接接受 Agent 自报的控制端角色或 ticket 身份。
export type ExecutionReadContext =
  | { kind: 'control'; subjectKey: string }
  | { kind: 'worker'; subjectKey: string; ticketId: string }

export type WorkerObservation =
  | { kind: 'embedded-dsh'; sessionId: string }
  | { kind: 'agent-host'; attempts: AttemptObservation[] }

export interface ExecutionReadPort {
  inspect(context: ExecutionReadContext, ticketId: string): Promise<{
    execution: WorkerObservation
    modelWait?: { provider: string; since: Timestamp; details: JsonValue }
    displayRef?: { kind: 'dsh-session' | 'execution'; id: string }
  }>
  readTranscript(context: ExecutionReadContext, ticketId: string, cursor?: string): Promise<TranscriptPage>
  readPromptBindings(context: ExecutionReadContext, ticketId: string): Promise<PromptBinding[]>
  // current 取实际生效绑定；历史版本仅允许当前或曾经绑定版本，控制端按原规则授权。
  readPromptVersion(context: ExecutionReadContext, revision: 'current' | string): Promise<{ revision: string; body: JsonValue }>
}

// 只用于旧资源兼容，DSH 实现原样渲染；不经通用消息过滤/排序重建旧下标。
export interface LegacyExecutionResourcePort {
  readTranscriptIndex(context: ExecutionReadContext, ticketId: string): Promise<string>
  readMessage(context: ExecutionReadContext, ticketId: string, legacyIndex: number): Promise<JsonValue>
  readModelRetry(context: ExecutionReadContext, ticketId: string): Promise<JsonValue>
}

export interface ExecutionDriver<Ticket, Assignment, Accepted> {
  readonly kind: 'embedded-dsh' | 'hosted-agent'
  readonly reader: ExecutionReadPort
  prepare(ticket: Ticket, accepted: Accepted): Ticket
  start(ticket: Ticket, assignment: Assignment): void
  deliver(ticket: Ticket, assignment: Assignment): void
  stop(ticket: Ticket, assignment: Assignment, reason: string): void
  install(): void
  resume(): void
  activeCount(): number
  shutdown(): Promise<void>
  dispose(): void
}

export interface RecoveryObservation {
  ref: AttemptRef
  disposition: 'still-running' | 'terminal' | 'native-resumable' | 'needs-context-rebuild' | 'orphaned' | 'unknown'
  observation: AttemptObservation
  evidence: string[]
}

export interface ExecutionGateway {
  dispatch(command: ExecutionCommand): Promise<CommandReceipt>
  inspect(ref: AttemptRef): Promise<AttemptObservation>
  readEvents(ref: AttemptRef, afterSeq: number, limit: number): Promise<EventPage>
  // 严格只观察，不 spawn、不 submit、不恢复执行，也不重新 invoke 工具。
  reconcile(ref: AttemptRef): Promise<RecoveryObservation>
  readTranscript(ref: AttemptRef, cursor?: string): Promise<TranscriptPage>
}

export interface HumanQuestion {
  key: string
  question: string
  options?: Array<{ id: string; label: string }>
  askedBy?: string
}

export interface WorkerReport {
  state: 'progress' | 'ready' | 'blocked' | 'failed' | 'dropped'
  summary: string
  human_action?: string | null
  human_action_options?: Array<{ id: string; label: string }>
  human_actions?: HumanQuestion[] | null
  question_for_trigger_id?: string
  reply_to_trigger_id?: string
  pr_number?: number | null
}

export type WorkerControlCall = {
  callId: string
  turnId?: string
} & (
  | { kind: 'tool'; name: string; arguments: JsonValue }
  | { kind: 'approval'; category: 'command' | 'file' | 'other'; description: string; details: JsonValue }
)

export type ControlRequest = WorkerControlCall & {
  version: 1
  ref: AttemptRef
  deadline: Timestamp
}

// 宿主进程内受信任上下文；不序列化给 Agent，不为旧 DSH 补造 attempt/fence。
export type WorkerCallContext =
  | { kind: 'embedded-dsh'; profileId: string; ticketId: string; sessionId: string; assignmentId?: string }
  | { kind: 'agent-host'; ref: AttemptRef; bindingId: string; deadline: Timestamp }

export type ControlResponse = { callId: string } & (
  | { state: 'ok'; result: JsonValue }
  | { state: 'denied' | 'error' | 'cancelled' | 'unknown'; error: ExecutionError }
)

export type ControlCompletionReceipt = { callId: string } & (
  | { state: 'recorded' | 'duplicate'; responseDigest: Digest }
  | { state: 'rejected'; reason: 'conflict' | 'revoked' | 'expired'; error: ExecutionError }
)

export interface ToolService {
  // 外部路径：signal 仅为调用端取消，叠加服务端 Attempt/Assignment/lease 撤销信号。
  // 外部路径 await 后与提交前重验，撤销后持久化 cancelled/unknown；DSH 沿用原校验。
  invoke(context: WorkerCallContext, binding: ToolBinding, call: WorkerControlCall, signal: AbortSignal): Promise<ControlResponse>
}

export interface AgentHostServices {
  emit(event: { localEventId: string; payload: ExecutionEventPayload; nativeEventId?: string }): Promise<void>
  controlCall(request: ControlRequest, signal: AbortSignal): Promise<ControlResponse>
}

export interface AgentOpenSpec {
  ref: AttemptRef
  runtime: AgentRuntime
  workspace: WorkspaceBinding
  spec: StartSpec
}

export interface AgentSession {
  submit(turn: ExecutionTurn, signal: AbortSignal): Promise<InputReceipt>
  cancel(reason: string, deadline: Timestamp): Promise<AttemptObservation>
  inspect(): Promise<AttemptObservation>
  close(): Promise<void>
}

export interface AgentAdapter {
  describe(): AgentProvider
  probe(runtime: AgentRuntime, signal: AbortSignal): Promise<RuntimeProbe>
  open(spec: AgentOpenSpec, services: AgentHostServices, signal: AbortSignal): Promise<AgentSession>
  // 只读探测；故障后的实际续跑走新 Attempt 的 open + continuity。
  inspectRecovery?(spec: AgentOpenSpec, observation: AttemptObservation, signal: AbortSignal): Promise<RecoveryObservation>
  // 可选接管现存运行：先持久化授权 intent；不 spawn、不 submit、不新增 turn。
  reattach?(spec: AgentOpenSpec, observation: AttemptObservation, services: AgentHostServices, signal: AbortSignal): Promise<AgentSession>
}

export interface AgentRegistry {
  get(providerId: string, connection: AgentConnection): AgentAdapter | undefined
  list(): AgentProvider[]
}

export interface ObjectChunk {
  ref: ObjectRef
  offset: number
  dataBase64: string
  final: boolean
}

export interface NodeObjectPort {
  putChunk(chunk: ObjectChunk): Promise<{ ref: ObjectRef; acceptedThrough: number; verified: boolean }>
  readChunk(ref: ObjectRef, offset: number, limit: number): Promise<ObjectChunk>
}

export interface RemoteHello {
  versions: Array<{ major: number; minor: number }>
  selectedVersion: { major: number; minor: number }
  node: ExecutionNode
  features: Array<'event-replay' | 'ownership-lease' | 'control-calls' | 'objects'>
}

export type RemoteMethods = {
  'node.describe': { params: { versions: Array<{ major: number; minor: number }> }; result: RemoteHello }
  'run.command': { params: ExecutionCommand; result: CommandReceipt }
  'run.inspect': { params: { ref: AttemptRef }; result: AttemptObservation }
  'run.events': { params: { ref: AttemptRef; afterSeq: number; limit: number }; result: EventPage }
  'run.reconcile': { params: { ref: AttemptRef }; result: RecoveryObservation }
  'run.transcript': { params: { ref: AttemptRef; cursor?: string }; result: TranscriptPage }
  'lease.renew': { params: { ref: AttemptRef; lease: OwnershipLease }; result: { lease: OwnershipLease } }
  'control.read': { params: { ref: AttemptRef; afterSeq: number; limit: number }; result: { firstAvailableSeq: number; throughSeq: number; hasMore: boolean; calls: Array<{ seq: number; request: ControlRequest }> } }
  'control.complete': { params: { ref: AttemptRef; response: ControlResponse }; result: ControlCompletionReceipt }
  'object.put': { params: ObjectChunk; result: { ref: ObjectRef; acceptedThrough: number; verified: boolean } }
  'object.read': { params: { ref: ObjectRef; offset: number; limit: number }; result: ObjectChunk }
}

export type RemoteRequest<Method extends keyof RemoteMethods> = {
  version: { major: number; minor: number }
  requestId: string
  nodeId: string
  expectedIncarnation?: string
  method: Method
  params: RemoteMethods[Method]['params']
}

export type RemoteResponse<Method extends keyof RemoteMethods> = {
  requestId: string
  nodeIncarnation: string
} & (
  | { ok: true; result: RemoteMethods[Method]['result'] }
  | { ok: false; error: ExecutionError }
)

export interface RemoteNodePort {
  request<Method extends keyof RemoteMethods>(request: RemoteRequest<Method>): Promise<RemoteResponse<Method>>
}
