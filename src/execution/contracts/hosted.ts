/** Stage 2 execution contracts: hosted agent runs, attempts, commands, events, recovery, and tool control calls. */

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
  capabilities?: ExecutionCapabilities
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

export interface ExecutionError {
  code: string
  message: string
  phase: 'configuration' | 'prepare' | 'start' | 'input' | 'tool' | 'observe' | 'stop' | 'recover'
  retryable: boolean
  providerCode?: string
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
  /** Monotonic ownership epoch for a Ticket/Run; sequential `exec resume` turns keep the same Attempt and fence. */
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

export type ContentBlock =
  | { kind: 'text'; text: string }
  | { kind: 'resource'; uri: string }
  | { kind: 'image'; path: string }

export interface ExecutionInput {
  id: string
  ticketSeq: number
  source: 'request' | 'followup' | 'context' | 'interaction-answer' | 'system-note'
  triggerId?: string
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

export interface ToolSchemaDescriptor {
  name: string
  description: string
  parameters: JsonValue
}

export interface ToolBinding {
  bindingId: string
  toolNames: string[]
  schemaRevision: string
  toolSchemas?: ToolSchemaDescriptor[]
}

export interface ExecutionBudget {
  maxTurnMs: number
  maxRunMs?: number
  maxTurns?: number
}

export interface ExecutionRun extends RunRef {
  target: ExecutionTarget
  createdAt: Timestamp
  configDigest: Digest
  currentAttemptId?: string
  conversation?: ConversationRef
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

export interface ExecutionAttempt extends AttemptRef {
  nodeIncarnation: string
  createdAt: Timestamp
  adapterVersion: string
  binaryVersion?: string
  observation: AttemptObservation
}

export interface StartSpec {
  target: ExecutionTarget
  effectiveConfigDigest: Digest
  runtimeOptions?: JsonValue
  workspace: WorkspaceBinding
  brief: ExecutionBrief
  requirements: CapabilityRequirements
  negotiated: ExecutionCapabilities
  tools: ToolBinding
  budget: ExecutionBudget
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

export type CommandExecutionStatus = 'accepted' | 'executing' | 'settled' | 'unknown' | 'failed' | 'rejected'

export interface CommandRecord {
  commandId: string
  attemptId: string
  kind: ExecutionCommand['kind']
  ordinal: number
  requestDigest: Digest
  status: CommandExecutionStatus
  receipt: CommandReceipt
  command?: ExecutionCommand
  error?: ExecutionError
  recordedAt: Timestamp
  updatedAt: Timestamp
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

export interface ArtifactRef {
  id: string
  kind: 'file' | 'commit' | 'pull-request'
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
  | { kind: 'user.input'; turnId: string; text: string; inputIds?: string[] }
  | { kind: 'turn.ended'; turnId: string; status: 'completed' | 'failed' | 'interrupted'; error?: ExecutionError }
  | {
      kind: 'progress'
      text: string
      nativeKind?: string
      turnId?: string
      itemId?: string
      tool?: {
        category: 'command' | 'mcp' | 'file' | 'search' | 'tool'
        name: string
        summary: string
        detail?: string
        output?: string
        status: 'running' | 'done' | 'error'
        exitCode?: number
      }
    }
  | { kind: 'result.candidate'; turnId: string; content: ContentBlock[] }
  | { kind: 'artifact'; artifact: ArtifactRef }
  | { kind: 'usage'; metricId: string; basis: 'delta' | 'cumulative'; tokens?: JsonValue }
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
  payload: ExecutionEventPayload
}

export interface EventPage {
  ref: AttemptRef
  firstAvailableSeq: number
  throughSeq: number
  hasMore: boolean
  events: ExecutionEvent[]
}

export interface RecoveryObservation {
  ref: AttemptRef
  disposition: 'still-running' | 'terminal' | 'native-resumable' | 'needs-context-rebuild' | 'orphaned' | 'unknown'
  observation: AttemptObservation
  evidence: string[]
}

export type HostedWorkerObservation =
  | { kind: 'agent-host'; attempts: AttemptObservation[] }

export interface ExecutionGateway {
  dispatch(command: ExecutionCommand): Promise<CommandReceipt>
  inspect(ref: AttemptRef): Promise<AttemptObservation>
  readEvents(ref: AttemptRef, afterSeq: number, limit: number): Promise<EventPage>
  reconcile(ref: AttemptRef): Promise<RecoveryObservation>
  readTranscript(ref: AttemptRef, cursor?: string): Promise<import('./index.ts').TranscriptPage>
  getCommand?(commandId: string): Promise<CommandRecord | undefined>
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
  invoke(context: WorkerCallContext, binding: ToolBinding, call: WorkerControlCall, signal: AbortSignal): Promise<ControlResponse>
}

export interface AgentHostServices {
  emit(event: { localEventId: string; payload: ExecutionEventPayload; nativeEventId?: string; occurredAt?: Timestamp }): Promise<void>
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
  inspectRecovery?(spec: AgentOpenSpec, observation: AttemptObservation, signal: AbortSignal): Promise<RecoveryObservation>
}

export interface AgentRegistry {
  get(providerId: string, connection: AgentConnection): AgentAdapter | undefined
  register(adapter: AgentAdapter): void
  list(): AgentProvider[]
}
