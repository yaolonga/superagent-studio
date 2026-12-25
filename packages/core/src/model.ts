/** Domain model of a proactive agent: the concepts and their invariants, independent of any source, policy, or executor. */
import type { Reason } from './reasons.js'
import type { AttentionOption } from './interaction/model.js'

/** Actor identity in the source's own vocabulary; Policy decides which actors may originate work on that Source. */
export interface ActorRef { source: string; id: string }
/** Thread identity; the rule that derives `id` from a native event belongs to the source. */
export interface ThreadRef { source: string; id: string }
/** Write-only address on a thread; the address format belongs to the source. */
export interface ChannelRef { source: string; thread: string; address: Record<string, string> }

/** Stable key of a thread across the whole domain. */
export const threadKey = (ref: ThreadRef): string => `${ref.source}:${ref.id}`
/**
 * Normalizes valid timestamps to `Date#toISOString` form so stored timestamps compare lexicographically in memory and SQL;
 * values that do not parse as a timestamp are returned unchanged.
 */
export function isoTime(value: string): string {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : value
}

/** One immutable event produced by a source. `text` and `meta` are untrusted external data. */
export interface Trigger {
  id: string
  source: string
  /** Every thread the trigger belongs to; the first (`threads[0]`) is the primary thread that hosts its evaluation. */
  threads: ThreadRef[]
  actor: ActorRef
  /** Source-declared: the event was written by a person rather than a bot, CI, or this agent. */
  human: boolean
  /** Source-declared: the sender addressed the agent, by mentioning it or in a direct message to it. */
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  channel?: ChannelRef
  url?: string
  /** Source-native details for adapters; the core never interprets them. */
  meta: Record<string, unknown>
}

/** Where a trigger went after intake; it grants nothing, but decides who decides a person's follow-up (see `followupOwners`). */
export interface TriggerDisposition {
  /** Rejected by the source scope filter before entering the domain, for the Source's reason. */
  filtered?: Reason
  evalId?: string
  decisionId?: string
  /**
   * The tickets it reached, by subscription fan-out or attached by the main Session; a ticket that ended or could not resume
   * without its worker taking it up no longer counts.
   */
  fanout: string[]
  /** The tickets of `fanout` it reached only on a Thread their Executor follows for context, which makes it none of theirs. */
  context?: string[]
  /** A person, or the main Session for a message no ticket decides, sent it to Eval again; a hand-back does not set it. */
  requeued?: true
  /** The tickets whose Executor handed it back as beyond the ticket, each once, with why; it goes to Eval once none decides it. */
  handbacks?: { ticketId: string; reason: string; at: string }[]
  /** The tickets whose Executor acknowledged it or answered it, taking it up as within the ticket. */
  acked?: string[]
  at: string
}
/** What deciding a follow-up's owners reads: the stored tickets, Threads and dispositions, as the Store and the core keep them. */
export interface FollowupRecords {
  tickets: { get(id: string): Ticket | undefined }
  threads: { get(key: string): Thread | undefined }
  triggers: { disposition(id: string): TriggerDisposition | undefined }
}
/**
 * The tickets whose worker decides a person's follow-up: those it reached on their own Threads that can still decide it
 * and did not hand it back. A ticket can while it is live, also once a person dropped its Subscription to the Thread, and
 * while it is ended, not by a person, with the Trigger waiting to resume it. None once a person sent it to Eval, or while
 * an Eval holds it, which an earlier version may have queued. While a ticket owns it, the message goes to no Eval, and the
 * main Session may only stop the work on it.
 */
