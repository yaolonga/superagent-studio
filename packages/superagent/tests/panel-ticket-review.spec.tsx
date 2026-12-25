// @vitest-environment jsdom
import { act } from 'react'
import { expect, it } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { en, zh } from '../src/client/locales.ts'
import { all, at, click, mount, remount, settle, text, type, usePanel } from './fixtures/panel.tsx'
import { server, trigger } from './fixtures/panel-server.ts'

usePanel()
type Evidence = ApiResponse<'GET tickets/:id/review/:version'>
function evidence(version: string): Evidence {
  const head = 'a'.repeat(40)
  return {
    ticketId: 't1', reportVersion: version, fingerprint: `fingerprint-${version}`, summary: 'Login fixed', remote: true,
    acceptanceCriteria: ['Login works'], originTriggerIds: ['e1'], coveredInputIds: [], uncoveredInputIds: [], artifacts: [],
    repository: { provider: 'github', repository: 'acme/widgets' }, problems: [], warnings: [],
    pull: { number: 42, state: 'open', head, base: 'b'.repeat(40), diff: `+patch ${version}`, diffSha256: 'd'.repeat(64), truncated: false,
      checks: { head, checks: [{ name: 'lint', status: 'completed', conclusion: 'success' }], statuses: [{ context: 'build', state: 'pending' }] } },
  }
}
async function openReview({ legacy = false } = {}) {
  const ticket = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...ticket, stage: 'person', action: 'review', actions: { ...ticket.actions, review: true },
    reportVersion: legacy ? undefined : 'v1', reviewEvidenceRequired: true, executor: { kind: 'hosted-agent', providerId: 'codex', placement: 'remote' } }
  server.reviews = { v1: evidence('v1'), v2: evidence('v2') }
  at({ page: 'execution', id: 't1' })
  await mount()
}
async function nextReport() {
  server.ticketDetails.t1!.reportVersion = 'v2'
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
}
const approvals = () => all('button').filter(button => button.textContent?.trim() === zh.reviewApprove)
const decisions = () => server.requests.filter(request => request.path === 'tickets/t1/review' && request.method === 'POST').map(r => r.body)
const reason = () => document.querySelector<HTMLInputElement>(`input[placeholder="${zh.reviewRejectPlaceholder}"]`)!

const checks = () => all('section').find(section => section.querySelector('.dt-section-name')?.textContent === zh.coverageTitle)
const refreshTicket = async () => {
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
}

const agent = () => document.querySelector('.dt-ticket-agent')!

const receipts = () => all('section').find(section => section.querySelector('.dt-section-name')?.textContent === zh.reportReceipts)
const deliveryStatus = () => receipts()?.querySelector('h2 .dt-tag')?.textContent

it('keeps every expected artifact visible and retries only the pending receipt for this report', async () => {
  const ticket = server.ticketDetails.t1!
  ticket.reportVersion = 'v1'
  ticket.reportDelivery = { version: 'v1', artifactIds: ['first', 'second', 'missing'],
    body: { id: 'body', status: 'sent', source: 'feishu' } }
  ticket.artifacts = [{ artifactId: 'first', fileName: 'screenshot.png', size: 3, sha256: 'abc', caption: '界面截图' }]
  ticket.artifactDeliveries = [
    { id: 'first-receipt', artifactId: 'first', reportVersion: 'v1', status: 'sent', source: 'feishu', retryable: false },
    { id: 'second-receipt', artifactId: 'second', reportVersion: 'v1', status: 'pending', source: 'feishu', retryable: true },
    { id: 'stale', artifactId: 'missing', reportVersion: 'old', status: 'sent', source: 'dingtalk', retryable: false },
  ]
  at({ page: 'execution', id: ticket.id })
  await mount()
  expect(deliveryStatus()).toEqual(zh['artifactDelivery.partial'])
  expect(receipts()?.textContent).toContain('产物 1/3')
  const rows = [...receipts()!.querySelectorAll('li')]
  expect(rows).toHaveLength(4)
  expect(rows[0]?.textContent).toContain(zh.reportBody)
  expect(rows[1]?.textContent).toContain('screenshot.png')
  expect(rows[1]?.querySelector('button')?.textContent).toBe(zh.downloadArtifact)
  expect(rows[2]?.textContent).toContain(zh.reportArtifactMissing)
  expect(rows[2]?.querySelector('button')?.textContent).toBe(zh.retryArtifact)
  expect(rows[3]?.textContent).toContain('missing')
  expect(rows[3]?.textContent).toContain(zh['artifactDelivery.missing'])
  expect(rows[3]?.querySelector('button')).toBeNull()
  await click(zh.retryArtifact)
  expect(server.requests.filter(r => r.method === 'POST').map(r => r.path)).toEqual(['tickets/t1/artifact-deliveries/second-receipt/retry'])
  await nextReport()
  expect(receipts()).toBeUndefined()
})

