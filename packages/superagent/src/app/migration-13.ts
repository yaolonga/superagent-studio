/** Schema 13: namespace proven legacy GitHub history without assigning unknown history to today's repository. */
import { key, said, threadKey, type ChannelRef, type Follow, type Thread, type Trigger } from '@superagent-studio/core'
import { KV, type Key } from '../kv.ts'
import { githubState } from '../sources/repo/github/state.ts'
import { repoThreadId, type ForgeOrigin } from '../sources/repo/github/trigger.ts'
import { canonicalRepoOrigin, sameRepoOrigin, triggerOriginOf } from '../sources/repo/identity.ts'
import type { Store } from './store.ts'

interface Move { from: string; to: string; origin: ForgeOrigin; triggers: Set<string> }
const legacyId = (id: string) => /^\d+$/.test(id) || id.startsWith('ci:')

function evidence(store: Store, thread: Thread, expected?: ForgeOrigin): { origin: ForgeOrigin; triggers: Trigger[] } | undefined {
  if (thread.ref.source !== 'github' || thread.key !== threadKey(thread.ref)) return undefined
  const triggers = store.db.prepare('SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id=x.id WHERE x.thread=?')
    .all(thread.key).map(row => JSON.parse(String(row.value)) as Trigger)
  const owners = triggers.map(triggerOriginOf)
  const saved = thread.meta.origin && typeof thread.meta.origin === 'object'
    ? canonicalRepoOrigin(thread.meta.origin as ForgeOrigin) : undefined
  const fromUrl = typeof thread.meta.url === 'string'
    ? triggerOriginOf({ source: 'github', meta: {}, url: thread.meta.url }) : undefined
  if (thread.meta.origin !== undefined && !saved) return undefined
  if (typeof thread.meta.url === 'string' && !fromUrl) return undefined
  const origin = expected ?? canonicalRepoOrigin(owners[0] ?? saved ?? fromUrl ?? {})
  if (origin?.provider !== 'github') return undefined
  if (owners.some(owner => !sameRepoOrigin(owner, origin))) return undefined
  if (saved && !sameRepoOrigin(saved, origin)) return undefined
  if (fromUrl && !sameRepoOrigin(fromUrl, origin)) return undefined
  const ids = new Set(triggers.map(trigger => trigger.id))
  if ([...thread.pending, ...(thread.evaluating?.triggerIds ?? [])].some(id => !ids.has(id))) return undefined
  return { origin, triggers }
}

function channelAt(channel: ChannelRef, moves: Map<string, Move>): ChannelRef {
  const move = moves.get(channel.thread)
  if (!move || channel.source !== 'github') return channel
  const address = channel.address
  const origin = address.repository
    ? canonicalRepoOrigin({ provider: address.provider === 'gitea' ? 'gitea' : 'github', repository: address.repository, baseUrl: address.baseUrl })
    : triggerOriginOf({ source: 'github', meta: {}, url: address.url })
  if (!sameRepoOrigin(origin, move.origin)) return channel
  return { ...channel, thread: move.to, address: { ...address, provider: 'github', repository: move.origin.repository! } }
}

function moveTriggers(store: Store, moves: Map<string, Move>): void {
  for (const row of store.db.prepare('SELECT value FROM trigger').all()) {
    const trigger = JSON.parse(String(row.value)) as Trigger
    const origin = triggerOriginOf(trigger)
    let changed = false
    const threads = trigger.threads.map(ref => {
      const move = moves.get(threadKey(ref))
      if (!move || !sameRepoOrigin(origin, move.origin)) return ref
      changed = true
      return { ...ref, id: move.to.slice('github:'.length) }
    })
    if (!changed) continue
    store.triggers.save({ ...trigger, threads: [...new Map(threads.map(ref => [threadKey(ref), ref])).values()],
      ...(trigger.channel ? { channel: channelAt(trigger.channel, moves) } : {}),
      meta: { ...trigger.meta, origin } })
  }
}

