/** What the Executor and its workers report about the Assignments that run tickets. */
import { randomUUID } from 'node:crypto'
import { UserError } from './errors.js'
import { heldReport, latestAssignment, latestReport, liveTicket, priorCoveredInputIds, reportableInputIds, reportFreshness, runningAssignment, uncoveredInputs } from './model.js'
import type { ReportState, RequirementCheck, Ticket } from './model.js'
import { EnginePart, type EngineOptions } from './part.js'
import type { Replies } from './replies.js'
import { automatic, type Tickets } from './tickets.js'
import { buildAttentions, pendingAttentions, setAttentions } from './interaction/pending.js'
import { nextCoverage } from './interaction/coverage.js'
import type { AttentionOption, AttentionQuestion } from './interaction/model.js'

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  state: ReportState
  summary: string
  /** Set only by the driver for an inferred idle transition. */
  idle?: boolean
  /** Captured by the host before awaiting anything. Never accepted verbatim from the worker. */
  assignmentId?: string
  turnId?: string
  coveredInputIds?: string[]
  acceptedInputIds?: string[]
  /** Explicit worker claim, checked against the host's delivered and read inputs. */
  processedTriggerIds?: string[]
  /** Complete worker-authored requirement checklist, with stable keys across reports and Assignments. */
  coverage?: RequirementCheck[]
  /** Revision read from ticket/<id>/coverage; prevents a stale worker from overwriting newer checklist changes. */
  coverageRevision?: number
  artifactIds?: string[]
  commitSha?: string
  /** Host-supplied only, after checking that the PR belongs to this ticket. */
  pullNumber?: number
  pullHead?: string
  /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
  question?: string | null
  /** Finite choices for `question`; omission means an open text question. */
  options?: AttentionOption[]
  /** Complete pending set of independently answerable questions; omitted preserves it, null clears it. */
  questions?: AttentionQuestion[] | null
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status. Do not send a chat or IM message just to announce the restart or resumption; normal task results and requests for human action are unchanged.'

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
  started(ticketId: string, assignmentId: string): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket || !ticket.undelivered.some(id => inputIds.includes(id))) return
    ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = this.now()
    const assignment = runningAssignment(ticket)!
    assignment.deliveredAt = ticket.updatedAt
    delete assignment.followupsResolved
    for (const input of ticket.inputs) {
      if (input.kind === 'trigger' && !input.resolvedAt && inputIds.includes(input.id)) {
        if (input.deliveredTo !== assignmentId || !input.deliveredAt) input.deliveredAt = assignment.deliveredAt
        input.readAt ??= null
        input.deliveredTo = assignmentId
      }
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
  read(ticketId: string, inputIds: string[], at = this.now(), turn?: { assignmentId: string; turnId: string }): void {
    const ticket = this.require(ticketId)
    const assignment = runningAssignment(ticket)
    if (!liveTicket(ticket) || !assignment || (turn && turn.assignmentId !== assignment.id)) return
    let changed = false
    for (const input of ticket.inputs) {
      if (input.kind === 'trigger' && !input.resolvedAt && inputIds.includes(input.id) && !input.readAt && (!input.deliveredTo || input.deliveredTo === assignment.id)) {
        assignment.turnId = turn?.turnId ?? assignment.turnId ?? randomUUID()
        input.readTurnId = assignment.turnId
        input.readAt = at
        changed = true
      }
    }
    if (!changed) return
    this.repo.tickets.save(ticket)
    const done = this.tickets.followsDone(ticket)
    if (done && latestReport(ticket)?.state === 'ready' && !this.tickets.unfinished(ticket, done.at)) {
      this.tickets.end(ticketId, 'executor', done.outcome, done.at)
    }
  }
  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const assignment = runningAssignment(ticket)!
    assignment.idleAt = this.now()
    delete assignment.turnId
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const at = this.now()
    const since = ticket.delivery?.since ?? ticket.delivery?.at ?? at
    ticket.delivery = { error: error.slice(0, 300), at, since }
    this.repo.tickets.save(ticket)
  }
  /**
   * Handles a running assignment interrupted by a host restart: restarts it with a recovery note unless its latest report is
   * `waiting`, `ready`, `blocked`, or `failed` and no input was delivered after that report, in which case it keeps its
   * session and flushes any waiting undelivered inputs.
   */
  interrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running || !this.tickets.checkAuthorization(ticket)) return
    const report = running.report
    const busy = !!running.deliveredAt && !!report && running.deliveredAt >= report.at && !running.followupsResolved
    const settled = !!report && ['waiting', 'ready', 'blocked', 'failed'].includes(report.state) && !busy
    if (!settled) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
    else if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
   * inputs, and ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`).
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer referencing a non-human or unreached trigger.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
    if ((report.question !== undefined && report.questions !== undefined) || (report.options !== undefined && !report.question)) throw new UserError('invalidAttention')
    if (report.questions?.length && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
    if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
    const person = (id: string, channel: boolean) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
    }
    if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
    if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) throw new UserError('unknownAssignment')
    if (assignment.state === 'ended' || (report.assignmentId && assignment.id !== report.assignmentId)) throw new UserError('assignmentEnded')
    const at = this.now()
    const version = report.state === 'ready' ? randomUUID() : undefined
    const seen = new Set(reportableInputIds(ticket))
    const supplied = new Set(report.coveredInputIds ?? seen)
    const accepted = new Set(report.acceptedInputIds ?? seen)
    const processed = new Set(report.processedTriggerIds)
    if (processed.size && (!version || [...processed].some(id => !ticket.inputs.some(input => input.kind === 'trigger'
      && input.triggerId === id && seen.has(input.id) && supplied.has(input.id))))) throw new UserError('inputNotDecidable')
    const coverage = nextCoverage(ticket, assignment.id, report, at, (triggerId, inputId) => {
      if (!seen.has(inputId) || !supplied.has(inputId) || !person(triggerId, false)) return false
      const input = ticket.inputs.find(item => item.id === inputId)
      return processed.has(triggerId) || (input?.kind === 'trigger' && input.disposition === 'accepted' && accepted.has(inputId))
    })
    const covered = version ? priorCoveredInputIds(ticket) : new Set<string>()
    if (version) {
      assignment.turnId = report.turnId ?? assignment.turnId ?? randomUUID()
      for (const input of ticket.inputs) {
        if (input.kind !== 'trigger') continue
        if (covered.has(input.id)) {
          if (!input.disposition) { input.disposition = 'accepted'; input.dispositionAt = at }
          continue
        }
        if (!seen.has(input.id) || !supplied.has(input.id)) continue
        if (!(input.disposition === 'accepted' && accepted.has(input.id)) && !processed.has(input.triggerId) && report.answers !== input.triggerId) continue
        covered.add(input.id)
        input.disposition = 'accepted'; input.dispositionAt ??= at
      }
    }
    // An independent question about an existing result does not replace that result with a progress report.
    const independentAnswer = report.state === 'progress' && !!report.answers
      && !report.question && !report.questions?.length && !report.artifactIds?.length && !report.commitSha
    const independent = independentAnswer && (assignment.report?.state === 'ready' || !!heldReport(assignment))
    if (report.answers) {
      const inputs = uncoveredInputs(ticket).filter(input => input.triggerId === report.answers)
      if (inputs.some(input => (independentAnswer && input.disposition === 'accepted') || !seen.has(input.id) || !supplied.has(input.id))) throw new UserError('inputNotDecidable')
      if (independentAnswer) for (const input of inputs) {
        input.disposition = 'unaffected'; input.dispositionAt = at; input.dispositionReason = 'Answered independently'
      }
    }
    const previous = pendingAttentions(ticket)
    const questions = report.questions !== undefined ? report.questions ?? []
      : report.question !== undefined ? report.question === null ? [] : [{ key: 'legacy', question: report.question,
        ...(report.options ? { options: report.options } : {}), ...(report.askedBy ? { askedBy: report.askedBy } : {}) }] : undefined
    const pending = report.state === 'ready' ? [] : questions === undefined ? previous
      : buildAttentions(ticket, questions, assignment.id, this.policy().version, at)
    for (const item of pending) if (item.triggerId && !person(item.triggerId, true)) throw new UserError('notAsker')
    if (coverage) ticket.coverage = coverage
    setAttentions(ticket, pending)
    // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
    for (const item of previous) if (!pending.some(current => current.id === item.id)) this.replies.withdrawAttention(item.id)
    if (!independent) {
      delete assignment.followupsResolved
      if (report.idle && report.state === 'waiting' && reportFreshness(ticket) === 'pending') {
        if (assignment.report?.state === 'ready') assignment.heldReportVersion = assignment.report.version
      } else delete assignment.heldReportVersion
    }
    if (!independent) assignment.report = { state: report.state, summary: report.summary, at,
      ...(report.turnId ? { turnId: report.turnId, assignmentId: assignment.id } : {}),
      ...(version ? { version, assignmentId: assignment.id, turnId: assignment.turnId, coveredInputIds: [...covered],
        originTriggerIds: [...ticket.origin.triggerIds] } : {}), ...(version && report.answers ? { answerTo: report.answers } : {}),
      ...(version && coverage ? { coverage: structuredClone(coverage.items) } : {}),
      ...(report.artifactIds?.length ? { artifactIds: [...report.artifactIds] } : {}),
      ...(version && report.pullNumber ? { pullNumber: report.pullNumber, pullHead: report.pullHead } : {}),
      ...(report.commitSha ? { commitSha: report.commitSha } : {}) }
    if (version) (assignment.readyReports ??= []).push(assignment.report!)
    ticket.updatedAt = at
    if (report.answers) {
      // A ready answer supersedes any outstanding independent answer to this question only.
      if (version && ticket.answers?.includes(report.answers)) ticket.answers = ticket.answers.filter(id => id !== report.answers)
      if (!version && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
      this.takeUp(ticket, report.answers)
    }
    if (report.state === 'blocked' || report.state === 'failed') ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)))
    if (report.state === 'ready' && this.options.policy().reviewGate) {
      ticket.review = { state: 'pending', at, reportVersion: version }
      this.repo.tickets.save(ticket)
      return this.require(ticketId)
    }
    if (report.state === 'ready' || report.state === 'dropped') delete ticket.review
    // A real progress report replaces the ready version. Independent answers and idle holds preserve it.
    if (!independent && ticket.review?.state === 'pending' && !heldReport(assignment)) delete ticket.review
    this.repo.tickets.save(ticket)
    if (independent) this.tickets.finishReady(ticketId)
    // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
    const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
    // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
    const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : report.state === 'ready' ? ready : undefined
    if (outcome && (report.state === 'dropped' || reportFreshness(ticket) === 'current')) this.tickets.end(ticketId, 'executor', outcome, at)
    return this.require(ticketId)
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
}
