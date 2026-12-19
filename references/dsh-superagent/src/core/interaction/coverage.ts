/** Full-snapshot requirement checks. Input decisions and independent review remain separate facts. */
import { UserError } from '../errors.ts'
import type { ReportState, RequirementCheck, Ticket } from '../model.ts'

interface CoverageReport {
  state: ReportState
  answers?: string
  coverage?: RequirementCheck[]
  coverageRevision?: number
}

const sameItem = (left: RequirementCheck, right: RequirementCheck) => left.key === right.key && left.criterion === right.criterion
  && left.requirement === right.requirement && left.status === right.status && left.evidence === right.evidence
  && left.withdrawalTriggerId === right.withdrawalTriggerId

/** A checklist can change only on the active Assignment and against the revision the worker read. */
export function nextCoverage(ticket: Ticket, assignmentId: string, report: CoverageReport, at: string,
  acceptedFollowUp: (triggerId: string, inputId: string) => boolean): Ticket['coverage'] {
  const current = ticket.coverage, items = report.coverage
  const dropping = report.state === 'dropped' && ticket.mandate.strength === 'explicit'
  if (!items) {
    if (report.coverageRevision !== undefined) throw new UserError('invalidCoverage')
    if (current && (report.state === 'ready' || (dropping && current.items.some(item => item.status !== 'withdrawn')))) {
      throw new UserError('incompleteCoverage')
    }
    return undefined
  }
  if (report.coverageRevision !== (current?.revision ?? 0)) throw new UserError('staleCoverage')
  if (!items.length || items.length > 40 || (report.state === 'progress' && report.answers)) throw new UserError('invalidCoverage')
  const previous = new Map(current?.items.map(item => [item.key, item]))
  const floors = new Map(Object.entries(current?.inputFloors ?? {}))
  const criteria = ticket.acceptanceCriteria ?? [], linked = new Set<number>(), keys = new Set<string>()
  const normalized = items.map((item): RequirementCheck => {
    if (!item || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(item.key) || keys.has(item.key) || !item.requirement.trim()
      || item.requirement.length > 500 || !['pending', 'done', 'blocked', 'withdrawn'].includes(item.status)
      || (item.evidence !== undefined && (!item.evidence.trim() || item.evidence.length > 2000))) throw new UserError('invalidCoverage')
    keys.add(item.key)
    const prior = previous.get(item.key)
    const requirement = item.requirement.trim(), evidence = item.evidence?.trim()
    if (prior && (prior.requirement !== requirement || prior.criterion !== item.criterion)) throw new UserError('invalidCoverage')
    if (item.criterion !== undefined) {
      if (!Number.isSafeInteger(item.criterion) || item.criterion < 1 || item.criterion > criteria.length
        || criteria[item.criterion - 1] !== requirement || linked.has(item.criterion)) throw new UserError('invalidCoverage')
      linked.add(item.criterion)
    }
    if (item.status === 'done' && !evidence) throw new UserError('incompleteCoverage')
    if (item.status === 'withdrawn') {
      const triggerId = item.withdrawalTriggerId
      if (!prior || !triggerId || !evidence) throw new UserError('invalidWithdrawal')
      // An accepted withdrawal stays valid across retries. A new one must cite a later, consumed human Input.
      if (prior.status === 'withdrawn') {
        if (prior.withdrawalTriggerId !== triggerId || prior.evidence !== evidence) throw new UserError('invalidWithdrawal')
      } else if (ticket.origin.triggerIds.includes(triggerId) || !ticket.inputs.some((input, index) => index >= (floors.get(item.key) ?? 0) && input.kind === 'trigger'
        && input.triggerId === triggerId && acceptedFollowUp(triggerId, input.id))) throw new UserError('invalidWithdrawal')
    } else {
      if (item.withdrawalTriggerId !== undefined) throw new UserError('invalidCoverage')
      if (!prior || prior.status === 'withdrawn') floors.set(item.key, ticket.inputs.length)
    }
    return { key: item.key, requirement, status: item.status, ...(item.criterion ? { criterion: item.criterion } : {}),
      ...(evidence ? { evidence } : {}), ...(item.withdrawalTriggerId ? { withdrawalTriggerId: item.withdrawalTriggerId } : {}) }
  })
  if ([...previous.keys()].some(key => !keys.has(key)) || linked.size !== criteria.length) throw new UserError('invalidCoverage')
  if ((report.state === 'ready' && normalized.some(item => item.status === 'pending' || item.status === 'blocked'))
    || (dropping && normalized.some(item => item.status !== 'withdrawn'))) throw new UserError('incompleteCoverage')
  if (current && normalized.every(item => previous.has(item.key) && sameItem(previous.get(item.key)!, item))) {
    return { ...current, assignmentId }
  }
  return { items: normalized, assignmentId, updatedAt: at, revision: (current?.revision ?? 0) + 1, inputFloors: Object.fromEntries(floors) }
}
