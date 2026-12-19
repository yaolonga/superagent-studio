import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ticket } from '../../src/core/index.ts'
import { pollGiteaRound } from '../../src/sources/repo/gitea/index.ts'
import { at, comment, harness, issue, mockGitea, notification, NOW, REPO, RETRIES, SCOPE, SINCE, thread } from './fixtures.ts'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('Gitea completed cursor boundaries', () => {
  it('keeps the notification window when cancellation arrives during the last received comment', async () => {
    const h = harness(), controller = new AbortController()
    h.state.set(SINCE, at(-3600_000))
    const calls = mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([notification(1), notification(2)])
      if (url.pathname.endsWith('/issues/1')) return Response.json(issue(1, at(-30 * 86400_000)))
      if (url.pathname.endsWith('/issues/1/comments')) return Response.json([comment(1, 1)])
      throw new Error(`Unexpected request ${url}`)
    })
    h.ctx.receive = vi.fn(async trigger => { h.received.push(trigger); controller.abort(); return 'stored' as const })
    await expect(pollGiteaRound(h.ctx, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.state.get(SINCE)).toBe(at(-3600_000))
    expect(h.state.has(RETRIES)).toBe(false)
    expect(calls.some(url => url.pathname.endsWith('/issues/2'))).toBe(false)
    expect(h.ctx.report).not.toHaveBeenCalled()

    h.ctx.receive = vi.fn(async trigger => { h.received.push(trigger); return 'stored' as const })
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([notification(2)])
      if (url.pathname.endsWith('/issues/2')) return Response.json(issue(2))
      if (url.pathname.endsWith('/comments')) return Response.json([comment(2, 2)])
      throw new Error(`Unexpected request ${url}`)
    })
    await pollGiteaRound(h.ctx)
    expect(h.received.some(trigger => trigger.meta.number === 2)).toBe(true)
  })

  it('does not complete an observation cursor when receive cancels after its final item', async () => {
    const h = harness({ observeIssues: true }), controller = new AbortController()
    const key = `gitea-stream:${SCOPE}:issues`
    h.state.set(key, { since: at(-120_000), started: { issues: at(-3600_000) } })
    mockGitea(url => Response.json(url.pathname.endsWith('/notifications') ? [] : [issue(1)]))
    h.ctx.receive = vi.fn(async () => { controller.abort(); return 'stored' as const })
    await expect(pollGiteaRound(h.ctx, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.state.get(key)).toEqual({ since: at(-120_000), started: { issues: at(-3600_000) } })
    expect(h.ctx.report).not.toHaveBeenCalled()
  })

  it('does not complete a subscribed discussion cursor after receive disables the source', async () => {
    const h = harness()
    h.threads.push(thread(1))
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/issues/1')) return Response.json(issue(1))
      return Response.json([comment(1, 1)])
    })
    h.ctx.receive = vi.fn(async () => { h.ctx.config = () => undefined; return 'stored' as const })
    await expect(pollGiteaRound(h.ctx)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.state.has(`gitea-thread-cursor:${SCOPE}:1`)).toBe(false)
    expect(h.ctx.report).not.toHaveBeenCalled()
  })

  it('propagates an inner lifecycle AbortError instead of persisting it as a notification retry', async () => {
    const h = harness()
    h.state.set(SINCE, at(-3600_000))
    mockGitea(url => Response.json(url.pathname.endsWith('/notifications') ? [notification(1)] : issue(1)))
    h.ctx.receive = vi.fn(async () => { throw new DOMException('Session stopped', 'AbortError') })
    await expect(pollGiteaRound(h.ctx)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.state.get(SINCE)).toBe(at(-3600_000))
    expect(h.state.has(RETRIES)).toBe(false)
  })

  it('does not ingest CI from a response that arrives after the Source was disabled', async () => {
    const h = harness({ observeCi: true }), key = `gitea-branch-ci:${SCOPE}`
    h.state.set(key, { branch: 'main', failures: [], revision: 3 })
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith(`/repos/${REPO}`)) return Response.json({ default_branch: 'main' })
      if (url.pathname.endsWith('/branches/main')) return Response.json({ commit: { id: 'abc' } })
      h.ctx.config = () => undefined
      return Response.json([{ id: 1, context: 'build', status: 'failure' }])
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.ctx.receive).not.toHaveBeenCalled()
    expect(h.state.get(key)).toEqual({ branch: 'main', failures: [], revision: 3 })
  })
})

