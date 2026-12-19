/** Upgrade repository Thread identities and persisted GitHub provider defaults for schema 12. */
import { threadKey, type ChannelRef, type Decision, type Thread, type Ticket, type Trigger } from '@superagent-studio/core'
import type { ForgeOrigin } from '../sources/repo/github/trigger.ts'
import { repoThreadId, SOURCE } from '../sources/repo/github/trigger.ts'
import { repoOriginOf, sameRepoOrigin, triggerOriginOf } from '../sources/repo/identity.ts'
import type { Key } from '../kv.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

interface Move { from: string; to: string; origin: ForgeOrigin; tickets: Set<string>; triggers: Set<string> }
const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined

/** Schema 11 introduced a GitHub default provider and namespaced Gitea Thread identities. */
export function migrateTo12(store: Store): void {
  normalizeProviderSettings(store)
  const origin = currentGiteaOrigin(store)
  if (!origin) return
  migrateGiteaThreads(store, origin)
}

function normalizeProviderSettings(store: Store): void {
  const normalize = (value: unknown): unknown => {
    const settings = object(value)
    const sources = object(settings?.sources)
    const github = object(sources?.github)
    const config = object(github?.config)
    if (!settings || !sources || !github || !config || config.provider !== undefined) return value
    return { ...settings, sources: { ...sources, github: { ...github, config: { ...config, provider: 'github' } } } }
  }
  const current = store.get<unknown>('settings' as Key<unknown>)
  if (current !== undefined) store.set('settings' as Key<unknown>, normalize(current))
  for (const name of store.keys(KV.settings.version)) {
    const version = store.get<{ settings?: unknown }>(name as Key<{ settings?: unknown }>)
    if (version?.settings === undefined) continue
    const settings = normalize(version.settings)
    if (settings !== version.settings) store.set(name as Key<typeof version>, { ...version, settings })
  }
}

function currentGiteaOrigin(store: Store): ForgeOrigin | undefined {
  const source = object(store.settings().sources.github?.config)
  if (source?.provider !== 'gitea' || typeof source.baseUrl !== 'string' || typeof source.repository !== 'string') return undefined
  const origin = repoOriginOf({ provider: 'gitea', baseUrl: source.baseUrl, repository: source.repository })
  return origin.baseUrl && origin.repository ? origin : undefined
}

function urlBelongs(url: unknown, number: string, origin: ForgeOrigin): boolean {
  if (typeof url !== 'string' || !origin.baseUrl || !origin.repository) return false
  try {
    const actual = new URL(url), base = new URL(origin.baseUrl)
    if (actual.origin !== base.origin) return false
    const prefix = `${base.pathname.replace(/\/$/, '')}/${origin.repository}/`
    if (!actual.pathname.toLowerCase().startsWith(prefix.toLowerCase())) return false
    const issue = /^(?:issues|pulls)\/(\d+)(?:\/|$)/i.exec(actual.pathname.slice(prefix.length))
    return issue?.[1] === number
  } catch { return false }
}

function triggerRows(store: Store, key: string): Trigger[] {
  return store.db.prepare('SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id WHERE x.thread = ?')
    .all(key).map(row => JSON.parse(String(row.value)) as Trigger)
}

function candidateMoves(store: Store, origin: ForgeOrigin): Move[] {
  const moves: Move[] = []
  for (const thread of store.threads.list()) {
    if (thread.ref.source !== SOURCE || !/^\d+$/.test(thread.ref.id)) continue
    const number = thread.ref.id
    const triggers = triggerRows(store, thread.key)
    const owners = triggers.map(triggerOriginOf)
    const identified = triggers.length > 0 && owners.every(item => item?.provider === 'gitea' && sameRepoOrigin(item, origin))
    const noTriggerEvidence = triggers.length === 0 && urlBelongs(thread.meta.url, number, origin)
    if (!identified && !noTriggerEvidence) continue
    const to = `${SOURCE}:${repoThreadId(Number(number), origin)}`
    if (store.threads.get(to)) continue
    moves.push({ from: thread.key, to, origin, tickets: new Set(thread.subscriptions), triggers: new Set(triggers.map(item => item.id)) })
  }
  return moves
}

