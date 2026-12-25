/** Ticket-scoped PR delivery and retry recovery. Forge credentials and platform APIs remain in the control plane. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { Engine, type Ticket } from '@superagent-studio/core'
import { createForgeChangePort, ForgeChangeError, type ForgeChangePort, type ForgeDeliveryReceipt, type PullSnapshot } from '../../sources/repo/change-port.ts'
import { branchName, validateCreate, validateNumber, validateUpdate } from '../../sources/repo/changes/common.ts'
import { pullsOf, ticketBranch } from '../../sources/repo/github/pull.ts'
import { sameRepoOrigin } from '../../sources/repo/identity.ts'
import type { SourceContext } from '../../sources/host.ts'
import { freezeObservedWorkspace } from '../../execution/application/workspace-identity.ts'
import { authorizeDelivery, deliveryIdentity, type DeliveryStore, type DeliveryScope } from './authorization.ts'
import type { DeliveryIntent } from './store.ts'

export type { DeliveryScope } from './authorization.ts'
export interface DeliveryServiceHost {
  readonly store: DeliveryStore
  readonly context: () => SourceContext
  readonly authorizationIssue: (ticket: Ticket) => string | undefined
  readonly port?: (context: SourceContext) => ForgeChangePort
  readonly readLocalHead?: (directory: string, signal: AbortSignal) => Promise<string>
}
export interface CreateDeliveryInput { head_sha: string; title: string; body: string; head_ref?: string; draft?: boolean; idempotency_key?: string }
export interface UpdateDeliveryInput { pr_number?: number; title?: string; body?: string }
export interface CommentInput { pr_number?: number; body: string; idempotency_key?: string }
export interface ReplyInput extends CommentInput { comment_id: string }
export interface ResolveInput { pr_number?: number; thread_id: string }
export type DeliveryReceipt = ForgeDeliveryReceipt & { receipt_id: string }
const now = () => new Date().toISOString()
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const activeIntentStates = new Set(['pending', 'created', 'adopted', 'reported'])

/** One Runtime owns its database; these queues serialize concurrent MCP calls before Forge marker checks. */
const locks = new Map<string, Promise<void>>()
async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => current)
  locks.set(key, tail)
  await previous
  try { return await work() } finally { release(); if (locks.get(key) === tail) locks.delete(key) }
}

/** Coordinates authorized, ticket-scoped repository delivery and recovery. */
export class RepoDeliveryService {
  constructor(private readonly host: DeliveryServiceHost) {}

  async inspect(scope: DeliveryScope, input: { pr_number?: number }, signal: AbortSignal): Promise<PullSnapshot> {
    const bound = this.bound(scope, signal)
    const number = this.pullNumber(bound, scope, input.pr_number)
    const snapshot = await bound.port.inspectPull({ prNumber: number }, signal)
    bound.guard()
    this.assertPullSnapshot(bound, snapshot, number)
    return snapshot
  }

