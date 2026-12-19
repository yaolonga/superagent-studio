import { expect, it } from 'vitest'
import { executionMonitor } from '../src/app/views/execution-monitor.ts'
import { MonitorActivity } from '../src/app/monitor-activity.ts'
import type { Ticket } from '@superagent-studio/core'
import type { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'

const now = Date.now()
const at = (offsetMs = 0) => new Date(now + offsetMs).toISOString()

const baseTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
  id: 'ticket-1', title: '修复登录回归', decisionId: 'decision-1',
  mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'user-1' }, scope: 'repo' },
  channels: [{ source: 'feishu', thread: 'chat-1', address: {} }],
  assignments: [{ id: 'assignment-1', state: 'running', createdAt: at(-2_000), startedAt: at(-1_900) }],
  inputs: [], undelivered: [], createdAt: at(-2_000), updatedAt: at(-1_800),
  origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] }, ...overrides,
})

function fakeStore(tickets: Ticket[]): Store {
  return {
    settings: () => ({ paused: false, executor: { maxWorkers: 2 } }),
    tickets: { open: () => tickets },
    threads: { active: () => [] },
    execution: { getRunByAssignment: () => undefined },
  } as unknown as Store
}

it('projects DSH session events as content-free monitor signals', () => {
  const activity = new MonitorActivity()
  activity.embedded('ticket-1', { type: 'assistant/message', data: {
    message: { content: [{ type: 'text', text: 'TOP_SECRET_AGENT_OUTPUT' }, { type: 'tool-call', name: 'bash' }] },
  } } as never)
  const result = executionMonitor({ store: fakeStore([baseTicket()]), owner: { controllerId: 'controller-1' }, activity,
    runningTicketIds: () => ['ticket-1'] })
  expect(result.capacity.active).toBe(1)
  expect(result.workers).toMatchObject([{ ticketId: 'ticket-1', state: 'running', placement: 'embedded' }])
  expect(result.events.some(event => event.kind === 'tool')).toBe(true)
  expect(result.events.every(event => !event.title)).toBe(true)
  expect(JSON.stringify(result)).not.toContain('TOP_SECRET_AGENT_OUTPUT')
})

it('does not count a report waiting for review as a running worker', () => {
  const ticket = baseTicket({
    assignments: [{ id: 'assignment-1', state: 'running', createdAt: at(-2_000),
      startedAt: at(-1_900), report: { state: 'ready', summary: 'done', at: at(-1_000) } }],
    review: { state: 'pending', at: at(-900) },
  })
  const result = executionMonitor({ store: fakeStore([ticket]), owner: { controllerId: 'controller-1' }, activity: { recent: () => [] },
    runningTicketIds: () => [] })
  expect(result.capacity).toMatchObject({ active: 0, review: 1 })
  expect(result.workers).toEqual([])
  expect(result.events.map(event => event.kind)).toEqual(['review', 'result', 'dispatch'])
})

it('includes enabled routing targets with remote node metadata without exposing strategy prompts', () => {
  const store = {
    settings: () => ({
      paused: false,
      executor: {
        maxWorkers: 3,
        routing: {
          schemaVersion: 1,
          defaultTargetId: 'builtin-dsh',
          targets: [
            { id: 'builtin-dsh', kind: 'embedded-dsh', strategy: { kind: 'fixed' } },
            { id: 'local-claude', kind: 'hosted-agent', providerId: 'claude-code', nodeId: 'self',
              strategy: { kind: 'natural-language', instruction: 'SECRET_STRATEGY_PROMPT' } },
            { id: 'remote-codex', kind: 'hosted-agent', providerId: 'codex', nodeId: 'node-63',
              strategy: { kind: 'fixed' } },
          ],
          rules: [],
        },
      },
    }),
    tickets: { open: () => [] },
    threads: { active: () => [] },
    execution: { getRunByAssignment: () => undefined },
  } as unknown as Store
  const result = executionMonitor({
    store,
    owner: { controllerId: 'controller-1' },
    activity: { recent: () => [] },
    runningTicketIds: () => [],
    remoteNodes: () => [{
      nodeId: 'node-63', nodeIncarnation: 'inc-1', hostname: 'server-63', platform: 'linux', arch: 'x64',
      agentHostVersion: '1.0.0', status: 'online', connectedAt: at(-10_000), lastSeenAt: at(-1_000),
      providers: [], activeAttempts: [],
    }],
  })
  expect(result.targets).toEqual([
    { id: 'builtin-dsh', providerId: 'dsh', placement: 'embedded', isDefault: true, strategyKind: 'fixed' },
    { id: 'local-claude', providerId: 'claude-code', placement: 'local', nodeId: 'self', isDefault: false, strategyKind: 'natural-language' },
    { id: 'remote-codex', providerId: 'codex', placement: 'remote', nodeId: 'node-63', nodeName: 'server-63', online: true, isDefault: false, strategyKind: 'fixed' },
  ])
  expect(JSON.stringify(result)).not.toContain('SECRET_STRATEGY_PROMPT')
})