describe('Gitea observation activation', () => {
  it('starts each observation kind when enabled instead of replaying the previous fourteen days', async () => {
    const h = harness({ observeIssues: true, observePulls: true, observeComments: true })
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/issues/comments')) return Response.json([comment(3, 1, at(-86400_000))])
      return Response.json([issue(1, at(-86400_000)), issue(2, at(-86400_000), true)])
    })
    await pollGiteaRound(h.ctx)
    expect(h.received).toEqual([])
    expect(h.state.get(`gitea-stream:${SCOPE}:issues`)).toMatchObject({ started: { issues: NOW, pulls: NOW } })
    expect(h.state.get(`gitea-stream:${SCOPE}:comments`)).toMatchObject({ started: { comments: NOW } })
  })

  it('preserves the running Issue baseline while newly enabled PRs and comments ignore earlier events', async () => {
    const h = harness({ observeIssues: true })
    mockGitea(() => Response.json([]))
    await pollGiteaRound(h.ctx)
    vi.setSystemTime(at(120_000))
    h.config.observePulls = true
    h.config.observeComments = true
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/issues/comments')) return Response.json([comment(3, 1, at(60_000))])
      return Response.json([issue(1, at(60_000)), issue(2, at(60_000), true)])
    })
    await pollGiteaRound(h.ctx)
    expect(h.received.map(trigger => trigger.meta.number)).toEqual([1])
    expect(h.state.get(`gitea-stream:${SCOPE}:issues`)).toMatchObject({ started: { issues: NOW, pulls: at(120_000) } })

    vi.setSystemTime(at(240_000))
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/issues/comments')) return Response.json([comment(4, 3, at(180_000))])
      return Response.json([issue(3, at(180_000), true)])
    })
    await pollGiteaRound(h.ctx)
    expect(h.received.some(trigger => trigger.meta.kind === 'pull' && trigger.meta.number === 3)).toBe(true)
    expect(h.received.some(trigger => trigger.meta.commentId === 4)).toBe(true)
  })

  it('drops only the disabled kind start time and establishes a fresh baseline when enabled again', async () => {
    const h = harness({ observeIssues: true, observePulls: true })
    mockGitea(() => Response.json([]))
    await pollGiteaRound(h.ctx)
    h.config.observeIssues = false
    vi.setSystemTime(at(120_000))
    await pollGiteaRound(h.ctx)
    expect(h.state.get(`gitea-stream:${SCOPE}:issues`)).toMatchObject({ started: { pulls: NOW } })
    h.config.observeIssues = true
    vi.setSystemTime(at(240_000))
    mockGitea(url => Response.json(url.pathname.endsWith('/notifications') ? [] : [issue(1, at(180_000)), issue(2, at(180_000), true)]))
    await pollGiteaRound(h.ctx)
    expect(h.received.map(trigger => trigger.meta.number)).toEqual([2])
  })

  it('resets the branch CI baseline while disabled but keeps monotonic trigger revisions', async () => {
    const h = harness(), key = `gitea-branch-ci:${SCOPE}`
    h.state.set(key, { branch: 'main', failures: ['old-check'], revision: 7 })
    let status = 'success'
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith(`/repos/${REPO}`)) return Response.json({ default_branch: 'main' })
      if (url.pathname.endsWith('/branches/main')) return Response.json({ commit: { id: 'abc' } })
      if (url.pathname.endsWith('/statuses')) return Response.json([{ id: 1, context: 'build', status }])
      throw new Error(`Unexpected request ${url}`)
    })
    await pollGiteaRound(h.ctx)
    expect(h.state.get(key)).toEqual({ revision: 7 })
    h.config.observeCi = true
    await pollGiteaRound(h.ctx)
    expect(h.received).toEqual([])
    status = 'failure'
    await pollGiteaRound(h.ctx)
    expect(h.received).toHaveLength(1)
    expect(h.received[0]?.meta).toMatchObject({ branch: 'main', revision: 8, failedChecks: ['build'] })
  })

  it('polls configured baseBranch for branch CI instead of repository default_branch', async () => {
    const h = harness({ observeCi: true, baseBranch: 'dev' })
    let status = 'success'
    const urls: string[] = []
    mockGitea(url => {
      urls.push(url.pathname)
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/branches/dev')) return Response.json({ commit: { id: 'dev-sha' } })
      if (url.pathname.endsWith('/statuses')) return Response.json([{ id: 1, context: 'build', status }])
      throw new Error(`Unexpected request ${url}`)
    })
    await pollGiteaRound(h.ctx)
    status = 'failure'
    await pollGiteaRound(h.ctx)
    expect(h.received).toHaveLength(1)
    expect(h.received[0]?.meta).toMatchObject({ branch: 'dev' })
    expect(urls.some(path => path.endsWith(`/repos/${REPO}`))).toBe(false)
  })
})

