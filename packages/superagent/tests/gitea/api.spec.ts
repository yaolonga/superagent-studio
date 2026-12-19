import { afterEach, describe, expect, it, vi } from 'vitest'
import { Commands } from '../../src/infra/commands.ts'
import { getGiteaUser, listGiteaCommitStatuses, listGiteaIssueComments } from '../../src/sources/repo/gitea/client.ts'
import { pullGiteaChecks } from '../../src/sources/repo/gitea/read.ts'
import { githubThreadContext, pullChecks, readGithub, readRepositoryPath } from '../../src/sources/repo/github/read.ts'
import { issueTrigger } from '../../src/sources/repo/github/trigger.ts'
import { at, BASE, harness, mockGitea, REPO } from './fixtures.ts'

afterEach(() => { vi.unstubAllGlobals() })

describe('Gitea paginated API reads', () => {
  it('does not follow authenticated redirects and removes reflected credentials from API diagnostics', async () => {
    const token = 'fixture-pat-to-redact'
    const request = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('Authorization')).toBe(`token ${token}`)
      return new Response(`Invalid Authorization: token ${token}`, { status: 401 })
    })
    await expect(getGiteaUser(BASE, token, request)).rejects.toMatchObject({ status: 401,
      message: 'Gitea API 401 /user: Invalid Authorization: token [redacted]' })
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('reads statuses on every page and selects the latest record for each context', async () => {
    const calls = mockGitea(url => {
      const page = Number(url.searchParams.get('page'))
      expect(url.pathname).toContain('/commits/abc/statuses')
      if (page === 1) return Response.json(Array.from({ length: 50 }, (_, index) => ({ id: 100 - index, context: 'build', status: 'success' })))
      return Response.json([{ id: 25, context: 'lint', status: 'failure' }, { id: 3, context: 'build', status: 'failure' }])
    })
    const snapshot = await pullGiteaChecks(BASE, 'mock', REPO, 'abc')
    expect(snapshot.statuses).toEqual([{ context: 'build', state: 'success' }, { context: 'lint', state: 'failure' }])
    expect(calls.map(url => url.searchParams.get('page'))).toEqual(['1', '2'])
    expect(calls.every(url => url.searchParams.get('limit') === '50')).toBe(true)
  })

  it('uses timestamps and then ids to retain newer statuses regardless of response order', async () => {
    mockGitea(() => Response.json([
      { id: 4, context: 'build', status: 'failure', created_at: at(-120_000) },
      { id: 5, context: 'build', status: 'pending', created_at: at(-60_000) },
      { id: 6, context: 'build', status: 'success', created_at: at(-60_000) },
    ]))
    expect((await pullGiteaChecks(BASE, 'mock', REPO, 'abc')).statuses).toEqual([{ context: 'build', state: 'success' }])
  })

  it('retains issue-comment pagination and carries cancellation across status pages', async () => {
    const pages: string[] = []
    const comments = await listGiteaIssueComments(BASE, 'mock', REPO, 1, async input => {
      const page = new URL(String(input)).searchParams.get('page')!
      pages.push(page)
      return Response.json(page === '1' ? Array.from({ length: 50 }, (_, index) => ({ id: index + 1 })) : [{ id: 51 }])
    })
    expect(comments).toHaveLength(51)
    expect(pages).toEqual(['1', '2'])

    const controller = new AbortController()
    let statusPages = 0
    await expect(listGiteaCommitStatuses(BASE, 'mock', REPO, 'abc', async () => {
      statusPages += 1
      controller.abort()
      return Response.json(Array.from({ length: 50 }, (_, id) => ({ id, context: 'build', status: 'success' })))
    }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(statusPages).toBe(1)
  })
})

describe('Gitea model-facing cancellation', () => {
  const reads = [
    ['file', (commands: Commands) => readRepositoryPath(commands, 'src/a.ts', 'file')],
    ['directory', (commands: Commands) => readRepositoryPath(commands, 'src', 'directory')],
    ['issue', (commands: Commands) => readGithub(commands, 'github/issues/1')],
    ['comments', (commands: Commands) => readGithub(commands, 'github/issues/1/comments')],
    ['PR checks', (commands: Commands) => readGithub(commands, 'github/pulls/1/checks')],
    ['commit checks', (commands: Commands) => pullChecks(commands, 'abcdef1')],
    ['thread context', (commands: Commands) => githubThreadContext.read(commands,
      issueTrigger({ number: 1, title: 'Issue', body: 'Text', html_url: `${BASE}/${REPO}/issues/1`, created_at: at(-60_000), user: { login: 'alice' } },
        'bot', { provider: 'gitea', baseUrl: BASE, repository: REPO }), 'thread', undefined, {})],
  ] as const

  it.each(reads)('rejects an already cancelled %s read without issuing HTTP', async (_label, read) => {
    const h = harness(), controller = new AbortController()
    controller.abort()
    const fetch = vi.fn(() => { throw new Error('An aborted read must not fetch') })
    vi.stubGlobal('fetch', fetch)
    const commands = new Commands(() => h.ctx.deployment, {}, controller.signal)
    await expect(read(commands)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(reads)('cancels an in-flight %s read through Commands.withSignal', async (_label, read) => {
    const h = harness(), controller = new AbortController()
    let seen: AbortSignal | undefined
    mockGitea(async (_url, init) => {
      seen = init?.signal ?? undefined
      await new Promise<void>((_resolve, reject) => {
        if (seen?.aborted) reject(seen.reason)
        else seen?.addEventListener('abort', () => reject(seen?.reason), { once: true })
      })
      throw new Error('unreachable')
    })
    const pending = read(h.ctx.commands.withSignal(controller.signal))
    expect(seen).toBeDefined()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen?.aborted).toBe(true)
  })
})
