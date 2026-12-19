import { describe, expect, it, vi } from 'vitest'
import type { Ticket } from '@superagent-studio/core'
import type { Store } from '../src/app/store.ts'
import { migrateExecutionOrigins } from '../src/app/migrations/execution-origins.ts'

const execution = { name: 'old', directory: '/old/worktree', assignment: 'Fix' }
const makeTicket = (id: string): Ticket => ({ id, createdAt: '2026-12-01T00:00:00Z', origin: { triggerId: id }, execution: { ...execution } }) as Ticket
describe('legacy execution identity migration', () => {
  it('uses the repository saved before IM acceptance, never the current replacement repository', () => {
    const old = makeTicket('old')
    const save = vi.fn()
    const host = {
      tickets: { list: () => [old], save }, triggers: { get: () => ({ source: 'feishu', meta: {} }) },
      settingsHistory: () => [
        { savedAt: '2026-12-02T00:00:00Z', settings: { sources: { github: { config: { provider: 'gitea', baseUrl: 'https://git.example/code', repository: 'new/repo' } } } } },
        { savedAt: '2026-11-30T00:00:00Z', settings: { sources: { github: { config: { repository: 'old/repo' } } } } },
      ],
    } as unknown as Store
    migrateExecutionOrigins(host)
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ execution: { ...execution, repositoryOrigin: { provider: 'github', repository: 'old/repo' } } }))
  })
  it('marks unidentified IM executions blocked while preserving workspace and history', () => {
    const old = makeTicket('unknown')
    const save = vi.fn()
    const host = { tickets: { list: () => [old], save }, triggers: { get: () => ({ source: 'dingtalk', meta: {} }) }, settingsHistory: () => [] } as unknown as Store
    migrateExecutionOrigins(host)
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ execution: { ...execution, repositoryOrigin: null } }))
  })
  it('recovers repository executions from their original URL and is idempotent', () => {
    const old = makeTicket('github'), frozen = makeTicket('frozen')
    frozen.execution!.repositoryOrigin = { provider: 'github', repository: 'kept/repo' }
    const save = vi.fn()
    const host = { tickets: { list: () => [old, frozen], save }, settingsHistory: () => [], triggers: { get: () => ({ source: 'github', meta: {}, url: 'https://github.com/old/repo/issues/1' }) } } as unknown as Store
    migrateExecutionOrigins(host)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0]![0].execution.repositoryOrigin).toEqual({ provider: 'github', repository: 'old/repo' })
  })
})
