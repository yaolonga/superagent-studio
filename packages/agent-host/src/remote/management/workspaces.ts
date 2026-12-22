import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, rmdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'

const execFileAsync = promisify(execFile)
const MAX_WORKSPACES = 200

interface LedgerAttempt {
  attemptId: string
  runId: string
  ticketId: string
  assignmentId: string
  profileId: string
  controllerId?: string
  attemptNumber: number
  fence: number
  createdAt: string
  lastEventAt?: string
  observation: Record<string, unknown>
  startSpec?: {
    target?: Record<string, unknown>
    workspace?: {
      directory?: unknown
      repository?: { providerId?: unknown; repository?: unknown } | null
    }
  }
  currentAttemptId?: string
  target?: Record<string, unknown>
}

export interface AgentHostWorkspace {
  id: string
  directory: string
  exists: boolean
  ownership: 'ledger' | 'unverified'
  state: 'starting' | 'running' | 'idle' | 'stopping' | 'terminal' | 'unknown' | 'missing'
  ownedWork?: 'active' | 'confirmed-stopped' | 'unknown'
  currentAttempt?: boolean
  ticketId?: string
  assignmentId?: string
  profileId?: string
  controllerId?: string
  attemptId?: string
  attemptNumber?: number
  providerId?: string
  runtimeId?: string
  repository?: { providerId?: string; name: string }
  branch?: string
  git?: { kind: 'clean' | 'dirty' | 'not-git' | 'unavailable'; changed: number; staged: number; untracked: number; branch?: string }
  createdAt?: string
  lastActivityAt?: string
}

export interface AgentHostWorkspaceInventory {
  stateDir: string
  ledgerAvailable: boolean
  truncated: boolean
  workspaces: AgentHostWorkspace[]
}

export interface WorkspaceRemoveResult {
  readonly removed: boolean
  readonly directory: string
  readonly reason?: 'not-found' | 'active' | 'dirty' | 'forbidden' | 'failed'
  readonly message?: string
}

export interface WorkspacePruneResult {
  readonly removed: string[]
  readonly skipped: number
  readonly errors: Array<{ directory: string; message: string }>
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function normalizePath(path: string): string {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function approvedWorkspacePath(directory: string, stateDir: string): boolean {
  return [join(stateDir, 'work-by-owner'), join(stateDir, 'work')].some(root => isWithin(directory, root))
}

function safeParse<T>(value: unknown): T | undefined {
  if (typeof value !== 'string' || !value) return undefined
  try { return JSON.parse(value) as T } catch { return undefined }
}

function readLedger(stateDir: string): { available: boolean; attempts: LedgerAttempt[] } {
  const file = join(stateDir, 'agent-host.sqlite')
  if (!existsSync(file)) return { available: false, attempts: [] }
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_attempt'").get()
    if (!table) return { available: false, attempts: [] }
    const rows = db.prepare(`SELECT a.attempt_id, a.run_id, a.ticket_id, a.assignment_id, a.profile_id, a.controller_id,
      a.attempt_number, a.fence, a.observation_json, a.start_spec_json, a.created_at,
      r.current_attempt_id, r.target_json,
      (SELECT MAX(e.recorded_at) FROM execution_event e WHERE e.attempt_id = a.attempt_id) AS last_event_at
      FROM execution_attempt a LEFT JOIN execution_run r ON r.run_id = a.run_id ORDER BY a.fence DESC`).all() as Array<Record<string, unknown>>
    const attempts = rows.map(row => ({
      attemptId: String(row.attempt_id), runId: String(row.run_id), ticketId: String(row.ticket_id),
      assignmentId: String(row.assignment_id), profileId: String(row.profile_id ?? ''),
      ...(row.controller_id ? { controllerId: String(row.controller_id) } : {}),
      attemptNumber: Number(row.attempt_number), fence: Number(row.fence), createdAt: String(row.created_at),
      ...(row.last_event_at ? { lastEventAt: String(row.last_event_at) } : {}),
      observation: safeParse<Record<string, unknown>>(row.observation_json) ?? {},
      ...(safeParse<LedgerAttempt['startSpec']>(row.start_spec_json) ? { startSpec: safeParse<LedgerAttempt['startSpec']>(row.start_spec_json) } : {}),
      ...(row.current_attempt_id ? { currentAttemptId: String(row.current_attempt_id) } : {}),
      ...(safeParse<Record<string, unknown>>(row.target_json) ? { target: safeParse<Record<string, unknown>>(row.target_json) } : {}),
    }))
    return { available: true, attempts }
  } finally { db.close() }
}

function collectDirectories(root: string, depth: number): string[] {
  let current = [root]
  for (let level = 0; level < depth; level++) {
    const next: string[] = []
    for (const parent of current) {
      try {
        if (lstatSync(parent).isSymbolicLink()) continue
        for (const entry of readdirSync(parent, { withFileTypes: true, encoding: 'utf8' })) {
          if (entry.isDirectory()) next.push(join(parent, entry.name))
        }
      } catch { continue }
    }
    current = next
  }
  return current
}

function gitSummary(directory: string, signal?: AbortSignal): Promise<NonNullable<AgentHostWorkspace['git']>> {
  return execFileAsync('git', ['-C', directory, 'status', '--porcelain=v1', '--branch', '--untracked-files=normal'], {
    signal, windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).then(({ stdout }) => {
    const lines = stdout.split(/\r?\n/)
    const header = lines.shift() ?? ''
    const branch = header.startsWith('## ') ? header.slice(3).split('...')[0] : undefined
    const statuses = lines.filter(line => line.length >= 3)
    let staged = 0, untracked = 0
    for (const line of statuses) {
      const index = line[0]
      const worktree = line[1]
      if (index === '?' && worktree === '?') untracked++
      else if (index !== ' ') staged++
    }
    const changed = statuses.length
    const kind: 'dirty' | 'clean' = changed ? 'dirty' : 'clean'
    return { kind, changed, staged, untracked, ...(branch ? { branch } : {}) }
  }).catch((error: unknown) => {
    const failure = error as { code?: unknown; stderr?: unknown; killed?: unknown }
    const detail = typeof failure.stderr === 'string' ? failure.stderr.toLowerCase() : ''
    const kind = detail.includes('not a git repository') ? 'not-git' : 'unavailable'
    return { kind, changed: 0, staged: 0, untracked: 0 }
  })
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index]!)
    }
  }))
  return results
}

