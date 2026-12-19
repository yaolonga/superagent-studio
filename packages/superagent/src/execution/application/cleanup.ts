/**
 * Periodic TTL cleanup for ended ticket worktree directories.
 * Removes stale checkouts on disk while preserving SQLite ticket history and devlog memory;
 * if an ended ticket is later resumed by a human message, the driver re-prepares its directory.
 */
import { execFile } from 'node:child_process'
import { lstat, realpath, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Ticket } from '@superagent-studio/core'
import { executionRoot } from '../../app/execution-environment.ts'
import type { Settings } from '../../policy.ts'
import type { Store } from '../../app/store.ts'
import { needsWorkspaceCheck } from './hosted/workspace-recovery.ts'

const execFileAsync = promisify(execFile)
const DAY_MS = 24 * 60 * 60_000
const workspaceLocks = new Map<string, Promise<void>>()

/** Serializes directory creation/launch and TTL deletion for the same workspace directory. */
export async function withWorkspaceLock<T>(directory: string, fn: () => Promise<T>): Promise<T> {
  if (!directory) return fn()
  const key = path.resolve(directory)
  const previous = workspaceLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => gate, () => gate)
  workspaceLocks.set(key, tail)
  await previous.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (workspaceLocks.get(key) === tail) workspaceLocks.delete(key)
  }
}

function under(file: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(file))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** Returns ended tickets whose `ended.at` is at least `ttlMs` older than `nowMs` and that have a configured directory. */
export function expiredWorktrees(tickets: readonly Ticket[], nowMs: number, ttlMs: number): Ticket[] {
  if (ttlMs <= 0) return []
  return tickets.filter(ticket => {
    if (!ticket.ended || !ticket.execution?.directory) return false
    const endedMs = Date.parse(ticket.ended.at)
    return Number.isFinite(endedMs) && nowMs - endedMs >= ttlMs
  })
}

export type RemoveWorktree = (directory: string) => Promise<boolean>

/** Let Git veto cleanup of dirty or locked checkouts. Only empty non-checkouts may be removed directly. */
export async function defaultRemoveWorktree(directory: string, root: string): Promise<boolean> {
  if (!under(directory, root)) return false
  try {
    const actual = await realpath(directory)
    const expected = path.resolve(await realpath(root), path.relative(root, directory))
    if (path.relative(expected, actual) || !(await lstat(directory)).isDirectory()) return false
    const git = await lstat(path.join(actual, '.git')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!git) { await rmdir(actual); return true }
    if (!git.isFile()) return false
    const { stdout } = await execFileAsync('git', ['-C', actual, 'rev-parse', '--git-common-dir'], { timeout: 15_000 })
    const commonDir = path.resolve(actual, stdout.trim())
    await execFileAsync('git', ['--git-dir', commonDir, 'worktree', 'remove', '--', actual], { timeout: 30_000 })
    return true
  } catch {
    return false
  }
}

export interface WorktreeCleanerHost {
  readonly store: { readonly tickets: Pick<Store['tickets'], 'list'> & Partial<Pick<Store['tickets'], 'get'>>
    readonly execution?: Pick<Store['execution'], 'listAttemptsForTicket'>; settings(): Settings }
  readonly stateDir: string
  paused(): boolean
  readonly intervalMs?: number
  readonly now?: () => number
  readonly remove?: (directory: string, root: string) => Promise<boolean>
  readonly removeRemote?: (ticket: Ticket) => Promise<boolean>
}

/** Hourly TTL cleaner for ended ticket worktrees. */
export class WorktreeCleaner {
  private lastRunAt = 0
  private running?: Promise<string[]>
  private readonly intervalMs: number
  private readonly now: () => number
  private readonly remove: (directory: string, root: string) => Promise<boolean>
  private readonly removeRemote?: (ticket: Ticket) => Promise<boolean>

  constructor(private readonly host: WorktreeCleanerHost) {
    this.intervalMs = host.intervalMs ?? 60 * 60_000
    this.now = host.now ?? (() => Date.now())
    this.remove = host.remove ?? defaultRemoveWorktree
    this.removeRemote = host.removeRemote
  }

  /** Triggers a cleanup sweep if `intervalMs` has elapsed (or `force` is true). */
  tick(force = false): Promise<string[]> {
    if (this.host.paused()) return Promise.resolve([])
    if (this.running) return this.running
    const nowMs = this.now()
    if (!force && this.lastRunAt && nowMs - this.lastRunAt < this.intervalMs) return Promise.resolve([])
    this.lastRunAt = nowMs
    this.running = this.sweep(nowMs).finally(() => { this.running = undefined })
    return this.running
  }

  async drain(): Promise<void> { await this.running }

  private async sweep(nowMs: number): Promise<string[]> {
    const settings = this.host.store.settings()
    const ttlMs = (settings.executor.worktreeTtlDays ?? 7) * DAY_MS
    if (ttlMs <= 0) return []
    const root = executionRoot(settings, this.host.stateDir)
    const candidates = expiredWorktrees(this.host.store.tickets.list(), nowMs, ttlMs)
    const removed: string[] = []
    for (const ticket of candidates) {
      if (this.host.paused()) break
      const dir = ticket.execution?.directory
      if (!dir) continue
      try {
        const deleted = await withWorkspaceLock(dir, async () => {
          // Re-read ticket state inside the workspace lock so resumed tickets are never deleted.
          const { tickets } = this.host.store
          const latest = tickets.get ? tickets.get(ticket.id) : tickets.list().find(item => item.id === ticket.id)
          if (this.host.paused() || !latest?.ended || latest.execution?.directory !== dir) return false
          if (this.host.store.execution?.listAttemptsForTicket(ticket.id).some(needsWorkspaceCheck)) return false
          const endedMs = Date.parse(latest.ended.at)
          if (!Number.isFinite(endedMs) || nowMs - endedMs < ttlMs) return false
          const isRemote = latest.executionRoute?.kind === 'hosted-agent'
            && !!latest.executionRoute.nodeId && latest.executionRoute.nodeId !== 'self'
          if (isRemote) {
            if (!this.removeRemote) return false
            const remoteRemoved = await this.removeRemote(latest)
            if (remoteRemoved) await this.remove(dir, root).catch(() => false)
            return remoteRemoved
          }
          return this.remove(dir, root)
        })
        if (deleted) removed.push(dir)
      } catch {
        // Best-effort cleanup; a locked or busy directory will be retried on the next sweep.
      }
    }
    return removed
  }
}
