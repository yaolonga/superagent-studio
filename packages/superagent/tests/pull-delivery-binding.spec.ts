import { describe, expect, it, vi } from 'vitest'
import type { SourceContext } from '../src/sources/host.ts'
import type { Pull } from '../src/sources/repo/github/pull.ts'
import { claimPull, observePull } from '../src/sources/repo/github/pull.ts'
import type { Ticket, Trigger } from '@superagent-studio/core'

const origin = { provider: 'github' as const, repository: 'acme/widgets' }
const deployment = { repository: origin.repository, github: { login: 'agent-bot' } }
const ticket = (baseBranch?: string): Ticket => ({
  id: 'ticket-1', title: 'Fix', decisionId: 'decision-1',
  mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
  origin: { triggerId: 'source-1', triggerIds: ['source-1'] }, channels: [], assignments: [], inputs: [], undelivered: [],
  execution: { name: 'fix-1', directory: '/work/fix-1', assignment: '', repositoryOrigin: origin, ...(baseBranch === undefined ? {} : { baseBranch }) },
  createdAt: '', updatedAt: '',
})
const sourceTrigger = (number: number): Trigger => ({
  id: 'source-1', source: 'github', human: true, actor: { source: 'github', id: 'alice' }, at: '', text: 'fix',
  threads: [{ source: 'github', id: String(number) }], meta: { isPr: true, number, origin },
}) as Trigger
const pull = (number: number, patch: Partial<Pull> = {}): Pull => ({
  number, title: 'Fix', state: 'open', html_url: `https://github.com/${origin.repository}/pull/${number}`,
  user: { login: 'alice' }, head: { sha: 'a'.repeat(40), ref: 'source/fix', repo: { full_name: 'someone/fork' } },
  ...patch,
})
const withBase = (pr: Pull, ref = 'main', repository = origin.repository): Pull => ({ ...pr, base: { ref, repo: { full_name: repository } } })

function context(saved: Ticket, source: Trigger = sourceTrigger(7)) {
  const bindThread = vi.fn(), patch = vi.fn(), describe = vi.fn()
  const ctx = {
    deployment, tickets: { get: (id: string) => id === saved.id ? saved : undefined, open: () => [saved], bindThread },
    triggers: { get: (id: string) => id === source.id ? source : undefined },
    atomic: (work: () => unknown) => work(), threads: { patch, describe },
  } as unknown as SourceContext
  return { ctx, bindThread, patch, describe }
}

describe('delivery PR base binding', () => {
  it('requires frozen base ref and repository even for a human source PR', () => {
    const saved = ticket('main'), { ctx, bindThread } = context(saved)
    expect(claimPull(ctx, saved.id, withBase(pull(7), 'release'))).toContain('base branch or repository')
    expect(bindThread).not.toHaveBeenCalled()
    expect(claimPull(ctx, saved.id, withBase(pull(7), 'main', 'other/repo'))).toContain('base branch or repository')
    expect(bindThread).not.toHaveBeenCalled()
    expect(claimPull(ctx, saved.id, withBase(pull(7), 'main'))).toBeUndefined()
    expect(bindThread).toHaveBeenCalledOnce()
  })

  it('requires the frozen base for an automatically observed agent PR', async () => {
    const saved = ticket('main'), agent = withBase({ ...pull(8), user: { login: 'agent-bot' }, head: { sha: 'a'.repeat(40), ref: 'agent/fix-1', repo: { full_name: origin.repository } } }, 'develop')
    const { ctx, bindThread } = context(saved, { ...sourceTrigger(7), id: 'different-source' })
    expect(await observePull(ctx, agent)).toBe(false)
    expect(bindThread).not.toHaveBeenCalled()
    agent.base = { ref: 'main', repo: { full_name: origin.repository } }
    expect(await observePull(ctx, agent)).toBe(false)
    expect(bindThread).toHaveBeenCalledOnce()
  })

  it('checks an explicitly reported base repository for source PRs without a frozen branch', () => {
    const saved = ticket(), { ctx, bindThread } = context(saved)
    expect(claimPull(ctx, saved.id, withBase(pull(7), 'main', 'other/repo'))).toContain('base branch or repository')
    expect(bindThread).not.toHaveBeenCalled()
  })

  it('keeps old fixtures without a frozen base and without base metadata compatible', () => {
    const saved = ticket(), { ctx, bindThread } = context(saved)
    expect(claimPull(ctx, saved.id, pull(7))).toBeUndefined()
    expect(bindThread).toHaveBeenCalledOnce()
  })

  it('still requires new agent PRs to use the configured repository as head repo', () => {
    const saved = ticket('main'), { ctx, bindThread } = context(saved)
    const forkAgent = withBase({ ...pull(9), user: { login: 'agent-bot' }, head: { sha: 'a'.repeat(40), ref: 'agent/fix-1', repo: { full_name: 'someone/fork' } } })
    expect(claimPull(ctx, saved.id, forkAgent)).toContain('PR does not belong')
    expect(bindThread).not.toHaveBeenCalled()
  })
})
