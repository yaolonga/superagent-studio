import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import type { Ticket } from '@superagent-studio/core'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { WorktreeCleaner } from '../src/execution/application/cleanup.ts'
import { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
import { createEndpointWorkspaceRemover, EndpointOwnership } from '@superagent-studio/agent-host/remote/endpoint-ownership'
import { RemoteHostBridge } from '@superagent-studio/agent-host/remote/host-bridge'
import { createLoopbackTransportPair } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import { RemoteNodeRegistry } from '@superagent-studio/agent-host/remote/node-registry'
import { removeRemoteWorkspaceDirectory } from '@superagent-studio/agent-host/remote/management/workspaces'
import { ensureRemoteWorkspace } from '@superagent-studio/agent-host/remote/workspace/git-worktree'
import { resolveNodeGitPolicy } from '@superagent-studio/contracts/git-policy'

const tempDirs: string[] = []
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-cleanup-'))
  tempDirs.push(dir)
  return dir
}

const git = (args: string[], cwd?: string) => execFileSync('git', args, {
  cwd,
  stdio: 'pipe',
  encoding: 'utf8',
})

function createSeedRepo(root: string): string {
  const origin = join(root, 'origin.git')
  const seed = join(root, 'seed')
  git(['init', '--bare', origin])
  git(['clone', origin, seed])
  git(['config', 'user.email', 'test@example.test'], seed)
  git(['config', 'user.name', 'Test User'], seed)
  writeFileSync(join(seed, 'README.md'), '# Test\n')
  git(['add', 'README.md'], seed)
  git(['commit', '-m', 'init'], seed)
  git(['branch', '-M', 'main'], seed)
  git(['push', '-u', 'origin', 'main'], seed)
  return origin
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('remote worktree cleanup', () => {
  it('safely removes clean remote worktrees while rejecting dirty or out-of-bounds directories', async () => {
    const root = makeTempDir()
    const stateDir = join(root, 'agent-host')
    const origin = createSeedRepo(root)
    const ref: AttemptRef = {
      scope: { controllerId: 'ctrl-1', profileId: 'profile-1', nodeId: 'node-1', ticketId: 'ticket-1', assignmentId: 'assign-1' },
      runId: 'run-1', attemptId: 'att-1', attemptNumber: 1, fence: 1,
    }
    const workDir = await ensureRemoteWorkspace(
      stateDir,
      ref,
      '/control/ticket-1',
      { providerId: 'github', site: origin, repository: '' },
      'main',
      { gitPolicy: resolveNodeGitPolicy({ mode: 'host-native' }) },
    )
    expect(existsSync(workDir)).toBe(true)

    // Dirty worktree is refused by default.
    writeFileSync(join(workDir, 'untracked.txt'), 'dirty')
    await expect(removeRemoteWorkspaceDirectory(stateDir, workDir, {
      owner: { controllerId: 'ctrl-1', profileId: 'profile-1', ticketId: 'ticket-1' },
    })).resolves.toMatchObject({ removed: false, reason: 'dirty' })
    expect(existsSync(workDir)).toBe(true)

    // Cross-owner or out-of-bounds paths are forbidden.
    await expect(removeRemoteWorkspaceDirectory(stateDir, workDir, {
      owner: { controllerId: 'ctrl-2', profileId: 'profile-1', ticketId: 'ticket-1' },
      force: true,
    })).resolves.toMatchObject({ removed: false, reason: 'forbidden' })
    await expect(removeRemoteWorkspaceDirectory(stateDir, root, { force: true }))
      .resolves.toMatchObject({ removed: false, reason: 'forbidden' })

    // Force removes dirty worktree and cleans up empty ticket directory while keeping shared mirror.
    await expect(removeRemoteWorkspaceDirectory(stateDir, workDir, {
      owner: { controllerId: 'ctrl-1', profileId: 'profile-1', ticketId: 'ticket-1' },
      force: true,
    })).resolves.toMatchObject({ removed: true })
    expect(existsSync(workDir)).toBe(false)
    expect(existsSync(join(stateDir, 'repos-by-owner'))).toBe(true)
  })

  it('proxies authorized workspace.remove over RemoteNodeRegistry <-> RemoteHostBridge', async () => {
    const root = makeTempDir()
    const stateDir = join(root, 'agent-host')
    mkdirSync(stateDir, { recursive: true })
    const origin = createSeedRepo(root)
    const ref: AttemptRef = {
      scope: { controllerId: 'ctrl-1', profileId: 'profile-1', nodeId: 'node-1', ticketId: 'ticket-rpc', assignmentId: 'assign-1' },
      runId: 'run-1', attemptId: 'att-1', attemptNumber: 1, fence: 1,
    }
    const workDir = await ensureRemoteWorkspace(
      stateDir,
      ref,
      '/control/ticket-rpc',
      { providerId: 'github', site: origin, repository: '' },
      'main',
      { gitPolicy: resolveNodeGitPolicy({ mode: 'host-native' }) },
    )

    const db = new DatabaseSync(join(stateDir, 'agent-host.sqlite'))
    new ExecutionLedgerStore(db)
    const ownership = new EndpointOwnership(db)
    ownership.pin('direct://test', { controllerId: 'ctrl-1', profileId: 'profile-1' })

    const [hostTransport, controlTransport] = createLoopbackTransportPair()
    const registry = new RemoteNodeRegistry({ owner: { controllerId: 'ctrl-1', profileId: 'profile-1' } })
    registry.bindTransport(controlTransport, 'node-1')
    const bridge = new RemoteHostBridge(hostTransport, {
      nodeId: 'node-1',
      nodeIncarnation: 'inc-1',
      hostname: 'host-1',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.2.0',
      gateway: {} as never,
      probeRuntime: () => [],
      removeWorkspace: createEndpointWorkspaceRemover({
        endpoint: 'direct://test',
        ownership,
        ready: () => true,
        stateDir,
      }),
    })
    try {
      await bridge.connectHandshake()
      // Wrong profile is rejected by EndpointOwnership.
      await expect(registry.removeWorkspace('node-1', {
        controllerId: 'ctrl-1',
        profileId: 'other-profile',
        ticketId: 'ticket-rpc',
        directory: workDir,
      })).resolves.toMatchObject({ removed: false, reason: 'forbidden' })

      // Authorized owner removes the clean worktree.
      await expect(registry.removeWorkspace('node-1', {
        controllerId: 'ctrl-1',
        profileId: 'profile-1',
        ticketId: 'ticket-rpc',
        directory: workDir,
      })).resolves.toMatchObject({ removed: true })
      expect(existsSync(workDir)).toBe(false)
    } finally {
      bridge.close()
      registry.closeAll()
      db.close()
    }
  })

  it('syncs worktreeTtlDays to remote tickets in WorktreeCleaner', async () => {
    const nowMs = Date.parse('2026-12-18T12:00:00.000Z')
    const oldEndedAt = '2026-12-01T12:00:00.000Z'
    const recentEndedAt = '2026-12-17T12:00:00.000Z'
    const tickets: Ticket[] = [
      {
        id: 't-remote-expired',
        title: 'Expired remote',
        decisionId: 'd1',
        channels: [],
        mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'mention' }, actor: { source: 'feishu', id: 'alice' }, scope: 'Expired remote' },
        origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
        executionRoute: { targetId: 'remote-codex', kind: 'hosted-agent', nodeId: 'node-1', policyVersion: 'v1', selectedBy: 'rule' },
        execution: { name: 'work-1', directory: '/state/work/work-1', assignment: 'done' },
        assignments: [],
        inputs: [],
        undelivered: [],
        ended: { by: 'human', reason: 'done', at: oldEndedAt } as never,
        createdAt: oldEndedAt,
        updatedAt: oldEndedAt,
      },
      {
        id: 't-remote-fresh',
        title: 'Fresh remote',
        decisionId: 'd2',
        channels: [],
        mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'mention' }, actor: { source: 'feishu', id: 'alice' }, scope: 'Fresh remote' },
        origin: { triggerId: 'tr2', triggerIds: ['tr2'] },
        executionRoute: { targetId: 'remote-codex', kind: 'hosted-agent', nodeId: 'node-1', policyVersion: 'v1', selectedBy: 'rule' },
        execution: { name: 'work-2', directory: '/state/work/work-2', assignment: 'done' },
        assignments: [],
        inputs: [],
        undelivered: [],
        ended: { by: 'human', reason: 'done', at: recentEndedAt } as never,
        createdAt: recentEndedAt,
        updatedAt: recentEndedAt,
      },
    ]

    const removeLocal = vi.fn(async () => true)
    const removeRemote = vi.fn(async (_ticket: Ticket) => true)
    const cleaner = new WorktreeCleaner({
      store: {
        tickets: { list: () => tickets, get: id => tickets.find(t => t.id === id) },
        settings: () => ({ executor: { worktreeTtlDays: 7 } } as never),
      },
      stateDir: '/state',
      paused: () => false,
      now: () => nowMs,
      remove: removeLocal,
      removeRemote,
    })

    const removed = await cleaner.tick(true)
    expect(removed).toEqual(['/state/work/work-1'])
    expect(removeRemote).toHaveBeenCalledTimes(1)
    expect(removeRemote.mock.calls[0]?.[0]?.id).toBe('t-remote-expired')
    expect(removeLocal).toHaveBeenCalledTimes(1)
  })
})
