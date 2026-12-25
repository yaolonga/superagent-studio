import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ticket } from '@superagent-studio/core'
import { authorizeDelivery } from '../src/app/delivery/authorization.ts'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { RepoDeliveryService, type DeliveryScope } from '../src/app/delivery/service.ts'
import type { DeliveryIntent } from '../src/app/delivery/store.ts'
import type { ForgeCapabilities, ForgeChangePort, ForgeDeliveryReceipt, PullSnapshot, CommentReceipt, ResolveReceipt, UpdatePullReceipt } from '../src/sources/repo/change-port.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { Deployment } from '../src/deployment.ts'
import { testDeployment } from './fixtures/deployment.ts'

const at = '2026-12-18T00:00:00.000Z'
const repository = 'acme/widgets'
const headSha = 'a'.repeat(40)
const otherSha = 'b'.repeat(40)
const headBranch = 'ticket/owner/work-ticket-1'
const capabilities: ForgeCapabilities = {
  createPull: true, updatePull: true, commentPull: true, replyReview: true, resolveReviewThread: true,
}

class MemoryDeliveryIntents {
  private readonly rows = new Map<string, DeliveryIntent>()
  get(key: string): DeliveryIntent | undefined { return this.rows.get(key) }
  save(intent: DeliveryIntent): void { this.rows.set(intent.intentKey, { ...intent }) }
  forTicket(ticketId: string, assignmentId?: string): DeliveryIntent[] {
    return [...this.rows.values()].filter(item => item.ticketId === ticketId && (assignmentId === undefined || item.assignmentId === assignmentId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  findByPull(provider: string, repo: string, number: number): DeliveryIntent | undefined {
    return [...this.rows.values()].find(item => item.provider === provider && item.repository === repo && item.prNumber === number)
  }
  activeForBranch(repo: string, branch: string, ticketId: string): DeliveryIntent | undefined {
    return [...this.rows.values()].find(item => item.repository === repo && item.branch === branch && item.ticketId !== ticketId
      && ['pending', 'created', 'adopted', 'reported'].includes(item.state))
  }
  markReported(key: string): void {
    const item = this.rows.get(key)
    if (item && (item.state === 'created' || item.state === 'adopted')) this.rows.set(key, { ...item, state: 'reported' })
  }
  values(): DeliveryIntent[] { return [...this.rows.values()] }
}

type ForgeDouble = ForgeChangePort & {
  calls: { inspectBranch: number; create: number; update: number; comment: number; reply: number; resolve: number }
  commentKeys: string[]
  replyKeys: string[]
  remoteSha: string
  inspectBranchStarted?: () => void
  inspectBranchRelease?: Promise<void>
  createStarted?: () => void
  createRelease?: Promise<void>
}

function forgeDouble(): ForgeDouble {
  const calls = { inspectBranch: 0, create: 0, update: 0, comment: 0, reply: 0, resolve: 0 }
  const port: Partial<ForgeDouble> = {
    calls,
    commentKeys: [],
    replyKeys: [],
    remoteSha: headSha,
    capabilities: () => capabilities,
    getDefaultBranch: async () => 'main',
    inspectRemoteBranch: async function (branch: string, signal?: AbortSignal) {
      expect(branch).toBe(headBranch)
      calls.inspectBranch++
      port.inspectBranchStarted?.()
      if (port.inspectBranchRelease) await port.inspectBranchRelease
      signal?.throwIfAborted()
      return { exists: true, sha: port.remoteSha }
    },
    inspectPull: async ({ prNumber }: { prNumber?: number }) => pullSnapshot(prNumber ?? 7),
    createOrAdoptPull: async function (input: Parameters<ForgeChangePort['createOrAdoptPull']>[0]) {
      port.createStarted?.()
      if (port.createRelease) await port.createRelease
      input.beforeWrite?.()
      calls.create++
      return deliveryReceipt(input.head, input.base, input.headSha, calls.create === 1 ? 'created' : 'adopted')
    },
    updatePull: async function (input: Parameters<ForgeChangePort['updatePull']>[0]) {
      input.beforeWrite?.(); calls.update++
      return {
        provider: 'github', repository, pr_number: input.prNumber,
        url: 'https://github.com/' + repository + '/pull/' + input.prNumber,
        title: input.title ?? 'Fix delivery', updated: true, capabilities,
      } as UpdatePullReceipt
    },
    commentPull: async function (input: Parameters<ForgeChangePort['commentPull']>[0]) {
      input.beforeWrite?.(); calls.comment++; port.commentKeys!.push(input.idempotencyKey)
      return { provider: 'github', pr_number: input.prNumber, comment_id: String(calls.comment), state: 'created' } as CommentReceipt
    },
    replyReview: async function (input: Parameters<ForgeChangePort['replyReview']>[0]) {
      input.beforeWrite?.(); calls.reply++; port.replyKeys!.push(input.idempotencyKey)
      return { provider: 'github', pr_number: input.prNumber, comment_id: String(calls.reply), state: 'created' } as CommentReceipt
    },
    resolveReviewThread: async function (input: Parameters<ForgeChangePort['resolveReviewThread']>[0]) {
      input.beforeWrite?.(); calls.resolve++
      return { provider: 'github', pr_number: input.prNumber, thread_id: input.threadId, resolved: true } as ResolveReceipt
    },
  }
  return port as ForgeDouble
}

function pullSnapshot(number: number): PullSnapshot {
  return { provider: 'github', repository, pr_number: number, base: 'main', head: headBranch, head_sha: headSha,
    base_repository: repository, head_repository: repository, author: 'agent-bot', state: 'open', url: 'https://github.com/' + repository + '/pull/' + number,
    checks: { head: headSha, checks: [], statuses: [] }, capabilities }
}

function deliveryReceipt(head: string, base: string, sha: string, state: 'created' | 'adopted'): ForgeDeliveryReceipt {
  return { provider: 'github', repository, base, head, head_sha: sha, pr_number: 7, url: 'https://github.com/' + repository + '/pull/7', actor: 'agent-bot', state, capabilities }
}

function ticket(id = 'ticket-1', overrides: Partial<Ticket> = {}): Ticket {
  const assignmentId = 'assignment-' + id
  return {
    id, title: 'Fix delivery', decisionId: 'decision-' + id, channels: [],
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'mention' }, actor: { source: 'feishu', id: 'alice' }, scope: 'Fix delivery' },
    origin: { triggerId: 'trigger-' + id, triggerIds: ['trigger-' + id] },
    executionRoute: { targetId: 'remote-codex', kind: 'hosted-agent', nodeId: 'node-a', policyVersion: 'v1', selectedBy: 'rule' },
    execution: { name: 'work-' + id, directory: '/worker/' + id, assignment: 'Fix delivery',
      repositoryOrigin: { provider: 'github', repository }, baseBranch: 'main', headBranch },
    assignments: [{ id: assignmentId, state: 'running', createdAt: at, startedAt: at }], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
    ...overrides,
  }
}

function attemptRef(ticketId: string, assignmentId: string): AttemptRef {
  return { scope: { profileId: 'profile-a', controllerId: 'controller-a', nodeId: 'node-a', ticketId, assignmentId }, runId: 'run-' + ticketId, attemptId: 'attempt-' + ticketId, attemptNumber: 1, fence: 1 }
}

function fixture(options: { ticket?: Ticket; deployment?: Partial<Deployment>; port?: ForgeDouble } = {}) {
  const currentTicket = options.ticket ?? ticket()
  const tickets = new Map<string, Ticket>([[currentTicket.id, currentTicket]])
  const intents = new MemoryDeliveryIntents()
  const deployment = testDeployment({ provider: 'github', repository, ...options.deployment })
  const source = {
    deployment, ready: Promise.resolve(), configured: () => true, config: () => undefined, atomic: <T>(work: () => T) => work(), commands: {},
    state: { get: () => undefined, set: () => {}, keys: () => [] },
    threads: { get: () => undefined, subscribed: () => [], describe: () => {}, patch: () => {} },
    tickets: { get: (id: string) => tickets.get(id), open: () => [...tickets.values()].filter(item => !item.ended), bindThread: () => {}, threadClosed: () => {} },
    triggers: { get: () => undefined, received: () => undefined, latest: () => undefined }, notify: () => {}, report: () => {},
  } as unknown as SourceContext
  const port = options.port ?? forgeDouble()
  let live = true
  const scope: DeliveryScope = { ticketId: currentTicket.id, assignmentId: currentTicket.assignments[0]!.id,
    ref: attemptRef(currentTicket.id, currentTicket.assignments[0]!.id), isCurrent: () => live }
  const store = {
    tickets: { get: (id: string) => tickets.get(id), open: () => [...tickets.values()].filter(item => !item.ended), save: (value: Ticket) => tickets.set(value.id, value) },
    triggers: { get: () => undefined }, execution: {
      isCurrentAttempt: () => live,
      verifiedTurnInputs: () => [],
      getRunByAssignment: () => currentTicket.executionRoute?.kind === 'hosted-agent'
        ? { scope: scope.ref!.scope, runId: scope.ref!.runId, currentAttemptId: scope.ref!.attemptId } : undefined,
      getAttempt: () => ({ ...scope.ref!, observation: { ref: scope.ref!, state: 'running' } }),
    }, deliveries: intents, atomic: <T>(work: () => T) => work(),
  }
  const authorizationIssue = vi.fn<() => string | undefined>(() => undefined)
  const service = new RepoDeliveryService({ store: store as never, context: () => source, authorizationIssue, port: () => port })
  return { service, scope, source, store, tickets, intents, port, authorizationIssue, setCurrent: (value: boolean) => { live = value } }
}

afterEach(() => { vi.restoreAllMocks() })

describe('RepoDeliveryService authorization and delivery intent', () => {
  it('requires embedded DSH delivery scopes to retain current worker Session ownership', () => {
    const embedded = fixture({ ticket: ticket('embedded', { executionRoute: { targetId: 'dsh', kind: 'embedded-dsh', policyVersion: 'v1', selectedBy: 'default' } }) })
    const scope = { ticketId: 'embedded', assignmentId: 'assignment-embedded' }
    const signal = new AbortController().signal
    const authorize = (isCurrent?: () => boolean) => authorizeDelivery(embedded.store as never, embedded.source,
      { ...scope, ...(isCurrent ? { isCurrent } : {}) }, signal, embedded.authorizationIssue)

    expect(() => authorize()).toThrowError(expect.objectContaining({ code: 'ATTEMPT_REQUIRED' }))
    expect(authorize(() => true)).toMatchObject({ id: 'embedded' })
    expect(() => authorize(() => false)).toThrowError(expect.objectContaining({ code: 'ATTEMPT_INVALID' }))
  })

  it('rechecks the mandate after remote verification and before a Forge write', async () => {
    const h = fixture()
    h.port.inspectBranchStarted = () => { h.authorizationIssue.mockReturnValue('Request authorization withdrawn') }
    await expect(h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'MANDATE_INVALID' })
    expect(h.port.calls.create).toBe(0)
  })

  it('keeps follow-up inputs delivered just before branch binding and rejects a concurrent stop', async () => {
    for (const stop of [false, true]) {
      const current = ticket()
      current.execution!.baseBranch = ''
      const h = fixture({ ticket: current })
      const input = { kind: 'text' as const, id: 'follow-up', at, text: 'Also cover retries' }
      h.store.atomic = <T>(work: () => T) => {
        h.tickets.set(current.id, { ...current, inputs: [input], undelivered: [input.id],
          ...(stop ? { ended: { outcome: 'stopped', by: 'human', at } as const } : {}) })
        return work()
      }
      const result = h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal)
      if (stop) {
        await expect(result).rejects.toMatchObject({ code: 'TICKET_ENDED' })
        expect(h.port.calls.create).toBe(0)
        expect(h.tickets.get(current.id)?.ended?.outcome).toBe('stopped')
      } else {
        await expect(result).resolves.toMatchObject({ base: 'main' })
      }
      expect(h.tickets.get(current.id)).toMatchObject({ inputs: [input], undelivered: [input.id], execution: { baseBranch: stop ? '' : 'main' } })
    }
  })

