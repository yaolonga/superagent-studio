/** Cross-machine review always uses the control plane's configured forge and published artifacts. */
import { createHash } from 'node:crypto'
import { latestAssignment, reportFreshness, uncoveredInputs, UserError, type ExecutionRepository, type RequirementCheck, type Ticket } from '@superagent-studio/core'
import { executionMatchesDeployment, executionRepository } from '../execution/application/repository-origin.ts'
import type { ArtifactStore } from '@superagent-studio/agent-host/remote/artifacts/store'
import type { Commands } from '../infra/commands.ts'
import { ciCounts } from '../sources/repo/common.ts'
import { repoThreadNumber } from '../sources/repo/github/trigger.ts'
import { repositoryThreadNumber } from '../sources/repo/identity.ts'
import { PullChanged, readPullReview, type PullReview } from '../sources/repo/review.ts'
import { listReportArtifacts } from './report-artifacts.ts'
import type { Store } from './store.ts'

type ExecutionStore = Partial<Pick<Store, 'execution'>>
export interface ReviewEvidenceHost {
  store: { [K in 'tickets' | 'triggers' | 'threads']: Pick<Store[K], 'get'> } & ExecutionStore
  commands: Commands
  artifacts?: ArtifactStore
}
export interface ReviewEvidence {
  ticketId: string
  reportVersion: string
  fingerprint: string
  remote: boolean
  summary: string
  acceptanceCriteria: string[]
  coverage?: RequirementCheck[]
  originTriggerIds: string[]
  coveredInputIds: string[]
  uncoveredInputIds: string[]
  artifacts: ReturnType<typeof listReportArtifacts>
  repository?: ExecutionRepository
  commitSha?: string
  pullNumber?: number
  pullHead?: string
  pull?: PullReview
  problems: string[]
  warnings: string[]
}

export function remoteAssignment(ticket: Ticket, store?: ExecutionStore): boolean {
  const id = latestAssignment(ticket)?.id
  const run = id && store?.execution?.getRunByAssignment(id)
  if (run) {
    const attempt = run.currentAttemptId ? store?.execution?.getAttempt(run.currentAttemptId) : undefined
    return attempt?.nodeIncarnation === 'remote' || run.target.placement === 'remote'
  }
  const route = ticket.executionRoute
  return route?.kind === 'hosted-agent' && !!route.nodeId && route.nodeId !== 'self'
}

/** An old PR closed before this assignment started does not turn a later text-only answer into a PR delivery. */
function pullBindings(ticket: Ticket) {
  const assignment = latestAssignment(ticket)
  const closedByPull = ticket.ended?.outcome === 'merged' || ticket.ended?.outcome === 'closed'
  return (ticket.follows ?? []).filter(item => {
    if (!item.thread.startsWith('github:')) return false
    if (closedByPull || !item.closed || !assignment) return true
    return !(Date.parse(item.closed.at) < Date.parse(assignment.createdAt))
  })
}

export function hasAssignmentPull(ticket: Ticket): boolean { return pullBindings(ticket).length > 0 }

/** Published artifacts and remote PRs must match the evidence examined by the reviewer. */
export function needsReviewEvidence(ticket: Ticket, store?: ExecutionStore): boolean {
  const report = latestAssignment(ticket)?.report
  return report?.state === 'ready' && (!!report.artifactIds?.length || (remoteAssignment(ticket, store) && (!!report.pullNumber || hasAssignmentPull(ticket))))
}

export function currentReviewTicket(host: ReviewEvidenceHost, id: string, version: string): Ticket {
  const ticket = host.store.tickets.get(id)
  const report = ticket && latestAssignment(ticket)?.report
  if (!ticket || !version || report?.state !== 'ready' || report.version !== version) throw new UserError('reviewVersionStale')
  return ticket
}

