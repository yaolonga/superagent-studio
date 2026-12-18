/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../../../core/index.ts'
import type { Deployment } from '../../../deployment.ts'
import { sameName } from '../../../infra/text.ts'
import { readGiteaPull } from '../gitea/pull.ts'
import type { SourceContext } from '../../host.ts'
import { githubPage, repoThreadId, repoThreadNumber, SOURCE, UserSchema, type ForgeOrigin } from './trigger.ts'
import { normalizeForgeBaseUrl } from '../provider.ts'
import { nameRepoThread } from '../common.ts'
import { repoOriginOf, sameRepoOrigin, triggerOriginOf } from '../identity.ts'
import { canonicalDigest } from '../../../execution/providers/shared/canonical-digest.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
  /** Optional for old GitHub/Gitea fixtures and historical API payloads. */
  base: z.looseObject({ ref: z.string().optional(), repo: z.looseObject({ full_name: z.string().optional() }).nullish() }).nullish(),
})
export type Pull = z.infer<typeof PullSchema> & { number: number }
export const readPull = async (ctx: SourceContext, number: number, signal?: AbortSignal): Promise<Pull> => {
  if (ctx.deployment.provider === 'gitea') return readGiteaPull(ctx, number, signal)
  return { ...await ctx.commands.withSignal(signal).api(PullSchema, `pulls/${number}`), number }
}
const pullNumber = (thread: string): number | undefined => {
  if (!thread.startsWith(`${SOURCE}:`)) return undefined
  const rest = thread.slice(SOURCE.length + 1)
  if (/^\d+$/.test(rest)) return Number(rest)
  const scopedMatch = /^(?:gitea|github):.*:(\d+)$/.exec(rest)
  return scopedMatch ? Number(scopedMatch[1]) : undefined
}
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false, origin?: ForgeOrigin): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => {
    const id = item.thread.startsWith(`${SOURCE}:`) ? item.thread.slice(SOURCE.length + 1) : ''
    return (origin ? repoThreadNumber(id, origin) : pullNumber(item.thread)) ?? []
  })
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
/** True when the PR was opened by the agent account from a branch in the configured repository (not a fork). */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository'>): boolean =>
  sameName(pr.user.login, deployment.github.login) && sameName(pr.head?.repo?.full_name ?? '', deployment.repository)
/** True when a branch belongs to the ticket. New hosted executions use their persisted exact head branch. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'> & Partial<Pick<Ticket, 'id' | 'executionRoute'>>, ref: string): boolean => {
  const execution = ticket.execution
  if (!execution?.name) return false
  if (execution.headBranch) return ref === execution.headBranch
  // Existing remote tickets may predate the persisted head branch. Accept only the exact legacy branch derived from
  // the ticket ID; local/fixture tickets without a route retain the historical suffix contract for compatibility.
  if (ticket.id && ticket.executionRoute?.kind === 'hosted-agent' && ticket.executionRoute.nodeId !== 'self') {
    const ticketKey = canonicalDigest(ticket.id).slice(0, 24)
    return ref === `ticket/${execution.name}-${ticketKey}`
  }
  return ref.split('/').at(-1) === execution.name
}
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
const originOf = (deployment: SourceContext['deployment']): ForgeOrigin => repoOriginOf(deployment)

const pullThreadId = (ctx: SourceContext, number: number): string => repoThreadId(number, originOf(ctx.deployment))

const pullThreadKey = (ctx: SourceContext, number: number): string => `${SOURCE}:${pullThreadId(ctx, number)}`

/**
 * A frozen execution base is a delivery invariant. When no base was frozen, keep legacy fixtures and source behaviour,
 * while still rejecting an explicitly reported base repository that points at a different configured repository.
 */
const baseMatchesDeployment = (pr: Pull, deployment: Pick<Deployment, 'repository'>, frozenBase?: string): boolean => {
  const base = pr.base
  if (frozenBase) return base?.ref === frozenBase && sameName(base.repo?.full_name ?? '', deployment.repository)
  return !base?.repo?.full_name || sameName(base.repo.full_name, deployment.repository)
}

export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const currentOrigin = originOf(ctx.deployment)
  const executionOrigin = ticket.execution && 'repositoryOrigin' in ticket.execution
    ? ticket.execution.repositoryOrigin as ForgeOrigin | null : undefined
  const sourceOrigin = source && triggerOriginOf(source)
  const frozen = executionOrigin === null ? undefined : executionOrigin ?? sourceOrigin
  if (!frozen || !sameRepoOrigin(frozen, currentOrigin)) return 'Ticket belongs to a different or unidentified repository deployment'
  const frozenBase = ticket.execution?.baseBranch?.trim()
  if (!baseMatchesDeployment(pr, ctx.deployment, frozenBase)) return 'PR base branch or repository does not match the Ticket execution base'
  const started = source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number
    && sameRepoOrigin(sourceOrigin, currentOrigin)
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head.ref)
  if (!started && !opened) {
    return `PR does not belong to this ticket: use the source PR or the persisted delivery branch for this Ticket; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => pullsOf(item, true, currentOrigin).includes(pr.number))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const expectedKey = pullThreadKey(ctx, pr.number)
  const follow = ticket.follows?.find(item => item.thread === expectedKey)
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened)
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) closePull(ctx, pr)
  else {
    const currentOrigin = originOf(ctx.deployment)
    const candidates = agentPull(pr, ctx.deployment) ? ctx.tickets.open().filter(ticket => {
      const frozen = ticket.execution && 'repositoryOrigin' in ticket.execution
        ? ticket.execution.repositoryOrigin as ForgeOrigin | null : undefined
      const source = ctx.triggers.get(ticket.origin.triggerId)
      const origin = frozen === null ? undefined : frozen ?? (source && triggerOriginOf(source))
      return sameRepoOrigin(origin, currentOrigin) && baseMatchesDeployment(pr, ctx.deployment, ticket.execution?.baseBranch?.trim()) && ticketBranch(ticket, pr.head.ref)
    }) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    const expectedKey = pullThreadKey(ctx, pr.number)
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === expectedKey && item.closed)
    if (ticket && (reopened || pullsOf(ticket, true, originOf(ctx.deployment)).every(number => number === pr.number))) claimPull(ctx, ticket.id, pr)
  }
  ctx.threads.describe(pullThreadKey(ctx, pr.number), { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  if (pr.title) nameRepoThread(ctx, pr.number, pr.title, originOf(ctx.deployment))
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean): void {
  const id = pullThreadId(ctx, pr.number)
  const origin = originOf(ctx.deployment)
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id }, own)
    ctx.threads.patch(`${SOURCE}:${id}`, { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
    if (pr.title) nameRepoThread(ctx, pr.number, pr.title, origin)
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull): void {
  if (!ctx.tickets.open().some(ticket => pullsOf(ticket, true, originOf(ctx.deployment)).includes(pr.number))) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: pullThreadId(ctx, pr.number) }, pr.merged ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string, giteaBaseUrl?: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && pullNumber(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const number = pullNumber(follow.thread)!
  const url = giteaBaseUrl ? `${normalizeForgeBaseUrl(giteaBaseUrl)}/${repository}/pulls/${number}` : githubPage(repository, number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
