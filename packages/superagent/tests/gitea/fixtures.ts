import { vi } from 'vitest'
import type { Thread, Ticket, Trigger } from '../../src/core/index.ts'
import { Commands } from '../../src/infra/commands.ts'
import type { SourceContext } from '../../src/sources/host.ts'
import { RepositoryConfigSchema } from '../../src/sources/repo/index.ts'
import type { GiteaComment, GiteaIssue } from '../../src/sources/repo/gitea/client.ts'
import { testDeployment } from '../fixtures/deployment.ts'

export const BASE = 'https://mock.invalid:8443/gitea'
export const REPO = 'team/demo'
export const SCOPE = `${BASE}|${REPO}`
export const SINCE = `gitea-since:${SCOPE}`
export const RETRIES = `gitea-notification-retries:${SCOPE}`
export const NOW = '2026-12-04T10:00:00.000Z'
export const at = (offset: number) => new Date(Date.parse(NOW) + offset).toISOString()
export const notification = (number: number) => ({ id: number, repository: { full_name: REPO },
  subject: { url: `${BASE}/api/v1/repos/${REPO}/issues/${number}` } })
export const issue = (number: number, time = at(-60_000), pr = false): GiteaIssue => ({
  id: number, number, title: `Issue ${number}`, body: 'Please investigate', state: 'open', created_at: time, updated_at: time,
  html_url: `${BASE}/${REPO}/${pr ? 'pulls' : 'issues'}/${number}`, user: { id: 1, login: 'alice' }, ...(pr ? { pull_request: {} } : {}),
})
export const comment = (id: number, number: number, time = at(-60_000)): GiteaComment => ({
  id, body: '@bot please fix this', created_at: time, updated_at: time, user: { id: 1, login: 'alice' },
  issue_url: `${BASE}/api/v1/repos/${REPO}/issues/${number}`, html_url: `${BASE}/${REPO}/issues/${number}#issuecomment-${id}`,
})
export const thread = (number: number): Thread => ({ key: `github:gitea:${BASE}:${REPO}:${number}`,
  ref: { source: 'github', id: `gitea:${BASE}:${REPO}:${number}` }, createdAt: at(-3600_000),
  subscriptions: [], pending: [], correlated: [], meta: {},
})

export function harness(overrides: Record<string, unknown> = {}) {
  const config = RepositoryConfigSchema.parse({ provider: 'gitea', baseUrl: BASE, repository: REPO, token: 'mock', ...overrides })
  const state = new Map<string, unknown>(), received: Trigger[] = [], threads: Thread[] = [], tickets: Ticket[] = []
  const deployment = testDeployment({ provider: 'gitea', repository: REPO, github: { cli: '', login: 'bot', noreply: 'bot@example.invalid' },
    gitea: { baseUrl: BASE, token: 'mock', login: 'bot', noreply: 'bot@example.invalid' } })
  const ctx: SourceContext = {
    deployment, commands: new Commands(() => deployment, {}, new AbortController().signal), ready: Promise.resolve(), configured: () => true,
    config: () => config as never, atomic: work => work(),
    state: { get: key => state.get(key) as never, set: (key, value) => { if (value === undefined) state.delete(key); else state.set(key, value) }, keys: () => [] },
    receive: vi.fn(async trigger => { received.push(trigger); return 'stored' as const }),
    threads: { get: key => threads.find(item => item.key === key), subscribed: () => threads,
      describe: vi.fn(), patch: vi.fn((key, patch) => { const item = threads.find(item => item.key === key); if (item) Object.assign(item.meta, patch) }) },
    tickets: { get: id => tickets.find(item => item.id === id), open: () => tickets, bindThread: vi.fn(), threadClosed: vi.fn() },
    triggers: { get: () => undefined, latest: () => undefined }, notify: vi.fn(), report: vi.fn(),
  }
  return { ctx, config, state, received, threads, tickets }
}

/** Every request is intercepted; unexpected endpoints fail instead of reaching a real network. */
export function mockGitea(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: URL[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (!url.href.startsWith(`${BASE}/api/v1/`)) throw new Error(`Unexpected mock host: ${url}`)
    init?.signal?.throwIfAborted()
    calls.push(url)
    return handler(url, init)
  }))
  return calls
}
