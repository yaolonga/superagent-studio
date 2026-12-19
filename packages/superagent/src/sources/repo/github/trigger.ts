/** Normalizes GitHub issues, pull requests, comments, reviews, and CI transitions into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '@superagent-studio/core'
import { escapeRegExp, sameName } from '../../../infra/text.ts'

export const SOURCE = 'github'

export interface ForgeOrigin {
  provider: 'github' | 'gitea'
  baseUrl?: string
  repository?: string
}

function publicGithubOrigin(url?: string | null): ForgeOrigin | undefined {
  if (!url) return undefined
  const match = /^https:\/\/(?:github\.com\/|api\.github\.com\/repos\/)([^/]+\/[^/]+)\//i.exec(url)
  return match ? { provider: 'github', repository: match[1] } : undefined
}

/** Metadata kept on repository triggers so admission can reject an event from a previous deployment. */
export function originMeta(origin?: ForgeOrigin): Record<string, unknown> {
  return origin
    ? { origin: { provider: origin.provider, ...(origin.baseUrl ? { baseUrl: origin.baseUrl } : {}), ...(origin.repository ? { repository: origin.repository } : {}) } }
    : {}
}

export function repoThreadId(numberOrBranch: number | string, origin?: ForgeOrigin): string {
  if (origin?.provider === 'gitea') {
    return `gitea:${origin.baseUrl ? new URL(origin.baseUrl).href.replace(/\/$/, '') : ''}:${origin.repository?.toLowerCase() ?? ''}:${numberOrBranch}`
  }
  if (origin?.repository) return `github:https://github.com:${origin.repository.toLowerCase()}:${numberOrBranch}`
  return String(numberOrBranch)
}

/** Returns a numeric Thread address only when it belongs to the requested repository origin. */
export function repoThreadNumber(threadId: string, origin: ForgeOrigin): number | undefined {
  if (!origin.repository) return undefined
  const site = origin.provider === 'gitea' ? origin.baseUrl ? new URL(origin.baseUrl).href.replace(/\/$/, '') : '' : 'https://github.com'
  const prefix = `${origin.provider}:${site}:`
  if (!threadId.startsWith(prefix)) return undefined
  const rest = threadId.slice(prefix.length)
  const separator = rest.indexOf(':')
  if (separator < 0 || !sameName(rest.slice(0, separator), origin.repository)) return undefined
  const number = rest.slice(separator + 1)
  return number && /^\d+$/.test(number) ? Number(number) : undefined
}

function originKeyPrefix(kind: string, origin?: ForgeOrigin): string[] {
  if (origin?.provider === 'gitea') {
    return [`gitea-${kind}`, origin.baseUrl ?? '', origin.repository?.toLowerCase() ?? '']
  }
  if (origin?.repository) return [`github-${kind}`, 'https://github.com', origin.repository.toLowerCase()]
  return [`github-${kind}`]
}

