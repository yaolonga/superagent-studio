/** schema 13 仅为旧版本已开启的 Gitea 观察类型继承停机读取窗口。 */
import { canonicalRepoOrigin, sameRepoOrigin } from '../../sources/repo/identity.ts'
import { giteaState } from '../../sources/repo/gitea/state.ts'
import type { Store } from '../store.ts'

export function migrateGiteaObservations(store: Store): void {
  const source = store.settings().sources.github
  if (!source || !source.enabled) return
  const config = source.config
  const current = canonicalRepoOrigin(config)
  if (current?.provider !== 'gitea') return
  for (const key of store.keys(giteaState.since)) {
    const scope = key.slice(giteaState.since.prefix.length), separator = scope.lastIndexOf('|')
    if (separator < 0) continue
    const origin = canonicalRepoOrigin({ provider: 'gitea', baseUrl: scope.slice(0, separator), repository: scope.slice(separator + 1) })
    if (!sameRepoOrigin(origin, current)) continue
    const since = store.get(key)
    if (!since || !Number.isFinite(Date.parse(since))) continue
    const streams = [
      { name: 'issues', kinds: [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []] },
      { name: 'comments', kinds: config.observeComments ? ['comments'] : [] },
    ]
    for (const stream of streams) {
      const target = giteaState.stream(scope, stream.name)
      if (!stream.kinds.length || store.get(target) !== undefined) continue
      store.set(target, { since, started: Object.fromEntries(stream.kinds.map(kind => [kind, since])) })
    }
  }
}