/** 两个同源 Thread 各有评估时保留新键上的评估，旧评估留下审计记录并重新排队。 */
function retireEvaluation(store: Store, thread: Thread, move: Move): void {
  const evaluation = thread.evaluating!
  const id = key('decision', evaluation.id), at = new Date().toISOString()
  if (!store.decisions.get(id)) {
    store.decisions.save({ id, evalId: evaluation.id, threadKey: move.to, triggerIds: evaluation.triggerIds,
      policyVersion: evaluation.policyVersion, at, kind: 'unavailable', strength: evaluation.strength,
      reason: [said('Repository Thread identities merged during schema 13 migration; queued again for assessment')],
      audit: { migration: 'schema13', originalEvaluation: evaluation } })
    for (const triggerId of evaluation.triggerIds) {
      const disposition = store.triggers.disposition(triggerId) ?? { fanout: [], at }
      store.triggers.saveDisposition(triggerId, { ...disposition, evalId: evaluation.id, decisionId: id, requeued: true })
    }
  }
  store.db.prepare("DELETE FROM effect WHERE kind='assessment' AND key=?").run(evaluation.id)
}

/** 合并订阅时 own 优先于 context，避免把原有上下文订阅提升为可执行授权。 */
function mergedThread(store: Store, thread: Thread, target: Thread | undefined, move: Move): Thread {
  const subscriptions = [...new Set([...(target?.subscriptions ?? []), ...thread.subscriptions])]
  const context = subscriptions.filter(id => [thread, target].every(item => !item?.subscriptions.includes(id) || item.context?.includes(id)))
  const evaluating = target?.evaluating ?? thread.evaluating
  if (target?.evaluating && thread.evaluating && target.evaluating.id !== thread.evaluating.id) retireEvaluation(store, thread, move)
  const pending = [...new Set([...(target?.pending ?? []), ...thread.pending, ...(thread.evaluating?.triggerIds ?? [])])]
    .filter(id => !evaluating?.triggerIds.includes(id))
  const facts = { ...thread.meta.facts as object, ...target?.meta.facts as object }
  return { ...thread, ...target, key: move.to, ref: { ...thread.ref, id: move.to.slice('github:'.length) },
    createdAt: [thread.createdAt, target?.createdAt].filter((at): at is string => !!at).sort()[0] ?? thread.createdAt,
    ...(thread.lastAt || target?.lastAt ? { lastAt: [thread.lastAt ?? '', target?.lastAt ?? ''].sort().at(-1)! } : {}),
    subscriptions, ...(thread.context || target?.context ? { context } : {}), pending,
    correlated: [...new Set([...(target?.correlated ?? []), ...thread.correlated])],
    ...(evaluating ? { evaluating: { ...evaluating, threadKey: move.to } } : {}),
    meta: { ...thread.meta, ...target?.meta, ...(Object.keys(facts).length ? { facts } : {}), origin: move.origin } }
}

function moveThreads(store: Store, moves: Map<string, Move>): void {
  const targets = new Set([...moves.values()].map(move => move.to))
  for (const move of moves.values()) {
    const thread = store.threads.get(move.from)!
    store.threads.save(mergedThread(store, thread, store.threads.get(move.to), move))
    store.db.prepare('DELETE FROM thread WHERE key=?').run(move.from)
  }
  // 重新读取合并后的记录，防止旧快照把刚合并的订阅覆盖回去。
  for (const thread of store.threads.list()) {
    if (!targets.has(thread.key) && !thread.correlated.some(key => moves.has(key))) continue
    const correlated = [...new Set(thread.correlated.map(key => moves.get(key)?.to ?? key))].filter(key => key !== thread.key)
    if (JSON.stringify(correlated) !== JSON.stringify(thread.correlated)) store.threads.save({ ...thread, correlated })
  }
}

