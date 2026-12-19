import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { AttemptRef, RepositoryIdentity } from '@superagent-studio/contracts/hosted'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import { remoteHeadBranch } from '@superagent-studio/contracts/workspace-branch'
import { remoteGitVariables } from '@superagent-studio/contracts/env'
import { isAllowedGitOrigin, isAllowedGitRef, normalizeGitOrigin, resolveNodeGitPolicy, type NodeGitPolicy } from '@superagent-studio/contracts/git-policy'

export interface PreparedGitWorkspace { headBranch: string; baseBranch: string }

export interface RemoteWorkspaceGitOptions {
  readonly gitPolicy?: NodeGitPolicy
  /** Per-Attempt Git environment overrides (required for `managed-scoped` mode). */
  readonly gitEnv?: Record<string, string | undefined>
  readonly headBranch?: string
  readonly gitIdentity?: { name: string; email: string }
  readonly onPrepared?: (workspace: PreparedGitWorkspace) => void
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(`${code}: ${message}`), { executionError: { code, message, phase: 'prepare', retryable: false } })
}

interface GitCommandOptions {
  readonly gitPolicy: NodeGitPolicy
  readonly gitEnv?: Record<string, string | undefined>
  readonly timeout: number
}

function git(args: string[], options: GitCommandOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      windowsHide: true,
      timeout: options.timeout,
      env: { ...process.env, ...remoteGitVariables(options.gitPolicy), ...options.gitEnv },
    }, (error, stdout, stderr) => {
      if (error) {
        Object.assign(error, { stdout, stderr })
        reject(error)
      } else resolve({ stdout, stderr })
    })
    // execFile has no stdin option. Close it so Git never waits on the node's terminal.
    child.stdin?.end()
  })
}

const locks = new Map<string, Promise<void>>()

async function withPathLock<T>(path: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(path) ?? Promise.resolve()
  let release!: () => void
  const completed = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => completed)
  locks.set(path, tail)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (locks.get(path) === tail) locks.delete(path)
  }
}

async function gitOk(args: string[], options: GitCommandOptions): Promise<boolean> {
  try {
    await git(args, options)
    return true
  } catch {
    return false
  }
}

