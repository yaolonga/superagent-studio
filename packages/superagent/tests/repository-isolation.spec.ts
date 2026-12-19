import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { migrateRepositoryOrigins } from '../src/app/migration-13.ts'
import { key, type Evaluation, type Thread, type Ticket, type Trigger } from '@superagent-studio/core'
import { KV } from '../src/kv.ts'
import { githubState } from '../src/sources/repo/github/state.ts'
import { branchCiTrigger, issueTrigger, repoThreadId, repoThreadNumber, type ForgeOrigin } from '../src/sources/repo/github/trigger.ts'
import { claimPull, observePull, type Pull } from '../src/sources/repo/github/pull.ts'
import { repositoryThreadNumber } from '../src/sources/repo/identity.ts'
import { repositoryKind, RepositoryConfigSchema } from '../src/sources/repo/index.ts'
import type { SourceContext } from '../src/sources/host.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const old: ForgeOrigin = { provider: 'github', repository: 'old/repo' }
const current: ForgeOrigin = { provider: 'github', repository: 'new/repo' }
const issue = (repo: string) => ({ number: 12, title: 'Fix it', body: '@bot fix', html_url: `https://github.com/${repo}/issues/12`,
  user: { login: 'alice' }, created_at: '2026-12-01T00:00:00Z' })
