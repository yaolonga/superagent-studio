/** The Engine's messages to Channels, each by the rule that allows it. */
import { key } from '@superagent-studio/contracts/ids'
import { UserError } from './errors.js'
import { canDeliverResult, latestAssignment, liveTicket, reportFreshness, reviewBlocksResult, waitsForPerson } from './model.js'
import type { ChannelRef, Ticket, Trigger } from './model.js'
import type { ReplyStatus } from './ports.js'
import { EnginePart } from './part.js'
import { pendingAttentions } from './interaction/pending.js'
import type { OutboundInteraction } from './interaction/model.js'

/**
 * A message for a Channel, by purpose: an Executor's acknowledgement of a person's request it works on, the answer to a
 * person's question once the worker reported it, the result of a ticket that is `ready`, `completed`, `merged`, or `dropped`,
 * the ticket's current `question` for a person (`attention`), or a concise `blocker` when an open ticket stalls on a `blocked`
 * or `failed` report (or failed delivery) without a pending attention question. When `ticketId` is omitted, the ticket that `triggerId` reached is used.
 */
export type ReplyRequest =
  | { purpose: 'acknowledgement'; ticketId: string; triggerId: string; text: string }
  | { purpose: 'answer' | 'result' | 'attention' | 'blocker'; reportVersion?: string; ticketId?: string; triggerId?: string; question?: string; attentionId?: string; text: string }
/** A queued message: its id, whether it went out, and whether an earlier request had queued it already. */
export interface Reply { id: string; status: ReplyStatus; reused: boolean }

/**
 * Replies writes the Engine's messages to Channels through the Outbox port: an acknowledgement, the answer to a person's
 * question, a ticket's result, and its question for a person, each only when its rule allows it, under a deterministic id
 * that keeps it from going out twice (idempotent). The Engine routes `reply` here; Tickets asks it for the acknowledgement
 * an accept carries, and Assignments asks it to withdraw a question a report replaced.
 */
