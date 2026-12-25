import { key } from '@superagent-studio/contracts/ids'
import { isoTime, latestAssignment, liveTicket, threadKey } from '../model.js'
import { EnginePart, type EngineOptions } from '../part.js'
import type { Tickets } from '../tickets.js'
import { pendingAttentions, setAttentions } from './pending.js'
import type { AnswerAttentionRequest, AnswerAttentionResult, AttentionOption } from './model.js'

interface AnswerAudit {
  ticketId: string; attentionId: string; assignmentId: string; optionId: string
  question: string; option: AttentionOption
}

/** Consumes one authenticated answer on exactly one pending question; it never goes through subscription fan-out or Eval. */
export class AttentionAnswers extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets) { super(options) }

  answer(request: AnswerAttentionRequest): AnswerAttentionResult {
    const { trigger } = request
    const previous = this.repo.triggers.get(trigger.id)
    if (previous) {
      const audit = previous.meta.attentionAnswer as AnswerAudit | undefined
      return audit && audit.ticketId === request.ticketId && audit.attentionId === request.attentionId
        && audit.assignmentId === request.assignmentId && audit.optionId === request.optionId
        && previous.actor.source === trigger.actor.source && previous.actor.id === trigger.actor.id
        && previous.source === trigger.source && previous.human && trigger.human && previous.channel?.thread === trigger.channel?.thread
        ? { status: 'duplicate', question: audit.question, option: audit.option } : { status: 'forbidden' }
    }
    const ticket = this.repo.tickets.get(request.ticketId)
    if (!ticket || !liveTicket(ticket)) return { status: 'stale' }
    const assignment = latestAssignment(ticket), questions = pendingAttentions(ticket)
    const attention = questions.find(item => item.id === request.attentionId)
    const policy = this.policy()
    if (!attention || !assignment || assignment.state === 'ended' || assignment.id !== request.assignmentId
      || attention.assignmentId !== assignment.id || attention.policyVersion !== policy.version) return { status: 'stale' }
    const option = attention.options?.find(item => item.id === request.optionId)
    if (!option) return { status: 'forbidden' }
    const asker = attention.triggerId ? this.repo.triggers.get(attention.triggerId) : undefined
    const expected = asker?.actor ?? ticket.mandate.actor
    const channel = asker?.channel ?? this.source(ticket)?.channel ?? ticket.channels[0]
    if (!channel || !trigger.id || !trigger.human || !trigger.actor.id || !trigger.channel
      || trigger.source !== channel.source || trigger.actor.source !== channel.source
      || trigger.actor.source !== expected.source || trigger.actor.id !== expected.id
      || trigger.channel.source !== channel.source || trigger.channel.thread !== channel.thread
      || trigger.threads.length !== 1 || threadKey(trigger.threads[0]!) !== channel.thread) return { status: 'forbidden' }
    if (policy.paused || this.authorization(ticket, policy).state !== 'allowed' || !this.options.scope.scope(trigger).listened) return { status: 'forbidden' }
    const thread = this.thread(trigger.threads[0]!)
    const gate = policy.gate(trigger, thread, this.ticketsOnThread(thread))
    if (!gate.admissible || gate.strength !== 'explicit') return { status: 'forbidden' }

    const now = this.now(), reported = Date.parse(assignment.report?.at ?? '')
    // A pending/blocked worker must recognize this as newer human input even if both arrive in one clock millisecond.
    const inputAt = Number.isFinite(reported) && Date.parse(now) <= reported ? new Date(reported + 1).toISOString() : now
    const audit: AnswerAudit = { ticketId: ticket.id, attentionId: attention.id, assignmentId: assignment.id,
      optionId: option.id, question: attention.question, option: { ...option } }
    const answered = { ...trigger, at: isoTime(trigger.at),
      text: `Human answer for ticket ${ticket.id}, question ${attention.id}:\n${attention.question}\nSelected: ${option.label} (${option.id}).\nThis answers only this question; it grants no unrelated action or ticket acceptance.`,
      meta: { ...trigger.meta, attentionAnswer: audit } }
    this.repo.triggers.save(answered)
    this.repo.triggers.saveDisposition(trigger.id, { fanout: [ticket.id], acked: [ticket.id], at: now })
    setAttentions(ticket, questions.filter(item => item.id !== attention.id))
    this.options.outbox.withdraw(key('attention-reply', attention.id))
    this.tickets.addInput(ticket, { id: key('input', ticket.id, 'trigger', trigger.id), kind: 'trigger',
      triggerId: trigger.id, human: true, at: inputAt, disposition: 'accepted', dispositionAt: now })
    return { status: 'accepted', question: attention.question, option: { ...option } }
  }
}