it('requires a positive body receipt and distinguishes Studio queueing from IM delivery', async () => {
  const ticket = server.ticketDetails.t1!
  ticket.reportVersion = 'v1'
  ticket.reportDelivery = { version: 'v1', artifactIds: ['proof'], body: undefined }
  ticket.artifactDeliveries = [{ id: 'proof', artifactId: 'proof', reportVersion: 'v1', status: 'sent', source: 'feishu', retryable: false }]
  at({ page: 'execution', id: ticket.id })
  await mount()
  expect(deliveryStatus()).toBe(zh['artifactDelivery.missing'])
  ticket.reportDelivery.body = { id: 'body', status: 'dropped', source: 'feishu', reason: 'messageDeliveryUnknown' }
  await refreshTicket()
  expect(deliveryStatus()).toBe(zh['artifactDelivery.unknown'])
  expect(receipts()?.textContent).toContain(zh['reason.messageDeliveryUnknown'])
  ticket.reportDelivery.body = { id: 'body', status: 'sent', source: 'studio' }
  ticket.artifactDeliveries[0]!.source = 'studio'
  await refreshTicket()
  expect(deliveryStatus()).toBe(zh['artifactDelivery.queued'])
  expect(receipts()?.textContent).toContain(zh.studioDeliveryHint)
  expect(receipts()?.textContent).not.toContain(zh['artifactDelivery.sent'])
  ticket.reportDelivery = { version: 'v1', artifactIds: [], body: { id: 'body', status: 'sent', source: 'feishu' } }
  await refreshTicket()
  expect(deliveryStatus()).toBe(zh['artifactDelivery.sent'])
  expect(receipts()?.querySelectorAll('li')).toHaveLength(1)
})

it('shows the frozen agent before a remote run exists and discloses connection metadata only on demand', async () => {
  const original = server.ticketDetails.t1!
  const route = { targetId: 'remote-a82c3', kind: 'hosted-agent', providerId: 'gemini', nodeId: 'node-83', nodeName: 'Windows-01',
    selectedBy: 'policy', strategyInstruction: '前端页面设计与视觉优化 <b>原文</b>', connection: 'acp', policyVersion: 'routing-v1' } as const
  server.ticketDetails.t1 = { ...original, executionRoute: route, stage: 'working', action: 'queued', assignments: [] }
  at({ page: 'execution', id: original.id })
  await mount()
  expect(agent().querySelector('h3')?.textContent).toBe('Gemini CLI')
  expect(agent().querySelector('img')?.src).toMatch(/^data:image\/svg\+xml,/)
  expect(agent().querySelector('.dt-stage')?.textContent).toBe(zh['stage.queued'])
  expect(agent().textContent).toContain('Windows-01')
  expect(agent().textContent).toContain(zh['executionRouteSelectedBy.policy'])
  expect(agent().textContent).toContain(route.strategyInstruction)
  expect(agent().querySelector('b')).toBeNull()
  expect(agent().textContent).toContain(zh.executionRouteInherit)
  expect(text()).not.toContain(zh.openBuiltinSession)
  expect(text()).not.toMatch(/remote-a82c3|node-83|routing-v1|ACP/)
  await click(zh.executionRouteDetails)
  for (const value of ['ACP', route.targetId, route.nodeId, route.policyVersion]) expect(agent().textContent).toContain(value)
  await click(zh.executionRouteDetails)
  server.ticketDetails.t1 = { ...original, stage: 'working', action: undefined, executionRoute: route,
    deliveryWait: { nodeId: route.nodeId, since: original.createdAt } }
  await refreshTicket()
  expect(agent().querySelector('.dt-stage')?.textContent).toBe(zh.executionRouteWaiting)
  expect(text()).toContain('等待原节点 Windows-01')
  expect(text()).not.toContain(route.nodeId)
  delete server.ticketDetails.t1!.deliveryWait
  await refreshTicket()
  expect(agent().querySelector('.dt-stage')?.textContent).toBe(zh['stage.working'])
  expect(server.requests.every(r => r.method === 'GET')).toBe(true)
})

