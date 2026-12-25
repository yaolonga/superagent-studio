/** Ticket list, ticket detail, mandate basis formatting, and executor load views. */
import { canReviewReport, heldReport, key, latestAssignment, liveTicket, threadKey, ticketStage, type AcceptMode, type AdmissionCell, type MandateBasis, type Ticket,
  type TicketStage } from '@superagent-studio/core'
import type { Receipt, Store } from '../store.ts'
import { KV } from '../../kv.ts'
import { capacityWait } from '../../execution/application/hosted/capacity.ts'
import { channelLink, decisionView, newestFirst, page, snapshot, threadSummary, ticketLine, type Snapshot,
  type ViewHost } from './records.ts'
import { markdown, preview } from './text.ts'

export type BasisFact =
  | { name: 'addressed'; value: 'mention' | 'direct' } | { name: 'followup' } | { name: 'admission'; value: AdmissionCell } | { name: 'observation' }
  | { name: 'mode'; value: AcceptMode } | { name: 'rules'; value: { id: string; name: string }[] } | { name: 'sender'; value: string }
  | { name: 'legacyAuthority'; value: string } | { name: 'bot' }
/**
 * Extracts displayable mandate admission facts in reading order (omitting the receiving scope, which is stored
 * only for re-validation), marking pre-scope records that only have `authority` as `legacy`.
 */
export function basisFacts(basis: MandateBasis, rule: Snapshot['rule']): { facts: BasisFact[]; legacy: boolean } {
  const facts: BasisFact[] = []
  if (basis.sender) facts.push({ name: 'sender', value: basis.sender })
  if (basis.via === 'bot') facts.push({ name: 'bot' })
  if (basis.via !== 'followup' && basis.addressed) facts.push({ name: 'addressed', value: basis.addressed })
  // Imported bases already record their follow-up in `authority`.
  if (basis.via === 'followup' && !basis.authority) facts.push({ name: 'followup' })
  if (basis.via === 'admission') facts.push({ name: 'admission', value: basis.cell })
  const observation = basis.via === 'admission' || basis.via === 'listed' || basis.via === 'bot' ? basis.observation : undefined
  // Listed bot messages are inferred candidates regardless of where received, so only the accept mode is shown from `observation`.
  if (observation && basis.via !== 'bot') facts.push({ name: 'observation' })
  if (observation?.mode) facts.push({ name: 'mode', value: observation.mode })
  if (basis.rules?.length) facts.push({ name: 'rules', value: basis.rules.map(rule) })
  const authority = basis.via === 'followup' || basis.via === 'listed' ? basis.authority : undefined
  if (authority) facts.push({ name: 'legacyAuthority', value: authority })
  return { facts, legacy: authority !== undefined }
}
/** Only actionable manual reviews belong in the operator inbox. A follow-up can suspend a pending review. */
function manualReviewStage(ticket: Ticket, stage: TicketStage, manualReviewOnly: boolean) {
  if (manualReviewOnly && stage.stage === 'working' && ticket.review?.state === 'pending' && canReviewReport(ticket)) {
    return { stage: 'person', action: 'review' } as const
  }
}
export function panelStage(ticket: Ticket, manualReviewOnly = false): TicketStage {
  const stage = ticketStage(ticket)
  return manualReviewStage(ticket, stage, manualReviewOnly) ?? stage
}
export function ticketList(host: ViewHost, stage: 'open' | TicketStage['stage'], offset: number, limit: number) {
  const view = snapshot(host)
  const { store } = view
  const manual = store.settings().executor.manualReviewOnly
  const shown = (ticket: Ticket) => stage === 'open' ? liveTicket(ticket) : panelStage(ticket, manual).stage === stage
  const tickets = (stage === 'ended' ? store.tickets.list() : store.tickets.open()).filter(shown).sort(newestFirst)
  const result = page(tickets, offset, limit)
  return { ...result, items: result.items.map(ticket => ticketRow(view, ticket, manual)) }
}
export type TicketListView = ReturnType<typeof ticketList>
export function ticketRow(view: Snapshot, ticket: Ticket, manualReviewOnly = false) {
  const base = ticketLine(view, ticket)
  const review = manualReviewStage(ticket, base, manualReviewOnly)
  const line = review ? { ...base, ...review } : base
  const attentions = line.attentions.map(attention => {
    // An explicit origin must resolve on its own; another Channel would send the person to a different conversation.
    const channel = attention.triggerId !== undefined ? view.store.triggers.get(attention.triggerId)?.channel
      : view.store.triggers.get(ticket.origin.triggerId)?.channel ?? ticket.channels[0]
    const reply = channel ? channelLink(view, channel) : undefined
    return { ...attention, ...reply ? { reply } : {} }
  })
  const channel = ticket.channels[0]
  const reply = line.stage === 'person' ? attentions.length ? attentions[0]?.reply
    : channel ? channelLink(view, channel) : undefined : undefined
  return { ...line, attentions, attention: attentions[0], ...reply ? { reply } : {} }
}
/** Executor slot utilization: `running` worker Sessions in an active turn (which occupy slots and are interrupted by a restart), and tickets `queued` for a slot. */
export interface ExecutorLoad { running: number; queued: number }
export function executorLoad(store: Store, running: number): ExecutorLoad {
  const queued = (ticket: Ticket) => { const stage = ticketStage(ticket); return stage.stage === 'working' && stage.action === 'queued' }
  return { running, queued: store.tickets.open().filter(queued).length }
}
export function ticketDetail(host: ViewHost, id: string) {
  const { store } = host
  const ticket = store.tickets.get(id)
  if (!ticket) return undefined
  const view = snapshot(host)
  const { paused, executor } = store.settings()
  const { stage } = panelStage(ticket, executor.manualReviewOnly)
  const decision = store.decisions.get(ticket.decisionId)
  const assignment = latestAssignment(ticket)
  const run = !ticket.ended && assignment && assignment.state !== 'ended' && !ticket.delivery?.authorization
    ? store.execution.getRunByAssignment(assignment.id) : undefined
  const attempt = run?.target.placement === 'remote' && run.currentAttemptId ? store.execution.getAttempt(run.currentAttemptId) : undefined
  const capacity = attempt && attempt.scope.ticketId === id && attempt.scope.assignmentId === assignment?.id
    && attempt.scope.nodeId === run?.target.nodeId && store.execution.isCurrentAttempt(attempt)
    ? capacityWait(store.execution, attempt) : undefined
  const input = (value: Ticket['inputs'][number]) => {
    const trigger = value.kind === 'trigger' ? store.triggers.get(value.triggerId) : undefined
    const handback = trigger && store.triggers.disposition(trigger.id)?.handbacks?.find(item => item.ticketId === id)
    const shown = trigger && { id: trigger.id, actor: view.actor(trigger.actor, trigger.human), human: trigger.human,
      preview: preview(trigger.text), thread: threadKey(trigger.threads[0]!),
      ...handback ? { handback: { reason: handback.reason, at: handback.at } } : {} }
    const text = (value.kind === 'text' || value.kind === 'note') && value.text ? { text: markdown(value.text) } : {}
    return { ...value, ...text, delivered: !ticket.undelivered.includes(value.id), ...shown ? { trigger: shown } : {} }
  }
  // Pass `human = false` for bot-originated mandates so the Source kind still labels the actor as a bot if removed from the policy list.
  const human = ticket.mandate.basis.via !== 'bot'
  return { ...ticketRow(view, ticket, executor.manualReviewOnly), mandate: { ...ticket.mandate, actor: view.actor(ticket.mandate.actor, human) },
    basis: basisFacts(ticket.mandate.basis, view.rule), paused,
    ...(capacity ? { capacityWait: capacity } : {}),
    ...(ticket.delivery?.authorization ? { authorizationHold: ticket.delivery.authorization.state } : {}),
    channels: ticket.channels.map(channel => channelLink(view, channel)),
    ...(ticket.executionRoute ? { executionRoute: ticket.executionRoute } : {}),
    decision: decision ? decisionView(view, decision) : undefined,
    // Every started Assignment ran in the ticket's one worker Session. A running assignment whose worker reported a non-progress state has finished its turn unless a human response resumed the ticket.
    assignments: ticket.assignments.map(({ readyReports: _readyReports, ...assignment }) => ({ ...assignment, ...assignment.startedAt ? { ref: view.workerRef?.(ticket.id) ?? '' } : {},
      ...assignment.state === 'running' && assignment.report && assignment.report.state !== 'progress' && stage !== 'working'
        ? { turnEndedAt: assignment.report.at } : {} })),
    inputs: ticket.inputs.slice().reverse().map(input),
    inboundAttachments: store.get(KV.inbound.attachments(id)) ?? [],
    // Threads followed for context only (e.g., related issues) grant no authority and are marked with `context: true`.
    threads: view.threadsOf(id).map(thread => ({ ...threadSummary(view, thread),
      ...thread.context?.includes(id) ? { context: true as const } : {} })) }
}
export type TicketDetailView = NonNullable<ReturnType<typeof ticketDetail>>

