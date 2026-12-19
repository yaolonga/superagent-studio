// @vitest-environment jsdom
import { act } from 'react'
import { expect, it } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { en, zh } from '../src/client/locales.ts'
import { all, at, click, mount, settle, tab, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const now = () => new Date().toISOString()

it('shows message direction, actual workers, executor placement and recent tool metadata', async () => {
  const atTime = now()
  const hosted: ApiResponse<'GET execution/monitor'>['events'][number] = {
    id: 'attempt-1:12', at: atTime, kind: 'tool', tool: 'command', status: 'running', ticketId: 't1', title: '修复登录回归',
    providerId: 'codex', placement: 'remote',
  }
  const direct: ApiResponse<'GET execution/monitor'>['events'][number] = {
    id: 'live:1', at: atTime, kind: 'direct', source: 'feishu', ticketId: 't1', title: '修复登录回归', providerId: 'codex', placement: 'remote',
  }
  const secretTitle = 'PROMPT_BODY_SHOULD_NOT_RENDER'
  direct.title = secretTitle
  server.monitor = {
    capturedAt: atTime, paused: false, capacity: { active: 1, max: 4, queued: 2, idle: 1, review: 0, open: 3, evaluating: 1 },
    workers: [{ ticketId: 't1', title: '修复登录回归', source: 'feishu', providerId: 'codex', placement: 'remote', nodeId: 'node-01',
      nodeName: 'wsl-worker', state: 'running', last: hosted }], events: [direct, hosted],
  }
  at({ page: 'monitor' })
  await mount()
  expect(text()).toContain(zh.monitorTitle)
  expect(text()).toContain(zh.monitorTopology)
  expect(text()).toContain('1 / 4')
  expect(text()).toContain('3 个开放工单')
  expect(text()).toContain('订阅消息直达 Ticket')
  expect(text()).toContain('Codex')
  expect(text()).toContain('wsl-worker')
  expect(text()).toContain(zh['monitor.tool.running'])
  expect(text()).not.toContain(secretTitle)
  expect(all('.dt-monitor-edge.is-flowing').length).toBeGreaterThan(0)
  expect(server.requests.some(request => request.path === 'execution/monitor' && request.method === 'GET')).toBe(true)
  expect(text()).not.toContain('undefined')
  await click(all('.dt-node-remote')[0]!)
  expect(text()).toContain('清除筛选')
  expect(text()).toContain('修复登录回归')
})

it('labels the quiet state, supports English and lets operators refresh', async () => {
  server.monitor = { capturedAt: now(), paused: true,
    capacity: { active: 0, max: 3, queued: 0, idle: 0, review: 0, open: 0, evaluating: 0 }, workers: [], events: [] }
  at({ page: 'monitor' })
  await mount(en)
  expect(text()).toContain(en.monitorPaused)
  expect(text()).toContain(en.monitorNoWorkers)
  expect(text()).toContain(en.monitorNoEvents)
  const before = server.requests.filter(request => request.path === 'execution/monitor').length
  await click(en.monitorRefresh)
  expect(server.requests.filter(request => request.path === 'execution/monitor').length).toBeGreaterThan(before)
})

it('does not report a healthy patrol before the first patrol has run', async () => {
  server.monitor = {
    capturedAt: now(), paused: false,
    capacity: { active: 0, max: 3, queued: 0, idle: 0, review: 0, open: 0, evaluating: 0 },
    architecture: {
      threads: { activeCount: 0, subscribedCount: 0, evaluatingCount: 0, received24h: 0, items: [] },
      eval: { mode: 'observe', enabledRules: 0, judged24h: 0, accepted24h: 0, evaluatingCount: 0, overdueCount: 0 },
      routing: { ruleCount: 0, aiTargetCount: 0, rules: [] },
      delivery: { reviewGate: false, pendingReview: 0, pendingAnswer: 0, failingReplies: 0, dropped24h: 0 },
      attention: { pendingTickets: [], sourceErrors: [], failingReplies: 0, evalOverdue: 0, watchdogIncidents: 0 },
      openTickets: [],
      watchdog: {
        enabled: true, intervalMinutes: 10, semanticEnabled: false, activeCount: 0, incidents: [], diagnoses: [],
      },
    },
    workers: [], events: [],
  }
  at({ page: 'monitor' })
  await mount()
  expect(text()).toContain(zh.monitorWatchdogNotRun)
  expect(text()).not.toContain(zh.monitorWatchdogClean)
})

it('keeps rendering when a newer event kind reaches the panel', async () => {
  server.monitor = { capturedAt: now(), paused: false,
    capacity: { active: 0, max: 3, queued: 0, idle: 0, review: 0, open: 1, evaluating: 0 }, workers: [],
    events: [{ id: 'future-1', at: now(), kind: 'future.event' as never, ticketId: 't1', providerId: 'codex', placement: 'remote' }],
  }
  at({ page: 'monitor' })
  await mount()
  expect(text()).toContain(zh['monitor.event.warning'])
})

it('renders enabled execution agents in the top-to-bottom topology graph even when idle', async () => {
  server.monitor = {
    capturedAt: now(), paused: false,
    capacity: { active: 0, max: 4, queued: 0, idle: 0, review: 0, open: 0, evaluating: 0 },
    targets: [
      { id: 'builtin-dsh', providerId: 'dsh', placement: 'embedded', isDefault: true, strategyKind: 'fixed' },
      { id: 'local-claude', providerId: 'claude-code', placement: 'local', nodeId: 'self', isDefault: false, strategyKind: 'natural-language' },
      { id: 'remote-codex', providerId: 'codex', placement: 'remote', nodeId: 'node-63', nodeName: 'server-63', online: true, isDefault: false, strategyKind: 'fixed' },
    ],
    workers: [],
    events: [],
  }
  at({ page: 'monitor' })
  await mount()
  expect(all('.dt-monitor-worker-node').length).toBe(3)
  expect(text()).toContain(zh.executionRoutingBuiltin)
  expect(text()).toContain('Claude Code')
  expect(text()).toContain('Codex')
  expect(text()).toContain('server-63')
  expect(text()).toContain(zh.monitorDefaultBadge)
  expect(text()).toContain(zh.monitorAiMatchBadge)
  expect(all('.dt-monitor-stream').length).toBeGreaterThan(0)
})

it('displays enabled sources individually and inspects nodes in place without jumping tabs', async () => {
  server.monitor = {
    capturedAt: now(), paused: false,
    capacity: { active: 1, max: 4, queued: 1, idle: 0, review: 1, open: 2, evaluating: 1 },
    sources: [
      { id: 'github', title: { zh: 'GitHub', en: 'GitHub' }, enabled: true, state: 'ready', received24h: 12, filtered24h: 2 },
      { id: 'feishu', title: { zh: '飞书', en: 'Feishu' }, enabled: true, state: 'ready', received24h: 8, filtered24h: 1 },
      { id: 'dingtalk', title: { zh: '钉钉', en: 'DingTalk' }, enabled: false, state: 'off', received24h: 0, filtered24h: 0 },
    ],
    targets: [
      { id: 'builtin-dsh', providerId: 'dsh', placement: 'embedded', isDefault: true, strategyKind: 'fixed' },
      { id: 'remote-codex', providerId: 'codex', placement: 'remote', nodeId: 'node-63', nodeName: 'server-63', online: true, isDefault: false, strategyKind: 'natural-language' },
    ],
    architecture: {
      threads: {
        activeCount: 2, subscribedCount: 1, evaluatingCount: 1, received24h: 20,
        items: [
          { key: 'feishu:oc_1:om_1', source: 'feishu', title: '修复流光拓扑讨论', stage: 'subscribed', pending: 0, subscribed: true, evaluating: false,
            facts: { chat: { value: { zh: '人生剧本项目', en: 'ScriptLife' } } }, latestPreview: '请帮忙检查下待处理工单数量',
            tickets: [{ id: 't1', title: '修复流光拓扑' }], updatedAt: now() },
          { key: 'github:42', source: 'github', title: '#42 文档建议', stage: 'evaluating', pending: 0, subscribed: false, evaluating: true,
            tickets: [], updatedAt: now() },
        ],
      },
      eval: { mode: 'auto', model: 'deepseek-chat', enabledRules: 3, judged24h: 15, accepted24h: 6, evaluatingCount: 1, overdueCount: 0 },
      routing: {
        defaultTargetId: 'builtin-dsh', ruleCount: 1, aiTargetCount: 1,
        rules: [{ id: 'r1', targetId: 'remote-codex', sources: ['github'], mandateStrength: 'explicit' }],
      },
      delivery: { reviewGate: true, pendingReview: 1, pendingAnswer: 0, failingReplies: 0, dropped24h: 0 },
      attention: {
        pendingTickets: [{ id: 't2', title: '审核文档更新', action: 'review' }],
        sourceErrors: [], failingReplies: 0, evalOverdue: 0, watchdogIncidents: 1,
      },
      watchdog: {
        enabled: true, intervalMinutes: 10, semanticEnabled: true, lastPatrolAt: now(), activeCount: 1,
        incidents: [{
          id: 'wd-1', kind: 'worker_failed', level: 3, firstSeenAt: now(), lastSeenAt: now(),
          ticket: { id: 't2', title: '审核文档更新' },
        }],
        diagnoses: [{ id: 't1', title: '研判发现需求偏离', at: now(), category: 'diverged' }],
      },
      openTickets: [
        { id: 't1', title: '修复流光拓扑', source: 'github', stage: 'working', providerId: 'codex', placement: 'remote', nodeName: 'server-63' },
        { id: 't2', title: '审核文档更新', source: 'feishu', stage: 'review', action: 'review', providerId: 'dsh', placement: 'embedded' },
      ],
    },
    workers: [],
    events: [],
  }
  at({ page: 'monitor' })
  await mount()
  // Attention strip appears when tickets need human action or Watchdog is tracking incidents.
  expect(text()).toContain('1 个待人工处理工单')
  expect(text()).toContain('1 条 Watchdog 跟进中')
  expect(text()).toContain('1 条语义异常提醒')
  // Router and Workers concepts are explicitly labeled on the topology graph.
  expect(text()).toContain(zh.monitorTickets)
  expect(text()).toContain(zh.monitorWorkersTier)
  expect(text()).toContain(zh.monitorWatchdogNode)
  // Clicking the Watchdog sidecar bar inspects active incidents in place.
  await click(all('.dt-watchdog-bar')[0]!)
  expect(text()).toContain(zh['watchdogIncident.worker_failed'])
  expect(text()).toContain(zh.monitorActionWatchdogConfig)
  expect(text()).toContain('首次发现')
  expect(text()).toContain('最近复查')
  expect(text()).toContain('研判发现需求偏离')
  // Only enabled sources appear as canvas nodes; disabled source shows as muted hint.
  expect(all('.dt-monitor-source-node').length).toBe(2)
  expect(text()).toContain('GitHub')
  expect(text()).toContain('飞书')
  expect(text()).toContain('另有 1 个未启用')
  // Clicking Threads inspects active Threads in place with stage badges, group facts, and latest preview.
  await click(all('.dt-node-threads')[0]!)
  expect(text()).toContain('修复流光拓扑讨论')
  expect(text()).toContain('人生剧本项目')
  expect(text()).toContain('请帮忙检查下待处理工单数量')
  expect(text()).toContain(zh.threadSubscribed)
  expect(text()).toContain(zh.threadEvaluating)
  expect(text()).toContain(zh.monitorActionThreadsAll)
  // Clicking Subscription Fan-out inspects subscribed Threads & linked Tickets in place.
  await click(all('.dt-node-direct')[0]!)
  expect(text()).toContain(zh.monitorSubscribedList)
  expect(text()).toContain('修复流光拓扑')
  expect(text()).toContain(zh.monitorActionThreadsSubscribed)
  // Clicking Eval inspects it in place without leaving the monitor page.
  await click(all('.dt-node-eval')[0]!)
  expect(text()).toContain(zh.monitorTopology)
  expect(text()).toContain('deepseek-chat')
  expect(text()).toContain('15 / 6')
  expect(text()).toContain(zh.monitorActionEvalConfig)
  // Clicking Scheduler/Tickets inspects active fixed routing rules in place.
  await click(all('.dt-node-execution')[0]!)
  expect(text()).toContain(zh.monitorTopology)
  expect(text()).toContain(zh.monitorRoutingRulesList)
  expect(text()).toContain('修复流光拓扑')
  // Clicking Delivery inspects review gate & pending review tickets in place.
  await click(all('.dt-node-overview')[0]!)
  expect(text()).toContain(zh.monitorReviewGateOn)
  expect(text()).toContain('审核文档更新')
  // Double-clicking a Worker node jumps directly to its filtered Workspaces view.
  const remoteNode = all('.dt-node-remote')[0]!
  await act(async () => { remoteNode.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
  await settle()
  expect(tab(zh['tab.workspaces']).getAttribute('aria-selected')).toBe('true')
})