  async create(scope: DeliveryScope, input: CreateDeliveryInput, signal: AbortSignal): Promise<DeliveryReceipt> {
    const bound = this.bound(scope, signal)
    return serialized('delivery:' + digest([bound.identity, scope.ticketId]), async () => {
      bound.guard()
      const workspace = await this.freezeWorkspace(bound, scope, signal)
      if (input.head_ref !== undefined && input.head_ref !== workspace.head) throw new ForgeChangeError('HEAD_REF_MISMATCH', 'head_ref must exactly match the Ticket delivery branch')
      validateCreate({ head: workspace.head, base: workspace.base, headSha: input.head_sha, title: input.title, body: input.body, draft: input.draft })
      bound.guard()
      this.assertUnoccupied(bound, workspace.head)
      const intentKey = digest([scope.ticketId, scope.assignmentId, workspace.head, input.head_sha.toLowerCase(), bound.identity.origin, workspace.base])
      const intents = this.host.store.deliveries
      let intent = intents.get(intentKey)
      if (intent?.receipt && ['created', 'adopted', 'reported'].includes(intent.state)) {
        this.assertUnoccupied(bound, workspace.head, intent.prNumber)
        return { ...intent.receipt, receipt_id: intent.receiptId }
      }
      const remote = await bound.port.inspectRemoteBranch(workspace.head, signal)
      bound.guard()
      if (!remote.exists || remote.sha?.toLowerCase() !== input.head_sha.toLowerCase()) throw new ForgeChangeError('REMOTE_HEAD_MISMATCH', 'The remote branch does not exist at head_sha; push the assigned branch first')
      if (!intent) {
        const at = now()
        intent = { intentKey, ticketId: scope.ticketId, assignmentId: scope.assignmentId, branch: workspace.head, headSha: input.head_sha.toLowerCase(),
          provider: bound.identity.origin.provider, repository: bound.identity.origin.repository!, forgeSite: bound.identity.origin.baseUrl ?? '',
          baseBranch: workspace.base, state: 'pending', receiptId: 'delivery-' + intentKey, createdAt: at, updatedAt: at }
        intents.save(intent)
      }
      try {
        const receipt = await bound.port.createOrAdoptPull({ head: workspace.head, base: workspace.base, headSha: input.head_sha.toLowerCase(),
          title: input.title, body: input.body, draft: input.draft, beforeWrite: () => { bound.guard(); this.assertUnoccupied(bound, workspace.head) } }, signal)
        this.assertReceipt(bound, intent, receipt)
        intents.save({ ...intent, receipt, state: receipt.state, prNumber: receipt.pr_number, prUrl: receipt.url,
          errorCode: undefined, updatedAt: now() })
        bound.guard()
        this.assertUnoccupied(bound, workspace.head, receipt.pr_number)
        return { ...receipt, receipt_id: intent.receiptId }
      } catch (error) {
        const current = intents.get(intentKey)!
        if (!current.receipt) intents.save({ ...current, state: error instanceof ForgeChangeError && !error.retryable ? 'failed' : 'pending',
          errorCode: error instanceof ForgeChangeError ? error.code : 'FORGE_API_ERROR', updatedAt: now() })
        throw this.failure(error, signal)
      }
    })
  }

  async update(scope: DeliveryScope, input: UpdateDeliveryInput, signal: AbortSignal) {
    validateUpdate(input)
    return this.mutate(scope, input, 'update', signal, (bound, prNumber, _key, beforeWrite) =>
      bound.port.updatePull({
        prNumber,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        beforeWrite,
      }, signal))
  }

  async comment(scope: DeliveryScope, input: CommentInput, signal: AbortSignal) {
    return this.mutate(scope, input, 'comment', signal, (bound, prNumber, key, beforeWrite) =>
      bound.port.commentPull({ prNumber, body: input.body, idempotencyKey: key, beforeWrite }, signal))
  }

  async reply(scope: DeliveryScope, input: ReplyInput, signal: AbortSignal) {
    return this.mutate(scope, input, 'reply:' + input.comment_id, signal, (bound, prNumber, key, beforeWrite) =>
      bound.port.replyReview({ prNumber, threadRootCommentId: input.comment_id, body: input.body, idempotencyKey: key, beforeWrite }, signal))
  }

  async resolve(scope: DeliveryScope, input: ResolveInput, signal: AbortSignal) {
    return this.mutate(scope, input, 'resolve:' + input.thread_id, signal, (bound, prNumber, _key, beforeWrite) =>
      bound.port.resolveReviewThread({ prNumber, threadId: input.thread_id, beforeWrite }, signal))
  }

  /** Runs inside orchestrator_report after PR claiming and Engine.report succeed. */
  markReported(ticketId: string, assignmentId: string, prNumber: number): void {
    const origin = deliveryIdentity(this.host.context()).origin
    for (const intent of this.host.store.deliveries.forTicket(ticketId, assignmentId)) {
      if (intent.prNumber === prNumber && intent.provider === origin.provider && intent.repository.toLowerCase() === origin.repository?.toLowerCase()
        && intent.forgeSite === (origin.baseUrl ?? '')) this.host.store.deliveries.markReported(intent.intentKey)
    }
  }