function receiptView(receipt: Receipt) {
  return { id: receipt.id, source: receipt.channel.source, status: receipt.status,
    ...(receipt.dropped && { reason: receipt.dropped.reason }), ...(receipt.externalId && { externalId: receipt.externalId }) }
}

/** Only the result reply owns the report's artifacts. An answer to a follow-up can share its version. */
export function reportDeliveries(store: Store, ticket: Ticket, update?: 'pending' | 'superseded') {
  const assignment = latestAssignment(ticket)
  const report = heldReport(assignment) ?? assignment?.report
  if (update === 'superseded' || report?.state !== 'ready' || !report.version
    || (report.assignmentId && report.assignmentId !== assignment?.id)) return { artifactDeliveries: [] }

  const version = report.version
  const expected = new Set(report.artifactIds)
  const receipts = store.receipts.forTicket(ticket.id).filter(receipt => receipt.kind === 'reply')
  const resultId = key('result-reply', ticket.id, version)
  const answerId = report.answerTo && key('report-answer', ticket.id, version, report.answerTo)
  const bodies = receipts.filter(receipt => !receipt.artifact && receipt.reportVersion === version && receipt.id !== answerId)
  const body = bodies.find(receipt => receipt.id === resultId) ?? (bodies.length === 1 ? bodies[0] : undefined)
  const artifactDeliveries = receipts.flatMap(receipt => {
    const item = receipt.artifact
    if (!item || item.reportVersion !== version || !expected.has(item.id) || item.parentId !== (body?.id ?? resultId)) return []
    if (body && (receipt.channel.source !== body.channel.source || receipt.channel.thread !== body.channel.thread)) return []
    return [{ ...receiptView(receipt), artifactId: item.id, reportVersion: version,
      retryable: !update && body?.status === 'sent' && receipt.status === 'pending' && store.receipts.retryableArtifact(receipt.id) }]
  })
  return { reportDelivery: { version, artifactIds: [...expected], body: body && receiptView(body) }, artifactDeliveries }
}