  it('rejects a wrong head_ref and a remote branch at a different SHA before any Forge write', async () => {
    const h = fixture()
    await expect(h.service.create(h.scope, { head_sha: headSha, head_ref: 'ticket/other/work-ticket-1', title: 'Fix', body: 'Details' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'HEAD_REF_MISMATCH' })
    expect(h.port.calls.create).toBe(0)
    h.port.remoteSha = otherSha
    await expect(h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'REMOTE_HEAD_MISMATCH' })
    expect(h.port.calls.create).toBe(0)
  })

  it('rejects a frozen repository mismatch and a branch occupied by another active Ticket', async () => {
    const mismatch = fixture({ deployment: { repository: 'other/repository' } })
    await expect(mismatch.service.create(mismatch.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'REPOSITORY_MISMATCH' })
    expect(mismatch.port.calls.create).toBe(0)
    const occupied = fixture()
    occupied.tickets.set('another-ticket', ticket('another-ticket'))
    await expect(occupied.service.create(occupied.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'BRANCH_OCCUPIED' })
    expect(occupied.port.calls.create).toBe(0)
  })

  it('honors an active legacy Ticket intent even when the Ticket has no repositoryOrigin', async () => {
    const h = fixture()
    const legacy = ticket('legacy-ticket')
    legacy.execution = { ...legacy.execution!, repositoryOrigin: undefined, headBranch: undefined }
    h.tickets.set(legacy.id, legacy)
    const reservation: DeliveryIntent = { intentKey: 'legacy-reservation', ticketId: legacy.id, assignmentId: 'legacy-assignment',
      branch: headBranch, headSha, provider: 'github', repository, forgeSite: '', baseBranch: 'main',
      state: 'created', receiptId: 'legacy-receipt', prNumber: 7, createdAt: at, updatedAt: at }
    h.intents.save(reservation)
    const signal = new AbortController().signal
    await expect(h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, signal))
      .rejects.toMatchObject({ code: 'BRANCH_OCCUPIED' })
    expect(h.port.calls.create).toBe(0)

    h.intents.save({ ...reservation, state: 'failed' })
    await h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, signal)
    h.intents.save({ ...reservation, branch: 'ticket/legacy/other', state: 'created' })
    await expect(h.service.comment(h.scope, { pr_number: 7, body: 'Review complete' }, signal))
      .rejects.toMatchObject({ code: 'PR_OCCUPIED' })
    expect(h.port.calls.comment).toBe(0)
  })

  it('does not reserve a legacy branch or PR with a failed delivery intent', async () => {
    const h = fixture()
    const legacy = ticket('legacy-ticket')
    legacy.execution = { ...legacy.execution!, repositoryOrigin: undefined, headBranch: undefined }
    h.tickets.set(legacy.id, legacy)
    h.intents.save({ intentKey: 'failed-reservation', ticketId: legacy.id, assignmentId: 'legacy-assignment',
      branch: headBranch, headSha, provider: 'github', repository, forgeSite: '', baseBranch: 'main', state: 'failed',
      receiptId: 'failed-receipt', prNumber: 7, createdAt: at, updatedAt: at })
    const signal = new AbortController().signal
    await expect(h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, signal))
      .resolves.toMatchObject({ pr_number: 7, state: 'created' })
    await expect(h.service.comment(h.scope, { pr_number: 7, body: 'Review complete' }, signal))
      .resolves.toMatchObject({ pr_number: 7, state: 'created' })
    expect(h.port.calls.create).toBe(1)
    expect(h.port.calls.comment).toBe(1)
  })

  it('serializes concurrent creates, returns one stable receipt, and does not bind or mark a Ticket ready', async () => {
    const h = fixture()
    const input = { head_sha: headSha, title: 'Fix delivery', body: 'Details', idempotency_key: 'worker-retry-1' }
    const results = await Promise.all(Array.from({ length: 8 }, () => h.service.create(h.scope, input, new AbortController().signal)))
    expect(h.port.calls.create).toBe(1)
    expect(new Set(results.map(value => JSON.stringify(value))).size).toBe(1)
    expect(results[0]).toMatchObject({ state: 'created', pr_number: 7, head: headBranch, head_sha: headSha, receipt_id: expect.any(String) })
    expect(h.intents.values()).toHaveLength(1)
    expect(h.intents.values()[0]).toMatchObject({ state: 'created', prNumber: 7, receiptId: results[0]!.receipt_id })
    expect(h.tickets.get(h.scope.ticketId)?.follows).toBeUndefined()
    expect(h.tickets.get(h.scope.ticketId)?.assignments[0]?.report).toBeUndefined()
  })

  it('rechecks attempt ownership after async branch inspection and refuses a stale write', async () => {
    const h = fixture()
    let release!: () => void
    h.port.inspectBranchRelease = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { h.port.inspectBranchStarted = resolve })
    const pending = h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal)
    await started
    h.setCurrent(false)
    release()
    await expect(pending).rejects.toMatchObject({ code: 'ATTEMPT_INVALID' })
    expect(h.port.calls.create).toBe(0)
    expect(h.intents.values()).toHaveLength(0)
  })

  it('aborts an in-flight delivery before the Forge write', async () => {
    const h = fixture()
    let release!: () => void
    h.port.inspectBranchRelease = new Promise<void>(resolve => { release = resolve })
    const controller = new AbortController()
    const pending = h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, controller.signal)
    await vi.waitFor(() => expect(h.port.calls.inspectBranch).toBe(1))
    controller.abort(); release()
    await expect(pending).rejects.toThrow()
    expect(h.port.calls.create).toBe(0)
  })

  it('rechecks ownership after the Forge adapter await and performs no write for a stale Attempt', async () => {
    const h = fixture()
    let release!: () => void
    h.port.createRelease = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { h.port.createStarted = resolve })
    const pending = h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal)
    await started
    h.setCurrent(false)
    release()
    await expect(pending).rejects.toMatchObject({ code: 'ATTEMPT_INVALID' })
    expect(h.port.calls.create).toBe(0)
    expect(h.intents.values()).toHaveLength(1)
    expect(h.intents.values()[0]).toMatchObject({ state: 'failed', errorCode: 'ATTEMPT_INVALID' })
  })
})

