/** Provider-neutral repository control plane. Credentials and repository selection stay in the host. */
import type { CiSnapshot } from '../common.ts'
import type { ForgeKind } from '../provider.ts'

export interface ForgeCapabilities {
  readonly createPull: boolean
  readonly updatePull: boolean
  readonly commentPull: boolean
  readonly replyReview: boolean
  readonly resolveReviewThread: boolean
}

export interface PullSnapshot {
  provider: ForgeKind
  repository: string
  pr_number: number
  base: string
  head: string
  head_sha: string
  base_repository: string
  head_repository: string
  author: string
  state: string
  url: string
  checks: CiSnapshot
  capabilities: ForgeCapabilities
}

/** Rechecked immediately before every API mutation, after all asynchronous reads. Throws on lost ownership. */
export interface ForgeWriteGuard { beforeWrite?: () => void }

export interface CreateOrAdoptPullInput extends ForgeWriteGuard {
  head: string
  base: string
  headSha: string
  title: string
  body: string
  draft?: boolean
}

export interface UpdatePullInput extends ForgeWriteGuard {
  prNumber: number
  title?: string
  body?: string
}

export interface UpdatePullReceipt {
  provider: ForgeKind
  repository: string
  pr_number: number
  url: string
  title: string
  updated: true
  capabilities: ForgeCapabilities
}

/** The application adds its persisted receipt_id; a provider cannot declare the Ticket ready or bind it. */
export interface ForgeDeliveryReceipt {
  provider: ForgeKind
  repository: string
  base: string
  head: string
  head_sha: string
  pr_number: number
  url: string
  actor: string
  state: 'created' | 'adopted'
  capabilities: ForgeCapabilities
}

export interface CommentReceipt {
  provider: ForgeKind
  pr_number: number
  comment_id: string
  url?: string
  state: 'created' | 'existing'
}

export interface ResolveReceipt {
  provider: ForgeKind
  pr_number: number
  thread_id: string
  resolved: true
}

export interface ForgeChangePort {
  capabilities(): ForgeCapabilities
  getDefaultBranch(signal?: AbortSignal): Promise<string>
  inspectPull(input: { prNumber?: number }, signal?: AbortSignal): Promise<PullSnapshot>
  inspectRemoteBranch(branch: string, signal?: AbortSignal): Promise<{ exists: boolean; sha?: string }>
  createOrAdoptPull(input: CreateOrAdoptPullInput, signal?: AbortSignal): Promise<ForgeDeliveryReceipt>
  updatePull(input: UpdatePullInput, signal?: AbortSignal): Promise<UpdatePullReceipt>
  commentPull(input: ForgeWriteGuard & { prNumber: number; body: string; idempotencyKey: string }, signal?: AbortSignal): Promise<CommentReceipt>
  replyReview(input: ForgeWriteGuard & { prNumber: number; threadRootCommentId: string; body: string; idempotencyKey: string }, signal?: AbortSignal): Promise<CommentReceipt>
  resolveReviewThread(input: ForgeWriteGuard & { prNumber: number; threadId: string }, signal?: AbortSignal): Promise<ResolveReceipt>
}

/** Preserved by ControlToolService instead of flattening repository failures into TOOL_ERROR. */
export class ForgeChangeError extends Error {
  readonly phase = 'tool' as const
  readonly executionError: { code: string; message: string; phase: 'tool'; retryable: boolean }
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message)
    this.name = 'ForgeChangeError'
    this.executionError = { code, message, phase: 'tool', retryable }
  }
}
