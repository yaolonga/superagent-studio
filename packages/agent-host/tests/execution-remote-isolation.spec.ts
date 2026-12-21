import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { ensureRemoteWorkspace } from '../src/remote/cli.ts'
import { gitEnv } from './fixtures/git.ts'

const temporaryDirectories: string[] = []

function makeDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', env: gitEnv() }).trim()
}

function createRepository(root: string): { stateDir: string; identity: { providerId: string; site: string; repository: string } } {
  const remote = join(root, 'origin.git')
  const seed = join(root, 'seed')
  const stateDir = join(root, 'agent-host-state')
  git(['init', '--bare', remote])
  git(['clone', remote, seed])
  git(['-C', seed, 'config', 'user.email', 'isolation-test@example.com'])
  git(['-C', seed, 'config', 'user.name', 'Isolation Test'])
  git(['-C', seed, 'checkout', '-b', 'main'])
  writeFileSync(join(seed, 'README.md'), 'isolated worktree fixture\n')
  git(['-C', seed, 'add', 'README.md'])
  git(['-C', seed, 'commit', '-m', 'initialize fixture'])
  git(['-C', seed, 'push', '-u', 'origin', 'main'])
  git(['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  return { stateDir, identity: { providerId: 'gitea', site: root, repository: 'origin.git' } }
}

function attemptRef(profileId: string, suffix: string, controllerId = 'controller-a'): AttemptRef {
  return {
    scope: { profileId, controllerId, ticketId: 'ticket-shared-id', assignmentId: `assignment-${suffix}` },
    runId: `run-${suffix}`,
    attemptId: `attempt-${suffix}`,
    attemptNumber: 1,
    fence: 1,
  }
}

describe('remote execution identity and workspace isolation', () => {
  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  it('keeps worktrees and their bare mirrors separate for different profiles on one node', async () => {
    const root = makeDirectory('superagent-profile-isolation-')
    const { stateDir, identity } = createRepository(root)
    const controlDirectory = '/control/shared-ticket/ticket-shared-id'
    const first = await ensureRemoteWorkspace(stateDir, attemptRef('profile-a', 'one'), controlDirectory, identity, 'main')
    const second = await ensureRemoteWorkspace(stateDir, attemptRef('profile-b', 'two'), controlDirectory, identity, 'main')
    const third = await ensureRemoteWorkspace(stateDir, attemptRef('profile-a', 'one', 'controller-b'), controlDirectory, identity, 'main')

    const firstCommonDir = resolve(first, git(['-C', first, 'rev-parse', '--git-common-dir']))
    const secondCommonDir = resolve(second, git(['-C', second, 'rev-parse', '--git-common-dir']))
    expect(first).not.toBe(second)
    expect(firstCommonDir).not.toBe(secondCommonDir)
    expect(third).not.toBe(first)
    expect(resolve(third, git(['-C', third, 'rev-parse', '--git-common-dir']))).not.toBe(firstCommonDir)
    expect(await ensureRemoteWorkspace(stateDir, attemptRef('profile-a', 'two'), controlDirectory, identity, 'main')).toBe(first)
    expect(readFileSync(join(first, 'README.md'), 'utf8')).toContain('isolated worktree fixture')
    expect(readFileSync(join(second, 'README.md'), 'utf8')).toContain('isolated worktree fixture')
  }, 30_000)

  it('preserves an existing workspace when its repository mirror does not match', async () => {
    const root = makeDirectory('superagent-origin-mismatch-')
    const { stateDir, identity } = createRepository(root)
    const ref = attemptRef('profile-a', 'one')
    const controlDirectory = '/control/shared-ticket/ticket-shared-id'
    const workspace = await ensureRemoteWorkspace(stateDir, ref, controlDirectory, identity, 'main')
    const marker = join(workspace, 'operator-notes.txt')
    writeFileSync(marker, 'keep this workspace for inspection\n')

    await expect(ensureRemoteWorkspace(
      stateDir,
      ref,
      controlDirectory,
      { ...identity, providerId: 'github' },
      'main',
    )).rejects.toThrow('REMOTE_WORKSPACE_ORIGIN_MISMATCH')

    expect(existsSync(workspace)).toBe(true)
    expect(readFileSync(marker, 'utf8')).toBe('keep this workspace for inspection\n')
    expect(readFileSync(join(workspace, 'README.md'), 'utf8')).toContain('isolated worktree fixture')
    const mirror = resolve(workspace, git(['-C', workspace, 'rev-parse', '--git-common-dir']))
    git(['-C', mirror, 'remote', 'set-url', 'origin', join(root, 'other.git')])
    await expect(ensureRemoteWorkspace(stateDir, ref, controlDirectory, identity, 'main')).rejects.toThrow('REMOTE_WORKSPACE_ORIGIN_MISMATCH')
    expect(readFileSync(marker, 'utf8')).toContain('keep this workspace')
  }, 30_000)

  it('keeps a legacy workspace and refuses to create a parallel writer for its Ticket', async () => {
    const stateDir = makeDirectory('superagent-legacy-workspace-')
    const legacy = join(stateDir, 'work', 'profile-a', 'legacy-ticket')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'notes.txt'), 'uncommitted work')

    await expect(ensureRemoteWorkspace(stateDir, attemptRef('profile-a', 'one'), '/control/legacy-ticket', null))
      .rejects.toThrow('REMOTE_WORKSPACE_LEGACY_OWNER_UNKNOWN')
    expect(readFileSync(join(legacy, 'notes.txt'), 'utf8')).toBe('uncommitted work')
    expect(existsSync(join(stateDir, 'work-by-owner'))).toBe(false)
  })
})
