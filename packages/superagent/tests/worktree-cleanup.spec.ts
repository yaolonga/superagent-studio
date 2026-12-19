import { mkdtempSync, mkdirSync, existsSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Ticket } from '@superagent-studio/core'
import { WorktreeCleaner, defaultRemoveWorktree, expiredWorktrees } from '../src/execution/application/cleanup.ts'
import { SettingsSchema } from '../src/policy.ts'

const BASE = Date.parse('2026-12-02T00:00:00Z')
const DAY_MS = 24 * 60 * 60_000

function makeTicket(id: string, directory: string, endedAt?: string): Ticket {
  return {
    id,
    title: `Ticket ${id}`,
    decisionId: 'd1',
    mandate: {
      strength: 'explicit',
      policyVersion: 'v1',
      basis: { via: 'addressed', addressed: 'mention' },
      actor: { source: 'github', id: 'alice' },
      scope: 'test',
    },
    channels: [],
    assignments: [],
    inputs: [],
    undelivered: [],
    createdAt: new Date(BASE).toISOString(),
    updatedAt: new Date(BASE).toISOString(),
    origin: { triggerId: 't1', triggerIds: ['t1'] },
    execution: { name: id, directory, assignment: '' },
    ...(endedAt ? { ended: { at: endedAt, by: 'executor' as const, outcome: 'completed' as const } } : {}),
  }
}

describe('WorktreeCleaner', () => {
  it('respects locks, local edits, main checkouts, ordinary files and directories reached through links', async () => {
    const state = mkdtempSync(join(tmpdir(), 'wt-ttl-'))
    try {
      const root = join(state, 'work'), main = join(root, 'repo'), linked = join(root, 'linked')
      mkdirSync(main, { recursive: true })
      const git = (...args: string[]) => execFileSync('git', ['-C', main, ...args], { stdio: 'pipe' })
      git('init')
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init')
      git('worktree', 'add', '--detach', linked)
      git('worktree', 'lock', linked)
      expect(await defaultRemoveWorktree(linked, root)).toBe(false)
      git('worktree', 'unlock', linked)
      expect(await defaultRemoveWorktree(main, root)).toBe(false)
      expect(await defaultRemoveWorktree(linked, root)).toBe(true)
      git('worktree', 'add', '--detach', linked)
      for (const dir of [linked, mkdirSync(join(root, 'other'), { recursive: true })!]) {
        writeFileSync(join(dir, 'draft'), 'unfinished work')
        expect(await defaultRemoveWorktree(dir, root)).toBe(false)
        expect(existsSync(join(dir, 'draft'))).toBe(true)
      }
      mkdirSync(join(state, 'outside', 'empty'), { recursive: true })
      symlinkSync(join(state, 'outside'), join(root, 'alias'), 'junction')
      expect(await defaultRemoveWorktree(join(root, 'alias', 'empty'), root)).toBe(false)
      expect(existsSync(join(state, 'outside', 'empty'))).toBe(true)
    } finally { rmSync(state, { recursive: true, force: true }) }
  })
  it('selects only ended tickets past TTL and leaves open or recent tickets untouched', () => {
    const nowMs = BASE + 10 * DAY_MS
    const tickets = [
      makeTicket('open', '/state/work/open'),
      makeTicket('recent', '/state/work/recent', new Date(nowMs - 2 * DAY_MS).toISOString()),
      makeTicket('old', '/state/work/old', new Date(nowMs - 8 * DAY_MS).toISOString()),
    ]
    expect(expiredWorktrees(tickets, nowMs, 7 * DAY_MS).map(t => t.id)).toEqual(['old'])
    expect(expiredWorktrees(tickets, nowMs, 0)).toEqual([])
  })

  it('removes expired directories within executionRoot and refuses paths outside it', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wt-clean-'))
    try {
      const workRoot = join(stateDir, 'work')
      const oldDir = join(workRoot, 'old-ticket')
      const outsideDir = join(stateDir, 'outside')
      mkdirSync(oldDir, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })

      expect(await defaultRemoveWorktree(outsideDir, workRoot)).toBe(false)
      expect(existsSync(outsideDir)).toBe(true)

      const nowMs = BASE + 10 * DAY_MS
      const settings = SettingsSchema.parse({ executor: { worktreeTtlDays: 7 } })
      const cleaner = new WorktreeCleaner({
        store: {
          tickets: {
            list: () => [
              makeTicket('old', oldDir, new Date(nowMs - 8 * DAY_MS).toISOString()),
              makeTicket('outside', outsideDir, new Date(nowMs - 8 * DAY_MS).toISOString()),
            ],
          },
          settings: () => settings,
        },
        stateDir,
        paused: () => false,
        now: () => nowMs,
      })

      const removed = await cleaner.tick(true)
      expect(removed).toEqual([oldDir])
      expect(existsSync(oldDir)).toBe(false)
      expect(existsSync(outsideDir)).toBe(true)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
