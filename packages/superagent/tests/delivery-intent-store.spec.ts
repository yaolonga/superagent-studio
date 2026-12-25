import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/app/store.ts'
import { RepoDeliveryService } from '../src/app/delivery/service.ts'
import type { DeliveryIntent } from '../src/app/delivery/store.ts'
import type { ForgeDeliveryReceipt } from '../src/sources/repo/change-port.ts'
import { testDeployment } from './fixtures/deployment.ts'

let directory: string
const repository = 'acme/widgets'

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dsh-delivery-intent-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

const capabilities = { createPull: true, updatePull: true, commentPull: true, replyReview: true, resolveReviewThread: true } as const
const receipt: ForgeDeliveryReceipt = {
  provider: 'gitea', repository: 'team/widgets', base: 'main', head: 'ticket/owner/work-ticket-1',
  head_sha: 'a'.repeat(40), pr_number: 17, url: 'https://forge-a.test/team/widgets/pulls/17', actor: 'agent',
  state: 'created', capabilities,
}

function intent(overrides: Partial<DeliveryIntent> = {}): DeliveryIntent {
  return {
    intentKey: 'intent-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', branch: 'ticket/owner/work-ticket-1',
    headSha: receipt.head_sha, provider: 'gitea', repository: receipt.repository, forgeSite: 'https://forge-a.test',
    baseBranch: receipt.base, state: 'pending', receiptId: 'receipt-1', createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z', ...overrides,
  }
}

