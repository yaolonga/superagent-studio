import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { HostedAttemptWatcher } from '../src/execution/application/hosted/watcher.ts'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import type { Ticket } from '@superagent-studio/core'

let dir: string
let store: Store

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'remote-watcher-resilience-'))
  store = new Store(join(dir, 'store.sqlite'))
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('remote watcher notification failures', () => {
  it('keeps polling when both the user notification and diagnostic callback fail', async () => {
    const ref: AttemptRef = {
      scope: { profileId: 'profile-a', ticketId: 'ticket-a', assignmentId: 'assignment-a' },
      runId: 'run-a', attemptId: 'attempt-a', attemptNumber: 1, fence: 1,
    }
    const target = {
      id: 'remote-codex', placement: 'remote' as const, nodeId: 'node-a',
      providerId: 'codex', runtimeId: 'codex-a', configRevision: 'revision-a',
    }
    store.execution.saveRun({
      runId: ref.runId, scope: ref.scope, target, createdAt: new Date().toISOString(), configDigest: 'revision-a',
    })
    store.execution.saveAttempt({
      ...ref,
      nodeIncarnation: 'remote',
      createdAt: new Date().toISOString(),
      adapterVersion: 'test',
      observation: { ref, nodeIncarnation: 'remote', state: 'running', lastEventSeq: 0, ownedWork: 'active' },
    })
    const ticket: Ticket = {
      id: ref.scope.ticketId,
      title: 'Remote outage',
      decisionId: 'decision-a',
      mandate: {
        strength: 'explicit', policyVersion: '1',
        basis: { via: 'addressed', sender: 'alice', addressed: 'mention' },
        actor: { source: 'github', id: 'alice' }, scope: 'repo',
      },
      channels: [],
      assignments: [{ id: ref.scope.assignmentId, state: 'running', createdAt: new Date().toISOString() }],
      inputs: [], undelivered: [],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      origin: { triggerId: 'trigger-a', triggerIds: ['trigger-a'] },
      execution: { name: 'remote-outage', directory: dir, assignment: 'observe outage' },
    }
    store.tickets.save(ticket)

    let reads = 0
    const lifetime = new AbortController()
    const watcher = new HostedAttemptWatcher({
      engine: { inputsRead: () => {}, turnEnded: () => {}, report: () => ticket },
      store,
      effects: { enqueue: () => {} },
      lifetime: lifetime.signal,
      sessions: { relay: () => { throw new Error('notification transport failed') } },
      slots: new WorkerSlots(() => [], () => 2),
      gateway: {
        dispatch: async () => { throw new Error('unused') },
        inspect: async () => { throw new Error('unused') },
        reconcile: async () => { throw new Error('unused') },
        readEvents: async () => { reads++; throw new Error('Remote node offline') },
      },
      runningTickets: new Set([ticket.id]),
      closing: () => false,
      paused: () => false,
      onError: () => { throw new Error('diagnostic sink failed') },
    })

    try {
      watcher.watch(ref, ref.scope.assignmentId, 0)
      await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(4), { timeout: 6000, interval: 50 })
      expect(watcher.activeWatchedTicketIds()).toContain(ticket.id)
      expect(store.tickets.get(ticket.id)?.assignments.at(-1)?.state).toBe('running')
    } finally {
      watcher.abortTicket(ticket.id)
      lifetime.abort()
    }
  })
})
