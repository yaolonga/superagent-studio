import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttemptRef, RepositoryIdentity } from '@superagent-studio/contracts/hosted'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import { ensureRemoteWorkspace } from '../src/remote/workspace/git-worktree.ts'
import { resolveNodeGitPolicy } from '@superagent-studio/contracts/git-policy'
import { gitEnv } from './fixtures/git.ts'

const prefix = 'superagent-remote-workspace-branch-'
const temporaryRoot = realpathSync.native(tmpdir())
const temporaryDirectories: string[] = []
const folder = 'delivery-worker'
const controlDirectory = `/control/work/${folder}`

function fixtureGitEnv(): NodeJS.ProcessEnv {
  return { ...gitEnv(), GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
}

function git(args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'commit.gpgSign=false', ...args], {
    encoding: 'utf8', env: fixtureGitEnv(), windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function localConfig(directory: string, key: string): string | undefined {
  const result = spawnSync('git', ['-C', directory, 'config', '--local', '--get', key], {
    encoding: 'utf8', env: fixtureGitEnv(), windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status === 1) return undefined
  if (result.status !== 0 || result.error) throw result.error ?? new Error(`Cannot read fixture Git config ${key}`)
  return result.stdout.trim()
}

function branch(directory: string): string {
  return git(['-C', directory, 'symbolic-ref', '--short', 'HEAD'])
}

function mirrorOf(directory: string): string {
  return resolve(directory, git(['-C', directory, 'rev-parse', '--git-common-dir']))
}

/** Old nodes predate the prepared-identity manifest; remove only this fixture's manifest. */
function simulateLegacyWorkspace(directory: string): void {
  const manifest = resolve(directory, git(['-C', directory, 'rev-parse', '--git-path', 'superagent-workspace.json']))
  if (!temporaryDirectories.some(root => {
    const child = relative(root, manifest)
    return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
  })) throw new Error('Refusing to remove a manifest outside the temporary Git fixture')
  unlinkSync(manifest)
}

function ref(ticketId = 'ticket-a', profileId = 'profile-a', controllerId = 'controller-a'): AttemptRef {
  return { scope: { controllerId, profileId, ticketId, assignmentId: `assignment-${ticketId}` },
    runId: `run-${ticketId}`, attemptId: `attempt-${ticketId}`, attemptNumber: 1, fence: 1 }
}

function expectedHead(owner: AttemptRef): string {
  const { controllerId, profileId, ticketId } = owner.scope
  return `ticket/${canonicalDigest([controllerId, profileId, ticketId]).slice(0, 16)}/${folder}`
}

function fixture(): { root: string; stateDir: string; origin: string; repository: RepositoryIdentity } {
  const root = realpathSync.native(mkdtempSync(join(temporaryRoot, prefix)))
  temporaryDirectories.push(root)
  // All Git configuration and repositories used below belong to this fixture.
  const globalConfig = join(root, 'global.gitconfig')
  const systemConfig = join(root, 'system.gitconfig')
  writeFileSync(globalConfig, '[core]\n\thooksPath = \n[commit]\n\tgpgSign = false\n[user]\n\tname = Fixture native user\n\temail = fixture-native@example.invalid\n')
  writeFileSync(systemConfig, '')
  vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig)
  vi.stubEnv('GIT_CONFIG_SYSTEM', systemConfig)
  const seed = join(root, 'seed')
  const origin = join(root, 'origin.git')
  git(['init', seed])
  git(['-C', seed, 'checkout', '-b', 'main'])
  git(['-C', seed, 'config', 'user.name', 'Fixture Seed'])
  git(['-C', seed, 'config', 'user.email', 'fixture-seed@example.invalid'])
  writeFileSync(join(seed, 'README.md'), 'main fixture content\n')
  git(['-C', seed, 'add', 'README.md'])
  git(['-C', seed, 'commit', '-m', 'initialize fixture'])
  git(['-C', seed, 'checkout', '-b', 'develop'])
  writeFileSync(join(seed, 'README.md'), 'develop fixture content\n')
  git(['-C', seed, 'commit', '-am', 'create develop fixture'])
  git(['clone', '--bare', '--', seed, origin])
  git(['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  return { root, origin, stateDir: join(root, 'node-state'),
    repository: { providerId: 'gitea', site: root, repository: 'origin.git' } }
}

afterEach(() => {
  try {
    for (const directory of temporaryDirectories.splice(0).reverse()) {
      if (dirname(directory) !== temporaryRoot || !basename(directory).startsWith(prefix)) {
        throw new Error('Refusing to clean a directory outside the temporary Git fixture root')
      }
      rmSync(directory, { recursive: true, force: true })
    }
  } finally { vi.unstubAllEnvs() }
})

describe('remote workspace branch preparation and recovery', () => {
  it('creates owner-scoped default branches for multiple Profiles and controllers on one node', async () => {
    const { stateDir, repository } = fixture()
    const owners = [ref(), ref('ticket-a', 'profile-b'), ref('ticket-a', 'profile-a', 'controller-b')]
    const workspaces: string[] = []
    for (const owner of owners) {
      const directory = await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main')
      workspaces.push(directory)
      expect(branch(directory)).toBe(expectedHead(owner))
      expect(branch(directory)).toMatch(/^ticket\/[a-f0-9]{16}\/delivery-worker$/)
    }
    expect(new Set(workspaces).size).toBe(3)
    expect(new Set(workspaces.map(branch)).size).toBe(3)
    expect(new Set(workspaces.map(mirrorOf)).size).toBe(3)
  }, 30_000)

  it('uses the persisted head branch, reports prepared branch identity, and restores only that exact head', async () => {
    const { stateDir, repository } = fixture()
    const owner = ref()
    const headBranch = `ticket/frozen-owner/${folder}`
    const onPrepared = vi.fn()
    const directory = await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'develop', { headBranch, onPrepared })
    expect(branch(directory)).toBe(headBranch)
    expect(readFileSync(join(directory, 'README.md'), 'utf8').replace(/\r\n/g, '\n')).toBe('develop fixture content\n')
    expect(onPrepared).toHaveBeenCalledWith(expect.objectContaining({ headBranch, baseBranch: 'develop' }))
    onPrepared.mockClear()
    expect(await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'develop', { headBranch, onPrepared })).toBe(directory)
    expect(onPrepared).toHaveBeenCalledWith(expect.objectContaining({ headBranch, baseBranch: 'develop' }))
  }, 30_000)

  it('rejects resume after an operator switches the worktree to a different branch', async () => {
    const { stateDir, repository } = fixture()
    const owner = ref()
    const headBranch = expectedHead(owner)
    const directory = await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { headBranch })
    git(['-C', directory, 'checkout', '-b', 'ticket/manual-branch'])
    const marker = join(directory, 'operator-notes.txt')
    writeFileSync(marker, 'keep uncommitted operator work')
    const onPrepared = vi.fn()
    await expect(ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { headBranch, onPrepared }))
      .rejects.toThrow(/REMOTE_WORKSPACE_.*BRANCH/)
    expect(onPrepared).not.toHaveBeenCalled()
    expect(branch(directory)).toBe('ticket/manual-branch')
    expect(readFileSync(marker, 'utf8')).toBe('keep uncommitted operator work')
  }, 30_000)

  it('rejects detached HEAD instead of silently resuming on an unowned checkout', async () => {
    const { stateDir, repository } = fixture()
    const owner = ref()
    const headBranch = expectedHead(owner)
    const directory = await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { headBranch })
    const commit = git(['-C', directory, 'rev-parse', 'HEAD'])
    git(['-C', directory, 'checkout', '--detach', 'HEAD'])
    await expect(ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { headBranch }))
      .rejects.toThrow(/REMOTE_WORKSPACE_.*(?:DETACHED|BRANCH)/)
    expect(git(['-C', directory, 'rev-parse', 'HEAD'])).toBe(commit)
  }, 30_000)

  it('restores only the precise old branch when an old Ticket has no persisted head', async () => {
    const { stateDir, repository } = fixture()
    const owner = ref()
    const directory = await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main')
    const legacyHead = `ticket/${folder}-${canonicalDigest(owner.scope.ticketId).slice(0, 24)}`
    simulateLegacyWorkspace(directory)
    git(['-C', directory, 'branch', '-m', legacyHead])
    const onPrepared = vi.fn()
    expect(await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { onPrepared })).toBe(directory)
    expect(branch(directory)).toBe(legacyHead)
    expect(onPrepared).toHaveBeenCalledWith(expect.objectContaining({ headBranch: legacyHead, baseBranch: 'main' }))
  }, 30_000)

  it('rejects a branch that only starts with the old branch identity', async () => {
    const { stateDir, repository } = fixture()
    const owner = ref()
    const directory = await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main')
    const wrongHead = `ticket/${folder}-${canonicalDigest(owner.scope.ticketId).slice(0, 24)}-suffix`
    simulateLegacyWorkspace(directory)
    git(['-C', directory, 'branch', '-m', wrongHead])
    await expect(ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main'))
      .rejects.toThrow(/REMOTE_WORKSPACE_.*BRANCH/)
    expect(branch(directory)).toBe(wrongHead)
  }, 30_000)

  it('rechecks mirror origin before resuming a persisted head and preserves the worktree on mismatch', async () => {
    const { root, stateDir, repository } = fixture()
    const owner = ref()
    const headBranch = expectedHead(owner)
    const directory = await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { headBranch })
    const marker = join(directory, 'operator-notes.txt')
    writeFileSync(marker, 'preserve this workspace')
    git(['-C', mirrorOf(directory), 'config', '--local', 'remote.origin.url', join(root, 'wrong-origin.git')])
    await expect(ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { headBranch }))
      .rejects.toThrow('REMOTE_WORKSPACE_ORIGIN_MISMATCH')
    expect(branch(directory)).toBe(headBranch)
    expect(readFileSync(marker, 'utf8')).toBe('preserve this workspace')
  }, 30_000)
})