describe('repository delivery tool schema and report boundary', () => {
  it('exposes six delivery tools only when a service is present and rejects repository/base/state selectors', async () => {
    const h = fixture()
    const { executorTools } = await import('../src/app/tools/executor.ts')
    const host = {
      engine: {}, store: { tickets: h.store.tickets, replyStatus: () => undefined, atomic: h.store.atomic },
      sessions: { relay: () => {}, notify: () => {} }, resources: {}, github: h.source, sendReplies: async () => {}, delivery: h.service,
    }
    const tools = new Map(executorTools(host as never, h.tickets.get(h.scope.ticketId)!).map(tool => [tool.name, tool]))
    const expected = ['repo_pr_inspect', 'repo_pr_create_or_adopt', 'repo_pr_update', 'repo_pr_comment', 'repo_review_reply', 'repo_review_thread_resolve']
    expect(expected.every(name => tools.has(name))).toBe(true)
    expect(tools.get('repo_pr_create_or_adopt')!.schema.safeParse({ head_sha: headSha, title: 'Fix', body: 'Details', owner: 'evil' }).success).toBe(false)
    expect(tools.get('repo_pr_update')!.schema.safeParse({ pr_number: 7, title: 'Fix', base: 'main' }).success).toBe(false)
    expect(tools.get('repo_pr_update')!.schema.safeParse({ pr_number: 7, body: 'Body', state: 'closed' }).success).toBe(false)
    expect(tools.get('repo_pr_update')!.schema.safeParse({ pr_number: 7, body: 'Body', repository }).success).toBe(false)
    expect(tools.get('repo_pr_update')!.schema.safeParse({ body: 'Updated visual evidence' }).success).toBe(true)
    expect(tools.get('repo_pr_inspect')!.schema.safeParse({ pr_number: 7, repository, base: 'main' }).success).toBe(false)
    expect(tools.get('repo_review_reply')!.schema.safeParse({ comment_id: '1', body: 'reply', repository }).success).toBe(false)
    expect(tools.get('repo_review_thread_resolve')!.schema.safeParse({ thread_id: 'thread', base: 'main' }).success).toBe(false)
    expect(executorTools({ ...host, delivery: undefined } as never, h.tickets.get(h.scope.ticketId)!).some(tool => tool.name.startsWith('repo_'))).toBe(false)
  })

  it('routes inspect/update/comment/reply/resolve through the bound intent and marks it reported only explicitly', async () => {
    const h = fixture()
    const signal = new AbortController().signal
    const created = await h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, signal)
    expect(await h.service.inspect(h.scope, {}, signal)).toMatchObject({ pr_number: 7, head_sha: headSha })
    expect(await h.service.update(h.scope, { title: 'Fix v2', body: 'Before/After updated' }, signal)).toMatchObject({ pr_number: 7, title: 'Fix v2', updated: true })
    expect(await h.service.comment(h.scope, { body: 'Looks good', idempotency_key: 'comment-1' }, signal)).toMatchObject({ pr_number: 7, state: 'created' })
    expect(await h.service.reply(h.scope, { comment_id: '11', body: 'Applied', idempotency_key: 'reply-1' }, signal)).toMatchObject({ pr_number: 7, state: 'created' })
    expect(await h.service.resolve(h.scope, { thread_id: 'thread-1' }, signal)).toMatchObject({ pr_number: 7, thread_id: 'thread-1', resolved: true })
    expect(h.port.calls).toMatchObject({ update: 1, comment: 1, reply: 1, resolve: 1 })
    expect(h.intents.values()[0]?.state).toBe('created')
    h.service.markReported(h.scope.ticketId, h.scope.assignmentId, created.pr_number)
    expect(h.intents.values()[0]?.state).toBe('reported')
  })

  it('validates update inputs and refuses stale or occupied PR metadata updates', async () => {
    const h = fixture()
    const signal = new AbortController().signal
    await h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, signal)
    await expect(h.service.update(h.scope, {}, signal)).rejects.toMatchObject({ code: 'INVALID_PR_UPDATE' })
    expect(h.port.calls.update).toBe(0)

    h.setCurrent(false)
    await expect(h.service.update(h.scope, { body: 'Updated' }, signal)).rejects.toMatchObject({ code: 'ATTEMPT_INVALID' })
    expect(h.port.calls.update).toBe(0)
  })

  it('forwards one explicit comment/reply idempotency key stably across different bodies', async () => {
    const h = fixture()
    const signal = new AbortController().signal
    await h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, signal)
    await h.service.comment(h.scope, { body: 'first body', idempotency_key: 'same-comment-key' }, signal)
    await h.service.comment(h.scope, { body: 'second body', idempotency_key: 'same-comment-key' }, signal)
    await h.service.reply(h.scope, { comment_id: '11', body: 'first reply', idempotency_key: 'same-reply-key' }, signal)
    await h.service.reply(h.scope, { comment_id: '11', body: 'second reply', idempotency_key: 'same-reply-key' }, signal)
    expect(h.port.commentKeys).toHaveLength(2)
    expect(h.port.commentKeys[0]).toBe(h.port.commentKeys[1])
    expect(h.port.replyKeys).toHaveLength(2)
    expect(h.port.replyKeys[0]).toBe(h.port.replyKeys[1])
  })

  it('rejects a PR already reserved by another active Ticket before Forge inspection', async () => {
    const h = fixture()
    h.intents.save({ intentKey: 'other-pr', ticketId: 'another-ticket', assignmentId: 'another-assignment', branch: 'ticket/other/work', headSha, forgeSite: '',
      provider: 'github', repository, baseBranch: 'main', state: 'created', receiptId: 'receipt-other', prNumber: 7,
      createdAt: at, updatedAt: at })
    await expect(h.service.inspect(h.scope, { pr_number: 7 }, new AbortController().signal)).rejects.toMatchObject({ code: 'PR_NOT_OWNED' })
    expect(h.port.calls.inspectBranch + h.port.calls.create + h.port.calls.update + h.port.calls.comment + h.port.calls.reply + h.port.calls.resolve).toBe(0)
  })

  it('rejects a PR occupied by another active Ticket before a review mutation', async () => {
    const h = fixture()
    const created = await h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal)
    h.tickets.set('another-ticket', ticket('another-ticket'))
    h.intents.save({ intentKey: 'other-pr', ticketId: 'another-ticket', assignmentId: 'another-assignment', branch: 'ticket/other/work', headSha,
      provider: 'github', repository, forgeSite: '', baseBranch: 'main', state: 'created', receiptId: 'receipt-other', prNumber: created.pr_number,
      createdAt: at, updatedAt: at })
    await expect(h.service.update(h.scope, { pr_number: 7, body: 'updated' }, new AbortController().signal)).rejects.toMatchObject({ code: 'PR_OCCUPIED' })
    await expect(h.service.comment(h.scope, { pr_number: 7, body: 'hello' }, new AbortController().signal)).rejects.toMatchObject({ code: 'PR_OCCUPIED' })
    expect(h.port.calls.create).toBe(1)
    expect(h.port.calls.update + h.port.calls.comment + h.port.calls.reply + h.port.calls.resolve).toBe(0)
  })

  it('keeps PR creation separate from readiness and marks the intent reported only through orchestrator_report', async () => {
    const h = fixture()
    const created = await h.service.create(h.scope, { head_sha: headSha, title: 'Fix', body: 'Details' }, new AbortController().signal)
    const pull = {
      number: 7, state: 'open', html_url: 'https://github.com/' + repository + '/pull/7',
      user: { login: 'agent-bot', type: 'User' },
      head: { ref: headBranch, sha: headSha, repo: { full_name: repository } },
      base: { ref: 'main', sha: otherSha, repo: { full_name: repository } },
    }
    const commands = { withSignal: () => commands, api: async () => pull }
    Object.assign(h.source, { commands })
    const report = vi.fn((_ticketId: string, value: Record<string, unknown>) => {
      const current = h.tickets.get(h.scope.ticketId)!
      current.assignments[0]!.report = { ...value, version: 'report-1', at } as never
      h.tickets.set(current.id, current)
      return current
    })
    const { executorTools } = await import('../src/app/tools/executor.ts')
    const tools = executorTools({
      engine: { report, reply: () => ({}), markUnrelated: () => {}, handback: () => false, unaffected: () => {}, inputsRead: () => {}, inputsDelivered: () => {} },
      store: { tickets: h.store.tickets, replyStatus: () => undefined, atomic: h.store.atomic },
      sessions: { relay: () => {}, notify: () => {} }, resources: { store: {}, artifacts: undefined }, github: h.source,
      sendReplies: async () => {}, delivery: h.service,
    } as never, h.tickets.get(h.scope.ticketId)!, { ref: h.scope.ref!, isCurrent: h.scope.isCurrent! })
    const reportTool = tools.find(tool => tool.name === 'orchestrator_report')!
    await reportTool.execute({ state: 'ready', summary: 'Delivered', pr_number: 7, commit_sha: headSha }, new AbortController().signal)
    expect(report).toHaveBeenCalledTimes(1)
    expect(h.tickets.get(h.scope.ticketId)?.assignments[0]?.report).toMatchObject({ state: 'ready', pullNumber: 7, commitSha: headSha })
    expect(h.intents.values()[0]?.state).toBe('reported')
    expect(created.receipt_id).toBe(h.intents.values()[0]?.receiptId)
  })
})