  private async mutate<T>(scope: DeliveryScope, input: { pr_number?: number; body?: string; idempotency_key?: string }, operation: string,
    signal: AbortSignal, perform: (bound: BoundDelivery, number: number, key: string, guard: () => void) => Promise<T>): Promise<T> {
    const bound = this.bound(scope, signal)
    const number = this.pullNumber(bound, scope, input.pr_number)
    const key = digest([scope.ticketId, scope.assignmentId, operation, input.idempotency_key ?? input.body ?? ''])
    return serialized(digest([bound.identity, number, operation, key]), async () => {
      const guard = () => { bound.guard(); this.assertPullOwner(bound, scope, number); this.assertUnoccupied(bound, undefined, number) }
      guard()
      try { const result = await perform(bound, number, key, guard); guard(); return result }
      catch (error) { throw this.failure(error, signal) }
    })
  }

  private bound(scope: DeliveryScope, signal: AbortSignal) {
    const context = this.host.context()
    const identity = deliveryIdentity(context)
    const guard = () => authorizeDelivery(this.host.store, this.host.context(), scope, signal, this.host.authorizationIssue, identity)
    const ticket = guard()
    return { ticket, context, identity, guard, port: this.host.port?.(context) ?? createForgeChangePort(context) }
  }

  private async freezeWorkspace(bound: BoundDelivery, scope: DeliveryScope, signal: AbortSignal): Promise<{ head: string; base: string }> {
    let ticket = bound.guard()
    if (scope.ref) {
      const attempt = this.host.store.execution.getAttempt(scope.ref.attemptId)
      if (attempt?.observation) freezeObservedWorkspace(this.host.store, scope.ref, attempt.observation)
      ticket = bound.guard()
    }
    const execution = ticket.execution
    if (!execution) throw new ForgeChangeError('EXECUTION_NOT_CONFIGURED', 'The Ticket has no workspace')
    let head = execution.headBranch
    const remote = scope.ref?.scope.nodeId && scope.ref.scope.nodeId !== 'self'
    if (!head) {
      if (remote || !this.host.readLocalHead) throw new ForgeChangeError('HEAD_BRANCH_UNAVAILABLE', 'The node has not yet reported the assigned workspace branch')
      head = await this.host.readLocalHead(execution.directory, signal)
      ticket = bound.guard()
      if (!ticketBranch(ticket, head)) throw new ForgeChangeError('HEAD_BRANCH_MISMATCH', 'The actual workspace branch does not belong to this Ticket')
    }
    const base = execution.baseBranch || await bound.port.getDefaultBranch(signal)
    if (!branchName(head) || !branchName(base)) throw new ForgeChangeError('INVALID_WORKSPACE_BRANCH', 'The repository returned an invalid base or delivery branch')
    const frozen = Engine.bindWorkspace(this.host.store, scope, { headBranch: head, baseBranch: base }, current => {
      bound.guard()
      return execution.name === current.name && execution.directory === current.directory
    })
    if (!frozen) {
      bound.guard()
      throw new ForgeChangeError('WORKSPACE_IDENTITY_CHANGED', 'The workspace identity changed during delivery')
    }
    return { head, base }
  }

  private pullNumber(bound: BoundDelivery, scope: DeliveryScope, number?: number): number {
    const owned = pullsOf(bound.ticket, true, bound.identity.origin)
    number ??= owned.at(-1) ?? this.currentIntents(scope, bound).find(item => !!item.receipt)?.prNumber
    validateNumber(number)
    this.assertPullOwner(bound, scope, number)
    this.assertUnoccupied(bound, undefined, number)
    return number
  }

  private currentIntents(scope: DeliveryScope, bound: BoundDelivery) {
    return this.host.store.deliveries.forTicket(scope.ticketId, scope.assignmentId).filter(intent => intent.provider === bound.identity.origin.provider
      && intent.repository.toLowerCase() === bound.identity.origin.repository!.toLowerCase() && intent.forgeSite === (bound.identity.origin.baseUrl ?? ''))
  }