it('counts blocked and failed open tickets in pendingTickets and resolves readable thread titles and stages', () => {
  const blockedTicket = baseTicket({
    id: 'ticket-blocked',
    title: '新增独立的模型配置页面',
    assignments: [{ id: 'a-blocked', state: 'running', createdAt: at(-5_000), startedAt: at(-4_900),
      report: { state: 'blocked', summary: '缺少 GitHub 凭据', at: at(-4_000) } }],
  })
  const failedTicket = baseTicket({
    id: 'ticket-failed',
    title: '优化工作台界面样式并截图',
    assignments: [{ id: 'a-failed', state: 'running', createdAt: at(-5_000), startedAt: at(-4_900),
      report: { state: 'failed', summary: 'stream idle timeout', at: at(-3_000) } }],
  })
  const dingThread = {
    key: 'dingtalk:cida8FpZQAUI5u00ABh2Ugedg==:msgAc3',
    ref: { source: 'dingtalk', id: 'cida8FpZ:msgAc3' },
    meta: { facts: { chat: { value: { zh: 'IoT场景联动测试机器人-TEST', en: 'IoT-TEST' } } } },
    pending: [],
    subscriptions: ['ticket-blocked'],
    correlated: [],
    createdAt: at(-6_000),
    lastAt: at(-2_000),
  }
  const queuedThread = {
    key: 'feishu:oc_ff745bebc2498948',
    ref: { source: 'feishu', id: 'oc_ff745bebc2498948' },
    meta: { facts: { chat: { value: { zh: '人生剧本项目', en: 'ScriptLife' } } } },
    pending: ['trig-2'],
    subscriptions: [],
    correlated: [],
    createdAt: at(-6_000),
    lastAt: at(-1_000),
  }
  const store = {
    settings: () => ({ paused: false, executor: { maxWorkers: 3, watchdogMinutes: 10, semanticWatchdog: { enabled: true } } }),
    get: (k: string) => k === KV.watchdog.incidents ? {
      lastPatrolAt: at(-500),
      active: [{
        id: 'inc-1', key: 'worker_failed:ticket-failed', kind: 'worker_failed', ticketId: 'ticket-failed',
        detail: 'failed', level: 3, firstSeenAt: at(-60_000), lastSeenAt: at(-500), nextCheckAt: at(60_000),
      }],
      recent: [],
    } : undefined,
    tickets: { open: () => [blockedTicket, failedTicket], get: (id: string) => id === 'ticket-blocked' ? blockedTicket : failedTicket },
    threads: { active: () => [dingThread, queuedThread], get: (key: string) => key === dingThread.key ? dingThread : queuedThread },
    triggers: { get: () => undefined },
    read: {
      subscribedThreads: () => [dingThread],
      firstTrigger: (key: string) => key === dingThread.key
        ? { id: 'trig-1', text: '帮忙加一个独立的模型配置页面' }
        : { id: 'trig-2', text: '优化一下工作台界面样式' },
      threadTriggers: (key: string) => key === dingThread.key
        ? [{ id: 'trig-1b', text: '顺便把保存按钮也调一下' }]
        : [{ id: 'trig-2', text: '优化一下工作台界面样式' }],
      triggerStats: () => ({}),
      flow: () => ({ judged: 0, accepted: 0 }),
      failingReplies: () => [],
      droppedSince: () => 0,
    },
    execution: { getRunByAssignment: () => undefined },
  } as unknown as Store

  const result = executionMonitor({
    store,
    owner: { controllerId: 'controller-1' },
    activity: { recent: () => [] },
    runningTicketIds: () => [],
  })

  expect(result.architecture?.attention.pendingTicketCount).toBe(2)
  expect(result.architecture?.attention.watchdogIncidents).toBe(1)
  expect(result.architecture?.watchdog).toMatchObject({
    enabled: true,
    intervalMinutes: 10,
    semanticEnabled: true,
    activeCount: 1,
    incidents: [{
      id: 'inc-1',
      kind: 'worker_failed',
      level: 3,
      ticket: { id: 'ticket-failed', title: '优化工作台界面样式并截图' },
    }],
  })
  expect(result.architecture?.delivery).toMatchObject({
    pendingReview: 0,
    pendingAnswer: 0,
    pendingAttention: 2,
    pendingBlockedOrFailed: 2,
  })
  expect(result.architecture?.attention.pendingTickets).toEqual([
    { id: 'ticket-blocked', title: '新增独立的模型配置页面', action: 'blocked' },
    { id: 'ticket-failed', title: '优化工作台界面样式并截图', action: 'failed' },
  ])
  expect(result.architecture?.threads.items).toEqual([
    expect.objectContaining({
      key: queuedThread.key,
      title: '优化一下工作台界面样式',
      stage: 'queued',
      pending: 1,
      facts: { chat: { value: { zh: '人生剧本项目', en: 'ScriptLife' } } },
    }),
    expect.objectContaining({
      key: dingThread.key,
      title: '帮忙加一个独立的模型配置页面',
      stage: 'subscribed',
      pending: 0,
      latestPreview: '顺便把保存按钮也调一下',
      facts: { chat: { value: { zh: 'IoT场景联动测试机器人-TEST', en: 'IoT-TEST' } } },
    }),
  ])
})
