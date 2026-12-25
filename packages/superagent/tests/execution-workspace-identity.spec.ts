import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Engine, type Ticket } from '@superagent-studio/core'
import type { AttemptRef, WorkspaceBinding } from '@superagent-studio/contracts/hosted'
import { bindLaunchingWorkspace, freezeHostedWorkspace, freezeObservedWorkspace, remoteHeadBranch } from '../src/execution/application/workspace-identity.ts'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import { ticketBranch } from '../src/sources/repo/github/pull.ts'
import { Store } from '../src/app/store.ts'
import { setup } from './fixtures/review-gate.ts'

const at = '2026-12-18T00:00:00.000Z'
const scope = { controllerId: 'controller-a', profileId: 'profile-a', ticketId: 'ticket-shared-id' }
const name = 'fix-delivery-ticket-shar'

function ticket(execution: Partial<NonNullable<Ticket['execution']>> = {}, route?: Ticket['executionRoute']): Ticket {
  return {
    id: scope.ticketId, title: 'Fix remote delivery', decisionId: 'decision-a',
    mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'listed' },
      actor: { source: 'github', id: 'alice' }, scope: 'repository' },
    channels: [], assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
    origin: { triggerId: 'trigger-a', triggerIds: ['trigger-a'] },
    execution: { name, directory: `/control/work/${name}`, assignment: 'Fix remote delivery', ...execution },
    ...(route ? { executionRoute: route } : {}),
  }
}

function workspace(branches: Partial<WorkspaceBinding> = {}): WorkspaceBinding {
  return { nodeId: 'node-a', workspaceId: name, directory: `/node/work/${name}`,
    repository: { providerId: 'github', site: 'github.com', repository: 'acme/widgets' },
    verifiedAt: at, ...branches }
}

const remoteRoute: NonNullable<Ticket['executionRoute']> = {
  targetId: 'remote-codex', kind: 'hosted-agent', providerId: 'codex', nodeId: 'node-a',
  policyVersion: '1', selectedBy: 'default',
}

describe('hosted workspace Git identity', () => {
  it('derives the new branch from the full owner identity and leaves the execution name as its last segment', () => {
    const branch = remoteHeadBranch(scope, name)
    expect(branch).toBe(`ticket/${canonicalDigest([scope.controllerId, scope.profileId, scope.ticketId]).slice(0, 16)}/${name}`)
    expect(branch.split('/').at(-1)).toBe(name)
    expect(remoteHeadBranch({ ...scope }, name)).toBe(branch)
  })

  it('avoids branch collisions between controllers, profiles, and tickets sharing a repository', () => {
    const branches = [scope, { ...scope, controllerId: 'controller-b' },
      { ...scope, profileId: 'profile-b' }, { ...scope, ticketId: 'ticket-other-id' }]
      .map(owner => remoteHeadBranch(owner, name))
    expect(new Set(branches).size).toBe(branches.length)
  })

  it('prefers frozen Ticket branches over prior attempt metadata and the current Profile', () => {
    const current = ticket({ baseBranch: 'release/1', headBranch: 'ticket/frozen/head' })
    const prior = workspace({ baseBranch: 'develop', branch: 'legacy-main', headBranch: 'ticket/prior/head' })
    expect(freezeHostedWorkspace(current, prior, 'main')).toEqual({ baseBranch: 'release/1', headBranch: 'ticket/frozen/head' })
    expect(current.execution?.baseBranch).toBe('release/1')
    expect(prior.baseBranch).toBe('develop')
  })

  it('preserves an explicitly frozen repository-default base branch', () => {
    expect(freezeHostedWorkspace(ticket({ baseBranch: '' }), workspace({ baseBranch: 'old-default' }), 'new-default'))
      .toEqual({ baseBranch: '' })
  })

  it('inherits missing Ticket fields independently from the prior attempt', () => {
    expect(freezeHostedWorkspace(ticket({ baseBranch: 'frozen-base' }), workspace({ baseBranch: 'prior-base', headBranch: 'ticket/prior/head' }), 'current-base'))
      .toEqual({ baseBranch: 'frozen-base', headBranch: 'ticket/prior/head' })
    expect(freezeHostedWorkspace(ticket({ headBranch: 'ticket/frozen/head' }), workspace({ baseBranch: 'prior-base' }), 'current-base'))
      .toEqual({ baseBranch: 'prior-base', headBranch: 'ticket/frozen/head' })
  })

  it('prefers the prior explicit baseBranch over the deprecated branch field, including an empty base', () => {
    expect(freezeHostedWorkspace(ticket(), workspace({ baseBranch: 'prior-base', branch: 'legacy-base' }), 'current-base'))
      .toEqual({ baseBranch: 'prior-base' })
    expect(freezeHostedWorkspace(ticket(), workspace({ baseBranch: '', branch: 'legacy-base' }), 'current-base'))
      .toEqual({ baseBranch: '' })
  })

  it('reads the deprecated workspace branch only as the base branch', () => {
    expect(freezeHostedWorkspace(ticket(), workspace({ branch: 'legacy-base' }), 'current-base'))
      .toEqual({ baseBranch: 'legacy-base' })
  })

  it('uses the current Profile only when no prior base has been frozen and does not invent a head for old Tickets', () => {
    const legacy = ticket({}, remoteRoute)
    expect(freezeHostedWorkspace(legacy, undefined, 'main')).toEqual({ baseBranch: 'main' })
    expect(freezeHostedWorkspace(legacy, undefined)).toEqual({ baseBranch: '' })
    expect(freezeHostedWorkspace(legacy, workspace({ branch: 'main' }), 'develop')).not.toHaveProperty('headBranch')
  })

  it('keeps the first persisted branches after the Profile changes its base branch', () => {
    const initial = ticket({ headBranch: remoteHeadBranch(scope, name) }, remoteRoute)
    const frozen = freezeHostedWorkspace(initial, undefined, 'release/1')
    const persisted = ticket(frozen, remoteRoute)
    expect(freezeHostedWorkspace(persisted, workspace({ baseBranch: 'release/2', headBranch: 'ticket/other/head' }), 'release/3'))
      .toEqual(frozen)
  })
})