it('distinguishes waiting for a slot from a lost connection and exposes read evidence without inventing it', async () => {
  const ticket = server.ticketDetails.t1!
  const input = ticket.inputs[0]!
  if (input.kind !== 'trigger') throw new Error('Missing trigger')
  ticket.executionRoute = { targetId: 'remote', kind: 'hosted-agent', providerId: 'codex', nodeId: 'node-83', nodeName: 'Node A',
    selectedBy: 'default', policyVersion: 'routing-v1' }
  ticket.capacityWait = { kind: 'submit', nodeId: 'node-83', since: input.at }
  at({ page: 'execution', id: ticket.id })
  await mount()
  expect(agent().textContent).toContain(zh.executionCapacityWait)
  expect(text()).toContain('节点 Node A 并发已满')
  expect(text()).toContain(zh.inputQueued)
  expect(text()).not.toContain(zh.executionRouteWaiting)
  ticket.capacityWait.previousTurn = true
  await refreshTicket()
  expect(agent().textContent).toContain(zh.executionTurnWait)
  expect(text()).not.toContain('并发已满')
  expect(text()).toContain('节点 Node A 尚未确认上一轮结束')
  delete ticket.capacityWait
  ticket.authorizationHold = 'revoked'
  await refreshTicket()
  expect(text()).toContain(zh.inputRevoked)
  expect(text()).not.toContain(zh.inputNextTurn)
  delete ticket.authorizationHold
  Object.assign(input, { delivered: true, deliveredAt: input.at, deliveredTo: 'a1', readAt: null, disposition: 'pending' })
  await refreshTicket()
  expect(text()).toContain(zh.inputUnread)
  expect(text()).not.toContain(zh.inputRead)
  Object.assign(input, { readAt: input.at, readTurnId: 'turn-2', disposition: 'accepted', dispositionAt: input.at })
  await refreshTicket()
  expect(text()).toContain(zh.inputRead)
  expect(text()).toContain(zh['inputDisposition.accepted'])
  expect(text()).not.toContain(zh.inputUnread)
  expect(document.querySelector('[title="turn-2"]')).not.toBeNull()
  delete input.readAt
  await refreshTicket()
  expect(text()).toContain(zh.inputNoReadEvidence)
  expect(text()).not.toContain(zh.inputRead)
})

it('distinguishes a fixed rule from a default used after evaluation failed, and respects missing legacy facts', async () => {
  const ticket = server.ticketDetails.t1!
  ticket.executionRoute = { targetId: 'local-codex', kind: 'hosted-agent', providerId: 'codex', nodeId: 'self',
    selectedBy: 'rule', ruleId: 'route-170888', ruleMatch: { sources: ['feishu', 'dingtalk'], mandateStrength: 'explicit' },
    model: 'configured-model', policyVersion: 'routing-v1', connection: 'exec-jsonl' }
  at({ page: 'execution', id: ticket.id })
  await mount()
  expect(agent().textContent).toContain('Codex')
  expect(agent().textContent).toContain(zh.executionRoutingLocal)
  expect(agent().textContent).toContain('飞书或钉钉 · 明确请求')
  expect(agent().textContent).not.toContain('route-170888')
  expect(agent().textContent).toContain('configured-model')
  expect(agent().textContent).not.toContain('JSONL')
  await click(zh.executionRouteDetails)
  expect(agent().textContent).toContain('CLI JSONL')
  expect(agent().textContent).toContain('route-170888')
  await click(zh.executionRouteDetails)
  ticket.executionRoute = { targetId: 'builtin-dsh', kind: 'embedded-dsh', selectedBy: 'default',
    fallbackReason: 'evaluation-failed', policyVersion: 'routing-v2', connection: 'dsh-api' }
  await refreshTicket()
  expect(agent().textContent).toContain(zh.driverDsh)
  expect(agent().textContent).toContain(zh.executionRouteDshDefault)
  expect(agent().textContent).toContain(zh['executionRouteFallback.evaluation-failed'])
  expect(agent().textContent).not.toContain(zh.executionRouteStrategy)
  expect(agent().textContent).not.toContain('configured-model')
  delete ticket.executionRoute
  ticket.executor = { kind: 'hosted-agent', providerId: 'claude-code', placement: 'remote' }
  await refreshTicket()
  expect(agent().textContent).toContain('Claude Code')
  expect(agent().textContent).toContain(zh.executionRouteMissing)
  expect(agent().textContent).not.toContain(zh.executionRouteInherit)
  expect(agent().textContent).not.toContain(zh.executionRouteDetails)
})