function attemptDirectory(attempt: LedgerAttempt): string | undefined {
  const path = attempt.startSpec?.workspace?.directory
  if (typeof path === 'string' && path) return path
  const observed = attempt.observation.workspaceDirectory
  return typeof observed === 'string' && observed ? observed : undefined
}

function currentAttemptForDirectory(attempts: LedgerAttempt[], stateDir: string): Map<string, LedgerAttempt> {
  const result = new Map<string, LedgerAttempt>()
  for (const attempt of attempts) {
    const directory = attemptDirectory(attempt)
    if (!directory || !approvedWorkspacePath(directory, stateDir)) continue
    const key = normalizePath(directory)
    if (!result.has(key)) result.set(key, attempt)
  }
  return result
}

function makeWorkspace(directory: string, attempt?: LedgerAttempt): AgentHostWorkspace {
  const observation = attempt?.observation ?? {}
  const rawState = observation.state
  const knownStates = ['starting', 'running', 'idle', 'stopping', 'terminal', 'unknown'] as const
  const state = attempt ? knownStates.includes(rawState as typeof knownStates[number])
    ? rawState as AgentHostWorkspace['state'] : 'unknown' : 'unknown'
  const spec = attempt?.startSpec
  const target = spec?.target ?? attempt?.target
  const repository = spec?.workspace?.repository
  const repoName = [repository?.providerId, repository?.repository]
    .filter((value): value is string => typeof value === 'string' && !!value).join(' · ')
  const activity = [attempt?.lastEventAt, typeof observation.exit === 'object' && observation.exit
    ? (observation.exit as Record<string, unknown>).at : undefined, attempt?.createdAt]
    .find(value => typeof value === 'string')
  return {
    id: createHash('sha256').update(normalizePath(directory)).digest('hex').slice(0, 20),
    directory, exists: existsSync(directory), ownership: attempt ? 'ledger' : 'unverified', state,
    ...(typeof observation.ownedWork === 'string' ? { ownedWork: observation.ownedWork as AgentHostWorkspace['ownedWork'] } : {}),
    ...(attempt ? {
      currentAttempt: attempt.currentAttemptId === attempt.attemptId,
      ticketId: attempt.ticketId, assignmentId: attempt.assignmentId, profileId: attempt.profileId,
      ...(attempt.controllerId ? { controllerId: attempt.controllerId } : {}),
      attemptId: attempt.attemptId, attemptNumber: attempt.attemptNumber,
      ...(typeof target?.providerId === 'string' ? { providerId: target.providerId } : {}),
      ...(typeof target?.runtimeId === 'string' ? { runtimeId: target.runtimeId } : {}),
      ...(repoName ? { repository: { name: repoName } } : {}),
      createdAt: attempt.createdAt,
      ...(typeof activity === 'string' ? { lastActivityAt: activity } : {}),
    } : {}),
  }
}