describe('transactional workspace binding', () => {
  it('retains a read follow-up and checklist, resolves a default once and rejects late writes after retry or stop', () => {
    const { engine, repo, ticketId, current, followUp } = setup(true, ['Fix login'])
    const execution = ticket({ baseBranch: '' }).execution!
    repo.tickets.save({ ...current(), execution })
    const owner = { ticketId, assignmentId: current().assignments[0]!.id }
    const identity = { headBranch: 'ticket/frozen', baseBranch: 'main' }
    followUp('more-details')
    engine.report(ticketId, { state: 'progress', summary: 'testing', coverageRevision: 1,
      coverage: current().coverage!.items.map(item => ({ ...item, status: 'done', evidence: 'tested' })) })
    const before = current()
    expect(before.inputs.at(-1)).toMatchObject({ triggerId: 'more-details', readAt: expect.any(String) })
    expect(before.coverage?.revision).toBe(2)
    const save = vi.spyOn(repo.tickets, 'save')
    const bind = () => Engine.bindWorkspace(repo, owner, identity, () => true)
    expect(bind()).toEqual({ ...before, execution: { ...execution, ...identity } })
    expect(bind()).toEqual(current())
    expect(Engine.bindWorkspace(repo, owner, { headBranch: 'ticket/other' }, () => true)).toBeUndefined()
    expect(Engine.bindWorkspace(repo, owner, { baseBranch: 'develop' }, () => true)).toBeUndefined()
    expect(save).toHaveBeenCalledTimes(1)
    engine.report(ticketId, { state: 'failed', summary: 'interrupted' })
    const retry = engine.retryTicket(ticketId)
    expect(bind()).toBeUndefined()
    owner.assignmentId = retry.assignments.at(-1)!.id
    const stopped = engine.stopTicket(ticketId)
    expect(bind()).toBeUndefined()
    expect(current()).toEqual(stopped)
  })

  it('checks persisted ownership and the next launch generation against the real execution ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workspace-binding-'))
    const store = new Store(join(dir, 'state.sqlite'))
    try {
      const current = ticket({ baseBranch: '' }, remoteRoute)
      const owner = { ...scope, nodeId: 'node-a', assignmentId: 'assignment' }
      current.assignments.push({ id: owner.assignmentId, state: 'running', createdAt: at })
      store.tickets.save(current)
      const target = { id: 'remote', nodeId: owner.nodeId, placement: 'remote' as const, providerId: 'codex', runtimeId: 'codex', configRevision: '1' }
      const run = { runId: 'run', scope: owner, target, createdAt: at, configDigest: '1' }
      store.execution.saveRun(run)
      const first: AttemptRef = { runId: run.runId, scope: owner, attemptId: 'first', attemptNumber: 1, fence: 1 }
      const next = { ...first, attemptId: 'next', attemptNumber: 2, fence: 2 }
      const headBranch = `ticket/${name}-${canonicalDigest(current.id).slice(0, 24)}`
      const observation = (ref: AttemptRef) => ({ ref, nodeIncarnation: 'remote', state: 'running' as const, lastEventSeq: 0,
        ownedWork: 'active' as const, workspaceHeadBranch: headBranch, workspaceBaseBranch: 'main' })
      const persist = (ref: AttemptRef) => store.execution.saveAttempt({ ...ref, nodeIncarnation: 'remote', adapterVersion: '1',
        createdAt: at, observation: observation(ref) })
      const candidate = { directory: current.execution!.directory, baseBranch: 'main', headBranch }
      const bind = (ref: AttemptRef) => freezeObservedWorkspace(store, ref, observation(ref))
      bind(first) // The ledger permits checking a future fence for dispatch, but observations need a stored attempt.
      expect(bindLaunchingWorkspace(store, next, undefined, candidate)).toBeUndefined()
      persist(first)
      expect(bindLaunchingWorkspace(store, next, undefined, candidate)).toBeUndefined()
      bind({ ...first, scope: { ...owner, nodeId: 'other-node' } })
      bind({ ...first, attemptNumber: 3 })
      bind({ ...first, fence: 3 })
      freezeObservedWorkspace(store, first, observation(next))
      freezeObservedWorkspace(store, first, { ...observation(first), workspaceBaseBranch: 'bad..ref' })
      freezeObservedWorkspace(store, first, { ...observation(first), state: 'terminal' })
      store.execution.markAttemptCancelled(first, 'cancel')
      bind(first)
      persist(next)
      bind(first)
      store.execution.saveRun({ ...run, currentAttemptId: first.attemptId })
      bind(next)
      expect(store.tickets.get(current.id)).toEqual(current)
      store.execution.saveRun({ ...run, currentAttemptId: next.attemptId })
      bind(next)
      expect(store.tickets.get(current.id)?.execution).toEqual({ ...current.execution, headBranch, baseBranch: 'main' })
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('PR branch ownership', () => {
  it('accepts only the exact persisted head branch', () => {
    const headBranch = remoteHeadBranch(scope, name)
    const current = ticket({ headBranch }, remoteRoute)
    expect(ticketBranch(current, headBranch)).toBe(true)
    for (const branch of [`agent/${name}`, name, `${headBranch}-other`, `ticket/another-owner/${name}`, `prefix/${headBranch}`]) {
      expect(ticketBranch(current, branch), branch).toBe(false)
    }
  })

  it('recovers an old remote branch only by its complete legacy identity', () => {
    const legacy = ticket({}, remoteRoute)
    const head = `ticket/${name}-${canonicalDigest(legacy.id).slice(0, 24)}`
    expect(ticketBranch(legacy, head)).toBe(true)
    for (const branch of [name, `agent/${name}`, `ticket/other/${name}`, `${head}-other`, `${head}/extra`,
      `ticket/${name}-${canonicalDigest('another-ticket').slice(0, 24)}`, `prefix/${head}`]) {
      expect(ticketBranch(legacy, branch), branch).toBe(false)
    }
  })

  it('keeps the legacy last-segment convention for embedded, local hosted, and unrouted Tickets', () => {
    const localRoute = { ...remoteRoute, nodeId: 'self' }
    const embeddedRoute = { ...remoteRoute, kind: 'embedded-dsh' as const, providerId: undefined, nodeId: 'self' }
    for (const route of [localRoute, embeddedRoute, undefined]) {
      const current = ticket({}, route)
      expect(ticketBranch(current, `agent/${name}`)).toBe(true)
      expect(ticketBranch(current, name)).toBe(true)
      expect(ticketBranch(current, `agent/${name}-other`)).toBe(false)
    }
  })

  it('does not allow local suffix matching to replace an explicit persisted head branch', () => {
    const current = ticket({ headBranch: `agent/frozen/${name}` }, { ...remoteRoute, nodeId: 'self' })
    expect(ticketBranch(current, `agent/frozen/${name}`)).toBe(true)
    expect(ticketBranch(current, `agent/other/${name}`)).toBe(false)
  })

  it('does not claim any branch when the Ticket has no execution identity', () => {
    const current = ticket()
    delete current.execution
    expect(ticketBranch(current, `agent/${name}`)).toBe(false)
  })
})
