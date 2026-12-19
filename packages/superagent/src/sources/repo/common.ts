/** Shared repository helpers for CI check snapshots, thread naming, and idempotent reply markers across GitHub, Gitea, and future forges. */
import { key, type ThreadFact } from '@superagent-studio/core'
import { sameName } from '../../infra/text.ts'
import { record } from '../../kv.ts'
import { githubState } from './github/state.ts'
import { repoOriginOf } from './identity.ts'
import { ciTrigger, repoThreadId, SOURCE, type ForgeOrigin } from './github/trigger.ts'
import type { Pull } from './github/pull.ts'
import type { SourceContext } from '../host.ts'

export interface CiCheck { name: string; status: string; conclusion: string | null }
export interface CiStatus { context: string; state: string }
export interface CiSnapshot { head: string; checks: CiCheck[]; statuses: CiStatus[] }

/** Check conclusions and status states that count as failures; `success`, `neutral`, `skipped`, and `stale` do not. */
const FAILING = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'error'])

export function ciCounts(snapshot: CiSnapshot): { failed: number; running: number } {
  const statuses = snapshot.statuses ?? []
  return {
    failed: snapshot.checks.filter(check => FAILING.has(check.conclusion ?? '')).length + statuses.filter(status => FAILING.has(status.state)).length,
    running: snapshot.checks.filter(check => check.status !== 'completed').length + statuses.filter(status => status.state === 'pending').length,
  }
}

export function ciSummary(snapshot: CiSnapshot, where: string, read: string): string {
  const checks = snapshot.checks.map(check => ({ name: check.name, failed: FAILING.has(check.conclusion ?? ''), running: check.status !== 'completed' }))
  const statuses = (snapshot.statuses ?? []).map(status => ({ name: status.context, failed: FAILING.has(status.state), running: status.state === 'pending' }))
  const results = [...checks, ...statuses]
  const failed = results.filter(result => result.failed).map(result => result.name)
  const running = results.filter(result => result.running).map(result => result.name)
  const names = (list: string[]) => list.slice(0, 5).join(', ') + (list.length > 5 ? `, and ${list.length - 5} more` : '')
  const at = `on ${where} at ${snapshot.head.slice(0, 7)}`
  const still = running.length ? `; ${running.length} still running` : ''
  const line = failed.length ? `CI failed ${failed.length}/${results.length} ${at}: ${names(failed)}${still}`
    : running.length ? `CI running ${running.length}/${results.length} ${at}: ${names(running)}`
      : `CI passed ${results.length}/${results.length} ${at}`
  return `${line}\nRead ${read} for every check.`
}

export function ciFailures(snapshot: CiSnapshot): string[] {
  return [
    ...snapshot.checks.filter(check => FAILING.has(check.conclusion ?? '')).map(check => check.name),
    ...(snapshot.statuses ?? []).filter(status => FAILING.has(status.state)).map(status => status.context),
  ].sort()
}

export function ciFact(counts: { failed: number; running: number }): ThreadFact {
  if (counts.failed) return { label: { zh: 'CI 失败', en: 'CI failed' }, value: String(counts.failed), problem: true }
  if (counts.running) return { label: { zh: 'CI 进行中', en: 'CI running' }, value: String(counts.running) }
  return { label: 'CI', value: { zh: '通过', en: 'passed' } }
}

/** Reconciles a PR's CI snapshot against the stored baseline, emitting a CI trigger on state changes. */
export async function reconcilePullCi(
  ctx: SourceContext,
  number: number,
  pr: Pull,
  snapshot: CiSnapshot,
  origin?: ForgeOrigin,
): Promise<void> {
  const fingerprint = key(JSON.stringify(snapshot))
  const stateKey = origin?.provider === 'gitea'
    ? record<{ fingerprint: string; revision: number }>(`gitea-ci:${key(origin.baseUrl ?? '', origin.repository ?? '', String(number))}`)
    : githubState(origin ?? repoOriginOf(ctx.deployment)).ci(number)
  const previous = ctx.state.get(stateKey)
  const threadId = repoThreadId(number, origin)
  if (previous?.fingerprint === fingerprint) {
    ctx.threads.describe(`${SOURCE}:${threadId}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
    return
  }
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, `PR #${number}`, `github/pulls/${number}/checks`), origin))
  ctx.state.set(stateKey, { fingerprint, revision })
  ctx.threads.describe(`${SOURCE}:${threadId}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}

/** Sets a repository Issue/PR thread's display title and `#number` fact. */
export function nameRepoThread(ctx: SourceContext, number: number, title: string, origin?: ForgeOrigin): void {
  const id = repoThreadId(number, origin)
  ctx.threads.patch(`${SOURCE}:${id}`, { title })
  ctx.threads.describe(`${SOURCE}:${id}`, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}

export const replyMarker = (messageId: string): string => `<!-- dsh-superagent:${messageId} -->`

export function hasPostedComment(
  comments: readonly { author?: string | undefined; body?: string | null | undefined }[],
  login: string,
  marker: string,
): boolean {
  return comments.some(c => sameName(c.author ?? '', login) && (c.body ?? '').includes(marker))
}
