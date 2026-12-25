import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store, SCHEMA_VERSION } from '../src/app/store.ts'
import { ensureActivityIndexes } from '../src/app/activity-index.ts'

let dir: string
let path: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'activity-test-'))
  path = join(dir, 'project.sqlite')
  store = new Store(path)
})
afterEach(() => {
  if (store.db.isOpen) store.close()
  rmSync(dir, { recursive: true, force: true })
})

const since = '2026-02-01T00:00:00.000Z'
const old = '2026-01-01T00:00:00.000Z'
function trigger(id: string, at = since, source = 'chat') {
  store.triggers.save({ id, at, source, threads: [], actor: { source, id: 'person' }, human: true, text: id, meta: {} })
}
function decision(id: string, triggerIds: string[], kind: 'accept' | 'reopen' | 'ignore' = 'accept') {
  store.decisions.save({ id, evalId: id, threadKey: 'thread', triggerIds, kind, policyVersion: '', at: old, reason: [], strength: 'explicit' })
}
const page = (offset: number) => store.read.decisions({ kinds: ['accept', 'reopen'], since }, offset, 1)

it('counts distinct arrivals and distinct accepts separately across fan-out, batching and revised decisions', () => {
  expect(store.read.triggerStats(since)).toEqual({})
  trigger('historical', old, 'github')
  trigger('a'); trigger('b'); trigger('c'); trigger('ignored')
  store.triggers.saveDisposition('c', { filtered: { code: 'chat_not_allowed' }, fanout: [], at: since })
  decision('old', ['historical'])
  decision('batch', ['historical', 'a', 'b', 'b'])
  decision('fanout', ['a'], 'reopen')
  decision('reject', ['ignored', 'c'], 'ignore')
  decision('missing', ['late'])
  expect(store.read.triggerStats(since)).toEqual({
    github: { lastAt: old, received: 0, filtered: 0 }, chat: { lastAt: since, received: 4, filtered: 1 },
  })
  expect(store.read.flow(since)).toEqual({ judged: 3, accepted: 2 })
  expect(page(0)).toMatchObject({ items: [{ id: 'fanout' }], more: true })
  expect(page(1)).toMatchObject({ items: [{ id: 'batch' }], more: false })
  expect(() => store.atomic(() => {
    decision('fanout', ['historical'])
    expect(store.read.flow(since).accepted).toBe(1)
    throw new Error('rollback')
  })).toThrow('rollback')
  trigger('late')
  expect(store.read.flow(since)).toEqual({ judged: 4, accepted: 3 })
  decision('fanout', ['c'], 'ignore')
  trigger('b', old)
  expect(store.read.flow(since)).toEqual({ judged: 3, accepted: 2 })
  expect(store.read.flow('2027')).toEqual({ judged: 0, accepted: 0 })
  expect(store.read.decisions({ kinds: [], since: '' }, 0, 8).items).toHaveLength(5)
})

it('backfills once on open and follows writes, replacements and deletes by an older client', () => {
  trigger('a'); trigger('b'); decision('1', ['a'])
  store.db.exec('DROP TABLE decision_trigger')
  store.close()
  store = new Store(path)
  expect(store.read.flow(since)).toEqual({ judged: 1, accepted: 1 })
  store.close()
  const legacy = new DatabaseSync(path)
  try {
    expect(legacy.prepare("SELECT value FROM kv WHERE key='schema'").get()?.value).toBe(String(SCHEMA_VERSION))
    const write = legacy.prepare('INSERT OR REPLACE INTO decision VALUES (?, ?, ?)')
    write.run('1', 'thread', JSON.stringify({ id: '1', kind: 'accept', triggerIds: ['b', 'b'] }))
    write.run('2', 'thread', JSON.stringify({ id: '2', kind: 'reopen', triggerIds: ['a'] }))
    legacy.exec("DELETE FROM decision WHERE id = '2'")
  } finally { legacy.close() }
  store = new Store(path)
  expect(store.read.flow(since)).toEqual({ judged: 1, accepted: 1 })
  expect(page(0)).toMatchObject({ items: [{ id: '1' }], more: false })
  trigger('b', old)
  expect(store.read.flow(since)).toEqual({ judged: 0, accepted: 0 })
})

if (process.env.SUPERAGENT_ACTIVITY_BENCH === '1') {
  it('compares a fixed 24h window with full scans over 50,000 historic arrivals and decisions', () => {
    const { db } = store
    db.exec(`DROP TRIGGER decision_trigger_insert; DROP TRIGGER decision_trigger_update; DROP TRIGGER decision_trigger_delete;
      DROP TABLE decision_trigger; DROP INDEX trigger_source_at;`)
    store.atomic(() => {
      const save = db.prepare('INSERT INTO trigger VALUES (?,?,?)')
      const judge = db.prepare('INSERT INTO decision VALUES (?,?,?)')
      for (let i = 0; i < 50_100; i++) {
        const id = String(i), at = i < 50_000 ? old : since
        save.run(id, JSON.stringify({ id, at, source: 'chat-' + i % 5, text: 'x'.repeat(150) }), at)
        judge.run(id, 'thread', JSON.stringify({ id, kind: i % 2 ? 'accept' : 'ignore', triggerIds: [id] }))
      }
    })
    const full = () => {
      const stats = db.prepare(`SELECT json_extract(t.value, '$.source') AS source, MAX(t.at) AS lastAt,
        SUM(t.at >= ?) AS received, SUM(t.at >= ? AND json_extract(d.value, '$.filtered') IS NOT NULL) AS filtered
        FROM trigger t LEFT JOIN disposition d ON d.id = t.id GROUP BY source`).all(since, since)
      const join = `FROM decision d, json_each(json_extract(d.value, '$.triggerIds')) j JOIN trigger t ON t.id = j.value WHERE t.at >= ?`
      const judged = db.prepare(`SELECT COUNT(DISTINCT t.id) AS n ${join} AND NOT EXISTS
        (SELECT 1 FROM disposition s WHERE s.id = t.id AND json_extract(s.value, '$.filtered') IS NOT NULL)`).get(since)?.n
      const accepted = db.prepare(`SELECT COUNT(DISTINCT d.id) AS n ${join} AND json_extract(d.value, '$.kind') IN ('accept','reopen')`).get(since)?.n
      return { stats: Object.fromEntries(stats.map(({ source, ...data }) => [source, data])), flow: { judged, accepted } }
    }
    const median = (fn: () => unknown) => Array.from({ length: 7 }, () => {
      const start = performance.now(); fn(); return performance.now() - start
    }).sort((a, b) => a - b)[3]!
    const expected = full(), baselineMs = median(full)
    const start = performance.now()
    store.atomic(() => ensureActivityIndexes(db))
    const firstBuildMs = performance.now() - start
    const recent = () => ({ stats: store.read.triggerStats(since), flow: store.read.flow(since) })
    expect(recent()).toEqual(expected)
    console.log({ baselineMs, firstBuildMs, indexedMs: median(recent), flow: expected.flow })
  }, 60_000)
}