/** Lists only the AgentHost's local work roots and reads execution metadata from a read-only ledger connection. */
export async function listAgentHostWorkspaces(inputStateDir: string, scope?: {
  allows(owner: { controllerId: string; profileId: string }): boolean
  signal: AbortSignal
}): Promise<AgentHostWorkspaceInventory> {
  scope?.signal.throwIfAborted()
  const stateDir = resolve(inputStateDir)
  const { available, attempts } = readLedger(stateDir)
  // Resolve ownership once per project, before the display limit or any Git subprocess.
  const hidden = new Set<string>()
  if (scope) {
    const rootsByOwner = new Map<string, string[]>()
    const owners = new Map<string, string>()
    for (const attempt of attempts) {
      const directory = attemptDirectory(attempt)
      if (!directory || !approvedWorkspacePath(directory, stateDir)) continue
      const key = normalizePath(directory)
      const { controllerId, profileId } = attempt
      if (!controllerId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(profileId)) { hidden.add(key); continue }
      const owner = JSON.stringify([controllerId, profileId])
      if (owners.has(key) && owners.get(key) !== owner) { hidden.add(key); continue }
      owners.set(key, owner)
      if (!rootsByOwner.has(owner)) {
        rootsByOwner.set(owner, scope.allows({ controllerId, profileId })
          ? [join(stateDir, 'work-by-owner', ownerNamespace(controllerId, profileId)), join(stateDir, 'work', profileId)] : [])
      }
      if (!rootsByOwner.get(owner)!.some(root => isWithin(directory, root))) hidden.add(key)
    }
  }
  const roots = [join(stateDir, 'work-by-owner'), join(stateDir, 'work')]
  const directories = [...new Set([
    ...collectDirectories(roots[0]!, 3),
    ...collectDirectories(roots[1]!, 2),
  ].map(directory => resolve(directory)))]
  const known = currentAttemptForDirectory(attempts, stateDir)
  const entries = directories.filter(directory => !scope || (known.has(normalizePath(directory)) && !hidden.has(normalizePath(directory))))
    .map(directory => makeWorkspace(directory, known.get(normalizePath(directory))))
  const knownDirectories = new Set(entries.map(entry => normalizePath(entry.directory)))
  for (const attempt of attempts) {
    const directory = attemptDirectory(attempt)
    if (!directory || !approvedWorkspacePath(directory, stateDir)) continue
    const key = normalizePath(directory)
    if (hidden.has(key) || knownDirectories.has(key) || attempt.currentAttemptId !== attempt.attemptId) continue
    const state = attempt.observation.state
    if (state !== 'starting' && state !== 'running' && state !== 'idle' && state !== 'stopping' && state !== 'unknown'
      && attempt.observation.ownedWork !== 'unknown') continue
    entries.push({ ...makeWorkspace(directory, attempt), exists: false, state: 'missing' })
    knownDirectories.add(key)
  }
  entries.sort((left, right) => (right.lastActivityAt ?? right.createdAt ?? '').localeCompare(left.lastActivityAt ?? left.createdAt ?? '')
    || left.directory.localeCompare(right.directory))
  const truncated = entries.length > MAX_WORKSPACES
  const workspaces = entries.slice(0, MAX_WORKSPACES)
  const gitStates = await mapLimit(workspaces, 4, async workspace => {
    scope?.signal.throwIfAborted()
    return { git: workspace.exists ? await gitSummary(workspace.directory, scope?.signal) : undefined }
  })
  scope?.signal.throwIfAborted()
  for (let index = 0; index < workspaces.length; index++) {
    const status = gitStates[index]?.git
    if (status) {
      workspaces[index]!.git = status
      const branch = status.branch
      if (branch) workspaces[index]!.branch = branch
    }
  }
  return { stateDir, ledgerAvailable: available, truncated, workspaces }
}

