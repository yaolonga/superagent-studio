import { expect, it, vi } from 'vitest'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import type { Ticket } from '../src/core/index.ts'
import type { ExecutionTarget } from '../src/execution/contracts/hosted.ts'

const ticket = (id: string): Ticket => ({
  id,
  title: `Ticket ${id}`,
  decisionId: 'decision-1',
  mandate: {} as Ticket['mandate'],
  channels: [],
  assignments: [{ id: `assignment-${id}`, state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
  inputs: [],
  undelivered: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] },
  execution: { name: `work-${id}`, directory: `/tmp/work-${id}`, assignment: 'Run hosted work' },
})

function driverFor(current: Ticket, placement: ExecutionTarget['placement'], profileId?: string) {
  const saveRun = vi.fn()
  const enqueue = vi.fn()
  const report = vi.fn(() => current)
  const relay = vi.fn()
  const target: ExecutionTarget = {
    id: `${placement}-codex`,
    placement,
    nodeId: placement === 'remote' ? 'node-1' : 'self',
    providerId: 'codex',
    runtimeId: `${placement}-codex`,
    configRevision: 'config-1',
  }
  const settings = SettingsSchema.parse({ executor: { routing: hostedRouting('codex', target.nodeId) } })
  const driver = new HostedAgentDriver({
    context: {} as never,
    engine: { report } as never,
    store: {
      atomic: <T>(action: () => T) => action(),
      settings: () => settings,
      tickets: { get: (id: string) => id === current.id ? current : undefined },
      triggers: { get: () => undefined },
      execution: {
        getRunByAssignment: () => undefined,
        listRunsForTicket: () => [],
        saveRun,
        listAttemptsForTicket: () => [],
      },
    } as never,
    effects: { handle: vi.fn(), enqueue },
    health: {} as never,
    machine: { stateDir: '/tmp/state', ...(profileId === undefined ? {} : { profileId }) },
    ...(placement === 'remote' ? { controllerId: 'controller-test' } : {}),
    lifetime: new AbortController().signal,
    sessions: { relay, promptVersion: vi.fn(), mayRead: () => true } as never,
    prompts: {
      current: () => ({ revision: 1, config: {} }),
      version: () => ({ revision: 1, config: {} }),
      compose: () => 'Worker prompt',
      skills: () => [],
    } as never,
    slots: {} as never,
    gateway: {} as never,
    targetResolver: {
      resolve: () => ({
        ok: true,
        plan: { target, effectiveConfigDigest: 'digest-1' },
      }),
    } as never,
    toolNamesForTicket: () => [],
    closing: () => false,
    paused: () => false,
    environment: () => [],
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
  } as never)

  return { driver, enqueue, report, saveRun, relay }
}

it('refuses remote execution without a configured profile before saving or queueing a run', () => {
  const current = ticket('remote-without-profile')
  const { driver, enqueue, report, saveRun, relay } = driverFor(current, 'remote')

  driver.start(current, current.assignments[0]!)

  expect(saveRun).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
  expect(report).toHaveBeenCalledWith(current.id, expect.objectContaining({
    state: 'failed',
    summary: expect.stringContaining('REMOTE_PROFILE_ID_REQUIRED'),
  }))
  expect(relay).toHaveBeenCalledWith(expect.stringMatching(/^report:/), expect.stringContaining('REMOTE_PROFILE_ID_REQUIRED'))
})

it('stores the configured profile in the run scope before queueing remote execution', () => {
  const current = ticket('remote-with-profile')
  const { driver, enqueue, saveRun } = driverFor(current, 'remote', 'manager-profile-17')

  driver.start(current, current.assignments[0]!)

  expect(saveRun).toHaveBeenCalledWith(expect.objectContaining({
    scope: {
      profileId: 'manager-profile-17',
      ticketId: current.id,
      assignmentId: current.assignments[0]!.id,
      controllerId: 'controller-test',
      nodeId: 'node-1',
    },
  }))
  expect(enqueue).toHaveBeenCalledWith('hosted-launch', current.assignments[0]!.id, {
    ticketId: current.id,
    assignmentId: current.assignments[0]!.id,
  })
})

it('keeps local execution compatible with older installations that have no profile id', () => {
  const current = ticket('local-without-profile')
  const { driver, enqueue, saveRun } = driverFor(current, 'local')

  driver.start(current, current.assignments[0]!)

  expect(saveRun).toHaveBeenCalledWith(expect.objectContaining({
    scope: {
      profileId: '',
      ticketId: current.id,
      assignmentId: current.assignments[0]!.id,
      nodeId: 'self',
    },
  }))
  expect(enqueue).toHaveBeenCalledOnce()
})