const ticket = (origin: ForgeOrigin): Ticket => ({ id: 'ticket-1', title: 'Fix', decisionId: 'decision-1',
  mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
  origin: { triggerId: 'origin', triggerIds: ['origin'] }, channels: [], assignments: [], inputs: [], undelivered: [],
  execution: { name: 'fix-123', directory: '/work/fix-123', assignment: '', repositoryOrigin: { ...origin, repository: origin.repository! } }, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' })

function migrationStore(): Store {
  const root = mkdtempSync(join(tmpdir(), 'repo-origin-')); roots.push(root)
  return new Store(join(root, 'db.sqlite'))
}

function historicalTrigger(id: string, scoped = false, origin = old): Trigger {
  const thread = scoped ? repoThreadId(12, origin) : '12'
  return { ...issueTrigger(issue(origin.repository!), 'bot', origin), id, threads: [{ source: 'github', id: thread }],
    channel: { source: 'github', thread: `github:${thread}`, address: { number: '12', url: issue(origin.repository!).html_url } } }
}

function historicalThread(scoped = false, patch: Partial<Thread> = {}): Thread {
  const id = scoped ? repoThreadId(12, old) : '12'
  return { key: `github:${id}`, ref: { source: 'github', id }, createdAt: '2026-12-01T00:00:00Z',
    subscriptions: [], pending: [], correlated: [], meta: {}, ...patch }
}

function evaluation(id: string, threadKey: string, triggerIds: string[]): Evaluation {
  return { id, threadKey, triggerIds, strength: 'explicit', actor: { source: 'github', id: 'alice' }, basis: { via: 'listed' },
    policyVersion: '1', startedAt: '2026-12-01T00:00:00Z', deadline: '2026-12-01T00:10:00Z' }
}

describe('repository origin isolation', () => {
  it('isolates GitHub event IDs, Threads, CI and cursors across repositories', () => {
    expect(issueTrigger(issue('old/repo'), 'bot', old).id).not.toBe(issueTrigger(issue('new/repo'), 'bot', current).id)
    expect(repoThreadId(12, old)).not.toBe(repoThreadId(12, current))
    expect(branchCiTrigger('main', 'sha', 1, 'failed', '', old).id)
      .not.toBe(branchCiTrigger('main', 'sha', 1, 'failed', '', current).id)
    const a = githubState(old), b = githubState(current)
    for (const [left, right] of [[a.since, b.since], [a.retries, b.retries], [a.cursor(12), b.cursor(12)],
      [a.stream('issues'), b.stream('issues')], [a.branchCi, b.branchCi], [a.ci(12), b.ci(12)]]) expect(left).not.toBe(right)
    expect(repoThreadNumber(repoThreadId(12, old), current)).toBeUndefined()
  })

  it('uses URL evidence for legacy bare Threads and legacy scope without adopting another repository', () => {
    const bare = { ref: { source: 'github', id: '12' }, meta: {} }
    expect(repositoryThreadNumber(bare, current)).toBeUndefined()
    expect(repositoryThreadNumber({ ...bare, meta: { url: 'https://github.com/old/repo/issues/12' } }, current)).toBeUndefined()
    expect(repositoryThreadNumber({ ...bare, meta: { url: 'https://github.com/new/repo/issues/12' } }, current)).toBe(12)
    const config = RepositoryConfigSchema.parse({ repository: 'new/repo' })
    const legacy = { ...issueTrigger(issue('old/repo'), 'bot'), meta: {}, channel: undefined }
    expect(repositoryKind.scope!(legacy, config).listened).toBe(false)
    expect(repositoryKind.scope!({ ...legacy, url: 'https://github.com/new/repo/issues/12' }, config).listened).toBe(true)
  })

  it('rejects a same-number PR from another origin and ignores automatic candidates frozen to another origin', async () => {
    const saved = ticket(old)
    const bindThread = vi.fn()
    const source = { ...issueTrigger(issue('old/repo'), 'bot', old), meta: { isPr: true, number: 12, origin: old } }
    const ctx = { deployment: { ...current, github: { login: 'bot' } },
      tickets: { get: () => saved, open: () => [saved], bindThread }, triggers: { get: () => source }, atomic: (fn: () => unknown) => fn(),
      threads: { patch: vi.fn(), describe: vi.fn() } } as unknown as SourceContext
    const pull: Pull = { number: 12, state: 'open', html_url: 'https://github.com/new/repo/pull/12', user: { login: 'other' },
      head: { sha: 'sha', ref: 'agent/fix-123', repo: { full_name: 'new/repo' } } }
    expect(claimPull(ctx, saved.id, pull)).toContain('different or unidentified')
    await observePull(ctx, { ...pull, user: { login: 'bot' } })
    expect(bindThread).not.toHaveBeenCalled()
    saved.execution!.repositoryOrigin = { ...current, repository: current.repository! }
    expect(claimPull(ctx, saved.id, { ...pull, user: { login: 'bot' } })).toBeUndefined()
    expect(bindThread).toHaveBeenCalledOnce()
  })

  it('migrates only proven GitHub legacy history, retains IDs and leaves unknown history unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-origin-')); roots.push(root)
    const store = new Store(join(root, 'db.sqlite'))
    try {
      const channel = { source: 'github', thread: 'github:12', address: { number: '12', url: 'https://github.com/old/repo/issues/12' } }
      const trigger: Trigger = { ...issueTrigger(issue('old/repo'), 'bot'), id: 'historical-id',
        threads: [{ source: 'github', id: '12' }], meta: { number: 12 }, channel }
      store.triggers.save(trigger)
      const thread = (id: string) => ({ key: `github:${id}`, ref: { source: 'github', id }, createdAt: trigger.at,
        subscriptions: ['ticket-1'], correlated: [], pending: [], meta: {} })
      store.threads.save(thread('12')); store.threads.save(thread('13'))
      store.tickets.save({ ...ticket(old), channels: [channel], follows: [{ thread: 'github:12', own: true }] })
      store.set(KV.github.since, '2026-12-01T00:00:00Z')
      migrateRepositoryOrigins(store)
      const key = `github:${repoThreadId(12, old)}`
      expect(store.threads.get('github:12')).toBeUndefined()
      expect(store.threads.get(key)).toBeDefined()
      expect(store.threads.get('github:13')).toBeDefined()
      expect(store.triggers.get('historical-id')?.threads[0]?.id).toBe(repoThreadId(12, old))
      expect(store.tickets.get('ticket-1')?.channels[0]?.thread).toBe(key)
      expect(store.tickets.get('ticket-1')?.follows?.[0]?.thread).toBe(key)
      expect(store.get(githubState(current).since)).toBeUndefined()
    } finally { store.close() }
  })

  it('merges proven legacy and canonical Threads without dropping subscriptions, context, event indexes or historical relationships', () => {
    const store = migrationStore(), legacy = historicalThread(), canonical = historicalThread(true)
    try {
      const oldEvent = historicalTrigger('historical-id'), newEvent = historicalTrigger('canonical-id', true)
      store.triggers.save(oldEvent); store.triggers.save(newEvent)
      store.triggers.save({ ...historicalTrigger('both-refs'), threads: [legacy.ref, canonical.ref] })
      store.threads.save({ ...legacy, subscriptions: ['ticket-1', 'context-only', 'owns-over-context'], context: ['context-only'],
        correlated: [canonical.key, 'feishu:chat:root'], pending: [oldEvent.id],
        meta: { label: 'Old label', legacyExtension: true, facts: { legacy: { value: 'retained' }, shared: { value: 'old' } } } })
      store.threads.save({ ...canonical, createdAt: '2026-12-02T00:00:00Z', lastAt: '2026-12-03T00:00:00Z',
        subscriptions: ['ticket-2', 'owns-over-context'], context: ['ticket-2', 'owns-over-context'],
        pending: [newEvent.id], correlated: [legacy.key], meta: { label: 'New label', facts: { shared: { value: 'new' } } } })
      store.threads.save({ ...historicalThread(), key: 'feishu:chat:root', ref: { source: 'feishu', id: 'chat:root' },
        correlated: [legacy.key, canonical.key] })
      const closed = { at: '2026-12-03T00:00:00Z', outcome: 'merged' as const }
      store.tickets.save({ ...ticket(old), channels: [oldEvent.channel!],
        follows: [{ thread: legacy.key, own: true }, { thread: canonical.key, own: false, closed }] })
      const decision = { id: 'historical-decision', evalId: 'historical-eval', threadKey: legacy.key,
        triggerIds: [oldEvent.id], policyVersion: '1', at: oldEvent.at, kind: 'accept' as const, reason: [], strength: 'explicit' as const }
      store.decisions.save(decision)
      store.decisions.save({ ...decision, id: 'canonical-decision', threadKey: canonical.key, triggerIds: [newEvent.id] })
      store.receipts.add({ id: 'historical-reply', channel: oldEvent.channel!, text: 'Done', kind: 'reply', ticketId: 'ticket-1' })
      store.saveSettings({ ...store.settings(), sources: { github: { enabled: true, config: old } } })
      store.set(KV.github.since, '2026-12-01T00:00:00Z')
      store.set(KV.github.cursor(12), 'cursor-12')

      migrateRepositoryOrigins(store)

      expect(store.threads.get(legacy.key)).toBeUndefined()
      const merged = store.threads.get(canonical.key)!
      expect(merged).toMatchObject({ createdAt: legacy.createdAt, lastAt: '2026-12-03T00:00:00Z',
        subscriptions: ['ticket-2', 'owns-over-context', 'ticket-1', 'context-only'], context: ['ticket-2', 'context-only'],
        pending: [newEvent.id, oldEvent.id], correlated: ['feishu:chat:root'],
        meta: { label: 'New label', legacyExtension: true, facts: { legacy: { value: 'retained' }, shared: { value: 'new' } }, origin: old } })
      expect(store.threads.get('feishu:chat:root')?.correlated).toEqual([canonical.key])
      expect(store.read.threadTriggers(canonical.key).map(trigger => trigger.id).sort()).toEqual(['both-refs', newEvent.id, oldEvent.id].sort())
      expect(store.read.threadTriggers(legacy.key)).toEqual([])
      expect(store.triggers.get('both-refs')?.threads).toEqual([canonical.ref])
      expect(store.tickets.get('ticket-1')).toMatchObject({ channels: [{ thread: canonical.key }],
        follows: [{ thread: canonical.key, own: true, closed }] })
      expect(store.decisions.get(decision.id)).toEqual({ ...decision, threadKey: canonical.key })
      expect(store.decisions.byThread(canonical.key).map(item => item.id).sort()).toEqual(['canonical-decision', 'historical-decision'])
      expect(store.receipts.get('historical-reply')).toMatchObject({ status: 'pending', channel: { thread: canonical.key } })
      expect(store.get(githubState(old).since)).toBe('2026-12-01T00:00:00Z')
      expect(store.get(githubState(old).cursor(12))).toBe('cursor-12')
      const related = store.tickets.get('ticket-1')
      migrateRepositoryOrigins(store)
      expect(store.threads.get(canonical.key)).toEqual(merged)
      expect(store.tickets.get('ticket-1')).toEqual(related)
    } finally { store.close() }
  })

  it.each(['conflicting-origin', 'malformed-origin', 'unidentified-trigger', 'conflicting-trigger'])(
    'retains both records when canonical target has %s evidence', kind => {
      const store = migrationStore(), legacy = historicalThread(), canonical = historicalThread(true)
      try {
        store.triggers.save(historicalTrigger('legacy-event'))
        store.threads.save({ ...legacy, subscriptions: ['old-ticket'] })
        const meta = kind === 'conflicting-origin' ? { origin: current }
          : kind === 'malformed-origin' ? { origin: { provider: 'gitea', baseUrl: 'invalid', repository: 'old/repo' } } : {}
        store.threads.save({ ...canonical, subscriptions: ['new-ticket'], meta })
        if (kind === 'unidentified-trigger') store.triggers.save({ ...historicalTrigger('unknown', true), url: undefined, channel: undefined, meta: {} })
        if (kind === 'conflicting-trigger') store.triggers.save({ ...historicalTrigger('other', true, current), threads: [canonical.ref] })
        const before = store.threads.list()
        migrateRepositoryOrigins(store)
        expect(store.threads.list()).toEqual(before)
        expect(store.triggers.get('legacy-event')?.threads).toEqual([legacy.ref])
      } finally { store.close() }
    })

  it('leaves mixed-origin legacy event history and subscriptions in place rather than assigning it to the canonical target', () => {
    const store = migrationStore(), legacy = historicalThread(), canonical = historicalThread(true)
    try {
      store.triggers.save(historicalTrigger('old-event'))
      store.triggers.save(historicalTrigger('other-event', false, current))
      store.threads.save({ ...legacy, subscriptions: ['mixed-ticket'] })
      store.threads.save(canonical)
      const before = store.threads.list()
      migrateRepositoryOrigins(store)
      expect(store.threads.list()).toEqual(before)
      expect(store.read.threadTriggers(legacy.key)).toHaveLength(2)
      expect(store.read.threadTriggers(canonical.key)).toEqual([])
    } finally { store.close() }
  })

  it('keeps the canonical evaluation and requeues the legacy evaluation with its original trigger and decision history', () => {
    const store = migrationStore(), legacy = historicalThread(), canonical = historicalThread(true)
    try {
      const oldEvent = historicalTrigger('legacy-event'), newEvent = historicalTrigger('canonical-event', true)
      store.triggers.save(oldEvent); store.triggers.save(newEvent)
      const legacyEval = evaluation('legacy-eval', legacy.key, [oldEvent.id])
      const canonicalEval = evaluation('canonical-eval', canonical.key, [newEvent.id])
      store.threads.save({ ...legacy, evaluating: legacyEval, subscriptions: ['old-ticket'] })
      store.threads.save({ ...canonical, evaluating: canonicalEval, subscriptions: ['new-ticket'] })
      store.triggers.saveDisposition(oldEvent.id, { fanout: ['old-ticket'], at: oldEvent.at, evalId: legacyEval.id })
      const previous = { id: 'previous-decision', evalId: 'previous-eval', threadKey: legacy.key, triggerIds: [oldEvent.id],
        policyVersion: '1', at: oldEvent.at, kind: 'ignore' as const, strength: 'explicit' as const, reason: [] }
      store.decisions.save(previous)
      const queue = store.db.prepare('INSERT INTO effect (kind,key,value,seq,due,since) VALUES (?,?,?,?,?,?)')
      queue.run('assessment', legacyEval.id, JSON.stringify({ triggerId: oldEvent.id }), 1, 0, oldEvent.at)
      queue.run('assessment', canonicalEval.id, JSON.stringify({ triggerId: newEvent.id }), 2, 0, newEvent.at)

      migrateRepositoryOrigins(store)

      expect(store.threads.get(canonical.key)).toMatchObject({ evaluating: canonicalEval, pending: [oldEvent.id],
        subscriptions: ['new-ticket', 'old-ticket'] })
      expect(store.decisions.get(previous.id)).toEqual({ ...previous, threadKey: canonical.key })
      const retirement = store.decisions.get(key('decision', legacyEval.id))!
      expect(retirement).toMatchObject({ evalId: legacyEval.id, threadKey: canonical.key, triggerIds: [oldEvent.id], kind: 'unavailable',
        audit: { migration: 'schema13', originalEvaluation: legacyEval } })
      expect(store.triggers.disposition(oldEvent.id)).toMatchObject({ fanout: ['old-ticket'], evalId: legacyEval.id,
        decisionId: retirement.id, requeued: true })
      expect(store.db.prepare("SELECT key FROM effect WHERE kind='assessment'").all()).toEqual([{ key: canonicalEval.id }])
      expect(store.triggers.get(oldEvent.id)?.threads).toEqual([canonical.ref])
      expect(store.decisions.byThread(canonical.key)).toHaveLength(2)
      migrateRepositoryOrigins(store)
      expect(store.decisions.byThread(canonical.key)).toHaveLength(2)
    } finally { store.close() }
  })

  it('rolls back Thread, event index and related history changes when a later migration write fails', () => {
    const store = migrationStore(), legacy = historicalThread(), canonical = historicalThread(true)
    try {
      const trigger = historicalTrigger('legacy-event')
      store.triggers.save(trigger)
      store.threads.save({ ...legacy, subscriptions: ['ticket-1'] }); store.threads.save(canonical)
      const saved = { ...ticket(old), channels: [trigger.channel!], follows: [{ thread: legacy.key, own: true }] }
      store.tickets.save(saved)
      const beforeThreads = store.threads.list()
      const failure = vi.spyOn(store.tickets, 'save').mockImplementation(() => { throw new Error('injected migration failure') })
      expect(() => migrateRepositoryOrigins(store)).toThrow('injected migration failure')
      failure.mockRestore()
      expect(store.threads.list()).toEqual(beforeThreads)
      expect(store.triggers.get(trigger.id)).toEqual(trigger)
      expect(store.tickets.get(saved.id)).toEqual(saved)
      expect(store.read.threadTriggers(legacy.key).map(item => item.id)).toEqual([trigger.id])
      expect(store.read.threadTriggers(canonical.key)).toEqual([])
      migrateRepositoryOrigins(store)
      expect(store.threads.get(legacy.key)).toBeUndefined()
      expect(store.threads.get(canonical.key)?.subscriptions).toEqual(['ticket-1'])
    } finally { store.close() }
  })
})
