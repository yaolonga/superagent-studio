import { afterEach, expect, it, vi } from 'vitest'
import { MemoryRepositories, UserError, type ExecutionRepository, type Ticket } from '@superagent-studio/core'
import { needsReviewEvidence, readReviewEvidence, verifyReviewEvidence } from '../src/app/review-evidence.ts'
import type { ArtifactStore } from '@superagent-studio/agent-host/remote/artifacts/store'
import { Commands } from '../src/infra/commands.ts'
import { repoThreadId } from '../src/sources/repo/github/trigger.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { feishu, startRuntime } from './fixtures/host.ts'

const head = 'a'.repeat(40), base = 'b'.repeat(40), pushed = 'c'.repeat(40)
const patch = 'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n'
const repository = 'acme/widgets'
const origin = { provider: 'github', repository } as const
const pr = (sha = head, name = 'fix-regression') => ({ number: 42, state: 'open', head: { ref: `ticket/${name}-test`, sha, repo: { full_name: repository } },
  base: { sha: base, repo: { full_name: repository } }, html_url: 'https://github.com/acme/widgets/pull/42', user: { login: 'agent-bot', type: 'User' } })

function github(name?: string) {
  const data = { head, patch, check: 'success', secondHead: '', metadataReads: 0 }
  const gh = vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => {
    const path = args[1]
    if (path === `repos/${repository}/pulls/42`) {
      data.metadataReads++
      return pr(data.metadataReads === 2 && data.secondHead || data.head, name)
    }
    if (path === `repos/${repository}/commits/${data.head}/check-runs?per_page=100`) {
      return [{ check_runs: [{ name: 'build', status: 'completed', conclusion: data.check }] }]
    }
    if (path === `repos/${repository}/commits/${data.head}/statuses?per_page=100`) return [[]]
    throw new Error('Unexpected request')
  })
  const run = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
    if (args.join(' ') !== `api repos/${repository}/pulls/42 -H Accept: application/vnd.github.diff`) throw new Error('Unexpected command')
    return data.patch
  })
  return { data, gh, run }
}

function setup(repo: ExecutionRepository = origin) {
  const store = new MemoryRepositories()
  const trigger = feishu('1', 'fix login')
  store.triggers.save(trigger)
  const at = trigger.at
  const ticket: Ticket = {
    id: 'ticket', title: 'Fix login', createdAt: at, updatedAt: at, decisionId: 'decision', channels: [],
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'mention' }, actor: trigger.actor, scope: 'Fix login' },
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, acceptanceCriteria: ['Login works'],
    executionRoute: { targetId: 'remote', kind: 'hosted-agent', nodeId: 'node-a', policyVersion: 'v1', selectedBy: 'rule' },
    execution: { name: 'fix-regression', headBranch: 'ticket/fix-regression-test', directory: '/worker-private/checkout', assignment: 'Fix login', repositoryOrigin: repo },
    follows: [{ thread: `github:${repoThreadId(42, repo)}`, own: true }], inputs: [], undelivered: [],
    assignments: [{ id: 'a', state: 'running', createdAt: at, report: { state: 'ready', version: 'v1', summary: 'Checks passed', at,
      assignmentId: 'a', commitSha: head, pullNumber: 42, pullHead: head, coveredInputIds: ['i1'] } }],
  }
  store.tickets.save(ticket)
  const deployment = testDeployment({ provider: repo.provider, repository,
    ...(repo.provider === 'gitea' ? { gitea: { baseUrl: repo.baseUrl!, token: 'fixture-only', login: 'agent', noreply: '' } } : {}) })
  const host = { store, commands: new Commands(() => deployment, {}, new AbortController().signal) }
  return { host, ticket, read: () => readReviewEvidence(host, ticket.id, 'v1'),
    check: (fingerprint?: string) => verifyReviewEvidence(host, ticket.id, 'v1', fingerprint) }
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('requires intact artifacts bound to this assignment even when a report has no PR', async () => {
  const { host, ticket } = setup()
  delete ticket.follows
  const report = ticket.assignments[0]!.report!
  delete report.pullNumber
  delete report.pullHead
  delete report.commitSha
  report.artifactIds = ['screen']
  host.store.tickets.save(ticket)
  const item = { artifactId: 'screen', fileName: 'screen.png', size: 10, sha256: 'a'.repeat(64),
    ref: { scope: { ticketId: ticket.id, assignmentId: 'a' } } }
  let intact = true
  const artifacts = { published: () => item, verified: async () => intact ? item : undefined } as unknown as ArtifactStore
  const reviewer = { ...host, artifacts }
  expect(needsReviewEvidence(ticket)).toBe(true)
  const first = await readReviewEvidence(reviewer, ticket.id, 'v1')
  expect(first).toMatchObject({ problems: [], artifacts: [{ fileName: 'screen.png' }] })
  const approve = () => verifyReviewEvidence(reviewer, ticket.id, 'v1', first.fingerprint)
  await approve()
  intact = false
  await expect(approve()).rejects.toThrow(/damaged/)
  intact = true
  item.ref.scope.assignmentId = 'earlier-assignment'
  await expect(approve()).rejects.toThrow(/unavailable/)
})