  private assertPullOwner(bound: BoundDelivery, scope: DeliveryScope, number: number): void {
    const ticket = bound.guard()
    if (!pullsOf(ticket, true, bound.identity.origin).includes(number) && !this.currentIntents(scope, bound).some(item => item.prNumber === number && !!item.receipt)) {
      throw new ForgeChangeError('PR_NOT_OWNED', 'This PR is not bound to the Ticket or its current Assignment delivery intent')
    }
  }

  private assertUnoccupied(bound: BoundDelivery, head?: string, number?: number): void {
    for (const other of this.host.store.tickets.open()) {
      if (other.id === bound.ticket.id) continue
      const intents = this.host.store.deliveries.forTicket(other.id).filter(intent => intent.provider === bound.identity.origin.provider
        && intent.repository.toLowerCase() === bound.identity.origin.repository!.toLowerCase()
        && intent.forgeSite === (bound.identity.origin.baseUrl ?? '') && activeIntentStates.has(intent.state))
      if (intents.some(intent => head && intent.branch === head)) throw new ForgeChangeError('BRANCH_OCCUPIED', 'Another active Ticket has reserved this delivery branch')
      if (intents.some(intent => number && intent.prNumber === number)) throw new ForgeChangeError('PR_OCCUPIED', 'Another active Ticket has reserved this PR')
      // A durable intent is repository ownership evidence even for a legacy Ticket without repositoryOrigin.
      if (!sameRepoOrigin(other.execution?.repositoryOrigin ?? undefined, bound.identity.origin)) continue
      if (head && ticketBranch(other, head)) throw new ForgeChangeError('BRANCH_OCCUPIED', 'Another active Ticket owns this branch')
      if (number && pullsOf(other, true, bound.identity.origin).includes(number)) throw new ForgeChangeError('PR_OCCUPIED', 'Another active Ticket is bound to this PR')
    }
  }

  private assertReceipt(bound: BoundDelivery, intent: DeliveryIntent, receipt: ForgeDeliveryReceipt): void {
    if (receipt.provider !== intent.provider || receipt.repository.toLowerCase() !== intent.repository.toLowerCase()
      || receipt.base !== intent.baseBranch || receipt.head !== intent.branch || receipt.head_sha.toLowerCase() !== intent.headSha
      || receipt.actor.toLowerCase() !== bound.identity.actor.toLowerCase() || !Number.isSafeInteger(receipt.pr_number) || receipt.pr_number < 1) {
      throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'The Forge receipt differs from this authorized delivery')
    }
  }

  private assertPullSnapshot(bound: BoundDelivery, snapshot: PullSnapshot, number: number): void {
    const ticket = bound.guard()
    if (snapshot.pr_number !== number || snapshot.provider !== bound.identity.origin.provider || snapshot.repository.toLowerCase() !== bound.identity.origin.repository!.toLowerCase()
      || snapshot.base_repository.toLowerCase() !== bound.identity.origin.repository!.toLowerCase()
      || (ticket.execution?.baseBranch && snapshot.base !== ticket.execution.baseBranch)) throw new ForgeChangeError('PR_IDENTITY_MISMATCH', 'The PR does not match the Ticket repository and frozen base')
  }

  private failure(error: unknown, signal: AbortSignal): unknown {
    signal.throwIfAborted()
    return error instanceof ForgeChangeError ? error : new ForgeChangeError('FORGE_API_ERROR', 'Repository service request failed; verify control-plane access and retry', true)
  }
}

const execFileAsync = promisify(execFile)

/** Reads the checked-out Git branch in a local execution workspace before PR creation. */
export async function readLocalExecutionHead(directory: string, signal: AbortSignal): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', directory, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
      signal,
      timeout: 10_000,
      windowsHide: true,
    })
    const branch = stdout.trim()
    if (!branch || branch === 'HEAD') throw new ForgeChangeError('HEAD_BRANCH_UNAVAILABLE', 'The local workspace is not on a named branch')
    return branch
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ForgeChangeError) throw error
    throw new ForgeChangeError('HEAD_BRANCH_UNAVAILABLE', 'Could not read the checked-out branch of the local workspace')
  }
}

type BoundDelivery = ReturnType<RepoDeliveryService['bound']>
