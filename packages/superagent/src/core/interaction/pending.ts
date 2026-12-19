import { key } from '@superagent-studio/contracts/ids'
import type { Attention, Ticket } from '../model.ts'
import { UserError } from '../errors.ts'
import type { AttentionOption, AttentionQuestion } from './model.ts'

/** Old tickets only stored one attention; use that as the first pending request without a migration. */
export function pendingAttentions(ticket: Pick<Ticket, 'attention' | 'attentions'>): Attention[] {
  return ticket.attentions ?? (ticket.attention ? [ticket.attention] : [])
}
/** Keep the legacy first-question projection for panels and older executor readers. */
export function setAttentions(ticket: Ticket, questions: Attention[]): void {
  if (questions.length) { ticket.attentions = questions; ticket.attention = questions[0]! }
  else { delete ticket.attentions; delete ticket.attention }
}
export function attentionOptions(options: AttentionOption[] | undefined): AttentionOption[] | undefined {
  if (options === undefined) return undefined
  if (!Array.isArray(options) || options.length < 1 || options.length > 5) throw new UserError('invalidAttention')
  const result = options.map(option => {
    if (!option || typeof option.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(option.id)
      || typeof option.label !== 'string' || !option.label.trim() || option.label.trim().length > 40) throw new UserError('invalidAttention')
    return { id: option.id, label: option.label.trim() }
  })
  if (new Set(result.map(option => option.id)).size !== result.length) throw new UserError('invalidAttention')
  return result
}
/** Build a new complete pending set, retaining ids only while its meaning, assignment and policy still match. */
export function buildAttentions(ticket: Ticket, questions: AttentionQuestion[], assignmentId: string, policyVersion: string, at: string): Attention[] {
  if (!Array.isArray(questions) || questions.length > 10) throw new UserError('invalidAttention')
  const previous = pendingAttentions(ticket)
  const keys = new Set<string>()
  return questions.map(question => {
    if (!question || typeof question.key !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(question.key) || keys.has(question.key)
      || typeof question.question !== 'string' || !question.question.trim() || question.question.trim().length > 1000
      || (question.askedBy !== undefined && (typeof question.askedBy !== 'string' || !question.askedBy))) throw new UserError('invalidAttention')
    keys.add(question.key)
    const text = question.question.trim(), options = attentionOptions(question.options)
    const old = previous.find(item => (item.key ?? 'legacy') === question.key)
    if (old?.question === text && old.assignmentId === assignmentId && old.policyVersion === policyVersion
      && old.triggerId === question.askedBy && JSON.stringify(old.options) === JSON.stringify(options)) return old
    const revision = Number.isSafeInteger(ticket.attentionRevision) ? ticket.attentionRevision! + 1 : 1
    if (!Number.isSafeInteger(revision) || revision < 1) throw new UserError('invalidAttention')
    ticket.attentionRevision = revision
    return { id: key('attention', ticket.id, assignmentId, policyVersion, String(revision), question.key, text, JSON.stringify(options)),
      key: question.key, question: text, assignmentId, policyVersion, at,
      ...(question.askedBy ? { triggerId: question.askedBy } : {}), ...(options ? { options } : {}) }
  })
}
