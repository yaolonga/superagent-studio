import { describe, expect, it, vi } from 'vitest'
import type { Ticket, Trigger } from '@superagent-studio/core'
import { DshExecutor } from '../src/executor/dsh.ts'
import { ticketMatchesDeployment } from '../src/execution/application/repository-origin.ts'
import type { ExecutorHost } from '../src/executor/dsh.ts'

const trigger = (source: string, address?: Record<string, string>, url?: string): Trigger => ({
  id: 'trigger-1', source, threads: [{ source, id: 'thread-1' }], actor: { source, id: 'alice' }, human: true,
  at: '2026-12-03T00:00:00.000Z', text: 'Fix it', ...(url ? { url } : {}), ...(address ? { channel: { source, thread: 'github:12', address } } : {}), meta: {},
})

const pendingTicket = (triggerId = 'trigger-1') => ({
  id: 'ticket-1', title: 'Fix regression', decisionId: 'decision-1', mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
  channels: [], assignments: [{ id: 'assignment-1', state: 'pending', createdAt: '2026-12-03T00:00:00.000Z' }], inputs: [], undelivered: [],
  createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z', origin: { triggerId, triggerIds: [triggerId] },
}) as unknown as Ticket

describe('repository ticket deployment identity', () => {
  it('allows only the same GitHub repository and resolves legacy public URLs', () => {
    const old = trigger('github', undefined, 'https://github.com/Old/repo/issues/12')
    expect(ticketMatchesDeployment(old, { provider: 'github', repository: 'old/repo' })).toBe(true)
    expect(ticketMatchesDeployment(old, { provider: 'github', repository: 'new/repo' })).toBe(false)
    expect(ticketMatchesDeployment(old, { provider: 'gitea', repository: 'Old/repo', gitea: { baseUrl: 'https://git.example/gitea' } })).toBe(false)
  })

  it('normalizes the Gitea base path and rejects a different host, path, or repository', () => {
    const old = trigger('github', { provider: 'gitea', baseUrl: 'https://git.example/gitea/', repository: 'Team/Demo' })
    const same = { provider: 'gitea' as const, repository: 'team/demo', gitea: { baseUrl: 'https://git.example/gitea' } }
    expect(ticketMatchesDeployment(old, same)).toBe(true)
    expect(ticketMatchesDeployment(old, { ...same, gitea: { baseUrl: 'https://git.example/other' } })).toBe(false)
    expect(ticketMatchesDeployment(old, { ...same, repository: 'team/other' })).toBe(false)
    expect(ticketMatchesDeployment(old, { provider: 'github', repository: 'team/demo' })).toBe(false)
  })

  it('keeps non-repository tickets independent and fails closed when a repository trigger has no identity', () => {
    const deployment = { provider: 'gitea' as const, repository: 'team/demo', gitea: { baseUrl: 'https://git.example/gitea' } }
    expect(ticketMatchesDeployment(trigger('feishu'), deployment)).toBe(true)
    expect(ticketMatchesDeployment(trigger('github'), deployment)).toBe(false)
  })

  it('does not requeue a mismatched pending repository ticket during resume', () => {
    const stored = pendingTicket()
    const handlers = new Map<string, (payload: any) => Promise<void>>()
    const enqueue = vi.fn()
    const host = {
      context: { agents: { get: vi.fn() } }, engine: { assignmentInterrupted: vi.fn() },
      store: { tickets: { open: () => [stored], get: () => stored }, triggers: { get: () => trigger('github', undefined, 'https://github.com/old/repo/issues/12') },
        settings: () => ({ executor: { maxWorkers: 1 } }) },
      effects: { enqueue, handle: (kind: string, handler: (payload: any) => Promise<void>) => handlers.set(kind, handler) },
      health: { get: () => undefined, set: vi.fn() }, machine: { stateDir: 'unused' }, deployment: { provider: 'github', repository: 'new/repo' },
      lifetime: new AbortController().signal, sessions: {}, closing: () => false, paused: () => false, environment: () => [], sourceLink: vi.fn(), repliedTo: vi.fn(),
    } as unknown as ExecutorHost
    const executor = new DshExecutor(host)
    executor.resume()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('rejects an already queued launch again at the final launch boundary after a deployment switch', async () => {
    const stored = pendingTicket()
    const handlers = new Map<string, (payload: any) => Promise<void>>()
    const host = {
      context: { agents: { get: vi.fn() } }, engine: { assignmentInterrupted: vi.fn() },
      store: { tickets: { open: () => [stored], get: () => stored }, triggers: { get: () => trigger('github', undefined, 'https://github.com/old/repo/issues/12') },
        settings: () => ({ executor: { maxWorkers: 1 } }) },
      effects: { enqueue: vi.fn(), handle: (kind: string, handler: (payload: any) => Promise<void>) => handlers.set(kind, handler) },
      health: { get: () => undefined, set: vi.fn() }, machine: { stateDir: 'unused' }, deployment: { provider: 'github', repository: 'new/repo' },
      lifetime: new AbortController().signal, sessions: { ensure: vi.fn() }, closing: () => false, paused: () => false, environment: () => [], sourceLink: vi.fn(), repliedTo: vi.fn(),
    } as unknown as ExecutorHost
    new DshExecutor(host)
    await handlers.get('launch')!({ ticketId: stored.id, assignmentId: stored.assignments[0]!.id })
    expect(host.sessions.ensure).not.toHaveBeenCalled()
  })
})
