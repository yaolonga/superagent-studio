import { describe, expect, it } from 'vitest'
import type { Ticket, Trigger } from '@superagent-studio/core'
import { WorktreeCleaner, withWorkspaceLock } from '../src/execution/application/cleanup.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { dingtalkKind } from '../src/sources/dingtalk/index.ts'
import { key } from '@superagent-studio/core'

describe('Reliability guards', () => {
  it('skips TTL deletion if a ticket is resumed before WorktreeCleaner acquires the workspace lock', async () => {
    const baseMs = Date.parse('2026-12-03T00:00:00Z')
    const staleEnded = new Date(baseMs - 10 * 24 * 60 * 60_000).toISOString()
    const dir = '/state/work/ticket-resume'
    let ticket: Ticket = {
      id: 't_resume',
      title: 'Resume test',
      decisionId: 'd1',
      mandate: {
        strength: 'explicit',
        policyVersion: 'v1',
        basis: { via: 'addressed', addressed: 'mention' },
        actor: { source: 'dingtalk', id: 'u1' },
        scope: 'test',
      },
      channels: [],
      assignments: [],
      inputs: [],
      undelivered: [],
      createdAt: staleEnded,
      updatedAt: staleEnded,
      ended: { at: staleEnded, by: 'executor', outcome: 'completed' },
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      execution: { name: 'ticket-resume', directory: dir, assignment: '' },
    }

    const removed: string[] = []
    const cleaner = new WorktreeCleaner({
      store: {
        tickets: { list: () => [ticket], get: id => (id === ticket.id ? ticket : undefined) },
        settings: () => SettingsSchema.parse({}),
      },
      stateDir: '/state',
      paused: () => false,
      now: () => baseMs,
      remove: async target => { removed.push(target); return true },
    })

    // Simulate a concurrent launch holding the workspace lock and resuming the ticket.
    let releaseLock!: () => void
    const held = withWorkspaceLock(dir, () => new Promise<void>(resolve => { releaseLock = resolve }))
    const sweepPromise = cleaner.tick(true)
    await new Promise(resolve => setTimeout(resolve, 10))
    ticket = { ...ticket, ended: undefined }
    releaseLock()
    await held

    expect(await sweepPromise).toEqual([])
    expect(removed).toEqual([])
  })

  it('rejects explicit addressed messages from un-listened or disabled sources in policy.gate()', () => {
    const settings = SettingsSchema.parse({})
    settings.sources.dingtalk = {
      enabled: true,
      config: { clientId: 'a', clientSecret: 'b', readPageSize: 20, chats: [], directMessages: false, otherChats: 'none' },
    }
    settings.policy.sources.dingtalk = { allowed: [{ id: 'staff_1', name: 'Alice' }], admission: {} }

    const registry = new SourceRegistry(() => settings, { claim: () => ({ set: () => {} }) } as never)
    registry.register(dingtalkKind)

    const compiled = settingsPolicy(settings, registry)
    const trigger: Trigger = {
      id: key('dingtalk', 'msg', 'm1'),
      source: 'dingtalk',
      threads: [{ source: 'dingtalk', id: 'cid_unlisted:m1' }],
      actor: { source: 'dingtalk', id: 'staff_1' },
      human: true,
      addressed: 'mention',
      at: '2026-12-03T00:00:00Z',
      text: '@bot do work',
      meta: { chatId: 'cid_unlisted', messageId: 'm1', direct: false, mentioned: true },
    }

    const res = compiled.gate(trigger, { key: 'dingtalk:cid_unlisted:m1', subscriptions: [] } as never, [])
    expect(res.admissible).toBe(false)
  })
})