it('reads a ticket-bound diff and checks from the configured GitHub repo, never from the remote checkout', async () => {
  const { read, check } = setup()
  const { gh, run } = github()
  const first = await read()
  expect(first).toMatchObject({ problems: [], warnings: [], coveredInputIds: ['i1'], acceptanceCriteria: ['Login works'], remote: true,
    commitSha: head, pull: { head, base, diff: patch, checks: { checks: [{ name: 'build', conclusion: 'success' }] } } })
  expect(JSON.stringify(first)).not.toContain('worker-private')
  expect(run).toHaveBeenCalledTimes(1)
  await expect(check()).rejects.toThrow(/fingerprint/)
  await check(first.fingerprint)
  expect(run).toHaveBeenCalledTimes(2)
  expect(gh).toHaveBeenCalledTimes(8)
})

it.each(['head', 'checks', 'diff beyond preview'] as const)('re-fetches evidence and refuses a change in %s while awaiting approval', async field => {
  const { read, check } = setup()
  const { data } = github()
  data.patch += '+'.repeat(70_000)
  const first = await read()
  expect(first.pull?.truncated).toBe(true)
  if (field === 'head') data.head = pushed
  else if (field === 'checks') data.check = 'failure'
  else data.patch += 'new tail'
  await expect(check(first.fingerprint)).rejects.toThrow(/changed|does not match/)
})

it('fingerprints only the ready version’s frozen checklist and detects changes to that evidence during review', async () => {
  const { host, ticket, read, check } = setup()
  const { run } = github()
  const report = ticket.assignments.at(-1)!.report!
  const item = { key: 'login', criterion: 1, requirement: 'Login works', status: 'done' as const, evidence: 'Login test passed' }
  report.coverage = [{ ...item }]
  ticket.coverage = { assignmentId: 'a', revision: 2, updatedAt: ticket.updatedAt, items: [{ ...item }] }
  host.store.tickets.save(ticket)
  const original = await read()
  expect(original.coverage).toEqual([item])
  ticket.coverage.revision = 3
  ticket.coverage.items = [{ ...item, status: 'blocked', evidence: 'A later issue' }]
  host.store.tickets.save(ticket)
  expect(await read()).toMatchObject({ coverage: [item], fingerprint: original.fingerprint })
  await check(original.fingerprint)
  report.coverage[0]!.evidence = 'A different test'
  host.store.tickets.save(ticket)
  await expect(check(original.fingerprint)).rejects.toThrow(/evidence changed/)
  run.mockImplementationOnce(async () => {
    report.coverage![0]!.evidence = 'Updated during the forge read'
    host.store.tickets.save(ticket)
    return patch
  })
  await expect(read()).rejects.toThrow(new UserError('reviewVersionStale'))
})

it('discards evidence when the PR changes during a read, and never treats a failed lookup as no CI', async () => {
  const { read, check } = setup()
  const { data, gh } = github()
  data.secondHead = pushed
  expect((await read()).problems.join(' ')).toMatch(/changed while reading/)
  gh.mockRejectedValue(new Error('/private/file and credentials'))
  const failed = await read()
  expect(failed.problems.join(' ')).toMatch(/Could not verify/)
  expect(JSON.stringify(failed)).not.toContain('private/file')
  await expect(check(failed.fingerprint)).rejects.toThrow(/Could not verify/)
})

