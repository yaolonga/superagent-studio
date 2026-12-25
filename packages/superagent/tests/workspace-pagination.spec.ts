import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import type { Ticket } from '@superagent-studio/core'
import { Store } from '../src/app/store.ts'
import { newestFirst } from '../src/app/views/records.ts'
import { workspacesView } from '../src/app/views/workspaces.ts'
import { ticketList } from '../src/app/views/tickets.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

let store: Store
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-history-'))
  store = new Store(join(dir, 'project.sqlite'))
})
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
const at = '2026-01-01T00:00:00.000Z'
const driver = 'hosted-agent:remote:codex'
const host = () => ({ store, sources: new SourceRegistry(() => store.settings()), links: () => { throw new Error('Unexpected link') } })

function seed(id: string, options: { open?: boolean; noTree?: boolean; attempts?: number; at?: string; payload?: string } = {}) {
  const ticket: Ticket = {
    id, title: id, decisionId: 'decision', createdAt: at, updatedAt: options.at ?? at, channels: [], undelivered: [],
    origin: { triggerId: 'trigger', triggerIds: ['trigger'] },
    mandate: { scope: 'repo', actor: { source: 'github', id: 'user' }, strength: 'explicit', basis: { via: 'listed' }, policyVersion: '1' },
    assignments: [], inputs: [],
    ...options.noTree ? {} : { execution: { directory: 'project/' + id, name: id, assignment: options.payload ?? id } },
    ...options.open ? {} : { ended: { at, by: 'executor', outcome: 'merged' } as const },
  }
  for (let number = 1; number <= (options.attempts ?? 0); number++) {
    const key = id + '-' + number
    const scope = { ticketId: id, assignmentId: key, profileId: 'profile', nodeId: 'node' }
    const ref: AttemptRef = { scope, runId: key, attemptId: key, attemptNumber: number, fence: number }
    store.execution.saveRun({ runId: key, scope, configDigest: 'test', createdAt: at,
      target: { id: key, providerId: number === options.attempts ? 'codex' : 'other', runtimeId: key, nodeId: 'node',
        placement: 'remote', configRevision: '1' } })
    store.execution.saveAttempt({ ...ref, nodeIncarnation: 'node', adapterVersion: '1', createdAt: at,
      observation: { ref, nodeIncarnation: 'node', state: 'terminal', lastEventSeq: 0, ownedWork: 'confirmed-stopped',
        workspaceDirectory: 'remote/' + key } })
    ticket.assignments.push({ id: key, createdAt: at, state: 'ended' })
  }
  store.tickets.save(ticket)
}

it('pages ticket history by updated time and insertion order, preserving totals past the last page', () => {
  seed('z')
  seed('a')
  seed('n', { at: '2026-02-01T00:00:00.000Z' })
  seed('queue', { open: true })
  seed('idle', { open: true, attempts: 1 })
  const all = vi.spyOn(store.tickets, 'list')
  const open = vi.spyOn(store.tickets, 'open')
  const view = host()
  expect(ticketList(view, 'ended', 0, 2)).toMatchObject({ total: 3, next_offset: 2, items: [{ id: 'n' }, { id: 'a' }] })
  expect(ticketList(view, 'ended', 2, 2)).toMatchObject({ total: 3, next_offset: null, items: [{ id: 'z' }] })
  expect(ticketList(view, 'ended', 3, 2)).toEqual({ total: 3, next_offset: null, items: [] })
  expect(ticketList(view, 'open', 1, 1)).toMatchObject({ total: 2, items: [{ id: 'queue' }] })
  expect(ticketList(view, 'working', 0, 1)).toMatchObject({ total: 1, items: [{ id: 'queue' }] })
  expect(ticketList(view, 'idle', 0, 1)).toMatchObject({ total: 1, items: [{ id: 'idle' }] })
  expect(all).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

it('prioritizes open worktrees, resolves deep links inside the driver filter, and isolates attempts', () => {
  seed('z', { attempts: 3 })
  seed('b', { attempts: 3 })
  seed('a', { attempts: 3 })
  seed('pending', { open: true })
  seed('missing', { noTree: true, open: true })
  const page = workspacesView(store, () => '', { limit: 2, expanded: 'b', ticketId: 'z', attemptId: 'a-1' })
  expect(page).toMatchObject({ total: 4, limit: 2, offset: 0,
    categories: [{ key: 'embedded-dsh:local:dsh', count: 1 }, { key: driver, count: 3 }],
    items: [{ ticketId: 'pending' }, { ticketId: 'z', sessionCount: 3, sessions: [{ id: 'z-3' }] }] })
  const linked = workspacesView(store, () => '', { driver, ticketId: 'a', attemptId: 'a-1', limit: 2 })
  expect(linked).toMatchObject({ total: 3, offset: 2,
    items: [{ ticketId: 'a', directory: 'remote/a-3', sessions: [{ id: 'a-3' }, { id: 'a-1' }] }] })
  const filtered = workspacesView(store, () => '', { driver, ticketId: 'pending', offset: 0, limit: 2 })
  expect(filtered.items.map(w => w.ticketId)).toEqual(['z', 'b'])
  const empty = workspacesView(store, () => '', { driver: 'missing', offset: 200 })
  expect(empty).toMatchObject({ total: 0, items: [], offset: 0, categories: page.categories })
  const other = workspacesView(store, () => '', { limit: 2, offset: 2, expanded: 'b' })
  expect(other.items.map(w => w.sessions.length)).toEqual([3, 1])
  expect(other.items.map(w => w.ticketId)).toEqual(['b', 'a'])
})

if (process.env.SUPERAGENT_WORKSPACE_BENCH === '1') {
  it('benchmarks a 20-item page with 3,000 worktrees and 9,000 attempts', () => {
    const payload = 'x'.repeat(2048)
    store.atomic(() => {
      for (let i = 0; i < 3000; i++) seed('ticket-' + i.toString().padStart(4, '0'), { payload, attempts: 3, open: i < 10 })
    })
    const view = host()
    const measure = <T>(run: () => T) => {
      const samples = []
      for (let i = 0; i < 7; i++) {
        const start = performance.now()
        run()
        samples.push(performance.now() - start)
      }
      return Number(samples.sort((a, b) => a - b)[3]!.toFixed(3))
    }
    const legacyWorkspaceReads = () => {
      const ids = store.tickets.list().filter(t => t.execution?.directory).sort(newestFirst).map(t => t.id)
      const runs = store.execution.listRunsForTickets(ids)
      return store.execution.listAttemptsForTickets(ids.filter(id => runs.get(id)?.length))
    }
    const legacyTickets = () => store.tickets.list().filter(t => t.ended).sort(newestFirst).slice(2000, 2020)
    const workspace = () => workspacesView(store, () => '')
    const tickets = () => ticketList(view, 'ended', 2000, 20)
    const page = workspace()
    expect(page.total).toBe(3000)
    expect(page.items.flatMap(item => item.sessions)).toHaveLength(20)
    expect(tickets().items.map(t => t.id)).toEqual(legacyTickets().map(t => t.id))
    console.log(JSON.stringify({ fullWorkspaceReadsMs: measure(legacyWorkspaceReads), workspacePageMs: measure(workspace),
      fullTicketReadsMs: measure(legacyTickets), ticketPageMs: measure(tickets) }))
  }, 90_000)
}
