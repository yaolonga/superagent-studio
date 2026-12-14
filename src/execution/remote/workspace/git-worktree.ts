import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { AttemptRef, RepositoryIdentity } from '../../contracts/hosted.ts'
import { canonicalDigest } from '../../providers/shared/canonical-digest.ts'

const git = promisify(execFile)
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

async function gitOk(args: string[]): Promise<boolean> {
  try {
    await git('git', args, { windowsHide: true, timeout: 30_000 })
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

async function verifyMirrorOrigin(mirror: string, expected: string): Promise<void> {
  const { stdout } = await git('git', ['-C', mirror, 'config', '--local', '--get', 'remote.origin.url'], { windowsHide: true, timeout: 10_000 })
    .catch(() => { throw new Error(`REMOTE_WORKSPACE_INVALID: mirror ${mirror} has no origin`) })
  const origin = stdout.trim()
  const localDrivePath = /^[A-Za-z]:[\\/]/
  const matches = process.platform === 'win32' && localDrivePath.test(origin) && localDrivePath.test(expected)
    ? samePath(resolve(origin), resolve(expected))
    : origin === expected
  if (!matches) throw new Error(`REMOTE_WORKSPACE_ORIGIN_MISMATCH: mirror ${mirror} belongs to a different repository`)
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
): Promise<string> {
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
    const mirror = join(stateDir, 'repos-by-owner', namespace, `${canonicalDigest([repository.providerId, origin]).slice(0, 32)}.git`)
    return withPathLock(mirror, async () => {
      if (existsSync(workspace)) {
        const { stdout } = await git('git', ['-C', workspace, 'rev-parse', '--git-common-dir'], { windowsHide: true, timeout: 10_000 })
          .catch(() => { throw new Error(`REMOTE_WORKSPACE_INVALID: existing workspace ${workspace} is not a valid Git worktree`) })
        if (!samePath(resolve(workspace, stdout.trim()), resolve(mirror))) {
          throw new Error(`REMOTE_WORKSPACE_ORIGIN_MISMATCH: existing workspace ${workspace} belongs to a different repository`)
        }
        await verifyMirrorOrigin(mirror, origin)
        return workspace
      }

      if (!existsSync(join(mirror, 'HEAD'))) {
        mkdirSync(dirname(mirror), { recursive: true })
        await git('git', ['clone', '--bare', '--', origin, mirror], { windowsHide: true, timeout: 120_000 })
        await git('git', ['-C', mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], { windowsHide: true, timeout: 30_000 })
      }
      await verifyMirrorOrigin(mirror, origin)
      await git('git', ['-C', mirror, 'fetch', '--prune', 'origin'], { windowsHide: true, timeout: 120_000 })
      await gitOk(['-C', mirror, 'worktree', 'prune'])

      const baseRef = baseBranch?.trim() ? `refs/remotes/origin/${baseBranch.trim()}` : undefined
      let startPoint = 'HEAD'
      if (baseRef) {
        if (!await gitOk(['-C', mirror, 'show-ref', '--verify', '--quiet', baseRef])) {
          throw new Error(`REMOTE_WORKSPACE_BASE_BRANCH_MISSING: ${baseBranch} does not exist on origin`)
        }
        startPoint = baseRef
      } else if (await gitOk(['-C', mirror, 'rev-parse', '--verify', 'refs/remotes/origin/HEAD'])) {
        startPoint = 'refs/remotes/origin/HEAD'
      }

      mkdirSync(dirname(workspace), { recursive: true })
      await git('git', ['-C', mirror, 'worktree', 'add', '-b', `ticket/${folder}-${ticketKey}`, workspace, startPoint], { windowsHide: true, timeout: 120_000 })
      return workspace
    })
  })
}
