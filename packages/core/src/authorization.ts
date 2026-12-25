/** Re-check immutable work authority from current policy facts, independently of the execution provider. */
import type { AcceptMode, ActorRef, AdmissionCell, Mandate, Strength, Ticket, Trigger } from './model.js'
import type { Policy, SourceScope } from './ports.js'

export type MandateDecision =
  | { state: 'allowed' }
  | { state: 'review'; reason: 'missingEvidence' | 'sourceUnavailable' | 'retryRequired' }
  | { state: 'revoked'; reason: 'stopped' | 'scopeChanged' | 'requesterRemoved' | 'admissionWeakened' | 'proactiveDisabled' | 'ruleDisabled' | 'policyDenied' }

export interface MandatePolicy {
  sources: SourceScope
  mode: AcceptMode
  listed(actor: ActorRef): boolean
  listedBot(actor: ActorRef): boolean
  ruleEnabled(id: string): boolean
  admission(source: string, row: string | undefined, cell: AdmissionCell): Strength | 'ignore'
}

const allowed = { state: 'allowed' } as const
const missing = { state: 'review', reason: 'missingEvidence' } as const
const removed = { state: 'revoked', reason: 'requesterRemoved' } as const

/** A follow-up or a later promotion onto the list must never widen an inferred mandate. */
export function assessMandate(mandate: Mandate, policy: MandatePolicy): MandateDecision {
  const { basis, actor, strength } = mandate
  if (!actor?.source || !basis?.source || basis.source !== actor.source || !basis.scope || typeof basis.scope !== 'object'
    || Array.isArray(basis.scope) || !['explicit', 'inferred'].includes(strength)) return missing
  const current = policy.sources.scope({ source: basis.source, meta: basis.scope })
  if (!current.listened) return current.reason === 'source_disabled' || current.reason === 'source_not_installed'
    ? { state: 'review', reason: 'sourceUnavailable' } : { state: 'revoked', reason: 'scopeChanged' }
  const listed = policy.listed(actor)
  switch (basis.via) {
    case 'addressed':
    case 'listed':
      if (!listed) return removed
      break
    case 'followup':
      if (strength === 'explicit' && !listed) return removed
      break
    case 'bot':
      if (strength !== 'inferred') return missing
      if (!policy.listedBot(actor)) return removed
      break
    case 'admission': {
      if (!['listedUnaddressed', 'unlistedAddressed', 'unlistedUnaddressed'].includes(basis.cell)) return missing
      if (basis.cell === 'listedUnaddressed' && !listed) return removed
      if (basis.cell === 'unlistedAddressed' && listed) break
      const cell = basis.cell === 'unlistedUnaddressed' && listed ? 'listedUnaddressed' : basis.cell
      const admission = policy.admission(basis.source, current.row, cell)
      if (admission === 'ignore' || (strength === 'explicit' && admission !== 'explicit')) {
        return { state: 'revoked', reason: 'admissionWeakened' }
      }
      break
    }
    default: return missing
  }
  if (strength === 'inferred') {
    if (!Array.isArray(basis.rules) || !basis.rules.length) return missing
    if (policy.mode !== 'auto') return { state: 'revoked', reason: 'proactiveDisabled' }
    if (!basis.rules.every(id => policy.ruleEnabled(id))) return { state: 'revoked', reason: 'ruleDisabled' }
  }
  return allowed
}

/** Older records can recover receiving scope only from their own origin, never from the latest follow-up. */
export function authorizeTicket(ticket: Ticket, policy: Policy, origin?: Trigger, retry = false): MandateDecision {
  if (ticket.ended?.by === 'human') return { state: 'revoked', reason: 'stopped' }
  const { mandate } = ticket
  if (!mandate?.basis || !mandate.actor) return missing
  let current = mandate
  if (!mandate.basis.scope || !mandate.basis.source) {
    if (origin && origin.id === ticket.origin.triggerId && origin.source === mandate.actor.source
      && origin.actor.source === mandate.actor.source && origin.actor.id === mandate.actor.id) {
      current = { ...mandate, basis: { ...mandate.basis, source: mandate.basis.source ?? origin.source, scope: mandate.basis.scope ?? origin.meta } }
    }
  }
  const decision = policy.assessMandate?.(current) ?? (policy.revalidate(current) ? allowed : { state: 'revoked', reason: 'policyDenied' } as const)
  if (!retry && decision.state === 'allowed' && ticket.delivery?.authorization) return { state: 'review', reason: 'retryRequired' }
  return decision
}

const reasons = {
  missingEvidence: '工单缺少可核实的原始授权依据', sourceUnavailable: '原消息来源暂不可用', retryRequired: '已暂停的委派需要人工重试',
  stopped: '维护者已停止工单', scopeChanged: '原会话已超出接收范围', requesterRemoved: '原请求人已移出许可名单',
  admissionWeakened: '现有准入规则已不满足原授权强度', proactiveDisabled: '已关闭主动接单', ruleDisabled: '原接单规则已停用', policyDenied: '当前策略拒绝此授权',
} as const

export function authorizationMessage(decision: Exclude<MandateDecision, { state: 'allowed' }>): string {
  return reasons[decision.reason] + (decision.reason === 'stopped' ? '。' : '。请维护者核对来源和授权，恢复后重试或重新接单。')
}
