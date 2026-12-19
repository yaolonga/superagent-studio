import { afterEach, describe, expect, it, vi } from 'vitest'
import { Commands, CliError } from '../src/infra/commands.ts'
import type { Deployment } from '../src/deployment.ts'
import { createForgeChangePort, ForgeChangeError } from '../src/sources/repo/change-port.ts'
import { GithubChangePort } from '../src/sources/repo/changes/github.ts'
import { GiteaChangePort } from '../src/sources/repo/changes/gitea.ts'
import { updateGiteaPull } from '../src/sources/repo/gitea/client.ts'

const SHA = 'a'.repeat(40), OTHER_SHA = 'b'.repeat(40), REPO = 'team/repo', ACTOR = 'profile-bot'
const HEAD = 'ticket/0123456789abcdef/worker', BASE = 'main'
const input = { head: HEAD, base: BASE, headSha: SHA, title: 'Implement feature', body: 'Tested change' }
const deployment = (provider: 'github' | 'gitea' = 'github') => ({
  provider, repository: REPO, github: { cli: 'gh', login: ACTOR, noreply: 'bot@example.test' },
  ...(provider === 'gitea' ? { gitea: { baseUrl: 'https://forge.example.test', token: 'control-plane-test-secret', login: ACTOR } } : {}),
}) as Deployment
const pull = () => ({
  id: 10, number: 10, title: input.title, body: input.body, user: { id: 7, login: ACTOR }, state: 'open', merged: false,
  html_url: 'https://forge.example.test/team/repo/pulls/10', created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-18T00:00:00Z',
  head: { ref: HEAD, sha: SHA, repo: { full_name: REPO } }, base: { ref: BASE, sha: OTHER_SHA, repo: { full_name: REPO } },
})
type Pull = ReturnType<typeof pull>
type Comment = { id: number; body: string; user: { id: number; login: string }; in_reply_to_id?: number; created_at: string }
const field = (args: string[], key: string) => args.find(arg => arg.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''

function github() {
  const state = {
    pulls: [] as Pull[], issueComments: [] as Comment[], reviewComments: [] as Comment[], actor: ACTOR, branchSha: SHA, missingBranch: false,
    invalidPull: false, writes: [] as string[], threadPr: 10, threadRepo: REPO, threadId: 'thread-1', resolved: false, canResolve: true,
    onUser: () => {},
  }
  class TestCommands extends Commands {
    override withSignal(signal?: AbortSignal): Commands {
      return signal ? new TestCommands(() => deployment(), {}, AbortSignal.any([this.signal, signal])) : this
    }
    override async gh<T>(args: string[]): Promise<T> {
      const path = args[1]!, post = args.includes('POST'), patch = args.includes('PATCH')
      let result: unknown
      if (path === 'user') { state.onUser(); result = { login: state.actor } }
      else if (path === 'graphql') {
        const query = field(args, 'query')
        if (query.startsWith('mutation')) {
          state.writes.push('resolve'); state.resolved = true
          result = { data: { resolveReviewThread: { thread: { id: state.threadId, isResolved: true } } } }
        } else result = { data: { node: { id: state.threadId, isResolved: state.resolved, viewerCanResolve: state.canResolve, pullRequest: { number: state.threadPr, repository: { nameWithOwner: state.threadRepo } } } } }
      } else if (path === `repos/${REPO}`) result = { default_branch: BASE }
      else if (path.startsWith(`repos/${REPO}/branches/`)) {
        if (state.missingBranch) throw new CliError('not found', 404)
        result = { name: HEAD, commit: { sha: state.branchSha } }
      } else if (path === `repos/${REPO}/pulls?state=open&per_page=100`) result = [state.invalidPull ? [...state.pulls, { unknown: true }] : state.pulls]
      else if (path === `repos/${REPO}/pulls` && post) {
        state.writes.push('create'); const pr = pull(); state.pulls.push(pr); result = pr
      } else if (path === `repos/${REPO}/pulls/10` && patch) {
        state.writes.push('update')
        let pr = state.pulls.find(item => item.number === 10)
        if (!pr) { pr = pull(); state.pulls.push(pr) }
        if (args.some(arg => arg.startsWith('title='))) pr.title = field(args, 'title')
        if (args.some(arg => arg.startsWith('body='))) pr.body = field(args, 'body')
        result = pr
      } else if (path === `repos/${REPO}/pulls/10`) result = state.pulls.find(pr => pr.number === 10) ?? pull()
      else if (path.includes('/check-runs')) result = [{ check_runs: [] }]
      else if (path.includes('/statuses?')) result = [[]]
      else if (path.endsWith('/issues/10/comments?per_page=100')) result = [state.issueComments]
      else if (path.endsWith('/pulls/10/comments?per_page=100')) result = [state.reviewComments]
      else if (post && (path.endsWith('/issues/10/comments') || path.endsWith('/pulls/10/comments/21/replies'))) {
        const reply = path.endsWith('/replies')
        state.writes.push(reply ? 'reply' : 'comment')
        const comment: Comment = { id: 30, body: field(args, 'body'), user: { id: 7, login: ACTOR }, created_at: '2026-12-18T00:00:00Z', ...(reply ? { in_reply_to_id: 21 } : {}) }
        ;(reply ? state.reviewComments : state.issueComments).push(comment); result = comment
      } else throw new Error(`Unexpected GitHub fixture route: ${path}`)
      return result as T
    }
  }
  const commands = new TestCommands(() => deployment(), {}, new AbortController().signal)
  return { state, commands, port: new GithubChangePort(commands) }
}

function gitea() {
  const state = { pulls: [] as Pull[], comments: [] as Comment[], actor: ACTOR, branchSha: SHA, missingBranch: false, writes: [] as string[], requests: [] as string[], onUser: () => {} }
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace('/api/v1', ''), post = init?.method === 'POST', patch = init?.method === 'PATCH'
    state.requests.push(path)
    let data: unknown
    if (path === '/user') { state.onUser(); data = { id: 7, login: state.actor } }
    else if (path === `/repos/${REPO}`) data = { full_name: REPO, default_branch: BASE }
    else if (path.startsWith(`/repos/${REPO}/branches/`)) {
      if (state.missingBranch) return Response.json({ message: 'Not found' }, { status: 404 })
      data = { name: HEAD, commit: { id: state.branchSha } }
    } else if (path === `/repos/${REPO}/pulls` && !post) data = state.pulls
    else if (path === `/repos/${REPO}/pulls` && post) { state.writes.push('create'); const pr = pull(); state.pulls.push(pr); data = pr }
    else if (path === `/repos/${REPO}/pulls/10` && patch) {
      state.writes.push('update')
      const body = JSON.parse(String(init?.body)) as { title?: string; body?: string }
      let pr = state.pulls.find(item => item.number === 10)
      if (!pr) { pr = pull(); state.pulls.push(pr) }
      if (body.title !== undefined) pr.title = body.title
      if (body.body !== undefined) pr.body = body.body
      data = pr
    } else if (path === `/repos/${REPO}/pulls/10`) data = state.pulls.find(pr => pr.number === 10) ?? pull()
    else if (path.includes('/statuses')) data = []
    else if (path === `/repos/${REPO}/issues/10/comments` && !post) data = state.comments
    else if (path === `/repos/${REPO}/issues/10/comments` && post) {
      state.writes.push('comment')
      const { body } = JSON.parse(String(init?.body)) as { body: string }
      const comment = { id: 30, body, user: { id: 7, login: ACTOR }, created_at: '2026-12-18T00:00:00Z' }
      state.comments.push(comment); data = comment
    } else throw new Error(`Unexpected Gitea fixture route: ${path}`)
    return Response.json(data)
  })
  vi.stubGlobal('fetch', transport)
  const commands = new Commands(() => deployment('gitea'), {}, new AbortController().signal)
  return { state, commands, transport, port: new GiteaChangePort(commands) }
}

