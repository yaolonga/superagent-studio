import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { DevlogStore, FilePushGate, formatDevlogPriors, normalizeDevlogPath } from '../src/app/devlog.ts'
import { devlogTools } from '../src/app/tools/devlog.ts'

describe('DevlogStore & FilePushGate', () => {
  it('normalizes file paths across ticket worktrees and recalls by file and IDF-weighted tags', () => {
    const db = new DatabaseSync(':memory:')
    let n = 0
    const store = new DevlogStore(db, () => new Date(Date.parse('2026-12-01T00:00:00Z') + ++n * 1000).toISOString())

    store.add({
      slug: 'fix-auth-retry',
      hook: 'Retry 401 refresh only once per turn',
      tags: ['auth', 'retry', 'fix'],
      files: ['/state/work/ticket-a/src/auth/client.ts'],
      summary: 'Prevented infinite refresh loop on revoked tokens.',
      lesson: 'Never retry 401 more than once without re-authenticating.',
    }, '/state/work/ticket-a')

    store.add({
      slug: 'sqlite-wal-lock',
      hook: 'Acquire directory lock before opening SQLite',
      tags: ['sqlite', 'lock', 'fix'],
      files: ['src/app/store.ts'],
      summary: 'Avoided concurrent migration corruption.',
    }, '/state/work/ticket-b')

    // Recall from a completely different ticket worktree using its own path.
    const byFile = store.recall({ files: ['/state/work/ticket-c/src/auth/client.ts'] }, '/state/work/ticket-c')
    expect(byFile).toHaveLength(1)
    expect(byFile[0]).toMatchObject({ slug: 'fix-auth-retry', files: ['src/auth/client.ts'] })

    // Stop tag 'fix' alone should not match; specific tag 'auth' matches.
    expect(store.recall({ term: 'fix' })).toHaveLength(0)
    const byTerm = store.recall({ term: 'auth' })
    expect(byTerm).toHaveLength(1)
    expect(byTerm[0]!.slug).toBe('fix-auth-retry')
  })

  it('pushes file priors once per session until a new entry changes the signature', () => {
    const db = new DatabaseSync(':memory:')
    const store = new DevlogStore(db)
    store.add({
      slug: 'guard-allow-work',
      hook: 'Allow executionRoot inside stateDir',
      tags: ['guard', 'statedir'],
      files: ['src/app/guard.ts'],
      summary: 'Workers write inside <stateDir>/work.',
    })

    const gate = new FilePushGate(file => store.recall({ files: [file], limit: 3 }))
    const first = gate.decide('worker-t1', ['src/app/guard.ts'])
    expect(first?.priors).toHaveLength(1)
    expect(formatDevlogPriors(first!.priors)).toContain('[guard-allow-work]')

    // Second call for the same session and file passes without interruption.
    expect(gate.decide('worker-t1', ['src/app/guard.ts'])).toBeUndefined()

    // A different session still gets the recall once.
    expect(gate.decide('worker-t2', ['src/app/guard.ts'])?.priors).toHaveLength(1)

    // Adding a new entry for the same file changes the signature and triggers recall again.
    store.add({
      slug: 'guard-cred-glob',
      hook: 'Block globbed credential paths',
      tags: ['guard', 'credentials'],
      files: ['src/app/guard.ts'],
      summary: 'Expanded glob patterns before path check.',
    })
    expect(gate.decide('worker-t1', ['src/app/guard.ts'])?.priors).toHaveLength(2)
  })

  it('exposes devlog_add and devlog_recall tools scoped to the ticket worktree', async () => {
    const db = new DatabaseSync(':memory:')
    const store = new DevlogStore(db)
    const tools = devlogTools(store, { id: 'ticket-9', execution: { name: 'fix-x', directory: '/work/fix-x', assignment: '' } })
    const add = tools.find(t => t.name === 'devlog_add')!
    const recall = tools.find(t => t.name === 'devlog_recall')!

    const added = await add.execute({
      slug: 'panel-review-banner',
      hook: 'Show review banner on ticket page',
      tags: ['panel', 'review'],
      files: ['/work/fix-x/src/client/ticket.tsx'],
      summary: 'Added approve and reject controls.',
    }, new AbortController().signal) as { ticketId: string; files: string[] }
    expect(added.ticketId).toBe('ticket-9')
    expect(added.files).toEqual(['src/client/ticket.tsx'])

    const found = await recall.execute({ files: ['src/client/ticket.tsx'], limit: 5 }, new AbortController().signal) as { items: unknown[] }
    expect(found.items).toHaveLength(1)
    expect(normalizeDevlogPath('/work/fix-x/src/client/ticket.tsx', '/work/fix-x')).toBe('src/client/ticket.tsx')

    const amend = tools.find(t => t.name === 'devlog_amend')!
    const addDecision = tools.find(t => t.name === 'decision_add')!
    await amend.execute({ slug: 'panel-review-banner', line: 'Also disable reject when note is blank.' }, new AbortController().signal)
    const recalled = await recall.execute({ files: ['src/client/ticket.tsx'], limit: 5 }, new AbortController().signal) as { items: { amends?: string[] }[] }
    expect(recalled.items[0]?.amends).toEqual(['Also disable reject when note is blank.'])

    const d1 = await addDecision.execute({
      decision: 'Use SQLite for devlog storage',
      reasoning: 'Single-file durability',
      context_slug: 'panel-review-banner',
    }, new AbortController().signal) as { seq: number }
    const d2 = await addDecision.execute({
      decision: 'Use SQLite with path normalization for devlog storage',
      reasoning: 'Worktrees use distinct directories',
      context_slug: 'panel-review-banner',
      supersedes: d1.seq,
    }, new AbortController().signal) as { seq: number }
    expect(store.activeDecisions().map(d => d.seq)).toEqual([d2.seq])
  })
})