describe('DeliveryIntentStore SQLite durability', () => {
  it('upgrades a legacy delivery table missing site, receipt and error columns on reopen', () => {
    const path = join(directory, 'legacy.sqlite')
    const legacy = new DatabaseSync(path)
    legacy.exec('CREATE TABLE delivery_intent (' +
      'intent_key TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL, branch TEXT NOT NULL,' +
      'head_sha TEXT NOT NULL, provider TEXT NOT NULL, repository TEXT NOT NULL, base_branch TEXT NOT NULL,' +
      'state TEXT NOT NULL, receipt_id TEXT NOT NULL, pr_number INTEGER, pr_url TEXT,' +
      'created_at TEXT NOT NULL, updated_at TEXT NOT NULL)')
    const oldIntent = intent()
    legacy.prepare('INSERT INTO delivery_intent VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      oldIntent.intentKey, oldIntent.ticketId, oldIntent.assignmentId, oldIntent.branch, oldIntent.headSha,
      oldIntent.provider, oldIntent.repository, oldIntent.baseBranch, oldIntent.state, oldIntent.receiptId,
      null, null, oldIntent.createdAt, oldIntent.updatedAt,
    )
    legacy.close()

    const upgraded = new Store(path)
    try {
      expect(upgraded.deliveries.get(oldIntent.intentKey)).toEqual({ ...oldIntent, forgeSite: '' })
      const created = { ...intent({ intentKey: 'after-upgrade' }), state: 'created' as const,
        prNumber: receipt.pr_number, prUrl: receipt.url, receipt, errorCode: 'RECOVERED', errorMessage: 'Recovered safely' }
      upgraded.deliveries.save(created)
      expect(upgraded.deliveries.get(created.intentKey)).toEqual(created)
    } finally { upgraded.close() }

    const reopened = new Store(path)
    try {
      expect(reopened.deliveries.get('after-upgrade')).toMatchObject({ forgeSite: 'https://forge-a.test',
        receipt, errorCode: 'RECOVERED', errorMessage: 'Recovered safely' })
    } finally { reopened.close() }
  })

  it('retains pending state, then a full created receipt, and reported state across close and reopen', () => {
    const path = join(directory, 'orchestrator.sqlite')
    const pending = intent()
    const first = new Store(path)
    first.deliveries.save(pending)
    expect(first.deliveries.get(pending.intentKey)).toEqual(pending)
    first.close()

    const afterPendingRestart = new Store(path)
    expect(afterPendingRestart.deliveries.get(pending.intentKey)).toEqual(pending)
    const created = { ...pending, state: 'created' as const, prNumber: receipt.pr_number, prUrl: receipt.url, receipt, updatedAt: '2026-12-18T00:01:00.000Z' }
    afterPendingRestart.deliveries.save(created)
    afterPendingRestart.close()

    const afterCreateRestart = new Store(path)
    const restoredCreated = afterCreateRestart.deliveries.get(pending.intentKey)
    expect(restoredCreated).toEqual(created)
    expect(restoredCreated?.receiptId).toBe(pending.receiptId)
    afterCreateRestart.deliveries.markReported(pending.intentKey, '2026-12-18T00:02:00.000Z')
    afterCreateRestart.close()

    const afterReportRestart = new Store(path)
    try {
      expect(afterReportRestart.deliveries.get(pending.intentKey)).toEqual({ ...created, state: 'reported', updatedAt: '2026-12-18T00:02:00.000Z' })
    } finally { afterReportRestart.close() }
  })

  it('reuses the same complete service receipt after a real Store close and reopen without a second Forge create', async () => {
    const path = join(directory, 'service-restart.sqlite')
    const activeTicket = {
      id: 'restart-ticket', title: 'Restart delivery', decisionId: 'restart-decision', channels: [],
      mandate: { strength: 'explicit' as const, policyVersion: 'v1', basis: { via: 'listed' as const },
        actor: { source: 'test', id: 'operator' }, scope: 'restart delivery' },
      origin: { triggerId: 'restart-trigger', triggerIds: ['restart-trigger'] },
      execution: { name: 'work-restart', directory: '/workspace/restart', assignment: 'restart',
        repositoryOrigin: { provider: 'github' as const, repository }, baseBranch: 'main', headBranch: 'ticket/restart/work-restart' },
      assignments: [{ id: 'restart-assignment', state: 'running' as const, createdAt: '2026-12-18T00:00:00.000Z' }],
      inputs: [], undelivered: [], createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
    }
    const deployment = testDeployment({ provider: 'github', repository, github: { cli: '/bin/false', login: 'agent-bot', noreply: '' } })
    const portCalls = { inspect: 0, create: 0 }
    const port = {
      capabilities: () => capabilities,
      getDefaultBranch: async () => 'main',
      inspectRemoteBranch: async () => { portCalls.inspect++; return { exists: true, sha: receipt.head_sha } },
      inspectPull: async () => { throw new Error('unused') },
      createOrAdoptPull: async (input: { head: string; base: string; headSha: string; beforeWrite?: () => void }) => {
        input.beforeWrite?.(); portCalls.create++
        return { ...receipt, provider: 'github' as const, repository, head: input.head, base: input.base,
          head_sha: input.headSha, pr_number: 42, url: 'https://github.com/' + repository + '/pull/42', actor: 'agent-bot', state: 'created' as const }
      },
      commentPull: async () => { throw new Error('unused') }, replyReview: async () => { throw new Error('unused') },
      resolveReviewThread: async () => { throw new Error('unused') },
    }
    const context = { deployment, commands: {} } as never
    const scope = { ticketId: activeTicket.id, assignmentId: 'restart-assignment', isCurrent: () => true }
    const input = { head_sha: receipt.head_sha, title: 'Restart delivery', body: 'Stable receipt' }
    const firstStore = new Store(path)
    firstStore.tickets.save(activeTicket as never)
    const firstService = new RepoDeliveryService({ store: firstStore as never, context: () => context, authorizationIssue: () => undefined, port: () => port as never })
    const firstReceipt = await firstService.create(scope, input, new AbortController().signal)
    firstStore.close()

    const reopened = new Store(path)
    try {
      const secondService = new RepoDeliveryService({ store: reopened as never, context: () => context, authorizationIssue: () => undefined, port: () => port as never })
      const retriedReceipt = await secondService.create(scope, input, new AbortController().signal)
      expect(retriedReceipt).toEqual(firstReceipt)
      const persisted = reopened.deliveries.forTicket(activeTicket.id, 'restart-assignment')[0]!
      const { receipt_id: receiptId, ...forgeReceipt } = firstReceipt
      expect(persisted).toMatchObject({ state: 'created', receipt: forgeReceipt, receiptId })
      expect(portCalls.create).toBe(1)
      expect(portCalls.inspect).toBe(1)
    } finally { reopened.close() }
  })

  it('isolates same provider and repository names by forgeSite for PR and branch ownership queries', () => {
    const path = join(directory, 'orchestrator.sqlite')
    const store = new Store(path)
    try {
      const siteA = intent({ intentKey: 'site-a', ticketId: 'ticket-a', forgeSite: 'https://forge-a.test', prNumber: 17,
        prUrl: 'https://forge-a.test/team/widgets/pulls/17', state: 'created', receipt: { ...receipt, url: 'https://forge-a.test/team/widgets/pulls/17' } })
      const siteB = intent({ intentKey: 'site-b', ticketId: 'ticket-b', forgeSite: 'https://forge-b.test', prNumber: 17,
        prUrl: 'https://forge-b.test/team/widgets/pulls/17', state: 'created', receipt: { ...receipt, url: 'https://forge-b.test/team/widgets/pulls/17' } })
      store.deliveries.save(siteA)
      store.deliveries.save(siteB)

      const queries = store.deliveries
      expect(queries.findByPull('gitea', 'team/widgets', 'https://forge-a.test', 17)).toMatchObject({ intentKey: 'site-a', forgeSite: 'https://forge-a.test' })
      expect(queries.findByPull('gitea', 'team/widgets', 'https://forge-b.test', 17)).toMatchObject({ intentKey: 'site-b', forgeSite: 'https://forge-b.test' })
      expect(queries.findByPull('gitea', 'team/widgets', 'https://forge-other.test', 17)).toBeUndefined()

      expect(queries.activeForBranch('gitea', 'team/widgets', 'https://forge-a.test', siteA.branch, 'ticket-other')).toMatchObject({ intentKey: 'site-a' })
      expect(queries.activeForBranch('gitea', 'team/widgets', 'https://forge-b.test', siteB.branch, 'ticket-other')).toMatchObject({ intentKey: 'site-b' })
      expect(queries.activeForBranch('gitea', 'team/widgets', 'https://forge-other.test', siteA.branch, 'ticket-other')).toBeUndefined()
    } finally { store.close() }
  })
})