export function followupOwners(trigger: Pick<Trigger, 'id' | 'human' | 'threads'>, records: FollowupRecords): string[] {
  if (!trigger.human) return []
  const disposition = records.triggers.disposition(trigger.id)
  if (!disposition || disposition.requeued) return []
  // The disposition alone rules most messages out, so a Thread or a ticket is read only for one that may have an owner.
  const returned = new Set(disposition.handbacks?.map(item => item.ticketId))
  const reached = disposition.fanout.filter(id => !returned.has(id) && !disposition.context?.includes(id))
  if (!reached.length || records.threads.get(threadKey(trigger.threads[0]!))?.evaluating?.triggerIds.includes(trigger.id)) return []
  return reached.filter(id => {
    const ticket = records.tickets.get(id)
    return !!ticket && (liveTicket(ticket) || (ticket.ended?.by !== 'human'
      && ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === trigger.id && ticket.undelivered.includes(input.id))))
  })
}
/**
 * Whether a Decision settled what a person's message asks for: a stop on it, taken or refused, decides only that ticket's
 * work, routing it to a ticket leaves it to that ticket's worker, and an unavailable one decided nothing.
 */
export const settled = (decision: Pick<Decision, 'kind' | 'reason'>): boolean => !['stop', 'unavailable'].includes(decision.kind)
  && !decision.reason.some(reason => ['stopNotExplicit', 'stopUnknown', 'routed'].includes(reason.code))

export type Strength = 'explicit' | 'inferred'
/** The cells of a receiving scope's row in the admission table, by whether the sender is listed and addresses the agent. */
export type AdmissionCell = 'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed'
/**
 * Whether proactive candidates are assessed and accepted (`auto`), still assessed so Decisions record what they would accept
 * (`would_accept`) without accepting (`observe`), or not admitted (`off`).
 */
export type AcceptMode = 'off' | 'observe' | 'auto'
/** Where a Mandate's Trigger was received: its Source, its receiving scope as the Source recorded it, and its admission row. */
interface Received { source?: string; scope?: Record<string, unknown>; row?: string }
/**
 * How the gate admitted the Trigger a Mandate came from, which `revalidate` re-checks (see `docs/002`):
 * - `addressed`: a sender on the Source's list addressed the agent;
 * - `followup`: a message on a Thread that has tickets;
 * - `admission`: the cell of the receiving scope's admission row; `observation` when it made an inferred candidate under
 *   an accept mode;
 * - `listed`: accepted before Mandates recorded their basis, from a sender who must still be on the list; `authority` is
 *   what an earlier version recorded instead.
 * `sender` names the allowed sender at acceptance time, and `rules` the rules an assessment matched.
 */
export type MandateBasis = Received & { sender?: string; rules?: string[] } & (
  | { via: 'addressed'; addressed: 'mention' | 'direct' }
  | { via: 'followup'; authority?: string }
  | { via: 'admission'; cell: AdmissionCell; addressed?: 'mention' | 'direct'; observation?: { mode: AcceptMode } }
  | { via: 'listed'; addressed?: 'mention' | 'direct'; observation?: { mode?: AcceptMode }; authority?: string }
  /** A message of a bot on its Source's bot list: an inferred candidate at most, never an explicit request or a stop. */
  | { via: 'bot'; addressed?: 'mention' | 'direct'; observation: { mode: AcceptMode } }
)

/** Immutable authorization produced by an accept decision; execution is bounded by it and it never changes. */
export interface Mandate {
  strength: Strength
  policyVersion: string
  /** How the gate admitted it, for re-validation and audit. */
  basis: MandateBasis
  actor: ActorRef
  scope: string
}

/** Active trigger evaluation on a thread; at most one exists per thread. */
export interface Evaluation {
  id: string
  threadKey: string
  triggerIds: string[]
  /** The admissible Trigger that gave the batch its strength, which a ticket the Eval starts takes as its origin. */
  primary?: string
  strength: Strength
  /** Actor and gate basis of the strongest admissible trigger; they seed the mandate on accept. */
  actor: ActorRef
  basis: MandateBasis
  policyVersion: string
  startedAt: string
  /** Timestamp when the candidate reached the assessor's Session; it cannot expire before, and its deadline counts from then. */
  delivered?: string
  /** Expiration timestamp, counted from delivery (or from start until delivered); a processing pause shifts it forward by the pause duration. */
  deadline: string
  /** Timestamp when processing pause began; resuming shifts `deadline` forward by the pause duration; cleared on resume. */
  pausedAt?: string
}

