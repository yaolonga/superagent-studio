import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { EffectKind, EffectPayloads } from '../src/app/effects.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import type { Ticket } from '@superagent-studio/core'
import { CODEX_CAPABILITIES } from '@superagent-studio/agent-host/providers/codex/adapter'
import type { AttemptRef, ExecutionCommand, ExecutionTarget, StartSpec } from '@superagent-studio/contracts/hosted'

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

it('persists a legacy remote head branch from the prior Attempt when the Ticket already has a frozen base', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-workspace-freeze-'))
  const store = new Store(join(dir, 'store.sqlite'))
  try {
    const current = ticket('legacy-remote-head')
    const assignmentId = current.assignments[0]!.id
    const headBranch = 'ticket/0123456789abcdef/work-legacy-remote-head'
    current.execution = { ...current.execution!, repositoryOrigin: { provider: 'github', repository: 'acme/widgets' }, baseBranch: 'main' }
    current.executionRoute = { targetId: 'remote-codex', kind: 'hosted-agent', providerId: 'codex', nodeId: 'node-1',
      policyVersion: '1', selectedBy: 'default' }
    store.tickets.save(current)
    const target: ExecutionTarget = { id: 'remote-codex', placement: 'remote', nodeId: 'node-1', providerId: 'codex',
      runtimeId: 'remote-codex', configRevision: 'config-1' }
    const scope = { profileId: 'profile-1', controllerId: 'controller-1', ticketId: current.id, assignmentId, nodeId: 'node-1' }
    const runId = 'run-legacy-remote-head'
    const priorRef: AttemptRef = { scope, runId, attemptId: 'attempt-legacy-remote-head', attemptNumber: 1, fence: 1 }
    store.execution.saveRun({ runId, scope, target, createdAt: current.createdAt, configDigest: 'config-1',
      conversation: { kind: 'codex', nativeThreadId: 'thread-1' } as never })
    const workspace = { nodeId: 'node-1', workspaceId: 'remote-workspace', directory: 'remote-workspace', repository: {
      providerId: 'github', site: 'github.com', repository: 'acme/widgets',
    }, baseBranch: 'main', headBranch, verifiedAt: current.createdAt }
    const priorSpec = { target, workspace } as StartSpec
    store.execution.saveAttempt({ ...priorRef, nodeIncarnation: 'remote', createdAt: current.createdAt, adapterVersion: 'codex',
      observation: { ref: priorRef, nodeIncarnation: 'remote', state: 'terminal', lastEventSeq: 1, ownedWork: 'confirmed-stopped' } }, priorSpec)

    const handlers = new Map<string, (payload: unknown) => Promise<void>>()
    const relay = vi.fn()
    const settings = SettingsSchema.parse({ executor: { routing: hostedRouting('codex', 'node-1') } })
    const storePort = Object.assign(Object.create(store), { settings: () => settings })
    const driver = new HostedAgentDriver({
      context: { logger: { warn: vi.fn(), error: vi.fn() } },
      engine: { assignmentStarted: vi.fn(), inputsDelivered: vi.fn(), inputsRead: vi.fn(), turnEnded: vi.fn(), deliveryFailed: vi.fn(),
        assignmentInterrupted: vi.fn(), report: vi.fn(() => current) },
      store: storePort,
      effects: {
        handle: <K extends EffectKind>(kind: K, handler: (payload: EffectPayloads[K], key: string) => Promise<void>) =>
          handlers.set(kind, payload => handler(payload as EffectPayloads[K], 'test-key')),
        enqueue: vi.fn(), pending: () => false,
      },
      health: { get: vi.fn(), set: vi.fn(), release: vi.fn() },
      machine: { stateDir: dir, profileId: 'profile-1' },
      controllerId: 'controller-1',
      deployment: { provider: 'github', repository: 'acme/widgets', baseBranch: 'develop', github: { login: 'agent', noreply: 'agent@example.com' } },
      lifetime: new AbortController().signal,
      sessions: { relay, promptVersion: vi.fn(), mayRead: () => true },
      prompts: { current: () => ({ revision: 1, config: {} }), version: () => ({ revision: 1, config: {} }), compose: () => 'Worker prompt', skills: () => [] },
      slots: { launches: () => 1, reserve: vi.fn(), free: vi.fn() },
      gateway: { dispatch: async (command: ExecutionCommand) => ({ commandId: command.commandId, ref: command.ref,
        requestDigest: 'accepted', state: 'durably-accepted' as const, recordedAt: new Date().toISOString() }) },
      targetResolver: { resolve: () => ({ ok: true, plan: { target, runtimeOptions: {}, runtimeConfigRevision: 'config-1',
        effectiveConfigDigest: 'config-1', requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false,
          requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: false }, negotiated: CODEX_CAPABILITIES, budget: { maxTurnMs: 60_000 } } }) },
      toolNamesForTicket: () => [], closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
    } as never)
    ;(driver as unknown as { startWatcher: () => void }).startWatcher = vi.fn()

    await handlers.get('hosted-launch')!({ ticketId: current.id, assignmentId, replaceAttemptId: priorRef.attemptId })

    expect(store.tickets.get(current.id)?.execution).toMatchObject({ baseBranch: 'main', headBranch })
    const attempts = store.execution.listAttemptsForTicket(current.id)
    expect(attempts.at(-1)?.startSpec?.workspace).toMatchObject({ baseBranch: 'main', headBranch })
    driver.dispose()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