function cloneUrl(repo: RepositoryIdentity): string {
  if (/^(?:file:\/\/|\/|[A-Za-z]:[\\/])/.test(repo.site)) {
    const base = repo.site.replace(/[\\/]+$/, '')
    return repo.repository ? `${base}/${repo.repository.replace(/^\/+/, '')}` : base
  }
  const base = /^https?:\/\//.test(repo.site) ? repo.site : `https://${repo.site}`
  return `${base.replace(/\/+$/, '')}/${repo.repository.replace(/^\/+/, '')}.git`
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

async function verifyMirrorOrigin(mirror: string, expected: string, options: GitCommandOptions): Promise<void> {
  const { stdout } = await git(['-C', mirror, 'config', '--local', '--get', 'remote.origin.url'], { ...options, timeout: 10_000 })
    .catch(() => { throw new Error(`REMOTE_WORKSPACE_INVALID: mirror ${mirror} has no origin`) })
  const origin = stdout.trim()
  if (!isAllowedGitOrigin(options.gitPolicy, origin)) {
    throw new Error('REMOTE_GIT_ORIGIN_FORBIDDEN: mirror origin is not allowed by this AgentHost policy')
  }
  let normalizedOrigin: string
  let normalizedExpected: string
  try {
    normalizedOrigin = normalizeGitOrigin(origin)
    normalizedExpected = normalizeGitOrigin(expected)
  } catch {
    throw new Error('REMOTE_WORKSPACE_ORIGIN_MISMATCH: mirror ' + mirror + ' belongs to a different repository')
  }
  const localDrivePath = /^[A-Za-z]:[\\/]/
  const matches = process.platform === 'win32' && localDrivePath.test(normalizedOrigin) && localDrivePath.test(normalizedExpected)
    ? samePath(resolve(normalizedOrigin), resolve(normalizedExpected))
    : normalizedOrigin === normalizedExpected
  if (!matches) throw new Error(`REMOTE_WORKSPACE_ORIGIN_MISMATCH: mirror ${mirror} belongs to a different repository`)
}

async function prepareIdentity(workspace: string, mirror: string, identity: RemoteWorkspaceGitOptions['gitIdentity'], options: GitCommandOptions): Promise<void> {
  if (!identity) return
  if (!identity.name.trim() || !identity.email.trim() || /[\r\n\0]/.test(identity.name + identity.email)) {
    fail('REMOTE_GIT_IDENTITY_INVALID', 'A single-line commit name and email are required')
  }
  const enabled = await git(['--git-dir', mirror, 'config', '--local', '--get', 'extensions.worktreeConfig'], options).catch(() => ({ stdout: '' }))
  if (enabled.stdout.trim() !== 'true') {
    // core.bare=true in the common config would apply to every linked worktree once this extension is enabled.
    await gitOk(['--git-dir', mirror, 'config', '--local', '--unset', 'core.bare'], options)
    await git(['--git-dir', mirror, 'config', '--local', 'extensions.worktreeConfig', 'true'], options)
    await git(['--git-dir', mirror, 'config', '--worktree', 'core.bare', 'true'], options)
  }
  for (const [key, value] of [['user.name', identity.name], ['user.email', identity.email], ['user.useConfigOnly', 'true']]) {
    await git(['-C', workspace, 'config', '--worktree', key!, value!], options)
  }
}

async function preparedWorkspace(workspace: string, mirror: string, baseBranch: string | undefined, options: RemoteWorkspaceGitOptions, command: GitCommandOptions, legacyHead: string, created: boolean): Promise<void> {
  const head = await git(['-C', workspace, 'symbolic-ref', '--short', 'HEAD'], command)
    .catch(() => fail('REMOTE_WORKSPACE_DETACHED_HEAD', 'The Ticket workspace must remain on its assigned branch'))
  const headBranch = head.stdout.trim()
  const { stdout: manifestPath } = await git(['-C', workspace, 'rev-parse', '--git-path', 'superagent-workspace.json'], command)
  const file = resolve(workspace, manifestPath.trim())
  let saved: PreparedGitWorkspace | undefined
  if (existsSync(file)) {
    try { saved = JSON.parse(readFileSync(file, 'utf8')) as PreparedGitWorkspace }
    catch { fail('REMOTE_WORKSPACE_INVALID', 'The persisted workspace identity cannot be read') }
    if (!saved || typeof saved.headBranch !== 'string' || typeof saved.baseBranch !== 'string') fail('REMOTE_WORKSPACE_INVALID', 'Invalid persisted workspace identity')
  }
  const expectedHead = options.headBranch ?? saved?.headBranch ?? (created ? headBranch : legacyHead)
  if (headBranch !== expectedHead || (saved && saved.headBranch !== expectedHead)) {
    fail('REMOTE_WORKSPACE_BRANCH_MISMATCH', 'The workspace branch differs from the persisted Ticket branch')
  }
  if (!isAllowedGitRef(command.gitPolicy, `refs/heads/${headBranch}`)) fail('REMOTE_GIT_REF_FORBIDDEN', 'Ticket branch is outside the node allowedRefPrefix')
  if (baseBranch && saved && saved.baseBranch !== baseBranch) fail('REMOTE_WORKSPACE_BASE_BRANCH_MISMATCH', 'The requested base differs from the persisted workspace base')
  let resolvedBase = saved?.baseBranch ?? baseBranch
  if (!resolvedBase) {
    const { stdout } = await git(['--git-dir', mirror, 'symbolic-ref', '--short', 'HEAD'], command)
      .catch(() => fail('REMOTE_WORKSPACE_BASE_BRANCH_MISSING', 'Cannot determine the repository default branch'))
    resolvedBase = stdout.trim()
  }
  await prepareIdentity(workspace, mirror, options.gitIdentity, command)
  const binding = { headBranch, baseBranch: resolvedBase }
  if (!saved) {
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(binding) + '\n', { flag: 'w' })
    renameSync(temporary, file)
  }
  options.onPrepared?.(binding)
}

function workspaceLocation(stateDir: string, ref: AttemptRef, controlDir: string) {
  const { controllerId, profileId, ticketId } = ref.scope
  if (!controllerId?.trim() || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(profileId)) {
    throw new Error('REMOTE_WORKSPACE_OWNER_REQUIRED: a controller and valid Profile are required')
  }
  const namespace = canonicalDigest([controllerId, profileId]).slice(0, 32)
  const ticketKey = canonicalDigest(ticketId).slice(0, 24)
  const preferredName = basename(controlDir.replace(/\\/g, '/'))
  const folder = /^[a-z0-9][a-z0-9-]{0,63}$/.test(preferredName) ? preferredName : `ticket-${ticketKey}`
  const workspace = join(stateDir, 'work-by-owner', namespace, ticketKey, folder)
  const legacyWorkspace = join(stateDir, 'work', profileId, folder)
  return { workspace, legacyWorkspace, namespace, ticketKey, folder }
}

/** Read-only lookup for an interrupted start, before the node persisted the prepared path. */
export function remoteWorkspaceDirectory(stateDir: string, ref: AttemptRef, controlDir: string): string {
  return workspaceLocation(stateDir, ref, controlDir).workspace
}

