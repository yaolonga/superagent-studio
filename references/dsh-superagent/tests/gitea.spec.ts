import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { Prompts, defaultPrompts } from '../src/app/prompts.ts'
import { FORGE_OPTIONS, forgeProvider, normalizeForgeBaseUrl } from '../src/sources/repo/provider.ts'
import { getGiteaRepo, getGiteaUser, createGiteaIssueComment, listGiteaNotifications } from '../src/sources/repo/gitea/client.ts'
import { pullGiteaChecks } from '../src/sources/repo/gitea/read.ts'
import { readGiteaPull } from '../src/sources/repo/gitea/pull.ts'
import { readRepositoryPath } from '../src/sources/repo/github/read.ts'
import { issueTrigger, mentions } from '../src/sources/repo/github/trigger.ts'
import { agentPull, observePull, pullEndNotices } from '../src/sources/repo/github/pull.ts'
import { repositoryKind, RepositoryConfigSchema } from '../src/sources/repo/index.ts'
import { GithubAccountsSchema, resolveDeployment } from '../src/deployment.ts'
import { githubLink, sendGithub } from '../src/sources/repo/github/channel.ts'

describe('ForgeProvider strategy & Gitea support', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registers github and gitea strategies and normalizes Gitea base URLs', () => {
    expect(FORGE_OPTIONS.map(o => o.value)).toEqual(['github', 'gitea'])
    expect(forgeProvider('github').supportsCli).toBe(true)
    expect(forgeProvider('gitea').supportsCli).toBe(false)
    expect(normalizeForgeBaseUrl('https://git.example.com///')).toBe('https://git.example.com')

    const parsed = GithubAccountsSchema.parse({
      provider: 'gitea',
      repository: 'team/demo',
      baseUrl: 'https://git.example.com',
      token: 'tok_abc',
    })
    expect(parsed.provider).toBe('gitea')
    expect(parsed.cli).toBe('')
  })

  it('resolves Gitea deployment via REST API without invoking gh CLI', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://git.example.com/api/v1/user') {
        return new Response(JSON.stringify({ id: 7, login: 'gitea-bot', email: 'bot@example.com' }), { status: 200 })
      }
      if (url === 'https://git.example.com/api/v1/repos/team/demo') {
        return new Response(JSON.stringify({ full_name: 'team/demo', permissions: { push: true } }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const dep = await resolveDeployment(
      { stateDir: '/tmp/state', promptMaxChars: {} as never, admissionContextMaxPages: {} as never, admissionContextTimeoutMs: {} as never, skillEnvFile: '' },
      { provider: 'gitea', repository: 'team/demo', baseUrl: 'https://git.example.com/', token: 'tok_123' },
      async () => { throw new Error('gh CLI probe must not be called for Gitea') },
    )

    expect(dep.provider).toBe('gitea')
    expect(dep.repository).toBe('team/demo')
    expect(dep.gitea).toMatchObject({ baseUrl: 'https://git.example.com', login: 'gitea-bot', token: 'tok_123' })
  })

  it('fetches Gitea user/repo/statuses and posts idempotent issue comments', async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = []
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      if (url.endsWith('/api/v1/user')) return new Response(JSON.stringify({ id: 1, login: 'bot' }), { status: 200 })
      if (url.endsWith('/api/v1/repos/org/app')) return new Response(JSON.stringify({ full_name: 'org/app', permissions: { push: true } }), { status: 200 })
      if (new URL(url).pathname.endsWith('/commits/abc123/statuses')) {
        return new Response(JSON.stringify([{ id: 1, context: 'ci/build', status: 'success' }]), { status: 200 })
      }
      const pathname = new URL(url).pathname
      if (pathname.endsWith('/issues/12/comments') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (pathname.endsWith('/issues/12/comments') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 99, body: 'ok', created_at: '2026-12-03T00:00:00Z' }), { status: 201 })
      }
      return new Response('err', { status: 500 })
    }

    expect((await getGiteaUser('https://git.example.com', 'tok', fakeFetch)).login).toBe('bot')
    expect((await getGiteaRepo('https://git.example.com', 'tok', 'org/app', fakeFetch)).full_name).toBe('org/app')
    vi.stubGlobal('fetch', fakeFetch)
    const checks = await pullGiteaChecks('https://git.example.com', 'tok', 'org/app', 'abc123')
    expect(checks.statuses).toEqual([{ context: 'ci/build', state: 'success' }])

    vi.stubGlobal('fetch', fakeFetch)
    const sent = await sendGithub({
      commands: {
        deployment: {
          provider: 'gitea',
          repository: 'org/app',
          github: { cli: '', login: 'bot', noreply: 'bot@example.com' },
          gitea: { baseUrl: 'https://git.example.com', token: 'tok', login: 'bot', noreply: 'bot@example.com' },
        },
      } as never,
    }, {
      id: 'reply_1',
      kind: 'reply',
      text: 'Fixed on Gitea',
      channel: { source: 'github', thread: 'github:gitea:https://git.example.com:org/app:12', address: { number: '12', provider: 'gitea', baseUrl: 'https://git.example.com', repository: 'org/app' } },
    })
    expect(sent).toBe('sent')
    expect(calls.some(c => c.method === 'POST' && String(c.url).endsWith('/issues/12/comments'))).toBe(true)
    await createGiteaIssueComment('https://git.example.com', 'tok', 'org/app', 12, 'extra', fakeFetch)
  })

  it('registers gitea skill instead of github skill when ForgeProvider is gitea', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gitea-prompts-'))
    const store = new Store(join(dir, 'db.sqlite'))
    try {
      const prompts = new Prompts(store, () => 100000, () => undefined, () => false, () => false, () => true)
      expect(prompts.skills(defaultPrompts()).map(([name]) => name)).toEqual(['gitea'])
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('isolates Gitea triggers/channels from GitHub, paginates notifications, reads contents, and enforces mention/account/fork rules', async () => {
    // 1. Cross-provider reply isolation & Trigger/Thread isolation
    const ghIssue = issueTrigger({ number: 12, title: 'T', body: 'B', html_url: 'https://github.com/a/b/issues/12', created_at: '2026-12-03T00:00:00Z', user: { login: 'u' } }, 'bot')
    const gtIssue = issueTrigger({ number: 12, title: 'T', body: 'B', html_url: 'https://git.example.com/a/b/issues/12', created_at: '2026-12-03T00:00:00Z', user: { login: 'u' } }, 'bot', { provider: 'gitea', baseUrl: 'https://git.example.com', repository: 'a/b' })
    expect(ghIssue.id).not.toBe(gtIssue.id)
    expect(ghIssue.threads[0]!.id).not.toBe(gtIssue.threads[0]!.id)

    let posted = 0
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') posted++
      return new Response('[]', { status: 200 })
    })
    const staleGitHubReply = await sendGithub({
      commands: {
        deployment: {
          provider: 'gitea',
          repository: 'a/b',
          github: { cli: '', login: 'bot', noreply: 'bot@example.com' },
          gitea: { baseUrl: 'https://git.example.com', token: 'tok', login: 'bot', noreply: 'bot@example.com' },
        },
      } as never,
    }, {
      id: 'old_gh_12',
      kind: 'reply',
      text: 'stale reply',
      channel: { source: 'github', thread: 'github:12', address: { number: '12', url: 'https://github.com/a/b/issues/12' } },
    })
    expect(staleGitHubReply).toBe('gone')
    expect(posted).toBe(0)

    const cfg = RepositoryConfigSchema.parse({ provider: 'gitea', repository: 'a/b', baseUrl: 'https://git.example.com', token: 'tok' })
    expect(repositoryKind.channel!.allowed!({ number: '12', url: 'https://github.com/a/b/issues/12' }, cfg)).toBe(false)
    expect(repositoryKind.channel!.allowed!({ number: '12', provider: 'gitea', baseUrl: 'https://git.example.com', repository: 'a/b' }, cfg)).toBe(true)

    // 2. Notification pagination (>50 items) & `all=true`
    const page1 = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, unread: false, updated_at: '2026-12-03T00:00:00Z' }))
    const page2 = [{ id: 51, unread: true, updated_at: '2026-12-03T00:01:00Z' }]
    const notifUrls: string[] = []
    const notifFetch: typeof fetch = async (input) => {
      const url = String(input)
      notifUrls.push(url)
      if (url.includes('page=1')) return new Response(JSON.stringify(page1), { status: 200 })
      return new Response(JSON.stringify(page2), { status: 200 })
    }
    const allNotifs = await listGiteaNotifications('https://git.example.com', 'tok', '2026-12-02T00:00:00Z', notifFetch)
    expect(allNotifs).toHaveLength(51)
    expect(notifUrls[0]).toContain('all=true')

    // 3. `readRepositoryPath` routing to Gitea contents API
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/contents/src/app.ts')) {
        return new Response(JSON.stringify({ name: 'app.ts', type: 'file', encoding: 'base64', content: Buffer.from('hello').toString('base64') }), { status: 200 })
      }
      if (url.endsWith('/contents/src')) {
        return new Response(JSON.stringify([{ name: 'app.ts', type: 'file' }, { name: '.secret', type: 'file' }]), { status: 200 })
      }
      return new Response('err', { status: 404 })
    })
    const giteaCmds = {
      deployment: {
        provider: 'gitea',
        repository: 'a/b',
        github: { cli: '', login: 'bot', noreply: '' },
        gitea: { baseUrl: 'https://git.example.com', token: 'tok', login: 'bot', noreply: '' },
      },
    } as never
    expect(await readRepositoryPath(giteaCmds, 'src/app.ts', 'file')).toBe('hello')
    expect(await readRepositoryPath(giteaCmds, 'src', 'directory')).toBe('app.ts')

    // 4. Mention dot-boundary & Gitea account schema
    expect(mentions('hi @agent.helper', 'agent')).toBe(false)
    expect(mentions('hi @agent please check', 'agent')).toBe(true)
    expect(() => repositoryKind.policy!.schema.parse({
      allowed: [{ id: 'alice.smith' }],
      bots: [{ id: 'build_bot' }],
    })).not.toThrow()

    // 5. Fork PR fidelity (`head.repo` not forged) & Gitea end-notice URL & env var
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      number: 9,
      state: 'open',
      user: { login: 'bot' },
      head: { sha: 's1', ref: 'feat-x', repo: { full_name: 'fork/b' } },
      created_at: '2026-12-03T00:00:00Z',
    }), { status: 200 }))
    const forkPr = await readGiteaPull({ deployment: { provider: 'gitea', repository: 'a/b', gitea: { baseUrl: 'https://git.example.com', token: 'tok', login: 'bot', noreply: '' } } } as never, 9)
    expect(agentPull(forkPr, { github: { cli: '', login: 'bot', noreply: '' }, repository: 'a/b' })).toBe(false)

    const notices = pullEndNotices({
      id: 't1',
      title: 'T',
      decisionId: 'd1',
      mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'addressed', addressed: 'mention' }, actor: { source: 'dingtalk', id: 'u1' }, scope: 's' },
      channels: [{ source: 'dingtalk', thread: 'dingtalk:c:m', address: { conversationId: 'c', conversationType: '2', senderId: 'u1' } }],
      assignments: [],
      inputs: [],
      undelivered: [],
      follows: [{ thread: 'github:gitea:https://git.example.com:a/b:9', own: true, closed: { at: '2026-12-03T01:00:00Z', outcome: 'merged' } }],
      ended: { at: '2026-12-03T01:00:00Z', by: 'executor', outcome: 'merged' },
      createdAt: '2026-12-03T00:00:00Z',
      updatedAt: '2026-12-03T01:00:00Z',
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
    }, 'fix bug', 'a/b', 'https://git.example.com')
    expect(notices[0]!.text).toContain('https://git.example.com/a/b/pulls/9')

    const envVals = repositoryKind.environment!.values({
      deployment: { stateDir: '/s', promptMaxChars: {} as never, admissionContextMaxPages: {} as never, admissionContextTimeoutMs: {} as never, skillEnvFile: '', provider: 'gitea', repository: 'a/b', github: { cli: '', login: 'bot', noreply: '' }, gitea: { baseUrl: 'https://git.example.com', token: 'tok', login: 'bot', noreply: '' } },
      config: cfg,
    })
    expect(envVals.DSH_SUPERAGENT_GITEA_URL).toBe('https://git.example.com')
    expect(envVals.DSH_SUPERAGENT_BASE_BRANCH).toBe('')
    const withBase = repositoryKind.environment!.values({
      deployment: { stateDir: '/s', promptMaxChars: {} as never, admissionContextMaxPages: {} as never, admissionContextTimeoutMs: {} as never, skillEnvFile: '', provider: 'gitea', repository: 'a/b', baseBranch: 'dev', github: { cli: '', login: 'bot', noreply: '' }, gitea: { baseUrl: 'https://git.example.com', token: 'tok', login: 'bot', noreply: '' } },
      config: cfg,
    })
    expect(withBase.DSH_SUPERAGENT_BASE_BRANCH).toBe('dev')

    // 6. Gitea PR naming & channel link platform label (never hardcoded GitHub)
    const described: Array<{ key: string; meta: Record<string, unknown> }> = []
    const patched: Array<{ key: string; patch: Record<string, unknown> }> = []
    await observePull({
      deployment: { provider: 'gitea', repository: 'agilefast/tle', github: { cli: '', login: 'bot', noreply: '' }, gitea: { baseUrl: 'http://www.cqrfid.cn:8052', token: 'tok', login: 'bot', noreply: '' } },
      tickets: { open: () => [] },
      threads: {
        describe: (key: string, meta: Record<string, unknown>) => described.push({ key, meta }),
        patch: (key: string, patch: Record<string, unknown>) => patched.push({ key, patch }),
      },
    } as never, {
      number: 18,
      title: '识别截图并在右下角加版本号',
      state: 'open',
      html_url: 'http://www.cqrfid.cn:8052/agilefast/tle/pulls/18',
      user: { login: 'bot' },
      head: { sha: 's1', ref: 'feat-x', repo: { full_name: 'agilefast/tle' } },
    })
    expect(described.some(d => d.key === 'github:gitea:http://www.cqrfid.cn:8052:agilefast/tle:18' && d.meta.label === '#18 识别截图并在右下角加版本号')).toBe(true)
    expect(patched.some(p => p.key === 'github:gitea:http://www.cqrfid.cn:8052:agilefast/tle:18' && p.patch.title === '识别截图并在右下角加版本号')).toBe(true)
    expect(githubLink({ provider: 'gitea', number: '18', url: 'http://www.cqrfid.cn:8052/agilefast/tle/pulls/18' }, { repository: 'agilefast/tle' }).label.zh).toBe('Gitea #18')
  })
})
