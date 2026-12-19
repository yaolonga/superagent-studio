/** Independent Gitea observation cursors and shared, cancellation-safe trigger ingestion. */
import { threadKey } from '@superagent-studio/core'
import { sameName } from '../../../infra/text.ts'
import type { SourceContext } from '../../host.ts'
import { cursorAt, POLL_HORIZON_MS } from '../../poll.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, nameRepoThread } from '../common.ts'
import { branchCiTrigger, commentTrigger, issueTrigger, pullTrigger, repoThreadId, SOURCE, type ForgeOrigin } from '../github/trigger.ts'
import type { RepositoryConfig } from '../index.ts'
import { resolveBaseBranch } from '../../../infra/base-branch.ts'
import { getGiteaBranchHead, getGiteaRepo, listGiteaIssues, listGiteaRepoComments, type GiteaComment, type GiteaIssue } from './client.ts'
import { pullGiteaChecks } from './read.ts'
import { giteaState, type StreamState } from './state.ts'

export interface GiteaRound {
  ctx: SourceContext
  config: RepositoryConfig
  origin: ForgeOrigin & { provider: 'gitea'; baseUrl: string; repository: string }
  token: string
  login: string
  scopeKey: string
  started: string
  signal?: AbortSignal | undefined
}
const { stream: streamKey, branchCi: branchCiKey } = giteaState

/** Cancellation and source disabling never count as a completed read. Check after each awaited ingestion too. */
export function ensureGiteaActive({ ctx, signal }: Pick<GiteaRound, 'ctx' | 'signal'>): void {
  signal?.throwIfAborted()
  if (!ctx.config(SOURCE)) throw new DOMException('The Gitea Source stopped during the poll', 'AbortError')
}

/** Abort failures from an inner operation are cancellation too, even when it has its own lifecycle signal. */
export function rethrowGiteaCancellation(round: GiteaRound, error: unknown): void {
  ensureGiteaActive(round)
  if (error instanceof Error && error.name === 'AbortError') throw error
}

export async function receiveGiteaIssue(round: GiteaRound, issue: GiteaIssue, since: string): Promise<void> {
  ensureGiteaActive(round)
  const { ctx, origin, login } = round
  const author = issue.user?.login ?? issue.user?.username ?? ''
  if (!author || sameName(author, login) || Date.parse(issue.created_at) < Date.parse(since)) return
  const isPr = !!issue.pull_request
  const normalized = {
    number: issue.number, title: issue.title, body: issue.body ?? '',
    html_url: issue.html_url ?? `${origin.baseUrl}/${origin.repository}/${isPr ? 'pulls' : 'issues'}/${issue.number}`,
    created_at: issue.created_at, user: { login: author, type: 'User' },
  }
  await ctx.receive(isPr ? pullTrigger(normalized, login, origin) : issueTrigger(normalized, login, origin))
  ensureGiteaActive(round)
  nameRepoThread(ctx, issue.number, issue.title, origin)
}

/** Finish the other items after an ingestion failure, but retain the caller's cursor so the failed item is retried. */
export async function receiveGiteaComments(
  round: GiteaRound, comments: GiteaComment[], since: string, ref?: { number: number; isPr: boolean },
): Promise<void> {
  const { ctx, origin, login } = round
  const failures: string[] = []
  for (const comment of comments) {
    ensureGiteaActive(round)
    const author = comment.user?.login ?? comment.user?.username ?? ''
    if (!author || sameName(author, login) || Date.parse(comment.updated_at ?? comment.created_at) < Date.parse(since)) continue
    const number = ref?.number ?? Number(/\/(?:issues|pulls)\/(\d+)$/.exec(comment.issue_url ?? comment.pull_request_url ?? '')?.[1]
      ?? /\/(?:issues|pulls)\/(\d+)/.exec(comment.html_url ?? '')?.[1])
    if (!number) continue
    const isPr = ref?.isPr ?? /\/pulls?\//.test(comment.html_url ?? comment.pull_request_url ?? '')
    const url = comment.html_url ?? `${origin.baseUrl}/${origin.repository}/${isPr ? 'pulls' : 'issues'}/${number}#issuecomment-${comment.id}`
    const trigger = commentTrigger({ ...comment, html_url: url, body: comment.body ?? '', user: { login: author, type: 'User' } },
      { number, isPr, url }, 'conversation', login, origin)
    if (!trigger.text) continue
    try {
      await ctx.receive(trigger)
      ensureGiteaActive(round)
      for (const thread of trigger.threads) ctx.threads.describe(threadKey(thread), { url })
    } catch (error) {
      rethrowGiteaCancellation(round, error)
      failures.push(`comment ${comment.id}: ${String(error)}`)
    }
  }
  if (failures.length) throw new Error(failures.join('; '))
}

