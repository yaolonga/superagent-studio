/** Gitea polling: failure-isolated notifications, observations, open PRs, and subscribed discussions. */
import type { Thread } from '@superagent-studio/core'
import { sameName } from '../../../infra/text.ts'
import { getGiteaIssue, GiteaApiError, listGiteaIssueComments, listGiteaNotifications } from './client.ts'
import { pullGiteaChecks } from './read.ts'
import { observePull, pullsOf, readPull } from '../github/pull.ts'
import { reconcilePullCi, nameRepoThread } from '../common.ts'
import { repoThreadNumber, SOURCE, type ForgeOrigin } from '../github/trigger.ts'
import type { RepositoryConfig } from '../index.ts'
import type { SourceContext } from '../../host.ts'
import { cursorAt, polled, POLL_HORIZON_MS } from '../../poll.ts'
import { sameRepoOrigin, triggerOriginOf } from '../identity.ts'
import { giteaState } from './state.ts'
import {
  ensureGiteaActive, pollGiteaBranchCi, pollGiteaComments, pollGiteaIssues,
  receiveGiteaComments, receiveGiteaIssue, rethrowGiteaCancellation, type GiteaRound,
} from './streams.ts'

const { since: sinceKey, retries: retriesKey, threadCursor: threadCursorKey } = giteaState

/** Executes every independent work item before reporting errors; cancellation never commits an incomplete cursor. */
export async function pollGiteaRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const config = ctx.config<RepositoryConfig>(SOURCE)
  const gitea = ctx.deployment.gitea
  if (!config || !gitea) return 60
  const { baseUrl, token, login } = gitea
  const repository = ctx.deployment.repository
  const round: GiteaRound = { ctx, config, token, login, signal,
    origin: { provider: 'gitea', baseUrl, repository }, scopeKey: `${baseUrl}|${repository}`, started: new Date().toISOString() }
  // Shared CI reconciliation awaits receive before writing its baseline. Guard that boundary without changing host getters.
  const ciContext = Object.create(ctx) as SourceContext
  ciContext.receive = async trigger => {
    ensureGiteaActive(round)
    const result = await ctx.receive(trigger)
    ensureGiteaActive(round)
    return result
  }
  const failures: string[] = []
  const attempt = async (label: string, work: () => Promise<void>): Promise<boolean> => {
    ensureGiteaActive(round)
    try { await work(); ensureGiteaActive(round); return true }
    catch (error) {
      rethrowGiteaCancellation(round, error)
      failures.push(`${label}: ${String(error)}`)
      return false
    }
  }

  await attempt('notifications', () => pollNotifications(round))
  await attempt('issues/pulls', () => pollGiteaIssues(round))
  await attempt('comments', () => pollGiteaComments(round))
  await attempt('default branch CI', () => pollGiteaBranchCi(round))

  const openPulls = new Set(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true, round.origin)))
  for (const number of openPulls) {
    await attempt(`PR #${number}`, async () => {
      const pr = await readPull(ctx, number, signal)
      ensureGiteaActive(round)
      const ended = await observePull(ctx, pr)
      ensureGiteaActive(round)
      if (!ended && pr.head.sha) {
        const snapshot = await pullGiteaChecks(baseUrl, token, repository, pr.head.sha, signal)
        ensureGiteaActive(round)
        await reconcilePullCi(ciContext, number, pr, snapshot, round.origin)
        ensureGiteaActive(round)
      }
    })
  }

  for (const thread of ctx.threads.subscribed(SOURCE)) {
    const number = currentThreadNumber(ctx, thread, round.origin)
    if (!number || !polled(ctx, thread)) continue
    const ok = await attempt(`thread #${number}`, async () => {
      const key = threadCursorKey(`${round.scopeKey}:${number}`)
      const since = ctx.state.get(key) ?? thread.createdAt
      const issue = await getGiteaIssue(baseUrl, token, repository, number, fetch, signal)
      const comments = await listGiteaIssueComments(baseUrl, token, repository, number, fetch, signal)
      await receiveGiteaComments(round, comments, since, { number, isPr: !!issue.pull_request })
      ensureGiteaActive(round)
      ctx.threads.patch(thread.key, { number, isPr: !!issue.pull_request, ...(issue.html_url ? { url: issue.html_url } : {}) })
      if (issue.title) nameRepoThread(ctx, number, issue.title, round.origin)
      ctx.state.set(key, cursorAt(round.started))
    })
    ctx.threads.patch(thread.key, { pollError: ok ? undefined : failures.at(-1) })
  }

  ensureGiteaActive(round)
  if (failures.length) throw new Error(`${failures.length} Gitea reads failed: ${failures.slice(0, 5).join('; ')}`)
  ctx.report(SOURCE, { state: 'ready', detail: `Gitea (${repository})` })
  return config.pollSeconds
}