it('renders only recorded fixed conditions, including custom sources, without guessing from the current ticket', async () => {
  const ticket = server.ticketDetails.t1!
  const route = { targetId: 'builtin-dsh', kind: 'embedded-dsh', selectedBy: 'rule', ruleId: 'route-123', policyVersion: 'v1' } as const
  ticket.executionRoute = route
  at({ page: 'execution', id: ticket.id })
  await mount()
  const matched = (key: string) => [...agent().querySelectorAll('dt')].find(dt => dt.textContent === key)?.nextElementSibling?.textContent
  expect(matched(zh.executionRouteRule)).toBe(zh.executionRouteMissing)
  expect(agent().textContent).not.toContain(route.ruleId)
  ticket.executionRoute = { ...route, ruleMatch: { mandateStrength: 'inferred' } }
  await refreshTicket()
  expect(matched(zh.executionRouteRule)).toBe(zh.executionRoutingInferred)
  ticket.executionRoute = { ...route, ruleMatch: { sources: ['github', 'custom-source'] } }
  await remount(en)
  expect(matched(en.executionRouteRule)).toBe('GitHub or custom-source')
})

it('does not show the workspace default as an agent until dispatch or a pending review as running', async () => {
  const original = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...original, assignments: [], paused: true, stage: 'working', action: 'queued' }
  at({ page: 'execution', id: original.id })
  await mount()
  expect(agent().textContent).toContain(zh.executionRouteUnassigned)
  expect(agent().textContent).toContain(zh.processingPaused)
  expect(agent().textContent).not.toContain(zh.driverDsh)
  server.ticketDetails.t1 = { ...original, stage: 'working', action: undefined, review: { state: 'pending', at: original.updatedAt } }
  await refreshTicket()
  expect(agent().textContent).toContain(zh.driverDsh)
  expect(agent().querySelector('.dt-stage')?.textContent).toBe(zh['stage.review'])
  expect(agent().querySelector('.dt-spinner')).toBeNull()
})