/** Thread aggregate: consistency boundary of eval, holder of subscriptions and decision history. */
export interface Thread {
  key: string
  ref: ThreadRef
  createdAt: string
  /** Time of the newest trigger on the thread. */
  lastAt?: string
  /** Tickets subscribed to this thread; live ones receive every trigger as context through fan-out. */
  subscriptions: string[]
  /**
   * The subscribed tickets whose Executor follows the thread for read-only context, such as an Issue or another pull request
   * it found: its messages reach them, but grant nothing, and a person's message there resumes none of them that ended.
   */
  context?: string[]
  /** Keys of threads that shared a trigger with this one; context only. */
  correlated: string[]
  /** Triggers waiting for the next eval (debounce buffer). */
  pending: string[]
  evaluating?: Evaluation
  /** How many Evals of its queued Triggers expired in a row, each of which queued them again; a Decision clears it. */
  expired?: number
  /**
   * Source-native attributes needed by channels or readers (for example a Feishu thread id). Its Source may also describe
   * the thread for people: `label`, a display name, and `facts`, a {@link ThreadFacts} map.
   */
  meta: Record<string, unknown>
}
/** Text in both interface languages, or the same text in both. */
export type Text = string | { zh: string; en: string }
/** One fact a Source states about its thread, such as an issue number or a CI result; `problem` marks one that needs a person. */
export interface ThreadFact { label?: Text; value: Text; problem?: true }
/** A thread's facts by id, ordered for display; each writer owns its fact ids. */
export type ThreadFacts = Record<string, ThreadFact>

export type DecisionKind = 'ignore' | 'accept' | 'reopen' | 'stop' | 'unavailable'
/** Outcome of one eval, recorded on the thread. */
export interface Decision {
  id: string
  evalId: string
  threadKey: string
  triggerIds: string[]
  policyVersion: string
  at: string
  kind: DecisionKind
  /** Why, by code: one reason, or one for each Trigger of the batch it concerns. */
  reason: Reason[]
  strength: Strength
  ticketId?: string
  mandate?: Mandate
  /** Assessor-supplied audit data (rule assessments, direction, evidence). */
  audit?: Record<string, unknown>
  /** A person dismissed the problem an unavailable Decision shows. */
  dismissed?: true
}

export type AssignmentState = 'pending' | 'running' | 'ended'
/**
 * What an Assignment reports: work is in progress (`progress`), its worker waits for a Trigger (`waiting`), a result is
 * ready (`ready`), a person must act to unblock or recover it (`blocked` or `failed`), or nothing is left to do (`dropped`).
 */
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
/** Worker claims about requested outcomes. The reviewer independently checks their evidence. */
export interface RequirementCheck {
  key: string
  requirement: string
  status: 'pending' | 'done' | 'blocked' | 'withdrawn'
  evidence?: string
  /** One-based position in the ticket's original acceptance criteria. */
  criterion?: number
  withdrawalTriggerId?: string
}
/** Binding between a ticket and one executor instance. */
export interface AssignmentReport {
  state: ReportState
  summary: string
  at: string
  version?: string
  /** Host-owned evidence frozen when the worker submits this ready version. Origin Triggers have no TicketInput. */
  assignmentId?: string
  turnId?: string
  originTriggerIds?: string[]
  coveredInputIds?: string[]
  /** Frozen for this ready version, independent of subsequent progress. */
  coverage?: RequirementCheck[]
  /** Question answered by this ready version. Its answer follows the same review decision. */
  answerTo?: string
  artifactIds?: string[]
  commitSha?: string
  /** Forge identity observed by the host at submission, independent of the worker's commit claim. */
  pullNumber?: number
  pullHead?: string
}