it.each(['unknown', 'origin', 'thread', 'pr number'] as const)('refuses a mismatched %s before reading the forge', async kind => {
  const { host, ticket, read } = setup()
  const { gh, run } = github()
  if (kind === 'unknown') ticket.execution!.repositoryOrigin = null
  if (kind === 'origin') ticket.execution!.repositoryOrigin = { ...origin, repository: 'wrong/repo' }
  if (kind === 'thread') ticket.follows![0]!.thread = `github:${repoThreadId(42, { ...origin, repository: 'wrong/repo' })}`
  if (kind === 'pr number') ticket.assignments[0]!.report!.pullNumber = 43
  host.store.tickets.save(ticket)
  expect((await read()).problems.join(' ')).toMatch(/repository/)
  expect(gh).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it('holds missing artifacts or wrong commit claims and rejects stale reports even during asynchronous lookup', async () => {
  const { host, ticket, read } = setup()
  const { run } = github()
  const report = ticket.assignments[0]!.report!
  report.commitSha = pushed
  report.artifactIds = ['missing']
  host.store.tickets.save(ticket)
  expect((await read()).problems).toEqual([expect.stringMatching(/artifact/), expect.stringMatching(/commit_sha/)])
  run.mockImplementationOnce(async () => {
    report.version = 'v2'
    host.store.tickets.save(ticket)
    return patch
  })
  await expect(read()).rejects.toThrow(new UserError('reviewVersionStale'))
  await expect(read()).rejects.toThrow(new UserError('reviewVersionStale'))
})

it('keeps local PR and remote text-only reviews usable without mandatory forge approval', async () => {
  const { host, ticket, read } = setup()
  const { gh } = github()
  ticket.executionRoute!.nodeId = 'self'
  expect(needsReviewEvidence(ticket)).toBe(false)
  ticket.executionRoute!.nodeId = 'node-a'
  expect(needsReviewEvidence(ticket)).toBe(true)
  delete ticket.follows
  const report = ticket.assignments[0]!.report!
  delete report.pullNumber
  delete report.pullHead
  delete report.commitSha
  host.store.tickets.save(ticket)
  expect(needsReviewEvidence(ticket)).toBe(false)
  expect(await read()).toMatchObject({ problems: [], warnings: [] })
  expect(gh).not.toHaveBeenCalled()
})

it('keeps old remote PRs without a commit unapprovable, including closed tickets, without changing their state', async () => {
  const { host, ticket, read, check } = setup()
  github()
  const report = ticket.assignments[0]!.report!
  delete report.commitSha
  delete report.pullHead
  delete report.pullNumber
  host.store.tickets.save(ticket)
  const open = await read()
  expect(open.problems.join(' ')).toMatch(/Reject.*commit_sha.*pr_number/)
  await expect(check(open.fingerprint)).rejects.toThrow(/commit_sha/)
  ticket.ended = { at: ticket.updatedAt, by: 'executor', outcome: 'merged' }
  ticket.follows![0]!.closed = { at: ticket.updatedAt, outcome: 'merged' }
  host.store.tickets.save(ticket)
  const closed = await read()
  await expect(check(closed.fingerprint)).rejects.toThrow(/closed.*commit_sha/)
  expect(host.store.tickets.get(ticket.id)).toEqual(ticket)
  delete report.version
  expect(needsReviewEvidence(ticket)).toBe(true)
  delete ticket.ended
  ticket.assignments[0]!.createdAt = new Date(Date.parse(ticket.updatedAt) + 1).toISOString()
  expect(needsReviewEvidence(ticket)).toBe(false)
})

it('requires a verified head on report, restricts evidence to the main session, then rechecks the exact page before approval', async () => {
  const h = await startRuntime(store => {
    const settings = store.settings()
    store.saveSettings({ ...settings, executor: { ...settings.executor, reviewGate: true } })
  })
  try {
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
    const { store, masterId } = h.runtime
    store.tickets.save({ ...ticket, executionRoute: { targetId: 'remote', kind: 'hosted-agent', nodeId: 'node-a', policyVersion: 'v1', selectedBy: 'rule' },
      execution: { ...ticket.execution!, headBranch: 'ticket/' + ticket.execution!.name + '-test' } })
    const { data, run } = github(ticket.execution!.name)
    const coverage = [{ key: 'login', requirement: 'Login works', status: 'done', evidence: 'Regression test passed' }]
    const submit = (commit?: string) => h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Fixed', pr_number: 42,
      commit_sha: commit, coverage_revision: 0, coverage })
    await expect(submit()).rejects.toThrow(/commit_sha/)
    await expect(submit(pushed)).rejects.toThrow(/does not match/)
    expect(store.tickets.get(ticket.id)!.review).toBeUndefined()
    await submit(head)
    const current = () => store.tickets.get(ticket.id)!
    const report = current().assignments.at(-1)!.report!
    expect(report).toMatchObject({ pullNumber: 42, pullHead: head, commitSha: head, coverage })
    const resource = `ticket/${ticket.id}/review/${report.version}`
    const page = (offset = 0) => h.runTool(masterId, 'orchestrator_read', { resource, offset, limit: 128 })
    const approve = (fingerprint: unknown) => h.runTool(masterId, 'orchestrator_ticket_review', { ticket_id: ticket.id,
      decision: 'approve', report_version: report.version, evidence_fingerprint: fingerprint })
    await expect(h.runTool(sessionId, 'orchestrator_read', { resource })).rejects.toThrow(/main Session/)
    await expect(approve('unseen')).rejects.toThrow(/evidence_fingerprint/)
    await expect(page(128)).rejects.toThrow(/offset 0/)
    expect(await h.runTool(masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}/result` })).toMatchObject({ evidence: resource, evidence_required: true })
    run.mockClear()
    const first = await page()
    expect(first).toMatchObject({ next_offset: 128, problems: [], warnings: [] })
    let body = String(first.text), offset = first.next_offset
    while (typeof offset === 'number') {
      const next = await page(offset)
      expect(next.evidence_fingerprint).toBe(first.evidence_fingerprint)
      body += next.text
      offset = next.next_offset
    }
    expect(JSON.parse(body)).toMatchObject({ coverage, fingerprint: first.evidence_fingerprint })
    expect(run).toHaveBeenCalledTimes(1)
    data.patch += '+another change\n'
    await expect(approve(first.evidence_fingerprint)).rejects.toThrow(/changed/)
    expect(current().review?.state).toBe('pending')
    const refreshed = (await page()).evidence_fingerprint
    // A panel policy change while the forge is answering must win over the earlier tool permission check.
    const original = store.settings()
    run.mockImplementationOnce(async () => {
      store.saveSettings({ ...original, executor: { ...original.executor, manualReviewOnly: true } })
      return data.patch
    })
    await expect(approve(refreshed)).rejects.toMatchObject({ code: 'panelOnlyReview' })
    expect(current().review?.state).toBe('pending')
    expect(current().reportReviews).toBeUndefined()
    store.saveSettings(original)
    await approve(refreshed)
    expect(current().review).toMatchObject({ state: 'approved', reviewer: 'main', reportVersion: report.version, evidenceFingerprint: refreshed })
    expect(current().reportReviews).toEqual([current().review])
  } finally { await h.stop() }
})

it('keeps routing available in manual mode and resumes delivery once after a person approves an open PR', async () => {
  const h = await startRuntime(store => {
    const settings = store.settings()
    store.saveSettings({ ...settings, executor: { ...settings.executor, manualReviewOnly: true } })
  })
  try {
    const { ticket, sessionId } = await h.acceptedTicket(feishu('3', '@bot 核对登录'))
    const { store, masterId, engine } = h.runtime
    engine.bindThread(ticket.id, { source: 'github', id: '42' }, true)
    await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'PR ready' })
    await h.runtime.idle()
    const current = () => store.tickets.get(ticket.id)!
    const version = current().review!.reportVersion!
    const args = { ticket_id: ticket.id, decision: 'approve', report_version: version }
    const tool = 'orchestrator_ticket_review'
    expect(h.tools.get(sessionId)?.has(tool)).toBe(false)
    expect(await h.runTool(masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}/result` })).toMatchObject({ manual_review_only: true })
    await expect(h.runTool(masterId, tool, { ...args, reviewer: 'panel' })).rejects.toThrow(/reviewer/)
    for (const decision of ['approve', 'reject']) {
      await expect(h.runTool(masterId, tool, { ...args, decision, note: 'Try again' })).rejects.toMatchObject({ code: 'panelOnlyReview' })
    }
    expect(current().review).toMatchObject({ state: 'pending' })
    expect(current().reportReviews).toBeUndefined()
    const detail = () => h.api('GET', `tickets/${ticket.id}`)
    expect(await detail()).toMatchObject({ status: 200, body: { manualReviewOnly: true, actions: { review: true }, stage: 'person', action: 'review' } })
    expect(await h.api('GET', 'overview')).toMatchObject({ status: 200, body: { person: [{ id: ticket.id, action: 'review' }] } })
    const approve = () => h.api('POST', `tickets/${ticket.id}/review`, { decision: 'approve', reportVersion: version })
    const statuses = (await Promise.all([approve(), approve()])).map(result => result.status).sort()
    expect(statuses).toEqual([200, 400])
    await h.runtime.idle()
    expect(current().ended).toBeUndefined()
    expect(current().reportReviews).toEqual([{ state: 'approved', reviewer: 'panel', at: expect.any(String), reportVersion: version }])
    expect(await detail()).toMatchObject({ status: 200, body: { reportReviews: [current().review] } })
    const notices = h.relays(masterId).filter(item => item.kind === 'worker_report' && item.report_version === version)
    expect(notices).toHaveLength(2)
    expect(notices[0]).toMatchObject({ review_pending: true })
    expect(notices[1]).toMatchObject({ ticket: { review: current().review } })
    expect(store.receipts.forTicket(ticket.id).filter(item => item.kind === 'reply')).toHaveLength(0)
  } finally { await h.stop() }
})