it('shows Worker claims and the actual withdrawal message without rendering Worker-supplied HTML or actions', async () => {
  const ticket = server.ticketDetails.t1!
  const input = ticket.inputs[0]!
  const request = '标题保留原样，不用修改了'
  if (input.kind === 'trigger' && input.trigger) input.trigger.preview = request
  const original = server.threadPages
  server.threadPages = (key, query) => {
    const page = original(key, query)
    if (page) page.timeline.push(trigger('e2', input.at, { text: request }))
    return page
  }
  ticket.acceptanceCriteria = ['登录页通过回归']
  ticket.coverage = { assignmentId: 'a1', updatedAt: '2026-09-22T00:04:00Z', items: [
    { key: 'login', status: 'done', requirement: '登录页通过回归', criterion: 1, evidence: '<img src="no">通过 8 项' },
    { key: 'signup', status: 'pending', requirement: '重新检查注册页' },
    { key: 'email', status: 'blocked', requirement: '发送通知', evidence: '暂缺测试邮箱' },
    { key: 'title', status: 'withdrawn', requirement: '更改页面标题', withdrawalTriggerId: 'e2', evidence: '用户要求保持原样' },
  ] }
  at({ page: 'execution', id: ticket.id })
  await mount()
  const section = checks()!
  expect(section.textContent).toContain(zh.coverageHint)
  expect(section.textContent).toContain('已完成 1/4 项')
  expect(section.textContent).toContain('未完成 2 项，其中受阻 1 项')
  expect(section.textContent).toContain('已撤销 1 项')
  expect(section.textContent).toContain('验收标准第 1 项')
  expect(section.textContent).toContain('<img src="no">通过 8 项')
  expect(section.textContent).toContain('暂缺测试邮箱')
  expect(section.textContent).toContain('用户要求保持原样')
  expect(section.querySelector('img, a, input')).toBeNull()
  expect(section.querySelector('time')?.dateTime).toBe(ticket.coverage.updatedAt)
  const source = section.querySelector('button')!
  expect(source.textContent).toBe(request)
  await click(source)
  expect(document.querySelector('.dt-highlight')?.textContent).toContain(request)
  expect(server.requests.every(r => r.method === 'GET')).toBe(true)
})

it('keeps the reviewed version separate from live progress, then marks held and superseded versions', async () => {
  const ticket = server.ticketDetails.t1!
  const at = '2026-09-22T00:05:00Z'
  ticket.coverage = { assignmentId: 'a1', updatedAt: at, items: [
    { key: 'task', requirement: '后续需求尚待确认', status: 'pending' },
  ] }
  const snapshot = [{ key: 'task', requirement: '旧版自检内容', status: 'done' as const, evidence: '已跑通登录测试' }]
  const assignment = ticket.assignments[0]!
  assignment.report = { state: 'ready', summary: 'done', at, version: 'v1', assignmentId: assignment.id, coverage: snapshot }
  await openReview()
  const current = server.ticketDetails.t1!
  expect(checks()?.textContent).toContain('就绪报告 v1 提交时的自检')
  expect(checks()?.textContent).toContain('旧版自检内容')
  expect(checks()?.textContent).not.toContain('后续需求尚待确认')
  expect(approvals()).toHaveLength(0)
  current.reportNeedsUpdate = 'pending'
  current.actions.review = undefined
  current.reviewEvidenceRequired = undefined
  current.reportVersion = undefined
  assignment.report = { state: 'waiting', summary: 'wait', at }
  assignment.heldReportVersion = 'v1'
  current.heldCoverage = { version: 'v1', assignmentId: 'a1', at, items: snapshot }
  await refreshTicket()
  expect(checks()?.textContent).toContain(zh.coverageHeld)
  expect(checks()?.textContent).toContain('旧版自检内容')
  current.reportNeedsUpdate = 'superseded'
  await refreshTicket()
  expect(checks()?.textContent).toContain(zh.coverageExpired)
  expect(checks()?.textContent).not.toContain(zh.coverageHeld)
  expect(server.requests.every(r => r.method === 'GET' && !r.path.includes('/review/'))).toBe(true)
})

it('marks previous Assignments and removes the entire section when no checklist is available', async () => {
  const ticket = server.ticketDetails.t1!
  ticket.coverage = { assignmentId: 'a1', updatedAt: '2026-09-22T00:03:00Z', items: [
    { key: 'title', status: 'withdrawn', requirement: '旧需求', withdrawalTriggerId: 'no-such-input' },
  ] }
  ticket.assignments[0]!.state = 'ended'
  ticket.assignments.push({ id: 'a2', state: 'pending', createdAt: '2026-09-23T00:00:00Z' })
  at({ page: 'execution', id: ticket.id })
  await mount()
  expect(checks()?.textContent).toContain(zh.coverageEarlier)
  expect(checks()?.textContent).toContain('第 1 次派工')
  expect(checks()?.textContent).toContain('no-such-input')
  expect(checks()?.querySelector('button')).toBeNull()
  delete ticket.coverage
  await refreshTicket()
  expect(checks()).toBeUndefined()
  expect(server.requests.every(r => r.method === 'GET')).toBe(true)
})

