import { describe, expect, it } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import type { WorkspaceBinding } from '../src/execution/contracts/hosted.ts'
import { freezeHostedWorkspace, remoteHeadBranch } from '../src/execution/application/workspace-identity.ts'
import { canonicalDigest } from '../src/execution/providers/shared/canonical-digest.ts'
import { ticketBranch } from '../src/sources/repo/github/pull.ts'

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
