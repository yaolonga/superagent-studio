/** Evidence is scoped to the current writer. Never load transcripts, tool arguments, workspaces or environment values. */
import { key, latestAssignment, pendingAttentions, ticketStage, uncoveredInputs, type Ticket } from '@superagent-studio/core'
import { hostedObservations } from '../../execution/application/hosted/observations.ts'
import type { ExecutionAttempt } from '@superagent-studio/contracts/hosted'
import { KV } from '../../kv.ts'
import type { Store } from '../store.ts'
import type { Incident } from './incidents.ts'
import { currentDeliveryWait } from './queues.ts'

export interface Owner { controllerId: string; profileId?: string }
export interface Evidence { id: string; [field: string]: unknown }
export interface Sample {
  owner: string
  revision: string
  report?: { at: string; digest: string; summary: string }
  lastSeq?: number
}

/** Omit credential-bearing lines entirely, including partial JSON, and never pass URLs, code blocks or key material. */
export function excerpt(value: string, limit: number): string {
  if (/-----BEGIN [^\r\n]*PRIVATE KEY-----/i.test(value)) return '[redacted]'
  return value.slice(0, 4096).replace(/```[\s\S]*?(?:```|$)/g, '[code]').split(/\r?\n/)
    .map(line => /(?:password|authorization|cookie|token|api[_ -]?key|secret|bearer|密码|密钥|凭据|sk-[\w-]{12}|gh[pousr]_|github_pat_)/i.test(line)
      ? '[redacted]' : line.replace(/\b(?:https?|ssh|file):\/\/\S+/gi, '[url]')
        .replace(/(^|[\s"'`(=：])(?:[a-z]:[\\/]|\\\\|\/(?!\s))[^\r\n]*/gi, '$1[path]').replace(/[\w+/=-]{48,}/g, '[redacted]'))
    .join(' ').replace(/\s+/g, ' ').trim().slice(0, limit)
}

/** A busy or idle Worker with uncertain ownership cannot be diagnosed from a lack of activity. */
export function attemptContact(store: Store, attempt: ExecutionAttempt) {
  const outage = store.get(KV.hosted.outages(attempt.attemptId))?.at(-1)
  const offline = !!(outage && !outage.recoveredAt) || attempt.observation.state === 'unknown' || attempt.observation.ownedWork === 'unknown'
  return { outage, offline }
}

export function currentWriter(store: Store, ticket: Ticket, owner: Owner) {
  const assignment = latestAssignment(ticket)
  if (ticket.ended || assignment?.state !== 'running') return
  const run = store.execution.getRunByAssignment(assignment.id)
  if (ticket.executionRoute?.kind === 'hosted-agent' && !run) return
  const attempt = run?.currentAttemptId ? store.execution.getAttempt(run.currentAttemptId) : undefined
  if (run) {
    if (!attempt || attempt.runId !== run.runId || !store.execution.isCurrentAttempt(attempt)) return
    const remote = run.target.nodeId !== 'self'
    if (ticket.executionRoute?.nodeId && ticket.executionRoute.nodeId !== run.target.nodeId) return
    for (const scope of [run.scope, attempt.scope]) {
      if (scope.ticketId !== ticket.id || scope.assignmentId !== assignment.id
        || scope.profileId !== (owner.profileId?.trim() ?? '') || (scope.controllerId && scope.controllerId !== owner.controllerId)
        || (scope.nodeId && scope.nodeId !== run.target.nodeId)
        || (remote && (!scope.profileId || !scope.nodeId || scope.controllerId !== owner.controllerId))) return
    }
  }
  const contact = attempt && attemptContact(store, attempt)
  const outage = contact?.outage
  // An idle worker has no event reader. A queued follow-up can be the first sign of lost connectivity.
  const deliveryWait = attempt && currentDeliveryWait(store, ticket)
  const offline = !!contact?.offline || !!deliveryWait
  // State is tracked separately. Usage counters and repeated status updates do not prove new work.
  const activity = attempt ? hostedObservations(store, attempt.attemptId).filter(item => item.type !== 'attempt.status'
    && item.type !== 'usage' && (item.type !== 'progress' || !!item.tool)) : []
  const identity = key(owner.controllerId, owner.profileId ?? '', ticket.id, assignment.id, attempt?.attemptId ?? '', String(attempt?.fence ?? ''))
  const revision = key(identity, JSON.stringify([ticket.mandate, ticket.title, ticket.acceptanceCriteria, ticket.origin,
    ticket.inputs, ticket.undelivered, ticket.review, ticket.coverage, ticket.attentionRevision, pendingAttentions(ticket), ticket.executionRoute,
    assignment.turnId, assignment.report, assignment.deliveredAt, assignment.idleAt, activity.at(-1)?.seq, attempt?.observation.state,
    outage?.id, deliveryWait?.since, offline]))
  const offlineSince = outage && !outage.recoveredAt ? outage.since : deliveryWait?.since
  return { assignment, attempt, identity, revision, offline, offlineSince, activity }
}

export function collectEvidence(store: Store, ticket: Ticket, owner: Owner, incidents: Incident[], previous?: Sample) {
  const current = currentWriter(store, ticket, owner)
  if (!current) return
  const { assignment, attempt, identity, revision, offline, offlineSince, activity } = current
  const last = previous?.owner === identity ? previous : undefined
  const origin = store.triggers.get(ticket.origin.triggerId)
  const facts: Evidence[] = [
    { id: 'goal', title: excerpt(ticket.title, 200), request: excerpt(origin?.text ?? '', 700), scope: excerpt(ticket.mandate.scope, 500),
      strength: ticket.mandate.strength, acceptance: ticket.acceptanceCriteria?.slice(0, 8).map(item => excerpt(item, 180)) },
    { id: 'assignment', stage: ticketStage(ticket), startedAt: assignment.startedAt ?? assignment.createdAt,
      delivery: assignment.deliveredAt, queued: ticket.undelivered.length, state: attempt?.observation.state, review: ticket.review?.state },
  ]
  const batch = ticket.origin.triggerIds.filter(id => id !== ticket.origin.triggerId)
  for (const id of batch.slice(-3)) {
    const item = store.triggers.get(id)
    if (item?.human) facts.push({ id: `origin:${id}`, at: item.at, text: excerpt(item.text, 240) })
  }
  const changes = uncoveredInputs(ticket)
  const unresolved = new Set(changes.map(input => input.id))
  // Keep the last accepted requirements in view even when an earlier ready version claimed to address them.
  const covered = ticket.inputs.filter(input => input.kind === 'trigger' && input.human && !input.context && !input.resolvedAt
    && input.deliveredTo === assignment.id && input.disposition === 'accepted' && !unresolved.has(input.id)).slice(-2)
  for (const input of [...covered, ...changes.slice(-5)]) {
    if (input.kind !== 'trigger') continue
    facts.push({ id: `change:${input.id}`, at: input.at, disposition: input.disposition ?? 'pending', covered: !unresolved.has(input.id),
      delivered: input.deliveredTo === assignment.id, readAt: input.deliveredTo === assignment.id ? input.readAt : undefined,
      text: excerpt(store.triggers.get(input.triggerId)?.text ?? '', 400) })
  }
  const questions = pendingAttentions(ticket)
  for (const item of questions.slice(-2)) facts.push({ id: `question:${item.id}`, at: item.at, question: excerpt(item.question, 200) })
  // Host-assigned references keep worker-supplied keys and withdrawal IDs out of diagnostic output.
  const coverage = ticket.coverage
  const claims = coverage?.items.slice(0, 8).map((item, index) => ({ id: `coverage:${index + 1}`, source: 'worker-claim',
    currentAssignment: coverage.assignmentId === assignment.id, at: coverage.updatedAt, status: item.status, criterion: item.criterion,
    requirement: excerpt(item.requirement, 140), evidence: item.evidence && excerpt(item.evidence, 180) })) ?? []
  const oversized = claims.length !== (coverage?.items.length ?? 0) || Buffer.byteLength(JSON.stringify(claims)) > 4096
  if (!oversized) facts.push(...claims)
  const sample: Sample = { owner: identity, revision }
  const report = assignment.report
  if (report) {
    sample.report = { digest: key(identity, report.summary), summary: excerpt(report.summary, 600), at: report.at }
    facts.push({ id: 'report', at: report.at, state: report.state, summary: sample.report.summary, artifacts: report.artifactIds?.length })
    if (last?.report) facts.push({ id: 'previous', at: last.report.at, summary: last.report.summary,
      sameSummary: last.report.digest === sample.report.digest, sameReportTime: last.report.at === report.at })
  }
  if (attempt) {
    for (const event of activity) {
      sample.lastSeq = event.seq
      facts.push({ id: `event:${event.seq}`, ...event, new: event.seq > (last?.lastSeq ?? 0) })
    }
    if (offline) facts.push({ id: 'offline', since: offlineSince })
  }
  for (const item of incidents.slice(0, 4)) facts.push({ id: `incident:${item.id}`, kind: item.kind, since: item.firstSeenAt })
  return { facts, sample, offline, incomplete: oversized || batch.length > 3 || changes.length > 5 || (ticket.acceptanceCriteria?.length ?? 0) > 8 }
}