it('shows who decided each version, with verified evidence and no invented reviewer for old tickets', async () => {
  const ticket = server.ticketDetails.t1!
  ticket.review = { state: 'approved', at: ticket.createdAt }
  at({ page: 'execution', id: ticket.id })
  await mount()
  expect(text()).toContain(zh.reviewUnknown)
  const decidedAt = '2026-09-22T00:03:00Z'
  ticket.reportReviews = [
    { state: 'rejected', reviewer: 'main', at: ticket.createdAt, reportVersion: 'v1', note: 'Add tests' },
    { state: 'approved', reviewer: 'panel', at: decidedAt, reportVersion: 'v2', evidenceFingerprint: 'b'.repeat(64) },
  ]
  ticket.manualReviewOnly = true
  ticket.review = { state: 'pending', at: ticket.updatedAt, reportVersion: 'v3' }
  await refreshTicket()
  expect(text()).toContain(zh.reviewManualPending)
  const history = all('section').find(section => section.querySelector('.dt-section-name')?.textContent === zh.reviewHistory)!
  const decisions = history.querySelectorAll('li')
  expect(decisions).toHaveLength(2)
  expect(decisions[0]?.textContent).toContain(zh.reviewPanel)
  expect(decisions[0]?.textContent).toContain('v2')
  expect(decisions[0]?.querySelector('time')?.dateTime).toBe(decidedAt)
  expect(decisions[0]?.querySelector('span[title="' + 'b'.repeat(64) + '"]')).not.toBeNull()
  expect(decisions[1]?.textContent).toContain(zh.reviewMain)
  expect(decisions[1]?.textContent).toContain('Add tests')
})

it('requires a fresh PR review after a report change, even while approval confirmation is open', async () => {
  await openReview()
  expect(approvals()).toHaveLength(0)
  expect(server.requests.some(r => r.path.includes('/review/'))).toBe(false)
  await click(zh.reviewEvidenceRefresh)
  expect(text()).toContain('acme/widgets #42')
  expect(text()).toContain('lint · success')
  expect(text()).toContain('build · pending')
  expect(text()).toContain('+patch v1')
  await type(reason(), 'Only applies to v1')
  await click(zh.reviewApprove)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('#42 · aaaaaaaaaaaa')
  await nextReport()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(reason().value).toBe('')
  expect(approvals()).toHaveLength(0)
  expect(text()).not.toContain('+patch v1')
  expect(decisions()).toEqual([])
  await click(zh.reviewEvidenceRefresh)
  expect(text()).toContain('+patch v2')
  await click(zh.reviewApprove)
  await click(zh.confirm)
  expect(decisions()).toEqual([{ decision: 'approve', reportVersion: 'v2', fingerprint: 'fingerprint-v2' }])
  expect(approvals()).toHaveLength(0)
})

it('lets a reviewer approve an intact screenshot without a PR and blocks damaged evidence', async () => {
  await openReview()
  const page = { ...evidence('v1'), pull: undefined,
    artifacts: [{ artifactId: 'screen', fileName: 'screen.png', size: 10, sha256: 'a'.repeat(64), caption: undefined }] }
  server.reviews!.v1 = page
  await click(zh.reviewEvidenceRefresh)
  expect(text()).toContain('screen.png')
  expect(text()).toContain('SHA-256 aaaaaaaaaaaa')
  expect(approvals()).toHaveLength(1)
  server.reviews!.v1 = { ...page, problems: ['Published artifact screen is missing or damaged'] }
  await click(zh.reviewEvidenceRefresh)
  expect(approvals()).toHaveLength(0)
  server.reviews!.v1 = page
  await click(zh.reviewEvidenceRefresh)
  await click(zh.reviewApprove)
  await click(zh.confirm)
  expect(decisions()).toEqual([{ decision: 'approve', reportVersion: 'v1', fingerprint: page.fingerprint }])
})

it('removes the prior approval when a refresh reports a problem, but still lets a reviewer request changes', async () => {
  await openReview()
  await click(zh.reviewEvidenceRefresh)
  expect(approvals()).toHaveLength(1)
  server.reviews!.v1 = { ...evidence('v1'), problems: ['The PR head changed after the worker reported'] }
  await click(zh.reviewEvidenceRefresh)
  expect(text()).toContain('The PR head changed')
  expect(approvals()).toHaveLength(0)
  await type(reason(), '  Please report the new head  ')
  await click(zh.reviewReject)
  expect(decisions()).toEqual([{ decision: 'reject', reportVersion: 'v1', note: 'Please report the new head' }])
})

