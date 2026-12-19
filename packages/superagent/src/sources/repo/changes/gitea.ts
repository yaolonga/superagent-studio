/** Gitea supports PR creation and issue comments; unsupported review operations fail explicitly. */
import { z } from 'zod'
import type { Commands } from '../../../infra/commands.ts'
import { sameName } from '../../../infra/text.ts'
import { GiteaApiError, createGiteaPull, getGiteaBranch, getGiteaPull, getGiteaRepo, getGiteaUser, listGiteaIssueComments, listGiteaPulls, postGiteaIssueComment, updateGiteaPull } from '../gitea/client.ts'
import { pullGiteaChecks } from '../gitea/read.ts'
import type { ForgeChangePort, ForgeCapabilities, ForgeDeliveryReceipt, PullSnapshot, CreateOrAdoptPullInput, UpdatePullInput, UpdatePullReceipt, CommentReceipt, ResolveReceipt } from './contract.ts'
import { ForgeChangeError } from './contract.ts'
import { assertSameComment, beforeWrite, branchName, commentContent, validateCreate, validateNumber, validateUpdate } from './common.ts'

const Hash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)
const User = z.looseObject({ login: z.string().min(1) })
const Repo = z.looseObject({ full_name: z.string().min(1) }).nullable()
const Pull = z.looseObject({
  number: z.number().int().positive(), title: z.string().optional(), state: z.string(), html_url: z.string().optional(), merged: z.boolean().optional(), user: User,
  head: z.looseObject({ ref: z.string(), sha: Hash, repo: Repo }),
  base: z.looseObject({ ref: z.string(), repo: Repo }),
})
const Comment = z.looseObject({ id: z.number().int().positive(), body: z.string().optional(), user: User, html_url: z.string().optional() })
const capabilities: ForgeCapabilities = Object.freeze({ createPull: true, updatePull: true, commentPull: true, replyReview: false, resolveReviewThread: false })

/** Implements supported Gitea pull-request and issue-comment operations. */
export class GiteaChangePort implements ForgeChangePort {
  constructor(private readonly commands: Commands) {
    if (!commands.deployment.gitea?.baseUrl || !commands.deployment.gitea.token) throw new ForgeChangeError('FORGE_CONFIGURATION_REQUIRED', 'Gitea control-plane configuration is incomplete')
  }
  capabilities(): ForgeCapabilities { return capabilities }
  private get config() { return this.commands.deployment.gitea! }
  private get repo(): string { return this.commands.deployment.repository }
  private get actor(): string { return this.commands.deployment.github.login }
  private signal(signal?: AbortSignal): AbortSignal { return this.commands.withSignal(signal).signal }
  private url(number: number): string { return `${this.config.baseUrl.replace(/\/$/, '')}/${this.repo}/pulls/${number}` }

  async getDefaultBranch(signal?: AbortSignal): Promise<string> {
    const repo = await getGiteaRepo(this.config.baseUrl, this.config.token, this.repo, fetch, this.signal(signal))
    if (!repo.default_branch || !branchName(repo.default_branch)) throw new ForgeChangeError('INVALID_BASE_REF', 'Forge returned an invalid default branch')
    return repo.default_branch
  }

  async inspectRemoteBranch(branch: string, signal?: AbortSignal): Promise<{ exists: boolean; sha?: string }> {
    if (!branchName(branch)) throw new ForgeChangeError('INVALID_HEAD_REF', 'branch must be a repository branch name')
    try {
      const item = await getGiteaBranch(this.config.baseUrl, this.config.token, this.repo, branch, fetch, this.signal(signal))
      const parsed = Hash.safeParse(item.commit?.id)
      if (!parsed.success) throw new ForgeChangeError('INVALID_FORGE_RESPONSE', 'Forge returned an invalid branch commit')
      return { exists: true, sha: parsed.data }
    } catch (error) {
      if (error instanceof GiteaApiError && error.status === 404) return { exists: false }
      throw error
    }
  }

