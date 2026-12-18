import { expect, it } from 'vitest'
import { executionMonitor } from '../src/app/views/execution-monitor.ts'
import { MonitorActivity } from '../src/app/monitor-activity.ts'
import type { Ticket } from '../src/core/index.ts'
import type { Store } from '../src/app/store.ts'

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