/** Snapshot only values relevant to this review. A change to an unrelated ticket timestamp does not invalidate the review. */
function localEvidence(host: ReviewEvidenceHost, ticketId: string, reportVersion: string): Omit<ReviewEvidence, 'fingerprint'> {
  const ticket = currentReviewTicket(host, ticketId, reportVersion)
  const report = latestAssignment(ticket)!.report!
  const remote = remoteAssignment(ticket, host.store)
  const problems: string[] = [], warnings: string[] = []
  const artifacts = listReportArtifacts(host.artifacts, ticket)
  if (artifacts.length !== (report.artifactIds ?? []).length) problems.push('A published artifact of this report is unavailable')
  if (reportFreshness(ticket) !== 'current') problems.push('The report does not cover the current inputs')
  const result = { ticketId, reportVersion, remote, summary: report.summary, acceptanceCriteria: ticket.acceptanceCriteria ?? [],
    ...(report.coverage ? { coverage: report.coverage } : {}),
    originTriggerIds: report.originTriggerIds ?? ticket.origin.triggerIds, coveredInputIds: report.coveredInputIds ?? [],
    uncoveredInputIds: uncoveredInputs(ticket).map(item => item.id), artifacts, commitSha: report.commitSha,
    pullNumber: report.pullNumber, pullHead: report.pullHead, problems, warnings }
  const links = pullBindings(ticket)
  if (!report.pullNumber && !links.length) {
    if (report.commitSha) warnings.push('The reported commit has no linked PR and has not been independently verified')
    return result
  }
  const trigger = host.store.triggers.get(ticket.origin.triggerId)
  const deployment = host.commands.deployment
  const repository = executionRepository(deployment)
  if (!repository || !executionMatchesDeployment(ticket, trigger, deployment)) {
    problems.push('The ticket repository is unknown or differs from the current deployment')
    return result
  }
  const bound = links.map(link => {
    const id = link.thread.slice('github:'.length)
    const thread = host.store.threads.get(link.thread)
    const number = repoThreadNumber(id, repository) ?? (thread && thread.ref.source === 'github' && thread.ref.id === id
      ? repositoryThreadNumber(thread, repository, trigger?.threads.some(ref => ref.source === 'github' && ref.id === id) ? trigger : undefined) : undefined)
    return { number, open: !link.closed }
  })
  const current = bound.some(item => item.open) ? bound.filter(item => item.open) : bound
  const pullNumber = report.pullNumber ?? current.at(-1)?.number
  if (!pullNumber || current.some(item => !item.number) || (current.length && !current.some(item => item.number === pullNumber))) {
    problems.push('The PR thread cannot be verified against the ticket and repository')
    return result
  }
  if (remote && !report.commitSha) problems.push(ticket.ended
    ? 'This closed report lacks commit_sha. It cannot be approved or resent.'
    : 'Reject this report and request a new ready report with commit_sha and pr_number')
  if (!report.pullNumber || !report.pullHead) warnings.push('No host snapshot was recorded when this PR was reported')
  return { ...result, repository, pullNumber }
}

export async function readReviewEvidence(host: ReviewEvidenceHost, ticketId: string, reportVersion: string,
  signal?: AbortSignal): Promise<ReviewEvidence> {
  signal?.throwIfAborted()
  const snapshot = localEvidence(host, ticketId, reportVersion)
  const before = JSON.stringify(snapshot)
  for (const artifact of snapshot.artifacts) {
    if (!await host.artifacts?.verified(artifact.artifactId, signal)) {
      snapshot.problems.push(`Published artifact ${artifact.artifactId} is missing or damaged`)
    }
  }
  if (snapshot.artifacts.length && JSON.stringify(localEvidence(host, ticketId, reportVersion)) !== before) throw new UserError('reviewVersionStale')
  if (snapshot.repository && snapshot.pullNumber) {
    let pull: PullReview | undefined
    try { pull = await readPullReview(host.commands.withSignal(signal), snapshot.pullNumber) }
    catch (error) {
      signal?.throwIfAborted()
      host.commands.signal.throwIfAborted()
      // CLI diagnostics, request bodies and private URLs are not review evidence.
      snapshot.problems.push(error instanceof PullChanged ? 'The PR changed while reading evidence. Read it again.'
        : 'Could not verify the PR metadata, diff or checks with the configured account')
    }
    signal?.throwIfAborted()
    if (JSON.stringify(localEvidence(host, ticketId, reportVersion)) !== before) throw new UserError('reviewVersionStale')
    if (pull) {
      snapshot.pull = pull
      if (snapshot.pullHead && snapshot.pullHead !== pull.head) snapshot.problems.push('The PR head changed after the worker reported')
      if (snapshot.commitSha && snapshot.commitSha !== pull.head) snapshot.problems.push('The reported commit_sha does not match the PR head')
      if (pull.truncated) snapshot.warnings.push('The diff preview is truncated. Inspect the full PR before approving.')
      if (!pull.checks.checks.length && !pull.checks.statuses.length) snapshot.warnings.push('No checks were reported by the forge')
      const counts = ciCounts(pull.checks)
      if (counts.failed) snapshot.warnings.push(`${counts.failed} checks failed`)
      if (counts.running) snapshot.warnings.push(`${counts.running} checks are running`)
    }
  }
  return { ...snapshot, fingerprint: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') }
}

/** Re-fetch, including the full diff digest and current check results. Cached pages never authorize an approval. */
export async function verifyReviewEvidence(host: ReviewEvidenceHost, ticketId: string, reportVersion: string,
  fingerprint: string | undefined, signal?: AbortSignal): Promise<string> {
  if (!fingerprint) throw new Error(`Read ticket/${ticketId}/review/${reportVersion} and provide the evidence fingerprint before approving`)
  const evidence = await readReviewEvidence(host, ticketId, reportVersion, signal)
  if (evidence.problems.length) throw new Error(evidence.problems.join('. '))
  if (evidence.fingerprint !== fingerprint) throw new Error('Review evidence changed. Read the latest evidence and review it again.')
  return evidence.fingerprint
}