describe('remote workspace Git policy and commit identity', () => {
  it.each([
    ['unavailable', 'REMOTE_GIT_UNAVAILABLE'],
    ['forbidden-origin', 'REMOTE_GIT_ORIGIN_FORBIDDEN'],
  ] as const)('rejects %s before preparing a new repository worktree', async (kind, errorCode) => {
    const { root, stateDir, repository } = fixture()
    const gitPolicy = resolveNodeGitPolicy(kind === 'unavailable'
      ? { mode: 'unavailable' } : { allowedOrigins: [join(root, 'unrelated-origin.git')] })
    const onPrepared = vi.fn()
    await expect(ensureRemoteWorkspace(stateDir, ref(), controlDirectory, repository, 'main', { gitPolicy, onPrepared }))
      .rejects.toThrow(errorCode)
    expect(existsSync(join(stateDir, 'work-by-owner'))).toBe(false)
    expect(existsSync(join(stateDir, 'repos-by-owner'))).toBe(false)
    expect(onPrepared).not.toHaveBeenCalled()
  }, 30_000)

  it('accepts a normalized allowed origin and rejects it on resume after policy revocation', async () => {
    const { root, origin, stateDir, repository } = fixture()
    const owner = ref()
    const headBranch = expectedHead(owner)
    const directory = await ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { headBranch,
      gitPolicy: resolveNodeGitPolicy({ allowedOrigins: [origin.replace(/\.git$/, '')] }) })
    const onPrepared = vi.fn()
    for (const [gitPolicy, code] of [
      [resolveNodeGitPolicy({ allowedOrigins: [join(root, 'other-origin.git')] }), 'REMOTE_GIT_ORIGIN_FORBIDDEN'],
      [resolveNodeGitPolicy({ mode: 'unavailable' }), 'REMOTE_GIT_UNAVAILABLE'],
    ] as const) {
      await expect(ensureRemoteWorkspace(stateDir, owner, controlDirectory, repository, 'main', { headBranch, gitPolicy, onPrepared }))
        .rejects.toThrow(code)
    }
    expect(onPrepared).not.toHaveBeenCalled()
    expect(branch(directory)).toBe(headBranch)
  }, 30_000)

  it('isolates worker commit identities in worktree config without contaminating a shared mirror or sibling Ticket', async () => {
    const { stateDir, repository } = fixture()
    const ownerA = ref('ticket-a')
    const ownerB = ref('ticket-b')
    const identityA = { name: 'Worker A', email: 'worker-a@example.invalid' }
    const identityB = { name: 'Worker B', email: 'worker-b@example.invalid' }
    const first = await ensureRemoteWorkspace(stateDir, ownerA, controlDirectory, repository, 'main', {
      headBranch: expectedHead(ownerA), gitIdentity: identityA })
    const mirror = mirrorOf(first)
    expect(localConfig(mirror, 'user.name')).toBeUndefined()
    expect(localConfig(mirror, 'user.email')).toBeUndefined()
    git(['-C', mirror, 'config', '--local', 'user.name', 'Mirror fallback'])
    git(['-C', mirror, 'config', '--local', 'user.email', 'mirror@example.invalid'])
    const second = await ensureRemoteWorkspace(stateDir, ownerB, controlDirectory, repository, 'main', {
      headBranch: expectedHead(ownerB), gitIdentity: identityB })
    expect(mirrorOf(second)).toBe(mirror)
    expect(first).not.toBe(second)
    expect(branch(first)).not.toBe(branch(second))
    for (const [directory, identity] of [[first, identityA], [second, identityB]] as const) {
      expect(git(['-C', directory, 'config', 'user.name'])).toBe(identity.name)
      expect(git(['-C', directory, 'config', 'user.email'])).toBe(identity.email)
      git(['-C', directory, 'commit', '--allow-empty', '-m', `fixture commit by ${identity.name}`])
      expect(git(['-C', directory, 'show', '-s', '--format=%an|%ae|%cn|%ce', 'HEAD']))
        .toBe(`${identity.name}|${identity.email}|${identity.name}|${identity.email}`)
    }
    expect(localConfig(mirror, 'user.name')).toBe('Mirror fallback')
    expect(localConfig(mirror, 'user.email')).toBe('mirror@example.invalid')
    expect(await ensureRemoteWorkspace(stateDir, ownerA, controlDirectory, repository, 'main', {
      headBranch: expectedHead(ownerA), gitIdentity: identityA })).toBe(first)
    expect(git(['-C', second, 'config', 'user.email'])).toBe(identityB.email)
  }, 30_000)
})