/** Materializes a controller and Profile's Ticket worktree using only paths on this node. */
export async function ensureRemoteWorkspace(
  stateDir: string,
  ref: AttemptRef,
  controlDir: string,
  repository: RepositoryIdentity | null,
  baseBranch?: string,
  options: RemoteWorkspaceGitOptions = {},
): Promise<string> {
  const gitPolicy = resolveNodeGitPolicy(options.gitPolicy)
  const commandOptions: GitCommandOptions = { gitPolicy, ...(options.gitEnv ? { gitEnv: options.gitEnv } : {}), timeout: 30_000 }
  const { workspace, legacyWorkspace, namespace, ticketKey, folder } = workspaceLocation(stateDir, ref, controlDir)
  return withPathLock(workspace, async () => {
    if (!existsSync(workspace) && existsSync(legacyWorkspace)) {
      throw new Error(`REMOTE_WORKSPACE_LEGACY_OWNER_UNKNOWN: existing workspace ${legacyWorkspace} requires operator verification`)
    }
    if (!repository) {
      mkdirSync(workspace, { recursive: true })
      return workspace
    }

    const origin = cloneUrl(repository)
    if (gitPolicy.mode === 'unavailable') {
      throw new Error('REMOTE_GIT_UNAVAILABLE: this AgentHost does not allow repository operations')
    }
    if (gitPolicy.mode === 'managed-scoped' && !options.gitEnv?.GIT_CONFIG_GLOBAL) {
      throw new Error('REMOTE_GIT_MANAGED_CREDENTIALS_UNAVAILABLE: managed-scoped Git environment was not provisioned for this Attempt')
    }
    if (!isAllowedGitOrigin(gitPolicy, origin)) {
      throw new Error('REMOTE_GIT_ORIGIN_FORBIDDEN: repository origin is not allowed by this AgentHost policy')
    }
    const mirror = join(stateDir, 'repos-by-owner', namespace, `${canonicalDigest([repository.providerId, origin]).slice(0, 32)}.git`)
    return withPathLock(mirror, async () => {
      if (gitPolicy.lfs === 'required' && !await gitOk(['lfs', 'version'], commandOptions)) fail('REMOTE_GIT_LFS_MISSING', 'Git LFS is required by this node policy')
      const legacyHead = `ticket/${folder}-${ticketKey}`
      if (existsSync(workspace)) {
        const { stdout } = await git(['-C', workspace, 'rev-parse', '--git-common-dir'], { ...commandOptions, timeout: 10_000 })
          .catch(() => { throw new Error(`REMOTE_WORKSPACE_INVALID: existing workspace ${workspace} is not a valid Git worktree`) })
        if (!samePath(resolve(workspace, stdout.trim()), resolve(mirror))) {
          throw new Error(`REMOTE_WORKSPACE_ORIGIN_MISMATCH: existing workspace ${workspace} belongs to a different repository`)
        }
        await verifyMirrorOrigin(mirror, origin, commandOptions)
        await preparedWorkspace(workspace, mirror, baseBranch, options, commandOptions, legacyHead, false)
        return workspace
      }

      if (!existsSync(join(mirror, 'HEAD'))) {
        mkdirSync(dirname(mirror), { recursive: true })
        await git(['clone', '--bare', '--', origin, mirror], { ...commandOptions, timeout: 120_000 })
        await git(['-C', mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], commandOptions)
      }
      await verifyMirrorOrigin(mirror, origin, commandOptions)
      await git(['-C', mirror, 'fetch', '--prune', 'origin'], { ...commandOptions, timeout: 120_000 })
      await gitOk(['-C', mirror, 'worktree', 'prune'], commandOptions)

      const baseRef = baseBranch?.trim() ? `refs/remotes/origin/${baseBranch.trim()}` : undefined
      let startPoint = 'HEAD'
      if (baseRef) {
        if (!await gitOk(['-C', mirror, 'show-ref', '--verify', '--quiet', baseRef], commandOptions)) {
          throw new Error(`REMOTE_WORKSPACE_BASE_BRANCH_MISSING: ${baseBranch} does not exist on origin`)
        }
        startPoint = baseRef
      } else if (await gitOk(['-C', mirror, 'rev-parse', '--verify', 'refs/remotes/origin/HEAD'], commandOptions)) {
        startPoint = 'refs/remotes/origin/HEAD'
      }

      mkdirSync(dirname(workspace), { recursive: true })
      const headBranch = options.headBranch ?? remoteHeadBranch(ref.scope, folder)
      if (!isAllowedGitRef(gitPolicy, `refs/heads/${headBranch}`) || !await gitOk(['check-ref-format', '--branch', headBranch], commandOptions)) {
        fail('REMOTE_GIT_REF_FORBIDDEN', 'Ticket branch is invalid or outside the node allowedRefPrefix')
      }
      await git(['-C', mirror, 'worktree', 'add', '-b', headBranch, workspace, startPoint], { ...commandOptions, timeout: 120_000 })
      await preparedWorkspace(workspace, mirror, baseBranch, options, commandOptions, legacyHead, true)
      return workspace
    })
  })
}
