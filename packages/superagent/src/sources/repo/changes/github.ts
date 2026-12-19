/** GitHub repository writes use only the control plane's configured account. */
import { z } from 'zod'
import { CliError, type Commands } from '../../../infra/commands.ts'
import { sameName } from '../../../infra/text.ts'
import { pullChecks } from '../github/read.ts'
import type { ForgeChangePort, ForgeCapabilities, ForgeDeliveryReceipt, PullSnapshot, CreateOrAdoptPullInput, UpdatePullInput, UpdatePullReceipt, CommentReceipt, ResolveReceipt } from './contract.ts'
import { ForgeChangeError } from './contract.ts'
import { assertSameComment, beforeWrite, branchName, commentContent, validateCreate, validateNumber, validateUpdate } from './common.ts'

const Hash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)
const User = z.looseObject({ login: z.string().min(1) })
const Repo = z.looseObject({ full_name: z.string().min(1) }).nullable()
const Pull = z.looseObject({
  number: z.number().int().positive(), title: z.string().optional(), state: z.string(), html_url: z.string().optional(), merged: z.boolean().optional(), user: User,
  head: z.looseObject({ ref: z.string(), sha: Hash, repo: Repo }),
  base: z.looseObject({ ref: z.string(), sha: Hash, repo: Repo }),
})
const Comment = z.looseObject({
  id: z.number().int().positive(), body: z.string().nullable().optional(), in_reply_to_id: z.number().int().positive().nullable().optional(),
  user: User, html_url: z.string().optional(),
})
const Thread = z.looseObject({
  id: z.string(), isResolved: z.boolean(), viewerCanResolve: z.boolean(),
  pullRequest: z.looseObject({ number: z.number().int().positive(), repository: z.looseObject({ nameWithOwner: z.string() }) }),
})
const capabilities: ForgeCapabilities = Object.freeze({ createPull: true, updatePull: true, commentPull: true, replyReview: true, resolveReviewThread: true })

/** Implements authorized pull-request and review operations through GitHub. */
export class GithubChangePort implements ForgeChangePort {
  constructor(private readonly commands: Commands) {}
  capabilities(): ForgeCapabilities { return capabilities }
  private get repo(): string { return this.commands.deployment.repository }
  private get actor(): string { return this.commands.deployment.github.login }
  private api(signal?: AbortSignal): Commands { return this.commands.withSignal(signal) }
  private url(number: number): string { return `https://github.com/${this.repo}/pull/${number}` }

  async getDefaultBranch(signal?: AbortSignal): Promise<string> {
    const item = await this.api(signal).api(z.looseObject({ default_branch: z.string().min(1) }), '')
    if (!branchName(item.default_branch)) throw new ForgeChangeError('INVALID_BASE_REF', 'Forge returned an invalid default branch')
    return item.default_branch
  }

  async inspectRemoteBranch(branch: string, signal?: AbortSignal): Promise<{ exists: boolean; sha?: string }> {
    if (!branchName(branch)) throw new ForgeChangeError('INVALID_HEAD_REF', 'branch must be a repository branch name')
    try {
      const item = await this.api(signal).api(z.looseObject({ name: z.string(), commit: z.looseObject({ sha: Hash }) }), `branches/${encodeURIComponent(branch)}`)
      if (item.name !== branch) throw new ForgeChangeError('REMOTE_HEAD_MISMATCH', 'Forge returned a different branch')
      return { exists: true, sha: item.commit.sha }
    } catch (error) {
      if (error instanceof CliError && error.code === 404) return { exists: false }
      throw error
    }
  }