function channelAt(channel: ChannelRef, move: Move): ChannelRef {
  if (channel.thread !== move.from || channel.address.provider !== 'gitea') return channel
  const candidate = repoOriginOf({ provider: 'gitea', baseUrl: channel.address.baseUrl, repository: channel.address.repository })
  if (!sameRepoOrigin(candidate, move.origin)) return channel
  return { ...channel, thread: move.to, address: { ...channel.address, baseUrl: move.origin.baseUrl!, repository: move.origin.repository! } }
}

function moveTriggers(store: Store, moves: Map<string, Move>): void {
  const rows = store.db.prepare('SELECT id, value FROM trigger').all()
  for (const row of rows) {
    const trigger = JSON.parse(String(row.value)) as Trigger
    const origin = triggerOriginOf(trigger)
    if (!origin) continue
    const refs = trigger.threads.map(ref => {
      const move = moves.get(threadKey(ref))
      return move && sameRepoOrigin(origin, move.origin) ? { move, ref: { ...ref, id: move.to.slice(SOURCE.length + 1) } } : { ref }
    })
    if (!refs.some(item => 'move' in item)) continue
    const targetOrigin = refs.find(item => 'move' in item) as { move: Move }
    const updated: Trigger = { ...trigger, threads: refs.map(item => item.ref),
      channel: trigger.channel ? channelAt(trigger.channel, targetOrigin.move) : undefined,
      meta: { ...trigger.meta, origin: { provider: 'gitea', baseUrl: origin.baseUrl, repository: origin.repository } } }
    store.triggers.save(updated)
  }
}

function moveThreads(store: Store, moves: Map<string, Move>): void {
  for (const thread of store.threads.list()) {
    const move = moves.get(thread.key)
    const correlated = thread.correlated.map(item => moves.get(item)?.to ?? item)
    if (!move && correlated.every((item, index) => item === thread.correlated[index])) continue
    if (move) {
      const id = move.to.slice(SOURCE.length + 1)
      const evaluating = thread.evaluating ? { ...thread.evaluating, threadKey: move.to } : undefined
      store.threads.save({ ...thread, key: move.to, ref: { ...thread.ref, id }, correlated,
        ...(evaluating ? { evaluating } : {}), meta: { ...thread.meta, origin: move.origin } })
      store.db.prepare('DELETE FROM thread WHERE key=?').run(thread.key)
    } else store.threads.save({ ...thread, correlated })
  }
}

function moveTickets(store: Store, moves: Map<string, Move>): void {
  for (const ticket of store.tickets.list()) {
    const originTrigger = store.triggers.get(ticket.origin.triggerId)
    const origin = originTrigger && triggerOriginOf(originTrigger)
    const related = [...moves.values()].filter(move => move.tickets.has(ticket.id) || (origin && sameRepoOrigin(origin, move.origin)))
    if (!related.length) continue
    const mapped = new Map(related.map(move => [move.from, move]))
    const follows = ticket.follows?.map(follow => ({ ...follow, thread: mapped.get(follow.thread)?.to ?? follow.thread }))
    const channels = ticket.channels.map(channel => related.reduce(channelAt, channel))
    store.tickets.save({ ...ticket, ...(follows ? { follows } : {}), channels })
  }
}

function moveDecisions(store: Store, moves: Map<string, Move>): void {
  for (const move of moves.values()) {
    for (const decision of store.decisions.byThread(move.from)) {
      if (!decision.triggerIds.length || !decision.triggerIds.every(id => move.triggers.has(id))) continue
      store.decisions.save({ ...decision, threadKey: move.to })
    }
  }
}

function moveReceipts(store: Store, moves: Map<string, Move>): void {
  for (const row of store.db.prepare('SELECT id, value FROM outbox').all()) {
    const receipt = JSON.parse(String(row.value)) as { channel?: ChannelRef }
    const channel = receipt.channel
    const move = channel && moves.get(channel.thread)
    if (!channel || !move) continue
    const updated = channelAt(channel, move)
    if (updated === channel) continue
    store.db.prepare('UPDATE outbox SET value=? WHERE id=?').run(JSON.stringify({ ...receipt, channel: updated }), row.id!)
  }
}

function migrateGiteaThreads(store: Store, origin: ForgeOrigin): void {
  const moves = new Map(candidateMoves(store, origin).map(move => [move.from, move]))
  if (!moves.size) return
  store.atomic(() => {
    moveTriggers(store, moves)
    moveThreads(store, moves)
    moveTickets(store, moves)
    moveDecisions(store, moves)
    moveReceipts(store, moves)
  })
}
