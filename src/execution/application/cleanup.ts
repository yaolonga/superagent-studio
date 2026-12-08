/**
 * Periodic TTL cleanup for ended ticket worktree directories.
 * Removes stale checkouts on disk while preserving SQLite ticket history and devlog memory;
 * if an ended ticket is later resumed by a human message, the driver re-prepares its directory.
 */
import { execFile } from 'node:child_process'
import { rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Ticket } from '../../core/index.ts'
import { executionRoot } from '../../app/execution-environment.ts'
import type { Settings } from '../../policy.ts'
import type { Store } from '../../app/store.ts'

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

/** Default worktree removal: runs `git worktree remove --force` (if git-backed) or `rm -rf`, bounded to `root`. */
export async function defaultRemoveWorktree(directory: string, root: string): Promise<boolean> {
  if (!under(directory, root)) return false
  const exists = await stat(directory).then(() => true, () => false)
  if (!exists) return false
  try {
    const { stdout } = await execFileAsync('git', ['-C', directory, 'rev-parse', '--git-common-dir'], { timeout: 15_000 })
    const commonDir = path.resolve(directory, stdout.trim())
    await execFileAsync('git', ['--git-dir', commonDir, 'worktree', 'remove', '--force', directory], { timeout: 30_000 })
    return true
  } catch {
    await rm(directory, { recursive: true, force: true })
    return true
  }
}

export interface WorktreeCleanerHost {
  readonly store: { readonly tickets: Pick<Store['tickets'], 'list'> & Partial<Pick<Store['tickets'], 'get'>>; settings(): Settings }
  readonly stateDir: string
  paused(): boolean
  readonly intervalMs?: number
  readonly now?: () => number
  readonly remove?: (directory: string, root: string) => Promise<boolean>
}

/** Hourly TTL cleaner for ended ticket worktrees. */
export class WorktreeCleaner {
  private lastRunAt = 0
  private running?: Promise<string[]>
  private readonly intervalMs: number
  private readonly now: () => number
  private readonly remove: (directory: string, root: string) => Promise<boolean>

  constructor(private readonly host: WorktreeCleanerHost) {
    this.intervalMs = host.intervalMs ?? 60 * 60_000
    this.now = host.now ?? (() => Date.now())
    this.remove = host.remove ?? defaultRemoveWorktree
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

  private async sweep(nowMs: number): Promise<string[]> {
    const settings = this.host.store.settings()
    const ttlMs = (settings.executor.worktreeTtlDays ?? 7) * DAY_MS
    if (ttlMs <= 0) return []
    const root = executionRoot(settings, this.host.stateDir)
    const candidates = expiredWorktrees(this.host.store.tickets.list(), nowMs, ttlMs)
    const removed: string[] = []
    for (const ticket of candidates) {
      const dir = ticket.execution?.directory
      if (!dir) continue
      try {
        const deleted = await withWorkspaceLock(dir, async () => {
          // Re-read ticket state inside the workspace lock so resumed tickets are never deleted.
          const latest = this.host.store.tickets.get?.(ticket.id)
            ?? this.host.store.tickets.list().find(item => item.id === ticket.id)
          if (!latest?.ended || latest.execution?.directory !== dir) return false
          const endedMs = Date.parse(latest.ended.at)
          if (!Number.isFinite(endedMs) || nowMs - endedMs < ttlMs) return false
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
