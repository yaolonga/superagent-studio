/** Thread timeline pagination, neighbour lookup, and timestamp normalization. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Engine, type ChannelRef, type Trigger } from '@superagent-studio/core'
import { Store } from '../src/app/store.ts'
import { threadDetail } from '../src/app/views/threads.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { githubKind } from '../src/sources/repo/index.ts'
import { githubLink } from '../src/sources/repo/github/channel.ts'
import { repoThreadId } from '../src/sources/repo/github/trigger.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-timeline-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
const origin = { provider: 'github' as const, repository: 'acme/widgets' }
const settings = SettingsSchema.parse({ sources: { github: { config: origin } } })
const threadId = repoThreadId(7, origin), thread = `github:${threadId}`
const sources = new SourceRegistry(() => settings)
sources.register(githubKind)
const host = () => ({ store, sources, links: (channel: ChannelRef) => githubLink(channel.address, {}) })
const engine = () => new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(settings, sources),
  assessor: { request: () => {} }, executor: { start: async () => {}, deliver: async () => {}, stop: async () => {} },
  outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
const comment = (id: string, at: string): Trigger => ({ id, source: 'github', threads: [{ source: 'github', id: threadId }], actor: { source: 'github', id: 'alice' },
  human: true, at, text: `comment ${id}`, meta: { origin } })
const saveThread = () => store.threads.save({ key: thread, ref: { source: 'github', id: threadId }, createdAt: '', subscriptions: [], correlated: [], pending: [],
  meta: {} })
const ids = (detail: ReturnType<typeof threadDetail>) => detail!.timeline.map(item => item.id)

it('pages a thread by time and then id, so a Trigger of the same second as a page\'s oldest one shows on the next page', () => {
  saveThread()
  for (const item of [comment('a', '2026-10-01T00:00:00.000Z'), comment('b', '2026-10-01T00:00:01.000Z'), comment('c', '2026-10-01T00:00:01.000Z')]) store.triggers.save(item)
  const first = threadDetail(host(), thread, undefined, 1)!
  const second = threadDetail(host(), thread, first.earlier!, 1)!
  const third = threadDetail(host(), thread, second.earlier!, 1)!
  expect([ids(first), ids(second), ids(third), third.earlier]).toEqual([['c'], ['b'], ['a'], null])
  // Legacy timestamp-only cursors still page before that timestamp.
  expect(ids(threadDetail(host(), thread, '2026-10-01T00:00:01.000Z', 5))).toEqual(['a'])
})

it('shows the page around a GitHub comment with that comment, though GitHub writes its time in whole seconds', () => {
  // Lexicographically, `...:00Z` sorts after `...:00.001Z` unless normalized to milliseconds.
  const taking = engine()
  for (const item of [comment('old', '2026-10-01T00:00:00Z'), comment('new', '2026-10-01T00:00:00.500Z'), comment('newest', '2026-10-01T00:00:01Z')]) {
    taking.receive(item)
  }
  expect(ids(threadDetail(host(), thread, undefined, 50, 'old'))).toEqual(['old'])
  expect(ids(threadDetail(host(), thread, undefined, 50, 'new'))).toEqual(['old', 'new'])
})

it('finds the Triggers before and after one among Triggers of the same time', () => {
  for (const item of [comment('a', '2026-10-01T00:00:01.000Z'), comment('b', '2026-10-01T00:00:01.000Z'), comment('c', '2026-10-01T00:00:01.000Z')]) store.triggers.save(item)
  const around = store.read.neighbours(thread, '2026-10-01T00:00:01.000Z', 'b')
  expect([around.before?.id, around.after?.id]).toEqual(['a', 'c'])
})

it('stores every received Trigger\'s time in the one form stored times take', () => {
  engine().receive(comment('raw', '2026-10-01T08:00:00+08:00'))
  expect(store.triggers.get('raw')?.at).toBe('2026-10-01T00:00:00.000Z')
  expect(store.read.threadTriggers(thread).map(item => item.at)).toEqual(['2026-10-01T00:00:00.000Z'])
})