function moveRelated(store: Store, moves: Map<string, Move>): void {
  const targets = new Set([...moves.values()].map(move => move.to))
  for (const ticket of store.tickets.list()) {
    const channels = ticket.channels.map(channel => channelAt(channel, moves))
    const follows: Follow[] = [], indices = new Map<string, number>()
    // 已有新键上的关闭状态优先，旧记录仅补充 own 关系。
    for (const follow of ticket.follows ?? []) {
      const move = moves.get(follow.thread), thread = move?.to ?? follow.thread
      if (!targets.has(thread)) { follows.push(follow); continue }
      const index = indices.get(thread)
      if (index === undefined) { indices.set(thread, follows.length); follows.push({ ...follow, thread }); continue }
      const previous = follows[index]!
      follows[index] = { ...(move ? previous : follow), thread, own: previous.own || follow.own }
    }
    if (channels.some((channel, index) => channel !== ticket.channels[index]) || ticket.follows?.some(follow => moves.has(follow.thread))) {
      store.tickets.save({ ...ticket, channels, ...(ticket.follows ? { follows } : {}) })
    }
  }
  for (const move of moves.values()) {
    for (const decision of store.decisions.byThread(move.from)) {
      if (decision.triggerIds.length && decision.triggerIds.every(id => move.triggers.has(id))) {
        store.decisions.save({ ...decision, threadKey: move.to })
      }
    }
  }
  for (const row of store.db.prepare('SELECT id,value FROM outbox').all()) {
    const receipt = JSON.parse(String(row.value)) as { channel?: ChannelRef }
    if (!receipt.channel) continue
    const channel = channelAt(receipt.channel, moves)
    if (channel !== receipt.channel) store.db.prepare('UPDATE outbox SET value=? WHERE id=?')
      .run(JSON.stringify({ ...receipt, channel }), row.id!)
  }
}

function migrateState(store: Store, moves: Map<string, Move>, legacyThreads: Thread[]): void {
  const current = canonicalRepoOrigin(store.settings().sources.github?.config ?? {})
  if (current?.provider !== 'github') return
  const state = githubState(current)
  const copy = <T>(from: Key<T>, to: Key<T>) => {
    const value = store.get(from)
    if (value !== undefined && store.get(to) === undefined) store.set(to, value)
  }
  // Unscoped records carry no proof of their own. Mixed or unidentified history cannot
  // establish which repository last wrote even a same-number issue cursor.
  if (!legacyThreads.length || legacyThreads.some(thread => !sameRepoOrigin(moves.get(thread.key)?.origin, current))) return
  for (const move of moves.values()) {
    if (!sameRepoOrigin(move.origin, current)) continue
    const id = move.from.slice('github:'.length)
    if (!/^\d+$/.test(id)) continue
    copy(KV.github.cursor(Number(id)), state.cursor(Number(id)))
    copy(KV.github.ci(Number(id)), state.ci(Number(id)))
  }
  // Global notification/stream cursors have no intrinsic repository identity. Copy them only
  // when all retained legacy evidence proves exactly this one repository, otherwise establish a fresh baseline.
  copy(KV.github.since, state.since)
  copy(KV.github.retries, state.retries)
  copy(KV.github.branchCi, state.branchCi)
  for (const from of store.keys(KV.github.stream)) {
    copy(from, state.stream(from.slice(KV.github.stream.prefix.length)))
  }
}

/** Preserve Trigger IDs and complete historical relationships; unknown/mixed Threads remain untouched and fail closed. */
export function migrateRepositoryOrigins(store: Store): void {
  store.atomic(() => {
    const threads = store.threads.list().filter(thread => thread.ref.source === 'github' && legacyId(thread.ref.id))
    const moves = new Map<string, Move>()
    for (const thread of threads) {
      const known = evidence(store, thread)
      if (!known) continue
      const to = `github:${repoThreadId(thread.ref.id, known.origin)}`
      const target = store.threads.get(to)
      if (target && (target.ref.id !== to.slice('github:'.length) || !evidence(store, target, known.origin))) continue
      moves.set(thread.key, { from: thread.key, to, origin: known.origin, triggers: new Set(known.triggers.map(trigger => trigger.id)) })
    }
    if (!moves.size) return
    migrateState(store, moves, threads)
    moveTriggers(store, moves)
    moveThreads(store, moves)
    moveRelated(store, moves)
  })
}