  private async pull(number: number, signal?: AbortSignal): Promise<z.infer<typeof Pull>> {
    validateNumber(number)
    const pr = Pull.parse(await getGiteaPull(this.config.baseUrl, this.config.token, this.repo, number, fetch, this.signal(signal)))
    if (pr.number !== number) throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'Forge returned a different PR')
    return pr
  }

  async inspectPull(input: { prNumber?: number }, signal?: AbortSignal): Promise<PullSnapshot> {
    validateNumber(input.prNumber)
    const active = this.signal(signal)
    const pr = await this.pull(input.prNumber, active)
    const checks = await pullGiteaChecks(this.config.baseUrl, this.config.token, this.repo, pr.head.sha, active)
    return { provider: 'gitea', repository: this.repo, pr_number: pr.number, base: pr.base.ref, head: pr.head.ref, head_sha: pr.head.sha,
      base_repository: pr.base.repo?.full_name ?? '', head_repository: pr.head.repo?.full_name ?? '', author: pr.user.login,
      state: pr.merged ? 'merged' : pr.state, url: pr.html_url ?? this.url(pr.number), checks, capabilities }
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

  private async assertActor(signal: AbortSignal): Promise<void> {
    const user = User.parse(await getGiteaUser(this.config.baseUrl, this.config.token, fetch, signal))
    if (!sameName(user.login, this.actor)) throw new ForgeChangeError('FORGE_ACTOR_MISMATCH', 'Authenticated Forge account does not match the configured Profile actor')
  }

  private receipt(pr: z.infer<typeof Pull>, state: 'created' | 'adopted'): ForgeDeliveryReceipt {
    this.assertIdentity(pr)
    if (pr.state !== 'open' || pr.merged) throw new ForgeChangeError('PR_CONFLICT', 'Only an open, unmerged PR can be used for a delivery receipt')
    return { provider: 'gitea', repository: this.repo, base: pr.base.ref, head: pr.head.ref, head_sha: pr.head.sha, pr_number: pr.number,
      url: pr.html_url ?? this.url(pr.number), actor: pr.user.login, state, capabilities }
  }

  async createOrAdoptPull(input: CreateOrAdoptPullInput, signal?: AbortSignal): Promise<ForgeDeliveryReceipt> {
    validateCreate(input)
    if (input.draft) throw new ForgeChangeError('UNSUPPORTED_CAPABILITY', 'Gitea does not expose a portable draft-PR flag through this adapter')
    const active = this.signal(signal)
    const branch = await this.inspectRemoteBranch(input.head, active)
    if (!branch.exists || branch.sha?.toLowerCase() !== input.headSha.toLowerCase()) throw new ForgeChangeError('REMOTE_HEAD_MISMATCH', 'Remote head branch does not exist at the requested commit')
    const pulls = z.array(Pull).parse(await listGiteaPulls(this.config.baseUrl, this.config.token, this.repo, 'open', fetch, active))
    const candidates = pulls.filter(pr => pr.head.ref === input.head && pr.base.ref === input.base)
    if (candidates.length) {
      if (candidates.length !== 1) throw new ForgeChangeError('PR_CONFLICT', 'Multiple open PRs use this head and base')
      const existing = candidates[0]!
      if (existing.head.sha.toLowerCase() !== input.headSha.toLowerCase()) throw new ForgeChangeError('PR_CONFLICT', 'An open PR uses this head and base at a different commit')
      return this.receipt(existing, 'adopted')
    }
    await this.assertActor(active)
    beforeWrite(input, active)
    const created = Pull.parse(await createGiteaPull(this.config.baseUrl, this.config.token, this.repo, input, fetch, active))
    if (created.head.ref !== input.head || created.base.ref !== input.base || created.head.sha.toLowerCase() !== input.headSha.toLowerCase() || created.state !== 'open') {
      throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'Forge returned a PR different from the requested head and base')
    }
    return this.receipt(created, 'created')
  }

  async updatePull(input: UpdatePullInput, signal?: AbortSignal): Promise<UpdatePullReceipt> {
    validateNumber(input.prNumber)
    validateUpdate(input)
    const active = this.signal(signal)
    const current = await this.pull(input.prNumber, active)
    this.assertIdentity(current)
    if (current.state !== 'open' || current.merged) {
      throw new ForgeChangeError('PR_CONFLICT', 'Only an open, unmerged PR can be updated')
    }
    await this.assertActor(active)
    beforeWrite(input, active)
    const updated = Pull.parse(await updateGiteaPull(this.config.baseUrl, this.config.token, this.repo, input.prNumber, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
    }, fetch, active))
    if (updated.number !== input.prNumber || updated.state !== 'open' || updated.merged) {
      throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'Forge returned an unexpected PR state after metadata update')
    }
    this.assertIdentity(updated)
    return {
      provider: 'gitea',
      repository: this.repo,
      pr_number: updated.number,
      url: updated.html_url ?? this.url(updated.number),
      title: updated.title ?? input.title ?? current.title ?? '',
      updated: true,
      capabilities,
    }
  }

  async commentPull(input: Parameters<ForgeChangePort['commentPull']>[0], signal?: AbortSignal): Promise<CommentReceipt> {
    const active = this.signal(signal)
    const { marker, content } = commentContent(this.repo, input.prNumber, 'comment', input.idempotencyKey, input.body)
    this.assertTargetRepo(await this.pull(input.prNumber, active))
    const comments = z.array(Comment).parse(await listGiteaIssueComments(this.config.baseUrl, this.config.token, this.repo, input.prNumber, fetch, active))
    const existing = comments.find(comment => sameName(comment.user.login, this.actor) && (comment.body ?? '').includes(marker))
    if (existing) {
      assertSameComment(existing.body, content)
      return this.commentReceipt(input.prNumber, existing, 'existing')
    }
    await this.assertActor(active)
    beforeWrite(input, active)
    const posted = Comment.parse(await postGiteaIssueComment(this.config.baseUrl, this.config.token, this.repo, input.prNumber, content, fetch, active))
    if (!sameName(posted.user.login, this.actor)) throw new ForgeChangeError('FORGE_ACTOR_MISMATCH', 'Forge returned a comment by another account')
    return this.commentReceipt(input.prNumber, posted, 'created')
  }

  private commentReceipt(number: number, comment: z.infer<typeof Comment>, state: 'created' | 'existing'): CommentReceipt {
    return { provider: 'gitea', pr_number: number, comment_id: String(comment.id), ...(comment.html_url ? { url: comment.html_url } : {}), state }
  }

  async replyReview(_input: Parameters<ForgeChangePort['replyReview']>[0], _signal?: AbortSignal): Promise<CommentReceipt> {
    throw new ForgeChangeError('UNSUPPORTED_CAPABILITY', 'This Gitea adapter does not support native inline review replies')
  }

  async resolveReviewThread(_input: Parameters<ForgeChangePort['resolveReviewThread']>[0], _signal?: AbortSignal): Promise<ResolveReceipt> {
    throw new ForgeChangeError('UNSUPPORTED_CAPABILITY', 'This Gitea adapter does not support native review-thread resolution')
  }
}