function isBusyAttempt(attempt: LedgerAttempt): boolean {
  const state = attempt.observation.state
  const ownedWork = attempt.observation.ownedWork
  if (state === 'starting' || state === 'running' || state === 'stopping') return true
  if (ownedWork === 'active') return true
  if (ownedWork === 'unknown' && state !== 'terminal') return true
  return false
}

function ownerNamespace(controllerId: string, profileId: string): string {
  return canonicalDigest([controllerId, profileId]).slice(0, 32)
}

function removeEmptyParent(dir: string, stopAt: string): void {
  try {
    if (normalizePath(dir) === normalizePath(stopAt) || !isWithin(dir, stopAt)) return
    if (readdirSync(dir).length === 0) rmdirSync(dir)
  } catch { /* Best-effort empty directory cleanup */ }
}

/**
 * Safely removes a remote worktree or workspace directory on the AgentHost.
 * Refuses active workspaces, paths outside approved roots, and (unless `force`) dirty checkouts.
 */
export async function removeRemoteWorkspaceDirectory(
  inputStateDir: string,
  directory: string,
  options: { force?: boolean; owner?: { controllerId: string; profileId: string; ticketId?: string }; current?: () => boolean } = {},
): Promise<WorkspaceRemoveResult> {
  const stateDir = resolve(inputStateDir)
  const target = resolve(directory)
  if (!approvedWorkspacePath(target, stateDir)) {
    return { removed: false, directory: target, reason: 'forbidden', message: '目标路径不在 AgentHost 工作区目录内' }
  }

  const workByOwnerRoot = join(stateDir, 'work-by-owner')
  const legacyWorkRoot = join(stateDir, 'work')
  if (options.owner) {
    const { controllerId, profileId, ticketId } = options.owner
    if (!controllerId?.trim() || !profileId?.trim()) {
      return { removed: false, directory: target, reason: 'forbidden', message: '缺少控制面与 Profile 归属信息' }
    }
    const expectedNamespaceRoot = join(workByOwnerRoot, ownerNamespace(controllerId, profileId))
    const expectedLegacyRoot = join(legacyWorkRoot, profileId)
    const inNamespace = ticketId
      ? isWithin(target, join(expectedNamespaceRoot, canonicalDigest(ticketId).slice(0, 24)))
      : isWithin(target, expectedNamespaceRoot)
    const inLegacy = isWithin(target, expectedLegacyRoot)
    if (!inNamespace && !inLegacy) {
      return { removed: false, directory: target, reason: 'forbidden', message: '工作区不属于当前控制面或 Profile' }
    }
  }

  if (!existsSync(target)) {
    return { removed: false, directory: target, reason: 'not-found', message: '工作区目录不存在' }
  }

  let actual: string
  try {
    const stat = lstatSync(target)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { removed: false, directory: target, reason: 'forbidden', message: '目标路径不是有效的工作区目录' }
    }
    actual = realpathSync(target)
  } catch {
    return { removed: false, directory: target, reason: 'not-found', message: '工作区目录不可访问' }
  }
  if (!approvedWorkspacePath(actual, stateDir)) {
    return { removed: false, directory: target, reason: 'forbidden', message: '工作区真实路径越界' }
  }

  const { attempts } = readLedger(stateDir)
  const targetKey = normalizePath(target)
  const stillRemovable = () => {
    if (!options.current) return true
    if (!options.current() || !options.owner || normalizePath(actual) !== targetKey || normalizePath(realpathSync(target)) !== targetKey) return false
    const latest = readLedger(stateDir).attempts.filter(item => {
      const path = attemptDirectory(item)
      return !!path && normalizePath(path) === targetKey
    })
    return latest.length > 0 && latest.every(item => item.controllerId === options.owner!.controllerId
      && item.profileId === options.owner!.profileId && item.ticketId === options.owner!.ticketId
      && item.observation.state === 'terminal' && item.observation.ownedWork === 'confirmed-stopped')
  }
  const matchingAttempts = attempts.filter(attempt => {
    const dir = attemptDirectory(attempt)
    return !!dir && normalizePath(dir) === targetKey
  })
  if (options.owner && matchingAttempts.some(attempt =>
    (attempt.controllerId && attempt.controllerId !== options.owner!.controllerId)
    || attempt.profileId !== options.owner!.profileId
    || (options.owner!.ticketId && attempt.ticketId !== options.owner!.ticketId)
  )) {
    return { removed: false, directory: target, reason: 'forbidden', message: '工作区账本归属与请求方不一致' }
  }
  if (matchingAttempts.some(isBusyAttempt)) {
    return { removed: false, directory: target, reason: 'active', message: '工作区仍有运行中或未确认停止的任务' }
  }

  try {
    const gitEntry = join(actual, '.git')
    if (existsSync(gitEntry)) {
      const gitStat = lstatSync(gitEntry)
      if (!gitStat.isFile()) {
        return { removed: false, directory: target, reason: 'forbidden', message: '非 linked worktree 目录，拒绝自动删除' }
      }
      if (!options.force) {
        const status = await gitSummary(actual)
        if (options.current && status.kind !== 'clean') return { removed: false, directory: target, reason: 'dirty' }
        if (status.kind === 'dirty') {
          return { removed: false, directory: target, reason: 'dirty', message: `工作区存在 ${status.changed} 项未提交改动` }
        }
      }
      const { stdout } = await execFileAsync('git', ['-C', actual, 'rev-parse', '--git-common-dir'], {
        windowsHide: true, timeout: 15_000,
      })
      const commonDir = resolve(actual, stdout.trim())
      if (!stillRemovable()) return { removed: false, directory: target, reason: 'forbidden' }
      const args = ['--git-dir', commonDir, 'worktree', 'remove', ...(options.force ? ['--force'] : []), '--', actual]
      await execFileAsync('git', args, { windowsHide: true, timeout: 30_000 })
      if (!options.current) await execFileAsync('git', ['--git-dir', commonDir, 'worktree', 'prune'], { windowsHide: true, timeout: 15_000 }).catch(() => {})
    } else {
      const entries = readdirSync(actual)
      if (entries.length > 0 && !options.force) {
        return { removed: false, directory: target, reason: 'dirty', message: '目录非空，请确认后强制清理' }
      }
      if (!stillRemovable()) return { removed: false, directory: target, reason: 'forbidden' }
      if (options.current) rmdirSync(actual)
      else rmSync(actual, { recursive: true, force: true })
    }
    if (isWithin(target, workByOwnerRoot)) {
      const ticketDir = dirname(target)
      const nsDir = dirname(ticketDir)
      removeEmptyParent(ticketDir, nsDir)
    }
    return { removed: true, directory: target }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { removed: false, directory: target, reason: 'failed', message }
  }
}