/** Keep failed notifications with their original read window even after the account-wide list cursor advances. */
async function pollNotifications(round: GiteaRound): Promise<void> {
  const { ctx, origin, token, signal, scopeKey, started } = round
  const stored = ctx.state.get(sinceKey(scopeKey))
  const horizon = Date.parse(started) - POLL_HORIZON_MS
  // Persist the initial activation boundary even if the first listing fails, matching GitHub's startup behavior.
  const since = new Date(Math.max(Date.parse(stored ?? started), horizon)).toISOString()
  if (!stored) ctx.state.set(sinceKey(scopeKey), since)
  const retries = { ...ctx.state.get(retriesKey(scopeKey)) }
  const pending = new Map(Object.entries(retries).map(([number, retry]) => [Number(number), retry.since]))
  const failures: string[] = []
  let listed = false
  try {
    const notifications = await listGiteaNotifications(origin.baseUrl, token, since, fetch, signal)
    ensureGiteaActive(round)
    listed = true
    for (const notification of notifications) {
      if (!sameName(notification.repository?.full_name ?? '', origin.repository)) continue
      const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec(notification.subject?.url ?? '')?.[1])
      if (number && !pending.has(number)) pending.set(number, since)
    }
  } catch (error) { rethrowGiteaCancellation(round, error); failures.push(`list: ${String(error)}`) }

  for (const [number, window] of pending) {
    ensureGiteaActive(round)
    try {
      const issue = await getGiteaIssue(origin.baseUrl, token, origin.repository, number, fetch, signal)
      await receiveGiteaIssue(round, issue, window)
      const comments = await listGiteaIssueComments(origin.baseUrl, token, origin.repository, number, fetch, signal)
      await receiveGiteaComments(round, comments, window, { number, isPr: !!issue.pull_request })
      ensureGiteaActive(round)
      delete retries[number]
    } catch (error) {
      rethrowGiteaCancellation(round, error)
      // A 404 can mean temporary private-repository access loss; only an explicit 410 is permanently gone.
      if (error instanceof GiteaApiError && error.status === 410) { delete retries[number]; continue }
      retries[number] = { since: window, failedAt: retries[number]?.failedAt ?? started, attempts: (retries[number]?.attempts ?? 0) + 1 }
      failures.push(`#${number}: ${String(error)}`)
    }
  }
  ensureGiteaActive(round)
  ctx.atomic(() => {
    ctx.state.set(retriesKey(scopeKey), retries)
    if (listed) ctx.state.set(sinceKey(scopeKey), cursorAt(started))
  })
  if (failures.length) throw new Error(failures.join('; '))
}

/** Legacy bare-number threads are eligible only when their saved URL proves this exact repository origin. */
function currentThreadNumber(ctx: SourceContext, thread: Thread, origin: ForgeOrigin): number | undefined {
  const id = thread.ref.id
  const current = repoThreadNumber(id, origin)
  if (current) return current
  if (!/^\d+$/.test(id) || !origin.baseUrl || !origin.repository) return undefined
  const latest = ctx.triggers.latest(thread.key)
  const legacyUrl = typeof thread.meta.url === 'string' ? thread.meta.url : latest?.url ?? latest?.channel?.address.url
  if (!legacyUrl) return undefined
  const legacyOrigin = latest ? triggerOriginOf(latest) : undefined
  if (legacyOrigin && !sameRepoOrigin(legacyOrigin, origin)) return undefined
  try {
    const url = new URL(legacyUrl), base = new URL(origin.baseUrl)
    if (url.origin !== base.origin) return undefined
    const prefix = `${base.pathname.replace(/\/$/, '')}/${origin.repository}/`
    if (!url.pathname.startsWith(prefix)) return undefined
    const match = /^(?:issues|pulls)\/(\d+)(?:\/|$)/.exec(url.pathname.slice(prefix.length))
    return match?.[1] === id ? Number(id) : undefined
  } catch { return undefined }
}
