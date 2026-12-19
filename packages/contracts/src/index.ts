/** Stage 1 & 2 execution contracts: decouples domain/control plane from concrete DSH or external agent implementations. */
export type * from './hosted.js'
import type { HostedWorkerObservation } from './hosted.js'

export type ExecutionReadContext =
  | { kind: 'control'; subjectKey: string }
  | { kind: 'worker'; subjectKey: string; ticketId: string }

export type WorkerObservation =
  | { kind: 'embedded-dsh'; sessionId: string }
  | HostedWorkerObservation

export interface ExecutionInspection {
  execution: WorkerObservation
  modelWait?: Record<string, unknown>
  displayRef?: { kind: 'dsh-session' | 'execution'; id: string }
}

export interface TranscriptToolMeta {
  callId?: string
  category: 'command' | 'mcp' | 'file' | 'search' | 'tool'
  name: string
  summary: string
  detail?: string
  output?: string
  status: 'running' | 'done' | 'error'
  exitCode?: number
}

export interface TranscriptEntry {
  id: string
  at: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
  turnId?: string
  kind?: 'message' | 'reasoning' | 'tool' | 'turn-start' | 'turn-end' | 'warning'
  tool?: TranscriptToolMeta
}

export interface TranscriptPage {
  entries: TranscriptEntry[]
  nextCursor?: string
  total?: number
  hasEarlier?: boolean
}

export interface PromptBinding {
  revision: string
}

export interface ExecutionReadPort {
  inspect(context: ExecutionReadContext, ticketId: string): Promise<ExecutionInspection>
  readTranscript(context: ExecutionReadContext, ticketId: string, cursor?: string): Promise<TranscriptPage>
  readPromptBindings(context: ExecutionReadContext, ticketId: string): Promise<PromptBinding[]>
  readPromptVersion(context: ExecutionReadContext, revision: 'current' | string): Promise<{ revision: string; body: unknown }>
}

/** Compatibility read adapter preserving legacy DSH transcript indexing and model retry views without reconstructing them through normalized messages. */
export interface LegacyExecutionResourcePort {
  readTranscriptIndex(context: ExecutionReadContext, ticketId: string): Promise<string>
  readMessage(context: ExecutionReadContext, ticketId: string, legacyIndex: number): Promise<unknown>
  readModelRetry(context: ExecutionReadContext, ticketId?: string): Record<string, unknown>
  workerSessionRef(ticketId: string): string
}

export interface ExecutionDriver<TTicket, TAssignment, TAccepted> {
  readonly kind: 'embedded-dsh' | 'hosted-agent'
  readonly reader: ExecutionReadPort
  readonly legacyReader?: LegacyExecutionResourcePort
  /** Reads one specific attempt's transcript; drivers without per-attempt history omit it. */
  readAttemptTranscript?(ticketId: string, attemptId: string, cursor?: string): ReturnType<ExecutionReadPort['readTranscript']>
  prepare(ticket: TTicket, accepted: TAccepted): TTicket
  start(ticket: TTicket, assignment: TAssignment): void
  deliver(ticket: TTicket, assignment: TAssignment): void
  stop(ticket: TTicket, assignment: TAssignment, reason: string): void
  install(): void
  resume(): void | Promise<void>
  activeCount(): number
  shutdown(): Promise<void>
  dispose(): void
}