it('lets the main session reject an unversioned remote PR for rework, never approve it', async () => {
  const h = await startRuntime()
  try {
    const { ticket } = await h.acceptedTicket(feishu('2', '@bot 验证登录'))
    const { store, masterId } = h.runtime
    ticket.executionRoute = { targetId: 'remote', kind: 'hosted-agent', nodeId: 'node-a', policyVersion: 'v1', selectedBy: 'rule' }
    ticket.assignments.at(-1)!.report = { state: 'ready', at: ticket.updatedAt, summary: 'Legacy PR' }
    ticket.follows = [{ thread: `github:${repoThreadId(42, origin)}`, own: true }]
    ticket.review = { state: 'pending', at: ticket.updatedAt }
    store.tickets.save(ticket)
    const review = (decision: string, note?: string) => h.runTool(masterId, 'orchestrator_ticket_review', { ticket_id: ticket.id, decision, note })
    await expect(review('approve')).rejects.toThrow(/Reject.*commit_sha.*pr_number/)
    expect(store.tickets.get(ticket.id)?.review?.state).toBe('pending')
    await review('reject', 'Report a fresh commit_sha and pr_number')
    expect(store.tickets.get(ticket.id)?.review?.state).toBe('rejected')
  } finally { await h.stop() }
})

it('requests Gitea .diff and statuses with the configured account, no redirects or GitHub fallback', async () => {
  const baseUrl = 'https://gitea.test/team'
  const { read } = setup({ provider: 'gitea', baseUrl, repository })
  const { gh, run } = github()
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('Authorization')).toBe('token fixture-only')
    expect(init.redirect).toBe('error')
    const prefix = `${baseUrl}/api/v1/repos/${repository}`
    if (url === `${prefix}/pulls/42`) return Response.json(pr())
    if (url === `${prefix}/pulls/42.diff`) return new Response(patch)
    if (url === `${prefix}/commits/${head}/statuses?limit=50&page=1`) return Response.json([])
    throw new Error('Unexpected path')
  })
  vi.stubGlobal('fetch', fetchMock)
  const evidence = await read()
  expect(evidence).toMatchObject({ problems: [], warnings: [expect.stringMatching(/No checks/)], pull: { head, base, diff: patch } })
  expect(JSON.stringify(evidence)).not.toContain('fixture-only')
  expect(gh).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})