  private async pull(number: number, signal?: AbortSignal): Promise<z.infer<typeof Pull>> {
    validateNumber(number)
    const pr = await this.api(signal).api(Pull, `pulls/${number}`)
    if (pr.number !== number) throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'Forge returned a different PR')
    return pr
  }

  async inspectPull(input: { prNumber?: number }, signal?: AbortSignal): Promise<PullSnapshot> {
    validateNumber(input.prNumber)
    const pr = await this.pull(input.prNumber, signal)
    const checks = await pullChecks(this.api(signal), pr.head.sha)
    return { provider: 'github', repository: this.repo, pr_number: pr.number, base: pr.base.ref, head: pr.head.ref, head_sha: pr.head.sha,
      base_repository: pr.base.repo?.full_name ?? '', head_repository: pr.head.repo?.full_name ?? '', author: pr.user.login,
      state: pr.merged ? 'merged' : pr.state, url: pr.html_url ?? this.url(pr.number), checks, capabilities }
  }

  private async list<T>(schema: z.ZodType<T>, path: string, signal?: AbortSignal): Promise<T[]> {
    const tally = { skipped: 0 }
    const items = await this.api(signal).pages(schema, path, tally)
    if (tally.skipped) throw new ForgeChangeError('INVALID_FORGE_RESPONSE', 'Forge returned invalid list items; refusing an incomplete ownership check')
    return items
  }

  private assertTargetRepo(pr: z.infer<typeof Pull>): void {
    if (!sameName(pr.base.repo?.full_name ?? '', this.repo)) {
      throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'PR base repository does not match the configured deployment')
    }
  }

  private assertIdentity(pr: z.infer<typeof Pull>): void {
    if (!sameName(pr.base.repo?.full_name ?? '', this.repo) || !sameName(pr.head.repo?.full_name ?? '', this.repo) || !sameName(pr.user.login, this.actor)) {
      throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'PR author and repository do not match the configured deployment')
    }
  }

  private async assertActor(signal?: AbortSignal): Promise<void> {
    const user = User.parse(await this.api(signal).gh(['api', 'user']))
    if (!sameName(user.login, this.actor)) throw new ForgeChangeError('FORGE_ACTOR_MISMATCH', 'Authenticated Forge account does not match the configured Profile actor')
  }

  private receipt(pr: z.infer<typeof Pull>, state: 'created' | 'adopted'): ForgeDeliveryReceipt {
    this.assertIdentity(pr)
    if (pr.state !== 'open' || pr.merged) throw new ForgeChangeError('PR_CONFLICT', 'Only an open, unmerged PR can be used for a delivery receipt')
    return { provider: 'github', repository: this.repo, base: pr.base.ref, head: pr.head.ref, head_sha: pr.head.sha, pr_number: pr.number,
      url: pr.html_url ?? this.url(pr.number), actor: pr.user.login, state, capabilities }
  }

  async createOrAdoptPull(input: CreateOrAdoptPullInput, signal?: AbortSignal): Promise<ForgeDeliveryReceipt> {
    validateCreate(input)
    const branch = await this.inspectRemoteBranch(input.head, signal)
    if (!branch.exists || branch.sha?.toLowerCase() !== input.headSha.toLowerCase()) {
      throw new ForgeChangeError('REMOTE_HEAD_MISMATCH', 'Remote head branch does not exist at the requested commit')
    }
    const pulls = await this.list(Pull, 'pulls?state=open&per_page=100', signal)
    const candidates = pulls.filter(pr => pr.head.ref === input.head && pr.base.ref === input.base)
    if (candidates.length) {
      if (candidates.length !== 1) throw new ForgeChangeError('PR_CONFLICT', 'Multiple open PRs use this head and base')
      const existing = candidates[0]!
      if (existing.head.sha.toLowerCase() !== input.headSha.toLowerCase()) throw new ForgeChangeError('PR_CONFLICT', 'An open PR uses this head and base at a different commit')
      return this.receipt(existing, 'adopted')
    }
    const args = ['--method', 'POST', '-f', `head=${input.head}`, '-f', `base=${input.base}`, '-f', `title=${input.title}`, '-f', `body=${input.body}`]
    if (input.draft !== undefined) args.push('-F', `draft=${input.draft ? 'true' : 'false'}`)
    await this.assertActor(signal)
    beforeWrite(input, this.api(signal).signal)
    const created = await this.api(signal).api(Pull, 'pulls', ...args)
    if (created.head.sha.toLowerCase() !== input.headSha.toLowerCase() || created.head.ref !== input.head || created.base.ref !== input.base || created.state !== 'open') {
      throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'Forge returned a PR different from the requested head and base')
    }
    return this.receipt(created, 'created')
  }

  async updatePull(input: UpdatePullInput, signal?: AbortSignal): Promise<UpdatePullReceipt> {
    validateNumber(input.prNumber)
    validateUpdate(input)
    const current = await this.pull(input.prNumber, signal)
    this.assertIdentity(current)
    if (current.state !== 'open' || current.merged) {
      throw new ForgeChangeError('PR_CONFLICT', 'Only an open, unmerged PR can be updated')
    }
    const args = ['--method', 'PATCH']
    if (input.title !== undefined) args.push('-f', `title=${input.title}`)
    if (input.body !== undefined) args.push('-f', `body=${input.body}`)
    await this.assertActor(signal)
    beforeWrite(input, this.api(signal).signal)
    const updated = await this.api(signal).api(Pull, `pulls/${input.prNumber}`, ...args)
    if (updated.number !== input.prNumber || updated.state !== 'open' || updated.merged) {
      throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'Forge returned an unexpected PR state after metadata update')
    }
    this.assertIdentity(updated)
    return {
      provider: 'github',
      repository: this.repo,
      pr_number: updated.number,
      url: updated.html_url ?? this.url(updated.number),
      title: updated.title ?? input.title ?? current.title ?? '',
      updated: true,
      capabilities,
    }
  }

  async commentPull(input: Parameters<ForgeChangePort['commentPull']>[0], signal?: AbortSignal): Promise<CommentReceipt> {
    const { marker, content } = commentContent(this.repo, input.prNumber, 'comment', input.idempotencyKey, input.body)
    this.assertTargetRepo(await this.pull(input.prNumber, signal))
    const comments = await this.list(Comment, `issues/${input.prNumber}/comments?per_page=100`, signal)
    const existing = comments.find(comment => sameName(comment.user.login, this.actor) && (comment.body ?? '').includes(marker))
    if (existing) {
      assertSameComment(existing.body, content)
      return this.commentReceipt(input.prNumber, existing, 'existing')
    }
    await this.assertActor(signal)
    beforeWrite(input, this.api(signal).signal)
    const posted = await this.api(signal).api(Comment, `issues/${input.prNumber}/comments`, '--method', 'POST', '-f', `body=${content}`)
    this.assertCommentActor(posted)
    return this.commentReceipt(input.prNumber, posted, 'created')
  }

  async replyReview(input: Parameters<ForgeChangePort['replyReview']>[0], signal?: AbortSignal): Promise<CommentReceipt> {
    if (!/^[1-9][0-9]*$/.test(input.threadRootCommentId) || !Number.isSafeInteger(Number(input.threadRootCommentId))) throw new ForgeChangeError('INVALID_REVIEW_COMMENT', 'comment_id must be a positive safe integer')
    const rootId = Number(input.threadRootCommentId)
    const { marker, content } = commentContent(this.repo, input.prNumber, `reply:${rootId}`, input.idempotencyKey, input.body)
    this.assertTargetRepo(await this.pull(input.prNumber, signal))
    const comments = await this.list(Comment, `pulls/${input.prNumber}/comments?per_page=100`, signal)
    const root = comments.find(comment => comment.id === rootId)
    if (!root || root.in_reply_to_id != null) throw new ForgeChangeError('REVIEW_COMMENT_NOT_IN_PR', 'The comment must be a review thread root in this PR')
    const existing = comments.find(comment => comment.in_reply_to_id === rootId && sameName(comment.user.login, this.actor) && (comment.body ?? '').includes(marker))
    if (existing) {
      assertSameComment(existing.body, content)
      return this.commentReceipt(input.prNumber, existing, 'existing')
    }
    await this.assertActor(signal)
    beforeWrite(input, this.api(signal).signal)
    const posted = await this.api(signal).api(Comment, `pulls/${input.prNumber}/comments/${rootId}/replies`, '--method', 'POST', '-f', `body=${content}`)
    this.assertCommentActor(posted)
    if (posted.in_reply_to_id !== rootId) throw new ForgeChangeError('INVALID_FORGE_RESPONSE', 'Forge returned a reply to a different review thread')
    return this.commentReceipt(input.prNumber, posted, 'created')
  }

  private assertCommentActor(comment: z.infer<typeof Comment>): void {
    if (!sameName(comment.user.login, this.actor)) throw new ForgeChangeError('FORGE_ACTOR_MISMATCH', 'Forge returned a comment by another account')
  }

  private commentReceipt(number: number, comment: z.infer<typeof Comment>, state: 'created' | 'existing'): CommentReceipt {
    return { provider: 'github', pr_number: number, comment_id: String(comment.id), ...(comment.html_url ? { url: comment.html_url } : {}), state }
  }

  async resolveReviewThread(input: Parameters<ForgeChangePort['resolveReviewThread']>[0], signal?: AbortSignal): Promise<ResolveReceipt> {
    validateNumber(input.prNumber)
    if (!input.threadId.trim() || input.threadId.length > 512) throw new ForgeChangeError('INVALID_REVIEW_THREAD', 'A bounded thread_id is required')
    this.assertTargetRepo(await this.pull(input.prNumber, signal))
    const query = 'query($id:ID!){node(id:$id){... on PullRequestReviewThread{id isResolved viewerCanResolve pullRequest{number repository{nameWithOwner}}}}}'
    const inspected = await this.graphql(query, 'id', input.threadId, signal)
    const parsed = Thread.safeParse(inspected.node)
    if (!parsed.success || parsed.data.id !== input.threadId || parsed.data.pullRequest.number !== input.prNumber || !sameName(parsed.data.pullRequest.repository.nameWithOwner, this.repo)) {
      throw new ForgeChangeError('REVIEW_THREAD_NOT_IN_PR', 'Review thread does not belong to this PR')
    }
    const receipt = { provider: 'github' as const, pr_number: input.prNumber, thread_id: input.threadId, resolved: true as const }
    if (parsed.data.isResolved) return receipt
    if (!parsed.data.viewerCanResolve) throw new ForgeChangeError('FORGE_PERMISSION_DENIED', 'Configured account cannot resolve this review thread')
    const mutation = 'mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}'
    await this.assertActor(signal)
    beforeWrite(input, this.api(signal).signal)
    const result = await this.graphql(mutation, 'threadId', input.threadId, signal)
    const resolved = z.looseObject({ resolveReviewThread: z.looseObject({ thread: z.looseObject({ id: z.string(), isResolved: z.boolean() }) }) }).safeParse(result)
    if (!resolved.success || resolved.data.resolveReviewThread.thread.id !== input.threadId || !resolved.data.resolveReviewThread.thread.isResolved) {
      throw new ForgeChangeError('INVALID_FORGE_RESPONSE', 'Forge did not confirm resolution of this review thread')
    }
    return receipt
  }

  private async graphql(query: string, variable: string, value: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const parsed = z.looseObject({ errors: z.array(z.unknown()).optional(), data: z.record(z.string(), z.unknown()).nullable().optional() })
      .safeParse(await this.api(signal).gh(['api', 'graphql', '-f', `query=${query}`, '-f', `${variable}=${value}`]))
    if (!parsed.success || parsed.data.errors?.length || !parsed.data.data) throw new ForgeChangeError('FORGE_API_ERROR', 'Forge returned an unsuccessful GraphQL response')
    return parsed.data.data
  }
}