/** Removes all ended, confirmed-stopped, clean workspaces on this AgentHost while preserving active or dirty ones. */
export async function pruneCleanRemoteWorkspaces(inputStateDir: string): Promise<WorkspacePruneResult> {
  const stateDir = resolve(inputStateDir)
  const inventory = await listAgentHostWorkspaces(stateDir)
  const removed: string[] = []
  const errors: Array<{ directory: string; message: string }> = []
  let skipped = 0
  for (const ws of inventory.workspaces) {
    if (!ws.exists) continue
    const cleanState = ws.ownership === 'ledger'
      && (ws.state === 'terminal' || (ws.state === 'idle' && ws.ownedWork === 'confirmed-stopped'))
      && ws.ownedWork !== 'active' && ws.ownedWork !== 'unknown'
    const cleanGit = ws.git?.kind === 'clean' || ws.git?.kind === 'not-git'
    if (!cleanState || !cleanGit) {
      skipped++
      continue
    }
    const result = await removeRemoteWorkspaceDirectory(stateDir, ws.directory, { force: false })
    if (result.removed) removed.push(ws.directory)
    else if (result.reason === 'failed') errors.push({ directory: ws.directory, message: result.message || '清理失败' })
    else skipped++
  }
  return { removed, skipped, errors }
}