it('ignores late evidence from the previous report after the new report was verified', async () => {
  await openReview()
  const late = Promise.withResolvers<Evidence>()
  server.reviews!.v1 = late.promise
  await click(zh.reviewEvidenceRefresh)
  expect(server.requests.at(-1)?.path).toBe('tickets/t1/review/v1')
  await nextReport()
  await click(zh.reviewEvidenceRefresh)
  await act(async () => { late.resolve(evidence('v1')) })
  await settle()
  expect(text()).not.toContain('+patch v1')
  expect(text()).toContain('+patch v2')
  await click(zh.reviewApprove)
  await click(zh.confirm)
  expect(decisions()).toEqual([{ decision: 'approve', reportVersion: 'v2', fingerprint: 'fingerprint-v2' }])
})

it('offers only correction for a remote PR report that predates report versions', async () => {
  await openReview({ legacy: true })
  expect(text()).toContain(zh.reviewLegacyEvidence)
  expect(text()).not.toContain(zh.reviewEvidenceRefresh)
  expect(approvals()).toHaveLength(0)
  await type(reason(), 'Resubmit')
  await click(zh.reviewReject)
  expect(decisions()).toEqual([{ decision: 'reject', note: 'Resubmit' }])
})

it('shows the evidence and the cost of a semantic inspection without turning advice into approval', async () => {
  const checked = '2026-12-12T12:34:00Z', next = '2026-12-12T13:04:00Z'
  server.ticketDetails.t1!.diagnosis = {
    category: 'diverged', reason: '要求修复登录，但报告只涉及注册页', suggestion: '核对登录页的回归用例',
    evidence: ['goal', 'change:i1', 'report'], at: checked, nextCheckAt: next, model: 'test/reviewer', durationMs: 431,
    usage: { inputTokens: 1723, outputTokens: 69 },
  }
  await openReview()
  const section = all('section').find(s => s.querySelector('h2')?.textContent === zh.diagnosticEnabled)!
  expect(section.querySelector('strong')?.textContent).toBe(zh['diagnosis.diverged'])
  expect(section.textContent).toContain('要求修复登录，但报告只涉及注册页')
  expect(section.textContent).toContain('建议核查 · 核对登录页的回归用例')
  expect(section.textContent).toContain('引用证据 goal, change:i1, report')
  const details = [...section.querySelectorAll('.dt-row-meta span')].map(span => span.textContent)
  expect(details).toEqual(expect.arrayContaining([`最近复查 ${new Date(checked).toLocaleString()}`,
    `最早复查时间 ${new Date(next).toLocaleString()}`, 'test/reviewer', '输入 1723，输出 69 token']))
  expect(section.querySelector('a, button')).toBeNull()
  expect(approvals()).toHaveLength(0)
  expect(server.requests.every(r => r.method === 'GET' && !r.path.includes('/review/'))).toBe(true)
})

it('reports an offline inspection without inventing a model call, then clears it once the host retires the diagnosis', async () => {
  const ticket = server.ticketDetails.t1!
  ticket.diagnosis = { category: 'insufficient', issue: 'offline', evidence: ['offline'], reason: '', suggestion: '',
    at: '2026-12-12T12:00:00Z', nextCheckAt: '2026-12-12T12:30:00Z', durationMs: 0 }
  at({ page: 'execution', id: ticket.id })
  await mount()
  expect(text()).toContain(zh['diagnosis.insufficient'])
  expect(text()).toContain(zh['diagnosisIssue.offline'])
  expect(text()).not.toContain('建议核查')
  expect(text()).not.toContain(' token')
  delete ticket.diagnosis
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
  expect(text()).not.toContain(zh.diagnosticEnabled)
  expect(text()).not.toContain(zh['diagnosisIssue.offline'])
  expect(server.requests.every(r => r.method === 'GET')).toBe(true)
})
