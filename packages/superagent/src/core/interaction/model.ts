import type { Trigger } from '../model.ts'

/** A finite answer chosen by the human. Labels are data, never executable commands. */
export interface AttentionOption { id: string; label: string }
/** A complete list of independently pending questions uses stable keys to retain unchanged questions. */
export interface AttentionQuestion { key: string; question: string; options?: AttentionOption[]; askedBy?: string }
/** Transport-neutral description preserved by the outbox so adapters can render an interactive confirmation. */
export interface OutboundInteraction {
  ticketId: string
  attentionId: string
  assignmentId: string
  policyVersion: string
  question: string
  options: AttentionOption[]
}
export interface AnswerAttentionRequest {
  ticketId: string
  attentionId: string
  assignmentId: string
  optionId: string
  /** Authenticated source event; the core derives the answer text from the stored question and option. */
  trigger: Trigger
}
export interface AnswerAttentionResult {
  status: 'accepted' | 'duplicate' | 'stale' | 'forbidden'
  question?: string
  option?: AttentionOption
}