afterEach(() => vi.unstubAllGlobals())

describe('ForgeChangePort provider contract', () => {
  for (const [name, setup] of [['GitHub', github], ['Gitea', gitea]] as const) {
    describe(name, () => {
      it('reads a default branch, branch head and normalized PR/checks', async () => {
        const { port } = setup()
        expect(await port.getDefaultBranch()).toBe(BASE)
        expect(await port.inspectRemoteBranch(HEAD)).toEqual({ exists: true, sha: SHA })
        expect(await port.inspectPull({ prNumber: 10 })).toMatchObject({ repository: REPO, pr_number: 10, head: HEAD, head_sha: SHA, base: BASE, author: ACTOR, checks: { head: SHA, checks: [], statuses: [] } })
      })

      it('creates once with the configured control-plane actor and adopts on a retry', async () => {
        const { port, state } = setup()
        expect(await port.createOrAdoptPull(input)).toMatchObject({ state: 'created', actor: ACTOR, pr_number: 10, head_sha: SHA })
        expect(await port.createOrAdoptPull(input)).toMatchObject({ state: 'adopted', pr_number: 10 })
        expect(state.writes).toEqual(['create'])
      })

      it('adopts only an exact same-repository, same-actor, same-SHA open PR', async () => {
        const { port, state } = setup(); state.pulls.push(pull())
        expect(await port.createOrAdoptPull(input)).toMatchObject({ state: 'adopted' })
        expect(state.writes).toEqual([])
      })

      it.each(['missing', 'different'] as const)('rejects a %s remote head without mutation', async kind => {
        const { port, state } = setup(); state.missingBranch = kind === 'missing'; state.branchSha = OTHER_SHA
        await expect(port.createOrAdoptPull(input)).rejects.toMatchObject({ code: 'REMOTE_HEAD_MISMATCH' })
        expect(state.writes).toEqual([])
      })

      it.each(['sha', 'actor', 'fork'] as const)('rejects an existing conflicting %s PR without creating another', async kind => {
        const { port, state } = setup(), pr = pull()
        if (kind === 'sha') pr.head.sha = OTHER_SHA
        if (kind === 'actor') pr.user.login = 'other-account'
        if (kind === 'fork') pr.head.repo.full_name = 'fork/repo'
        state.pulls.push(pr)
        await expect(port.createOrAdoptPull(input)).rejects.toBeInstanceOf(ForgeChangeError)
        expect(state.writes).toEqual([])
      })

      it('checks the actual API identity before creating a PR', async () => {
        const { port, state } = setup(); state.actor = 'wrong-configured-login'
        await expect(port.createOrAdoptPull(input)).rejects.toMatchObject({ code: 'FORGE_ACTOR_MISMATCH' })
        expect(state.writes).toEqual([])
      })

      it('rechecks fencing after awaited authentication and immediately before POST', async () => {
        const { port, state } = setup(); let current = true
        state.onUser = () => { current = false }
        await expect(port.createOrAdoptPull({ ...input, beforeWrite: () => { if (!current) throw new Error('stale fence') } })).rejects.toThrow('stale fence')
        expect(state.writes).toEqual([])
      })

      it('aborted calls cannot create a PR', async () => {
        const { port, state } = setup(), controller = new AbortController()
        state.onUser = () => controller.abort()
        await expect(port.createOrAdoptPull(input, controller.signal)).rejects.toThrow()
        expect(state.writes).toEqual([])
      })

      it('rejects unsafe refs before doing any writes', async () => {
        const { port, state } = setup()
        await expect(port.createOrAdoptPull({ ...input, head: 'ticket/a/../worker' })).rejects.toMatchObject({ code: 'INVALID_HEAD_REF' })
        expect(state.writes).toEqual([])
      })

      it('comment retries reuse a marker and reject changed content for the same key', async () => {
        const { port, state } = setup(), comment = { prNumber: 10, body: 'Updated tests', idempotencyKey: 'retry-1' }
        expect(await port.commentPull(comment)).toMatchObject({ state: 'created', comment_id: '30' })
        expect(await port.commentPull(comment)).toMatchObject({ state: 'existing', comment_id: '30' })
        await expect(port.commentPull({ ...comment, body: 'Changed content' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
        expect(state.writes).toEqual(['comment'])
      })

      it('fences comment writes after all awaited reads', async () => {
        const { port, state } = setup(); let current = true
        state.onUser = () => { current = false }
        await expect(port.commentPull({ prNumber: 10, body: 'Review fixed', idempotencyKey: 'key', beforeWrite: () => { if (!current) throw new Error('stale fence') } })).rejects.toThrow('stale fence')
        expect(state.writes).toEqual([])
      })

      it('updates title and/or body of an open actor-authored PR', async () => {
        const { port, state } = setup(); state.pulls.push(pull())
        expect(await port.updatePull({ prNumber: 10, title: 'Updated title', body: 'Updated body' }))
          .toMatchObject({ pr_number: 10, title: 'Updated title', updated: true })
        expect(await port.updatePull({ prNumber: 10, body: 'Refreshed Before/After screenshots' }))
          .toMatchObject({ pr_number: 10, title: 'Updated title', updated: true })
        expect(state.pulls[0]).toMatchObject({ title: 'Updated title', body: 'Refreshed Before/After screenshots' })
        expect(state.writes).toEqual(['update', 'update'])
      })

      it('rejects empty, closed, merged, or non-owned PR updates without mutation', async () => {
        const empty = setup()
        await expect(empty.port.updatePull({ prNumber: 10 })).rejects.toMatchObject({ code: 'INVALID_PR_UPDATE' })
        expect(empty.state.writes).toEqual([])

        const closed = setup(); closed.state.pulls.push({ ...pull(), state: 'closed' })
        await expect(closed.port.updatePull({ prNumber: 10, body: 'Edit' })).rejects.toMatchObject({ code: 'PR_CONFLICT' })
        expect(closed.state.writes).toEqual([])

        const merged = setup(); merged.state.pulls.push({ ...pull(), merged: true })
        await expect(merged.port.updatePull({ prNumber: 10, body: 'Edit' })).rejects.toMatchObject({ code: 'PR_CONFLICT' })
        expect(merged.state.writes).toEqual([])

        const human = setup(); human.state.pulls.push({ ...pull(), user: { id: 99, login: 'human-author' } })
        await expect(human.port.updatePull({ prNumber: 10, body: 'Edit' })).rejects.toMatchObject({ code: 'PR_IDENTITY_MISMATCH' })
        expect(human.state.writes).toEqual([])

        const fork = setup(); fork.state.pulls.push({ ...pull(), head: { ref: HEAD, sha: SHA, repo: { full_name: 'fork/repo' } } })
        await expect(fork.port.updatePull({ prNumber: 10, body: 'Edit' })).rejects.toMatchObject({ code: 'PR_IDENTITY_MISMATCH' })
        expect(fork.state.writes).toEqual([])
      })

      it('fences PR metadata updates after awaited reads', async () => {
        const { port, state } = setup(); let current = true
        state.onUser = () => { current = false }
        await expect(port.updatePull({ prNumber: 10, title: 'Revised', beforeWrite: () => { if (!current) throw new Error('stale fence') } })).rejects.toThrow('stale fence')
        expect(state.writes).toEqual([])
      })
    })
  }
})

describe('GitHub review control', () => {
  const root = (): Comment => ({ id: 21, body: 'Please fix this', user: { id: 8, login: 'reviewer' }, created_at: '2026-12-18T00:00:00Z' })
  const reply = { prNumber: 10, threadRootCommentId: '21', body: 'Fixed', idempotencyKey: 'reply-key' }

  it('rejects invalid list items instead of silently skipping ownership conflicts', async () => {
    const { port, state } = github(); state.invalidPull = true
    await expect(port.createOrAdoptPull(input)).rejects.toMatchObject({ code: 'INVALID_FORGE_RESPONSE' })
    expect(state.writes).toEqual([])
  })

  it('replies only to a root in the current PR and retries without a duplicate', async () => {
    const { port, state } = github(); state.reviewComments.push(root())
    expect(await port.replyReview(reply)).toMatchObject({ state: 'created' })
    expect(await port.replyReview(reply)).toMatchObject({ state: 'existing' })
    expect(state.writes).toEqual(['reply'])
  })

  it('rejects missing roots or replies-to-replies', async () => {
    const { port, state } = github()
    await expect(port.replyReview(reply)).rejects.toMatchObject({ code: 'REVIEW_COMMENT_NOT_IN_PR' })
    state.reviewComments.push({ ...root(), in_reply_to_id: 99 })
    await expect(port.replyReview(reply)).rejects.toMatchObject({ code: 'REVIEW_COMMENT_NOT_IN_PR' })
    expect(state.writes).toEqual([])
  })

  it('fences review replies immediately before POST', async () => {
    const { port, state } = github(); state.reviewComments.push(root()); let current = true
    state.onUser = () => { current = false }
    await expect(port.replyReview({ ...reply, beforeWrite: () => { if (!current) throw new Error('stale') } })).rejects.toThrow('stale')
    expect(state.writes).toEqual([])
  })

  it('resolves a verified GraphQL thread and returns an idempotent success', async () => {
    const { port, state } = github(), target = { prNumber: 10, threadId: 'thread-1' }
    expect(await port.resolveReviewThread(target)).toMatchObject({ resolved: true })
    expect(await port.resolveReviewThread(target)).toMatchObject({ resolved: true })
    expect(state.writes).toEqual(['resolve'])
  })

  it.each(['pr', 'repo', 'id', 'permission'] as const)('rejects a thread with mismatched %s', async kind => {
    const { port, state } = github()
    if (kind === 'pr') state.threadPr = 11
    if (kind === 'repo') state.threadRepo = 'other/repo'
    if (kind === 'id') state.threadId = 'other-thread'
    if (kind === 'permission') state.canResolve = false
    await expect(port.resolveReviewThread({ prNumber: 10, threadId: 'thread-1' })).rejects.toBeInstanceOf(ForgeChangeError)
    expect(state.writes).toEqual([])
  })

  it('fences GraphQL mutation after identity reads', async () => {
    const { port, state } = github(); let current = true; state.onUser = () => { current = false }
    await expect(port.resolveReviewThread({ prNumber: 10, threadId: 'thread-1', beforeWrite: () => { if (!current) throw new Error('stale') } })).rejects.toThrow('stale')
    expect(state.writes).toEqual([])
  })

  it('allows commenting, replying, and resolving review threads on a human-authored source PR targeting this repo', async () => {
    const gh = github()
    const humanPull = { ...pull(), user: { id: 99, login: 'human-author' }, head: { ref: 'feature', sha: SHA, repo: { full_name: 'human-author/repo' } } }
    gh.state.pulls.push(humanPull)
    gh.state.reviewComments.push({ id: 21, body: 'Please fix', user: { id: 2, login: 'reviewer' }, created_at: '2026-12-18T00:00:00Z' })
    expect(await gh.port.commentPull({ prNumber: 10, body: 'Addressed', idempotencyKey: 'c-1' })).toMatchObject({ state: 'created' })
    expect(await gh.port.replyReview({ prNumber: 10, threadRootCommentId: '21', body: 'Fixed', idempotencyKey: 'r-1' })).toMatchObject({ state: 'created' })
    expect(await gh.port.resolveReviewThread({ prNumber: 10, threadId: 'thread-1' })).toMatchObject({ resolved: true })

    const gt = gitea()
    gt.state.pulls.push(humanPull)
    expect(await gt.port.commentPull({ prNumber: 10, body: 'Addressed', idempotencyKey: 'c-1' })).toMatchObject({ state: 'created' })

    const wrongBase = github()
    wrongBase.state.pulls.push({ ...humanPull, base: { ref: BASE, sha: OTHER_SHA, repo: { full_name: 'other/repo' } } })
    await expect(wrongBase.port.commentPull({ prNumber: 10, body: 'Addressed', idempotencyKey: 'c-1' })).rejects.toMatchObject({ code: 'PR_IDENTITY_MISMATCH' })
  })
})

describe('Gitea capability negotiation and provider selection', () => {
  it('keeps the metadata-update helper from changing state or base', async () => {
    const transport = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(pull()))
    const changes = { title: 'Revised title', body: 'Updated details', state: 'closed', base: 'unexpected' }
    await updateGiteaPull('https://forge.example.test', 'control-token', REPO, 10, changes, transport)
    expect(transport.mock.calls[0]?.[0]).toBe(`https://forge.example.test/api/v1/repos/${REPO}/pulls/10`)
    expect(transport.mock.calls[0]?.[1]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ title: changes.title, body: changes.body }) })
  })

  it('never translates unsupported review operations or draft creation into an ordinary comment', async () => {
    const { port, state } = gitea()
    await expect(port.replyReview({ prNumber: 10, threadRootCommentId: '21', body: 'Fixed', idempotencyKey: 'key' })).rejects.toMatchObject({ executionError: { code: 'UNSUPPORTED_CAPABILITY', retryable: false } })
    await expect(port.resolveReviewThread({ prNumber: 10, threadId: 'thread' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
    await expect(port.createOrAdoptPull({ ...input, draft: true })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
    expect(state.requests).toEqual([])
    expect(port.capabilities()).toMatchObject({ createPull: true, updatePull: true, commentPull: true, replyReview: false, resolveReviewThread: false })
  })

  it('routes by configured deployment, with GitHub as the legacy default', () => {
    const gh = github(), gt = gitea()
    expect(createForgeChangePort({ commands: gh.commands, deployment: gh.commands.deployment })).toBeInstanceOf(GithubChangePort)
    expect(createForgeChangePort({ commands: gt.commands, deployment: gt.commands.deployment })).toBeInstanceOf(GiteaChangePort)
  })
})
