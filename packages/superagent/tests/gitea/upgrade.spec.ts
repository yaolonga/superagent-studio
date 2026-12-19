import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../../src/app/store.ts'
import { KV } from '../../src/kv.ts'
import { giteaState } from '../../src/sources/repo/gitea/state.ts'

const site = 'https://git.example.com:8443/Code', scope = `${site}|Team/Repo`, since = '2026-12-01T10:00:00Z'
let directory: string, store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'gitea-upgrade-'))
  store = new Store(join(directory, 'state.sqlite'))
  store.saveSettings({ ...store.settings(), sources: { github: { enabled: true,
    config: { provider: 'gitea', baseUrl: site + '/', repository: 'team/repo', observeIssues: true, observePulls: true, observeComments: false } } } })
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
const upgrade = () => {
  store.set(KV.store.schema, 12)
  store.close()
  store = new Store(join(directory, 'state.sqlite'))
}

describe('Gitea observation upgrade windows', () => {
  it('inherits the legacy window only for already enabled kinds, preserving ports, subpaths and canonical repository names', () => {
    store.set(giteaState.since(scope), since)
    upgrade()
    expect(store.get(giteaState.stream(scope, 'issues'))).toEqual({ since, started: { issues: since, pulls: since } })
    expect(store.get(giteaState.stream(scope, 'comments'))).toBeUndefined()
    // 再次打开 schema 13 不会把升级后新开启的类型误当成旧版已开启。
    const settings = store.settings(), source = settings.sources.github!
    store.saveSettings({ ...settings, sources: { github: { ...source, config: { ...source.config, observeComments: true } } } })
    store.close(); store = new Store(join(directory, 'state.sqlite'))
    expect(store.get(giteaState.stream(scope, 'comments'))).toBeUndefined()
  })

  it('does not replace a stream that already has a newer independent window', () => {
    store.set(giteaState.since(scope), since)
    const independent = { since: '2026-12-03T00:00:00Z', started: { issues: '2026-12-02T00:00:00Z' } }
    store.set(giteaState.stream(scope, 'issues'), independent)
    upgrade()
    expect(store.get(giteaState.stream(scope, 'issues'))).toEqual(independent)
  })

  it('does not activate observation windows for a disabled repository Source', () => {
    store.set(giteaState.since(scope), since)
    const settings = store.settings()
    store.saveSettings({ ...settings, sources: { github: { ...settings.sources.github!, enabled: false } } })
    upgrade()
    expect(store.get(giteaState.stream(scope, 'issues'))).toBeUndefined()
    expect(store.get(giteaState.since(scope))).toBe(since)
  })

  it.each([undefined, 'invalid-date'])('keeps new observation baselines when the legacy window is %s', value => {
    if (value) store.set(giteaState.since(scope), value)
    upgrade()
    expect(store.get(giteaState.stream(scope, 'issues'))).toBeUndefined()
  })

  it('never borrows a same-name repository window from another site, port or case-sensitive deployment path', () => {
    const others = ['https://other.example.com:8443/Code|Team/Repo', 'https://git.example.com/Code|Team/Repo',
      'https://git.example.com:8443/code|Team/Repo', `${site}|Other/Repo`]
    for (const other of others) store.set(giteaState.since(other), since)
    upgrade()
    for (const other of others) expect(store.get(giteaState.stream(other, 'issues'))).toBeUndefined()
    expect(store.get(giteaState.stream(scope, 'issues'))).toBeUndefined()
  })
})