export class Replies extends EnginePart {
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where that person's message was
   * written, attention where the message that raised the question was (or to the ticket's starting conversation), and a
   * result to the conversation where the ticket started (`result` is allowed only for a ticket in `ready`, `completed`,
   * `merged`, or `dropped`). Each message is queued at most once (idempotent). An acknowledgement, even one already queued,
   * records that the ticket's worker took the message up.
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket
   * that is not ready, completed, merged, or dropped.
   */
  reply(request: ReplyRequest): Reply {
    return request.purpose === 'acknowledgement' ? this.acknowledge(request) : this.answer(request)
  }
  /**
   * Queue the acknowledgement an accept carries where the message that started the ticket was written, if it has a Channel
   * and a person wrote it.
   */
  acknowledgeAccepted(ticketId: string, trigger: Trigger, text: string): void {
    if (trigger.channel && trigger.human) this.options.outbox.send({ id: key('ack', trigger.id), channel: trigger.channel, text, kind: 'acknowledgement', category: 'acknowledgement', ticketId, requestTriggerId: trigger.id })
  }
  /** Withdraw a ticket's question for a person from the outbox, unless it went out already. */
  withdrawAttention(attentionId: string): void { this.options.outbox.withdraw(key('attention-reply', attentionId)) }
  private acknowledge(request: Extract<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const ticket = this.require(request.ticketId)
    if (!liveTicket(ticket)) throw new UserError('ackEnded')
    this.requireAuthorization(ticket)
    const trigger = this.repo.triggers.get(request.triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // Context-only threads are read-only and cannot receive acknowledgements.
    if (!this.reaches(ticket, trigger, false)) throw new UserError('notReached')
    if (!trigger.channel) throw new UserError('ackNoChannel')
    const id = key('ack', trigger.id)
    const existing = this.options.outbox.status(id)
    if (!existing && !trigger.human) throw new UserError('ackNotPerson')
    // Preserve the automatic or first queued acknowledgement.
    if (!existing) this.options.outbox.send({ id, channel: trigger.channel, text: request.text, kind: 'acknowledgement', category: 'acknowledgement', ticketId: ticket.id, requestTriggerId: trigger.id })
    this.takeUp(ticket, trigger.id)
    this.repo.tickets.save(ticket)
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  private answer(request: Exclude<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const trigger = request.triggerId ? this.repo.triggers.get(request.triggerId) : undefined
    if (request.triggerId && !trigger) throw new UserError('unknownTrigger')
    const ticket = request.ticketId ? this.require(request.ticketId)
      : trigger ? this.ticketForTrigger(trigger, request) : undefined
    if (request.purpose === 'answer' && !trigger?.human) throw new UserError('notQuestion')
    const current = ticket && latestAssignment(ticket)?.report
    const readyAnswer = request.purpose === 'answer' && !!trigger && current?.answerTo === trigger.id
    const report = request.purpose === 'result' || readyAnswer ? current : undefined
    const delivering = request.purpose === 'result' || readyAnswer
    if (request.reportVersion !== undefined && (delivering || request.purpose === 'answer') && request.reportVersion !== report?.version) {
      throw new UserError('reviewVersionStale')
    }
    if (delivering) {
      if (!ticket) throw new UserError('notReady')
      if (report?.state === 'ready' && reportFreshness(ticket) !== 'current') throw new UserError('reportInputsChanged')
      if (ticket.review?.state === 'rejected') throw new UserError('reviewRejected')
      if (reviewBlocksResult(ticket)) throw new UserError('reviewPending')
      if (!canDeliverResult(ticket)) throw new UserError('notReady')
      if (report?.version && !request.reportVersion) throw new UserError('reviewVersionStale')
    }
    if (ticket) this.requireAuthorization(ticket)
    const pending = ticket ? pendingAttentions(ticket) : []
    let blockerId: string | undefined
    if (request.purpose === 'blocker') {
      const blocked = !!ticket && liveTicket(ticket) && !pending.length && ticket.review?.state !== 'pending'
        && (waitsForPerson(ticket) || !!ticket.delivery)
      if (!blocked) throw new UserError('notBlocked')
      const assignment = latestAssignment(ticket)
      const reportAt = assignment?.report?.at ?? ticket.delivery?.at ?? ticket.updatedAt
      blockerId = key('blocker-reply', ticket.id, assignment?.id ?? '', reportAt)
    }
    const attention = request.purpose === 'attention'
      ? request.attentionId ? pending.find(item => item.id === request.attentionId)
        : pending.find(item => item.question === request.question) : undefined
    // Attention replies must match the ticket's currently open question text.
    if (request.purpose === 'attention' && (!attention || attention.question !== request.question
      || (!request.attentionId && pending.filter(item => item.question === request.question).length > 1))) throw new UserError('notAttention')
    const reportId = report?.version && ticket ? readyAnswer ? key('report-answer', ticket.id, report.version, trigger!.id)
      : key('result-reply', ticket.id, report.version) : undefined
    const id = attention ? key('attention-reply', attention.id) : blockerId ?? reportId ?? key('reply', trigger?.id ?? ticket?.id ?? '', request.text)
    const existing = this.options.outbox.status(id)
    const ready = !ticket || !trigger || readyAnswer || ticket.answers?.includes(trigger.id)
    if (request.purpose === 'answer' && !ready && !existing) throw new UserError('noAnswer')
    const asker = attention?.triggerId ? this.repo.triggers.get(attention.triggerId) : undefined
    const channel = request.purpose === 'answer' ? trigger!.channel : asker?.channel ?? (ticket ? this.sourceChannel(ticket) : undefined)
    if (!channel) throw new UserError('noChannel')
    const interaction: OutboundInteraction | undefined = ticket && attention?.options?.length && attention.assignmentId && attention.policyVersion
      ? { ticketId: ticket.id, attentionId: attention.id, assignmentId: attention.assignmentId, policyVersion: attention.policyVersion,
        question: attention.question, options: attention.options.map(option => ({ ...option })) } : undefined
    const category: 'acknowledgement' | 'completed' | 'waiting' | 'failed' | 'notice' = request.purpose === 'attention'
      ? 'waiting'
      : request.purpose === 'blocker'
        ? (ticket && (latestAssignment(ticket)?.report?.state === 'failed' || Boolean(ticket.delivery)) ? 'failed' : 'waiting')
        : 'completed'
    // First wording wins, even if a later transport retry would fail validation or requeue attachments.
    if ((!blockerId && !reportId) || !existing) {
      const requestTriggerId = request.purpose === 'result' && ticket
        ? this.resultTrigger(ticket, channel, report?.coveredInputIds)
        : request.purpose === 'answer' ? trigger?.id : asker?.id
      this.options.outbox.send({ id, channel, text: request.text, kind: 'reply', category, ...ticket ? { ticketId: ticket.id } : {},
        ...(requestTriggerId ? { requestTriggerId } : {}),
        ...(interaction ? { interaction } : {}), ...(report?.version ? { reportVersion: report.version } : {}),
        ...(request.purpose === 'result' && report?.version ? { expectedArtifactIds: [...new Set(report.artifactIds ?? [])] } : {}),
        ...(report?.version && !report.artifactIds?.length ? { localMarkdown: true } : {}) })
      // Evidence belongs only on the ticket's result channel, never on a questioner's channel.
      if (request.purpose === 'result' && ticket && report?.version) for (const artifactId of report.artifactIds ?? []) {
        this.options.outbox.send({ id: key('artifact-reply', id, artifactId), channel, text: '', kind: 'reply', category: 'completed', ticketId: ticket.id,
          requestTriggerId,
          artifact: { id: artifactId, parentId: id, reportVersion: report.version } })
      }
    }
    if (request.purpose === 'answer' && ticket && trigger && ticket.answers?.includes(trigger.id)) {
      ticket.answers = ticket.answers.filter(item => item !== trigger.id)
      this.repo.tickets.save(ticket)
    }
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  /** Use the report snapshot, never an uncovered follow-up or a message from a different thread. */
  private resultTrigger(ticket: Ticket, channel: ChannelRef, coveredInputIds?: string[]): string {
    const covered = new Set(coveredInputIds)
    for (let i = ticket.inputs.length - 1; i >= 0; i--) {
      const input = ticket.inputs[i]!
      if (input.kind !== 'trigger' || !covered.has(input.id)) continue
      const from = this.repo.triggers.get(input.triggerId)?.channel
      if (from?.source === channel.source && from.thread === channel.thread) return input.triggerId
    }
    return ticket.origin.triggerId
  }
  /** A newer ticket may follow the question only for context. A versioned answer names the reporting ticket. */
  private ticketForTrigger(trigger: Trigger, request: Exclude<ReplyRequest, { purpose: 'acknowledgement' }>): Ticket | undefined {
    const tickets = this.repo.tickets.list()
    if (request.reportVersion && (request.purpose === 'result' || request.purpose === 'answer')) {
      return tickets.find(ticket => latestAssignment(ticket)?.report?.version === request.reportVersion && this.reaches(ticket, trigger))
    }
    if (request.purpose === 'answer') {
      const owner = tickets.find(ticket => ticket.answers?.includes(trigger.id) && this.reaches(ticket, trigger))
      if (owner) return owner
    }
    return tickets.find(ticket => this.reaches(ticket, trigger))
  }
  /** The conversation a ticket started in: its origin Trigger's Channel, else its first Channel. */
  private sourceChannel(ticket: Ticket): ChannelRef | undefined { return this.source(ticket)?.channel ?? ticket.channels[0] }
}