describe('Gitea independent read retries', () => {
  it('starts notifications at activation and retains that boundary across the first failed listing', async () => {
    const h = harness()
    let first = true
    const calls = mockGitea(url => {
      expect(url.pathname.endsWith('/notifications')).toBe(true)
      return first ? new Response('busy', { status: 503 }) : Response.json([])
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('busy')
    expect(h.state.get(SINCE)).toBe(NOW)
    first = false
    vi.setSystemTime(at(120_000))
    await pollGiteaRound(h.ctx)
    expect(calls.map(url => url.searchParams.get('since'))).toEqual([NOW, NOW])
  })

  it('continues past a 404 notification into other notifications, observations and discussions, then retries its original window', async () => {
    const h = harness({ observeIssues: true })
    h.threads.push(thread(4))
    h.state.set(SINCE, at(-3600_000))
    let first = true
    const calls = mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json(first ? [notification(1), notification(2)] : [])
      if (url.pathname.endsWith('/issues/1') && first) return new Response('private repo unavailable', { status: 404 })
      if (url.pathname.endsWith('/issues')) return Response.json(first ? [issue(3, NOW)] : [])
      const number = Number(/\/issues\/(\d+)/.exec(url.pathname)?.[1])
      if (url.pathname.endsWith('/comments')) return Response.json([comment(number, number)])
      return Response.json(issue(number))
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('Gitea reads failed')
    expect(h.received.map(trigger => trigger.meta.number)).toEqual(expect.arrayContaining([2, 3, 4]))
    expect(h.state.get(RETRIES)).toMatchObject({ 1: { since: at(-3600_000), attempts: 1 } })
    expect(h.state.get(SINCE)).toBe(at(-5000))
    expect(h.ctx.report).not.toHaveBeenCalled()
    first = false
    vi.setSystemTime(at(120_000))
    await pollGiteaRound(h.ctx)
    expect(h.state.get(RETRIES)).toEqual({})
    expect(h.received.some(trigger => trigger.meta.number === 1 && trigger.meta.commentId === 1)).toBe(true)
    expect(calls.filter(url => url.pathname.endsWith('/issues/1'))).toHaveLength(2)
    expect(h.ctx.report).toHaveBeenCalledWith('github', expect.objectContaining({ state: 'ready' }))
  })

  it('does not advance a failed notification listing, but retries remembered objects and polls other streams', async () => {
    const h = harness({ observeIssues: true })
    h.state.set(SINCE, at(-3600_000))
    h.state.set(RETRIES, { 1: { since: at(-3600_000), attempts: 1, failedAt: at(-120_000) } })
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return new Response('temporary error', { status: 500 })
      if (url.pathname.endsWith('/issues')) return Response.json([issue(2, NOW)])
      if (url.pathname.endsWith('/comments')) return Response.json([comment(1, 1)])
      return Response.json(issue(1))
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('Gitea reads failed')
    expect(h.state.get(SINCE)).toBe(at(-3600_000))
    expect(h.state.get(RETRIES)).toEqual({})
    expect(h.received.map(trigger => trigger.meta.number)).toEqual(expect.arrayContaining([1, 2]))
  })

  it('recovers persisted retries after a context restart even when the account-wide list no longer returns them', async () => {
    const h = harness()
    h.state.set(SINCE, at(-3600_000))
    mockGitea(url => url.pathname.endsWith('/notifications') ? Response.json([notification(1)]) : new Response('busy', { status: 503 }))
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('busy')
    const restored = harness()
    for (const [key, value] of h.state) restored.state.set(key, JSON.parse(JSON.stringify(value)))
    vi.setSystemTime(at(120_000))
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/comments')) return Response.json([comment(1, 1)])
      return Response.json(issue(1))
    })
    await pollGiteaRound(restored.ctx)
    expect(restored.received.some(trigger => trigger.meta.commentId === 1)).toBe(true)
    expect(restored.state.get(RETRIES)).toEqual({})
  })

  it('retires explicit 410 objects without treating temporary 404 objects as permanently gone', async () => {
    const h = harness()
    h.state.set(SINCE, at(-3600_000))
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([notification(1), notification(2)])
      return new Response('unavailable', { status: url.pathname.endsWith('/issues/1') ? 410 : 404 })
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('#2')
    expect(h.state.get(RETRIES)).toMatchObject({ 2: { since: at(-3600_000) } })
    expect(h.state.get(RETRIES)).not.toHaveProperty('1')
  })

  it('keeps a failing observation cursor while later items and the comment stream continue', async () => {
    const h = harness({ observeIssues: true, observeComments: true }), key = `gitea-stream:${SCOPE}:issues`
    h.state.set(key, { since: at(-120_000), started: { issues: at(-3600_000) } })
    h.state.set(`gitea-stream:${SCOPE}:comments`, { since: at(-120_000), started: { comments: at(-3600_000) } })
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/issues/comments')) return Response.json([comment(3, 3)])
      return Response.json([issue(1), issue(2)])
    })
    let reject = true
    h.ctx.receive = vi.fn(async trigger => {
      if (reject && trigger.meta.number === 1) throw new Error('temporary intake error')
      h.received.push(trigger)
      return 'stored' as const
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('temporary intake error')
    expect(h.received.map(trigger => trigger.meta.number)).toEqual([2, 3])
    expect(h.state.get(key)).toMatchObject({ since: at(-120_000) })
    reject = false
    vi.setSystemTime(at(120_000))
    await pollGiteaRound(h.ctx)
    expect(h.received.some(trigger => trigger.meta.number === 1)).toBe(true)
    expect(h.state.get(key)).toMatchObject({ since: at(115_000) })
  })

  it('retains an activation baseline across the first failed stream read', async () => {
    const h = harness({ observeIssues: true })
    let first = true
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      return first ? new Response('busy', { status: 503 }) : Response.json([issue(1, at(60_000))])
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('busy')
    first = false
    vi.setSystemTime(at(120_000))
    await pollGiteaRound(h.ctx)
    expect(h.received.map(trigger => trigger.meta.number)).toEqual([1])
  })

  it('polls other subscribed discussions after one fails and retains only the failing discussion cursor', async () => {
    const h = harness()
    h.threads.push(thread(1), thread(2))
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/issues/1')) return new Response('busy', { status: 503 })
      if (url.pathname.endsWith('/comments')) return Response.json([comment(2, 2)])
      return Response.json(issue(2))
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('thread #1')
    expect(h.state.has(`gitea-thread-cursor:${SCOPE}:1`)).toBe(false)
    expect(h.state.get(`gitea-thread-cursor:${SCOPE}:2`)).toBe(at(-5000))
    expect(h.threads[0]?.meta.pollError).toContain('busy')
    expect(h.received.some(trigger => trigger.meta.number === 2)).toBe(true)
  })

  it('continues polling other open PRs and does not commit a CI baseline after cancelled ingestion', async () => {
    const h = harness()
    h.tickets.push({ id: 'ticket', follows: [1, 2].map(number => ({ thread: thread(number).key, own: false })) } as Ticket)
    let failFirst = true, status = 'success'
    mockGitea(url => {
      if (url.pathname.endsWith('/notifications')) return Response.json([])
      if (url.pathname.endsWith('/pulls/1') && failFirst) return new Response('busy', { status: 503 })
      if (url.pathname.includes('/pulls/')) return Response.json({ number: 2, state: 'open', user: { login: 'alice' }, head: { sha: 'abc', ref: 'feature', repo: { full_name: REPO } } })
      if (url.pathname.endsWith('/statuses')) return Response.json([{ id: 1, context: 'build', status }])
      throw new Error(`Unexpected request ${url}`)
    })
    await expect(pollGiteaRound(h.ctx)).rejects.toThrow('PR #1')
    const baseline = [...h.state.entries()].find(([key]) => key.startsWith('gitea-ci:'))
    expect(baseline).toBeDefined()
    failFirst = false
    status = 'failure'
    const controller = new AbortController()
    h.ctx.receive = vi.fn(async () => { controller.abort(); return 'stored' as const })
    await expect(pollGiteaRound(h.ctx, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.state.get(baseline![0])).toEqual(baseline![1])
  })
})