/** Save kind start times before remote reads so a failed first poll cannot move the observation baseline forward. */
function observation(round: GiteaRound, stream: string, kinds: string[]) {
  ensureGiteaActive(round)
  const key = streamKey(round.scopeKey, stream)
  const previous = round.ctx.state.get(key)
  if (!kinds.length) { round.ctx.state.set(key, undefined); return undefined }
  const state: StreamState = { since: previous?.since ?? round.started,
    started: Object.fromEntries(kinds.map(kind => [kind, previous?.started[kind] ?? round.started])) }
  round.ctx.state.set(key, state)
  const horizon = new Date(Date.parse(round.started) - POLL_HORIZON_MS).toISOString()
  const since = new Date(Math.max(Date.parse(state.since), Date.parse(horizon))).toISOString()
  return { since, floor: (kind: string) => new Date(Math.max(Date.parse(since), Date.parse(state.started[kind]!))).toISOString(),
    commit: () => {
      ensureGiteaActive(round)
      round.ctx.state.set(key, { ...state, since: cursorAt(round.started) })
    } }
}

export async function pollGiteaIssues(round: GiteaRound): Promise<void> {
  const { origin, token, signal, config } = round
  const stream = observation(round, 'issues', [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []])
  if (!stream) return
  const issues = await listGiteaIssues(origin.baseUrl, token, origin.repository, stream.since, undefined, fetch, signal)
  const failures: string[] = []
  for (const issue of issues) {
    ensureGiteaActive(round)
    const kind = issue.pull_request ? 'pulls' : 'issues'
    if (kind === 'pulls' ? !config.observePulls : !config.observeIssues) continue
    try { await receiveGiteaIssue(round, issue, stream.floor(kind)) }
    catch (error) { rethrowGiteaCancellation(round, error); failures.push(`#${issue.number}: ${String(error)}`) }
  }
  if (failures.length) throw new Error(failures.join('; '))
  stream.commit()
}

export async function pollGiteaComments(round: GiteaRound): Promise<void> {
  const { origin, token, signal } = round
  const stream = observation(round, 'comments', round.config.observeComments ? ['comments'] : [])
  if (!stream) return
  const comments = await listGiteaRepoComments(origin.baseUrl, token, origin.repository, stream.since, fetch, signal)
  await receiveGiteaComments(round, comments, stream.floor('comments'))
  stream.commit()
}

export async function pollGiteaBranchCi(round: GiteaRound): Promise<void> {
  ensureGiteaActive(round)
  const { ctx, origin, token, signal, scopeKey } = round
  const key = branchCiKey(scopeKey)
  const previous = ctx.state.get(key)
  if (!round.config.observeCi) {
    // The next enable establishes a new baseline; revisions remain monotonic for deduplication.
    ctx.state.set(key, previous && { revision: previous.revision })
    return
  }
  const branch = resolveBaseBranch(round.config.baseBranch || ctx.deployment.baseBranch)
    || (await getGiteaRepo(origin.baseUrl, token, origin.repository, fetch, signal)).default_branch
  if (!branch) return
  const head = await getGiteaBranchHead(origin.baseUrl, token, origin.repository, branch, fetch, signal)
  const sha = head.commit?.id
  if (!sha) return
  const snapshot = await pullGiteaChecks(origin.baseUrl, token, origin.repository, sha, signal)
  ensureGiteaActive(round)
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const summary = ciSummary(snapshot, branch, `github/commits/${sha}/checks`)
    await ctx.receive(branchCiTrigger(branch, sha, revision, summary, `${origin.baseUrl}/${origin.repository}/commit/${sha}`, origin, failures))
    ensureGiteaActive(round)
    ctx.threads.describe(`${SOURCE}:${repoThreadId(`ci:${branch}`, origin)}`, {
      label: `CI on ${branch}`, facts: { ci: ciFact(counts) },
    })
  }
  ensureGiteaActive(round)
  ctx.state.set(key, { branch, failures: now, revision })
}
