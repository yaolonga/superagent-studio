/** Shared validation and deterministic markers, without coupling provider implementations to each other. */
import { createHash } from 'node:crypto'
import { ForgeChangeError, type CreateOrAdoptPullInput, type ForgeWriteGuard, type UpdatePullInput } from './contract.ts'

export function branchName(value: string): boolean {
  return !!value && value !== '@' && value.length <= 512 && !/[\x00-\x20\x7f~^:?*\[\\]/.test(value)
    && !value.startsWith('-') && !value.startsWith('/') && !value.endsWith('/') && !value.endsWith('.')
    && !value.includes('..') && !value.includes('@{') && !value.includes('//')
    && !value.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'))
}

export function validateCreate(input: CreateOrAdoptPullInput): void {
  if (!branchName(input.head)) throw new ForgeChangeError('INVALID_HEAD_REF', 'head must be a repository branch name')
  if (!branchName(input.base)) throw new ForgeChangeError('INVALID_BASE_REF', 'base must be a repository branch name')
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(input.headSha)) throw new ForgeChangeError('INVALID_HEAD_SHA', 'head_sha must be a full SHA-1 or SHA-256')
  if (!input.title.trim() || input.title.length > 1024) throw new ForgeChangeError('INVALID_PR_TITLE', 'title is empty or too long')
  if (input.body.length > 65_000) throw new ForgeChangeError('INVALID_PR_BODY', 'body is too long')
}

export function validateUpdate(input: Pick<UpdatePullInput, 'title' | 'body'>): void {
  if (input.title === undefined && input.body === undefined) {
    throw new ForgeChangeError('INVALID_PR_UPDATE', 'At least one of title or body is required')
  }
  if (input.title !== undefined && (!input.title.trim() || input.title.length > 1024)) {
    throw new ForgeChangeError('INVALID_PR_TITLE', 'title is empty or too long')
  }
  if (input.body !== undefined && input.body.length > 65_000) {
    throw new ForgeChangeError('INVALID_PR_BODY', 'body is too long')
  }
}

export function validateNumber(number: number | undefined): asserts number is number {
  if (!Number.isSafeInteger(number) || number! <= 0) throw new ForgeChangeError('INVALID_PR_NUMBER', 'pr_number must be a positive integer')
}

export function commentContent(repository: string, prNumber: number, operation: string, key: string, body: string): { marker: string; content: string } {
  validateNumber(prNumber)
  if (!body.trim() || body.length > 60_000) throw new ForgeChangeError('INVALID_COMMENT', 'Comment is empty or too long')
  if (!key || key.length > 512) throw new ForgeChangeError('INVALID_IDEMPOTENCY_KEY', 'A bounded idempotency key is required')
  const digest = createHash('sha256').update(JSON.stringify([repository.toLowerCase(), prNumber, operation, key])).digest('hex')
  const marker = `<!-- dsh-superagent:repo-control:${digest} -->`
  return { marker, content: `${body}\n\n${marker}` }
}

export function assertSameComment(existing: string | undefined | null, content: string): void {
  if (existing !== content) throw new ForgeChangeError('IDEMPOTENCY_CONFLICT', 'This idempotency key was already used for different comment content')
}

export function beforeWrite(guard: ForgeWriteGuard, signal?: AbortSignal): void {
  signal?.throwIfAborted()
  guard.beforeWrite?.()
}