/** Repository reply address carrying platform, host, and repository identity so cross-provider replies never misroute. */
export const githubChannel = (number: number, url?: string, origin = publicGithubOrigin(url)): ChannelRef => ({
  source: SOURCE,
  thread: `${SOURCE}:${repoThreadId(number, origin)}`,
  address: {
    number: String(number),
    ...(url ? { url } : {}),
    ...(origin ? {
      provider: origin.provider,
      ...(origin.baseUrl ? { baseUrl: origin.baseUrl } : {}),
      ...(origin.repository ? { repository: origin.repository } : {}),
    } : {}),
  },
})
export const githubPage = (repository: string, number: number, pr = false): string =>
  `https://github.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
/** Parses a web or API URL for an Issue, PR, or review comment in `repository`; returns undefined for other URLs or repositories. */
export function githubAddress(url: string, repository: string): { number: number; pr: boolean; discussion?: number } | undefined {
  const address = /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([^/]+\/[^/]+)\/(issues|pulls?)\/(\d+)\/?(?:#discussion_r(\d+)|#[\w-]*)?$/i
  const match = address.exec(url)
  if (!match || !sameName(match[1]!, repository)) return undefined
  return { number: Number(match[3]), pr: match[2]!.toLowerCase() !== 'issues', ...match[4] ? { discussion: Number(match[4]) } : {} }
}
/** GitHub returns a deleted account as `null` and displays it as `ghost`. */
export const UserSchema = z.looseObject({ login: z.string(), type: z.string().optional() }).nullable()
  .transform(user => user ?? { login: 'ghost', type: 'User' })
/**
 * A GitHub comment or review; a review carries `state` and `commit_id`, and an inline review comment carries its file,
 * line, diff hunk, and `in_reply_to_id` (the root comment ID of its review thread).
 */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema, html_url: z.string().nullish(),
  created_at: z.string().nullish(), updated_at: z.string().nullish(), submitted_at: z.string().nullish(),
  state: z.string().nullish(), commit_id: z.string().nullish(),
  path: z.string().nullish(), line: z.number().nullish(), original_line: z.number().nullish(), diff_hunk: z.string().nullish(),
  in_reply_to_id: z.number().nullish(),
})
export type GithubComment = z.infer<typeof CommentSchema>
/** An Issue as `issues/<number>` returns it; GitHub sets `pull_request` when the number is a pull request. */
export const IssueSchema = CommentSchema.extend({
  number: z.number(), title: z.string(), state: z.string(), created_at: z.string(), html_url: z.string(),
  pull_request: z.looseObject({ url: z.string() }).nullish(),
})
export type GithubIssue = z.infer<typeof IssueSchema>
type Opened = Pick<GithubIssue, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>
export interface PullRef { number: number; isPr: boolean; url?: string; prAuthor?: string }
/**
 * True when GitHub reports the account as a regular user rather than a bot or GitHub App.
 * Review bots running under ordinary user accounts count as human here; the prompts identify which accounts are automated.
 */
export const isHumanLogin = (user: { login: string; type?: string }): boolean =>
  !/\[bot\]$/.test(user.login) && (!user.type || user.type === 'User')
/** Formats an inline review comment's file:line and the trailing lines of its diff hunk, which GitHub ends at the commented line. */
export function reviewPlace(comment: GithubComment): string {
  const line = comment.line ?? comment.original_line
  const hunk = (comment.diff_hunk ?? '').split('\n').slice(-3).join('\n')
  return [`${comment.path}${line != null ? `:${line}` : ''}`, hunk].filter(Boolean).join('\n')
}
function commentText(comment: GithubComment, kind: 'conversation' | 'inline' | 'review'): string {
  const decided = kind === 'review' && comment.state && comment.state !== 'COMMENTED'
  const decision = decided ? `${comment.state} review of commit ${comment.commit_id ?? 'unknown'}` : ''
  const place = kind === 'inline' && comment.path ? reviewPlace(comment) : ''
  return [decision, place, comment.body ?? ''].filter(Boolean).join('\n\n')
}
export const mentions = (text: string, login: string, provider: ForgeOrigin['provider'] = 'github'): boolean => {
  // Gitea permits dots inside account names. A final dot remains sentence punctuation, while `.name` is part of another login.
  const right = provider === 'gitea' ? '(?![a-zA-Z0-9_-]|\\.[a-zA-Z0-9_-])' : '(?![a-zA-Z0-9_.-])'
  return new RegExp(`(?<![@a-zA-Z0-9_.-])@${escapeRegExp(login)}${right}`, 'i').test(text)
}
const author = (user: { login: string; type?: string }, agent: string) =>
  ({ actor: { source: SOURCE, id: user.login }, human: isHumanLogin(user) && !sameName(user.login, agent) })
/** Builds a trigger for a comment or review; text is empty for a bodyless comment or a `COMMENTED` review without a body. */
export function commentTrigger(
  comment: GithubComment,
  ref: PullRef,
  kind: 'conversation' | 'inline' | 'review',
  agent: string,
  origin?: ForgeOrigin,
): Trigger {
  origin ??= publicGithubOrigin(comment.html_url ?? ref.url)
  const at = comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? new Date().toISOString()
  const version = comment.updated_at ?? comment.submitted_at ?? ''
  const threadId = repoThreadId(ref.number, origin)
  const id = key(...originKeyPrefix('comment', origin), comment.html_url ?? `${SOURCE}:${threadId}`, String(comment.id), version)
  return { id, source: SOURCE, threads: [{ source: SOURCE, id: threadId }], ...author(comment.user, agent), at,
    text: commentText(comment, kind),
    ...(mentions(comment.body ?? '', agent, origin?.provider) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(ref.number, comment.html_url ?? undefined, origin),
    ...(comment.html_url ?? ref.url ? { url: comment.html_url ?? ref.url } : {}),
    meta: { number: ref.number, isPr: ref.isPr, ...originMeta(origin), ...(ref.prAuthor ? { prAuthor: ref.prAuthor } : {}), commentId: comment.id, kind,
      ...comment.path ? { path: comment.path, line: comment.line ?? comment.original_line ?? null } : {},
      ...comment.in_reply_to_id ? { inReplyTo: comment.in_reply_to_id } : {} } }
}
/**
 * Builds the trigger for a newly opened Issue's title and body.
 * The ID is the same as when Issue bodies were stored previously, so already-stored bodies are not ingested again.
 */
export function issueTrigger(issue: Opened, agent: string, origin?: ForgeOrigin): Trigger {
  origin ??= publicGithubOrigin(issue.html_url)
  const body = issue.body ?? ''
  const threadId = repoThreadId(issue.number, origin)
  return { id: key(...originKeyPrefix('issue', origin), String(issue.number)), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId }], ...author(issue.user, agent), at: issue.created_at,
    text: `${issue.title}\n\n${body}`,
    ...(mentions(body, agent, origin?.provider) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(issue.number, issue.html_url, origin), url: issue.html_url, meta: { number: issue.number, isPr: false, kind: 'issue', ...originMeta(origin) } }
}
/**
 * Builds the trigger for a newly opened PR's title and description.
 * PR and Issue numbers share one sequence in GitHub and never collide, so this reuses `issueTrigger`'s `github-issue` ID format.
 */
export function pullTrigger(pull: Opened, agent: string, origin?: ForgeOrigin): Trigger {
  origin ??= publicGithubOrigin(pull.html_url)
  return { ...issueTrigger(pull, agent, origin), meta: { number: pull.number, isPr: true, prAuthor: pull.user.login, kind: 'pull', ...originMeta(origin) } }
}
// Only a live repository observation can start an isolated trial. Replayed JSON is evidence only.
const branchObservations = new WeakSet<Trigger>()
export const observedBranchCi = (trigger: Trigger): boolean => branchObservations.has(trigger)

/** Builds a trigger for a default-branch CI transition; default-branch CI has no person to reply to, so it has no `channel`. */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string, origin?: ForgeOrigin, failedChecks?: string[]): Trigger {
  origin ??= publicGithubOrigin(url)
  const trigger: Trigger = { id: key(...originKeyPrefix('ci', origin), `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: repoThreadId(`ci:${branch}`, origin) }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, url, meta: { ci: true, branch, sha, revision, ...originMeta(origin), ...(failedChecks ? { failedChecks } : {}) } }
  if (failedChecks?.length) branchObservations.add(trigger)
  return trigger
}
export function ciTrigger(pr: { number: number; html_url: string; user: { login: string } }, revision: number, summary: string, origin?: ForgeOrigin): Trigger {
  origin ??= publicGithubOrigin(pr.html_url)
  const threadId = repoThreadId(pr.number, origin)
  return { id: key(...originKeyPrefix('ci', origin), String(pr.number), String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: threadId }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, channel: githubChannel(pr.number, undefined, origin), url: pr.html_url,
    meta: { number: pr.number, isPr: true, prAuthor: pr.user.login, ci: true, revision, ...originMeta(origin) } }
}