export interface Assignment {
  id: string
  state: AssignmentState
  createdAt: string
  startedAt?: string
  endedAt?: string
  endedReason?: string
  report?: AssignmentReport
  /** Immutable ready reports and their evidence, including ones replaced by rework. */
  readyReports?: AssignmentReport[]
  /** When Inputs last reached the worker; one at or after `report.at` means the worker has been busy with Inputs since that report. */
  deliveredAt?: string
  /** Native execution turn, or the local turn shared by steps until the worker becomes idle. */
  turnId?: string
  /** An explicit disposition released a held ready report. Cleared by the next delivery or report. */
  followupsResolved?: boolean
  /** A PR closed before the worker could decide a follow-up. Never send the old result after that handoff. */
  withheldReportVersion?: string
  /** Automatic idle is a worker status. Retain the ready version until the pending follow-up is classified. */
  heldReportVersion?: string
  /**
   * When a turn of its worker last ended with nothing left to run for it and nothing waiting for it: what its Session took
   * into a step before, the worker read.
   */
  idleAt?: string
}

export type TicketInput =
  /** A Trigger on one of its Threads, or attached to it; `human` when a person wrote it. */
  | { id: string; kind: 'trigger'; triggerId: string; at: string; note?: string; human?: true
    /** It reached the ticket only on a Thread its Executor follows for context. */
    context?: true
    /**
     * When the worker's Session took the message that carried it into a step, from which its model reads it; `null` while
     * it waits in the Session. One delivered before reads were recorded has none, and counts as read from `deliveredAt`.
     */
    readAt?: string | null
    readTurnId?: string
    /** Only a person's messages on this ticket's own threads can change its result. */
    disposition?: 'pending' | 'accepted' | 'unaffected' | 'handed-back' | 'released'
    dispositionAt?: string
    dispositionReason?: string
    /** Resolved on a previous completion, or a context copy superseded by a formal request. */
    resolvedAt?: string
    /** The Assignment it was last delivered to. */
    deliveredTo?: string
    /** First delivery to this assignment. Further deliveries must not postpone the unread deadline. */
    deliveredAt?: string }
  /** The Policy changed in a way that bears on the ticket, as `effect` says; Inputs written before effects have none. */
  | { id: string; kind: 'policy-changed'; from: string; to: string; at: string; effect?: PolicyEffect }
  /** A Decision reopened the ticket; written before ended tickets resumed on their own. */
  | { id: string; kind: 'reopen'; decisionId: string; at: string }
  /** A human's message on one of its Threads resumed the ended ticket under its unchanged Mandate. */
  | { id: string; kind: 'resumed'; triggerId: string; at: string }
  | { id: string; kind: 'text'; text: string; at: string }
  /** A fact the main Session gave the ticket from other work: context, which asks for nothing and grants nothing. */
  | { id: string; kind: 'note'; text: string; at: string }

/** Only these Inputs can acquire a first read receipt on the running Assignment, including during recovery. */
export function awaitsInputRead(input: Extract<TicketInput, { kind: 'trigger' }>, assignmentId: string): boolean {
  return !input.resolvedAt && !input.readAt && (!input.deliveredTo || input.deliveredTo === assignmentId)
}

/**
 * How a Policy change bears on a ticket: the rules it was accepted under that changed, with their instruction now, or no
 * longer apply; `proactive: false` once inferred work is no longer accepted, as when the accept mode leaves `auto`; and
 * `requesterAllowed: false` once the sender it is for, `requester`, a person or a bot, may no longer start work there.
 */
export interface PolicyEffect {
  rules?: { id: string; name: string; change: 'changed' | 'disabled'; instruction?: string }[]
  proactive?: false
  requesterAllowed?: false
  requester?: ActorRef
}

export type TicketEndBy = 'executor' | 'human'
/** How a ticket ended: with its result, with its pull request merged or closed unmerged, with nothing to do, or stopped by a person. */
export type TicketOutcome = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'
/** A question for a person; `triggerId` is the human message that raised it, whose conversation it goes back to. */
export interface Attention {
  id: string; question: string; triggerId?: string; at?: string
  key?: string; options?: AttentionOption[]; assignmentId?: string; policyVersion?: string
}
/** The host binds the reviewer. Pending and legacy records have no recorded identity. */
export interface TicketReview {
  state: 'pending' | 'approved' | 'rejected'
  at: string
  reviewer?: 'panel' | 'main'
  note?: string
  reportVersion?: string
  /** Fingerprint independently revalidated by the host at approval time, when required. */
  evidenceFingerprint?: string
}
import type { RouteExclusion } from '@superagent-studio/contracts/eligibility'
export type { RouteExclusion }
/** A bounded dispatch snapshot. Never store prompts, model output, raw probe results or provider errors here. */
export interface DispatchTrace {
  /** Time waiting for earlier decisions or a free routing slot, before dispatch planning. */
  queueMs?: number
  elapsedMs: number
  /** Time inside the selector model call, included in elapsedMs when a model was consulted. */
  modelMs?: number
  sources: string[]
  strength: Strength
  requireImages: boolean
  assessor?: { source: 'configured' | 'inherited'; provider: string; model: string; reasoningEffort?: string }
  candidates: Array<{ targetId: string; providerId?: string; nodeId: string; excluded?: RouteExclusion; lost?: RouteExclusion }>
}
/** Profile-scoped execution target frozen for this Ticket; separate from its Mandate and authorization. */
export interface TicketExecutionRoute {
  targetId: string
  kind: 'embedded-dsh' | 'hosted-agent'
  providerId?: string
  nodeId?: string
  policyVersion: string
  selectedBy: 'rule' | 'default' | 'policy'
  ruleId?: string
  ruleMatch?: { sources?: string[]; mandateStrength?: Strength }
  strategyInstruction?: string
  model?: string
  connection?: string
  nodeName?: string
  fallbackReason?: 'no-model' | 'no-candidates' | 'no-match' | 'evaluation-failed' | 'target-unavailable' | 'policy-changed'
    | 'evaluation-timeout' | 'model-unavailable' | 'output-truncated' | 'invalid-output' | 'invalid-target' | 'probe-timeout'
    | 'model-access-denied' | 'model-rate-limited'
  trace?: DispatchTrace
}
/** Ticket aggregate: an authorized work item with its assignments, channels, thread bindings, and inputs. */
export interface Ticket {
  id: string
  title: string
  decisionId: string
  mandate: Mandate
  /** The Channels of the messages it was accepted from, which its replies go to. */
  channels: ChannelRef[]
  /** When, by whom, and how the ticket ended, with a person's or the host's reason beyond the outcome; an open ticket has none. */
  ended?: { at: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  /** Open question for a person; cleared by the executor or when the ticket ends. */
  attention?: Attention
  /** Independently pending questions; `attention` projects the first for older readers. */
  attentions?: Attention[]
  /** Monotonic question revision prevents an old card becoming valid when identical wording is asked again. */
  attentionRevision?: number
  /** Orchestrator review gate state for the latest `ready` report. */
  review?: TicketReview
  reportReviews?: TicketReview[]
  /** Optional structured acceptance criteria set when accepting the ticket. */
  acceptanceCriteria?: string[]
  /** Latest complete checklist across assignments. Only a content change advances updatedAt. */
  coverage?: {
    items: RequirementCheck[]; updatedAt: string; assignmentId: string; revision?: number
    /** First eligible follow-up index since each item was declared or reinstated. Host-owned. */
    inputFloors?: Record<string, number>
  }
  assignments: Assignment[]
  inputs: TicketInput[]
  /** Inputs not yet handed to a running assignment. */
  undelivered: string[]
  /**
   * Threads a Source made the ticket follow, such as its pull requests': a `ready` report ends the ticket only once
   * `followsDone` holds; the close that makes it hold ends the ticket with that outcome unless its work has not finished (see
   * `Tickets.unfinished`), and then its next `ready` or `dropped` report ends it.
   */
  follows?: Follow[]
  /** Independent answers awaiting delivery. Ready answers live on the versioned report. */
  answers?: string[]
  createdAt: string
  updatedAt: string
  /** The Triggers it was accepted from: the one that started it, and the batch its Eval held. */
  origin: { triggerId: string; triggerIds: string[] }
  /** What its Executor chose: its short name, directory and assignment text. */
  execution?: Execution
  /** Immutable first-dispatch choice; follow-up Inputs and later Assignments stay with this target unless explicitly migrated. */
  executionRoute?: TicketExecutionRoute
  /** The latest failed delivery of an Input to its worker (with `since` tracking the start of consecutive failures), until a delivery succeeds. */
  delivery?: {
    error: string; at: string; since?: string
    /** A policy hold ends the current assignment. Only an authorized retry may release it. */
    authorization?: { state: 'revoked' | 'review'; reason: string; policyVersion: string }
  }
}
/**
 * A Thread a ticket follows, by its key: `own` when the ticket opened it, such as its own pull request, and when and how it
 * closed. `followsDone` holds once no Thread of its own is open, or, when the ticket has no `own` Thread, once every followed
 * Thread closed; the ticket then ends unless its work has not finished (see `Tickets.unfinished`).
 */
export interface Follow { thread: string; own: boolean; closed?: { at: string; outcome: 'merged' | 'closed' } }
/** Immutable identity of the repository an execution was accepted to work on, independent of its receiving Source. */
export interface ExecutionRepository { provider: 'github' | 'gitea'; baseUrl?: string; repository: string }
export interface Execution {
  name: string; directory: string; assignment: string
  /** Null marks legacy execution whose repository cannot be established safely; it must not resume automatically. */
  repositoryOrigin?: ExecutionRepository | null
  /** Frozen base branch selected when this hosted execution was accepted. */
  baseBranch?: string
  /** Immutable delivery branch for remote hosted execution. */
  headBranch?: string
  /** Non-secret commit identity selected by the control plane for the execution workspace. */
  gitIdentity?: { name: string; email: string }
}

/** Whether a ticket is open: it has not ended. */
export const liveTicket = (ticket: Pick<Ticket, 'ended'>): boolean => !ticket.ended
/** How a ticket ended. */
export const ticketOutcome = (ticket: Pick<Ticket, 'ended'>): TicketOutcome | undefined => ticket.ended?.outcome
export const runningAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.find(assignment => assignment.state === 'running')
/**
 * Whether a Trigger reached a ticket: it started the ticket, came to it as an Input, or is on a Thread the ticket subscribes
 * to; with `context` false, not a Thread the ticket follows only for context, where its worker may read but not write.
 */
export function reached(ticket: Ticket, trigger: Trigger, thread: (key: string) => Thread | undefined, context = true): boolean {
  if (ticket.origin.triggerId === trigger.id) return true
  const input = ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === trigger.id)
  return trigger.threads.some(ref => {
    const current = thread(threadKey(ref))
    return current?.subscriptions.includes(ticket.id) === true && (context || !current.context?.includes(ticket.id))
  }) || (input && (context || !trigger.threads.every(ref => thread(threadKey(ref))?.context?.includes(ticket.id))))
}
export const latestAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.at(-1)
/** The latest report any of a ticket's Assignments made, which is what the ticket last said. */
export const latestReport = (ticket: Pick<Ticket, 'assignments'>): Assignment['report'] => ticket.assignments.findLast(assignment => assignment.report)?.report
export function heldReport(assignment?: Assignment): AssignmentReport | undefined {
  if (!assignment?.heldReportVersion || assignment.report?.state !== 'waiting') return
  return assignment.readyReports?.findLast(report => report.version === assignment.heldReportVersion)
}
export type HumanInput = Extract<TicketInput, { kind: 'trigger' }>
/** The reportable set is captured before any asynchronous PR lookup. Delivery alone does not prove consumption. */
export function reportableInputIds(ticket: Ticket): string[] {
  const assignment = latestAssignment(ticket)
  const waiting = new Set(ticket.undelivered)
  return ticket.inputs.flatMap(input => input.kind === 'trigger' && input.human && !input.context
    && !input.resolvedAt && !waiting.has(input.id) && !!assignment && input.deliveredTo === assignment.id && !!input.readAt
    && input.disposition !== 'handed-back' && input.disposition !== 'unaffected' && input.disposition !== 'released' ? [input.id] : [])
}
/** Historical reports predate input snapshots. Reproduce their old read-before-report rule once, then carry that coverage forward. */
export function legacyCoveredInputIds(ticket: Ticket): string[] {
  const reports = ticket.assignments.flatMap(assignment => [assignment.report, ...assignment.readyReports ?? []]
    .filter((report): report is AssignmentReport => !!report && report.state === 'ready' && !report.coveredInputIds)
    .map(report => ({ assignment, report })))
  if (!reports.length) return []
  const waiting = new Set(ticket.undelivered)
  return ticket.inputs.flatMap(input => {
    if (input.kind !== 'trigger' || !input.human || input.context || input.disposition || input.resolvedAt || waiting.has(input.id)
      || input.readAt === null || (!input.readAt && !input.deliveredAt)) return []
    const inputAt = Date.parse(input.at), readAt = Date.parse(input.readAt ?? input.deliveredAt!)
    const deliveredAt = input.deliveredAt === undefined ? undefined : Date.parse(input.deliveredAt)
    if (!Number.isFinite(inputAt) || !Number.isFinite(readAt) || (deliveredAt !== undefined && !Number.isFinite(deliveredAt))) return []
    const matched = reports.some(({ assignment, report }) => {
      const reportAt = Date.parse(report.at), createdAt = Date.parse(assignment.createdAt)
      const endedAt = assignment.endedAt === undefined ? undefined : Date.parse(assignment.endedAt)
      if (!Number.isFinite(reportAt) || !Number.isFinite(createdAt) || (endedAt !== undefined && !Number.isFinite(endedAt))) return false
      if (report.assignmentId && report.assignmentId !== assignment.id) return false
      // A legacy ready report covers only inputs that had already arrived and been read before that report.
      // Strict ordering leaves same-timestamp records unresolved because they have no provable order.
      if (inputAt >= reportAt || readAt >= reportAt || (deliveredAt !== undefined && deliveredAt >= reportAt)) return false
      if (readAt < createdAt || (endedAt !== undefined && readAt > endedAt) || reportAt < createdAt
        || (endedAt !== undefined && reportAt > endedAt)) return false
      if (input.readTurnId && report.turnId && input.readTurnId !== report.turnId) return false
      if (input.deliveredTo) return input.deliveredTo === assignment.id

      // Older records without deliveredTo can be migrated only when their read time falls in one unambiguous Assignment.
      const owners = ticket.assignments.filter(item => {
        const start = Date.parse(item.createdAt), end = item.endedAt === undefined ? undefined : Date.parse(item.endedAt)
        return Number.isFinite(start) && start <= readAt && (end === undefined || (Number.isFinite(end) && readAt <= end))
      })
      return owners.length === 1 && owners[0]?.id === assignment.id
    })
    return matched ? [input.id] : []
  })
}
/** Ready versions are cumulative. The last snapshot of each Assignment already includes its earlier versions. */
export function priorCoveredInputIds(ticket: Ticket): Set<string> {
  const covered = new Set(legacyCoveredInputIds(ticket))
  for (const assignment of ticket.assignments) {
    const snapshot = assignment.report?.coveredInputIds ?? assignment.readyReports?.findLast(report => report.coveredInputIds)?.coveredInputIds
    for (const id of snapshot ?? []) covered.add(id)
  }
  return covered
}
/** Inputs that still need a decision or a fresh report. Older reports lack a snapshot, so use their historical read facts. */
export function uncoveredInputs(ticket: Ticket): HumanInput[] {
  const covered = priorCoveredInputIds(ticket)
  return ticket.inputs.filter((input): input is HumanInput => {
    if (input.kind !== 'trigger' || !input.human || input.context || input.resolvedAt || input.disposition === 'handed-back'
      || input.disposition === 'unaffected' || input.disposition === 'released') return false
    return !covered.has(input.id)
  })
}
/** Pending input can prove unrelated. Once the worker takes up a change, only a new ready version can cover it. */
export function reportFreshness(ticket: Ticket): 'current' | 'pending' | 'superseded' {
  const assignment = latestAssignment(ticket), report = assignment?.report
  if (report?.assignmentId && report.assignmentId !== assignment?.id) return 'superseded'
  if (assignment?.withheldReportVersion && (!report?.version || report.version === assignment.withheldReportVersion)) return 'superseded'
  const open = uncoveredInputs(ticket)
  if (open.some(input => input.disposition === 'accepted')) return 'superseded'
  return open.length ? 'pending' : 'current'
}
/** One decision per ready report, whether or not it includes artifacts. */
export function canReviewReport(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report
  return liveTicket(ticket) && report?.state === 'ready' && reportFreshness(ticket) === 'current'
    && (!ticket.review || (ticket.review.state === 'pending' && ticket.review.reportVersion === report.version))
}
/** Earlier releases ended some tickets on PR close before the panel could approve their report. */
export function canApproveClosedReport(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report
  return ticket.ended?.by === 'executor' && (ticket.ended.outcome === 'merged' || ticket.ended.outcome === 'closed')
    && report?.state === 'ready' && !!report.version && ticket.review?.state === 'pending' && ticket.review.reportVersion === report.version
    && reportFreshness(ticket) === 'current'
}
/** A follow closing and a result being sent must respect the same review decision. */
export function reviewBlocksResult(ticket: Ticket): boolean {
  const review = ticket.review, assignment = latestAssignment(ticket)
  return !!review && (review.state !== 'approved' || review.reportVersion !== (heldReport(assignment) ?? assignment?.report)?.version)
}
/** Check again at delivery time in case a newer report or a stop overtook the queued message. */
export function canDeliverResult(ticket: Ticket): boolean {
  if (reviewBlocksResult(ticket) || reportFreshness(ticket) !== 'current') return false
  if (ticket.coverage && (latestAssignment(ticket)?.report?.state !== 'ready' || !latestAssignment(ticket)?.report?.coverage?.length)) return false
  const outcome = ticketOutcome(ticket)
  const ready = latestAssignment(ticket)?.report?.state === 'ready'
  return outcome === 'merged' || outcome === 'completed' || outcome === 'dropped'
    || (ready && (liveTicket(ticket) || (outcome === 'closed' && ticket.review?.state === 'approved')))
}
/**
 * Until when a ticket's worker had a turn to read what reached it: its latest report, but a progress report when `progress`
 * is false, or the end of its latest turn, whichever is later.
 */
export function readUntil(ticket: Pick<Ticket, 'assignments'>, progress = true): string {
  const report = ticket.assignments.findLast(assignment => assignment.report && (progress || assignment.report.state !== 'progress'))?.report
  return [report?.at ?? '', ...ticket.assignments.map(assignment => assignment.idleAt ?? '')].reduce((a, b) => a > b ? a : b)
}
/**
 * Whether a ticket waits for a person: its latest Assignment reported blocked or failed, and no person's message reached it
 * since. A later report that is neither, a person's message, or a retry, which starts a new Assignment, lifts it.
 */
export function waitsForPerson(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report
  if (report?.state !== 'blocked' && report?.state !== 'failed') return false
  return !ticket.inputs.some(input => input.kind === 'trigger' && input.human && !input.context && input.at > report.at)
}
