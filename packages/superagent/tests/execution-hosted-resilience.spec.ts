import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { Watchdog } from '../src/app/watchdog.ts'
import { Assignments } from '@superagent-studio/core/assignments'
import { KV } from '../src/kv.ts'
import type { Ticket } from '@superagent-studio/core'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { capacityWait } from '../src/execution/application/hosted/capacity.ts'
import { hostedObservations, recordHostedObservations } from '../src/execution/application/hosted/observations.ts'
import { failHostedAssignment, hostedHandedOff, settleHostedOutcome } from '../src/execution/application/hosted/outcome.ts'
import { formatExternalAgentTurnPrompt } from '@superagent-studio/agent-host/providers/shared/turn-prompt'
import { AgentHost } from '@superagent-studio/agent-host/host'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { CODEX_CAPABILITIES } from '@superagent-studio/agent-host/providers/codex/adapter'
import type { AttemptObservation, AttemptRef, CommandReceipt, ExecutionCommand, ExecutionGateway, StartSpec } from '@superagent-studio/contracts/hosted'

const createdAt = '2026-01-01T00:00:00.000Z'
const scope = { ticketId: 'ticket', assignmentId: 'asg', controllerId: 'ctrl', profileId: 'profile', nodeId: 'node' }
const ref: AttemptRef = { scope, runId: 'run', attemptId: 'att', fence: 1, attemptNumber: 1 }
const target = { id: 'remote', nodeId: 'node', placement: 'remote' as const, providerId: 'codex', runtimeId: 'codex', configRevision: '1' }
const conversation = { key: 'thread', nativeThreadId: 'thread', nodeId: 'node', continuity: 'native-session' as const, providerId: 'codex', runtimeId: 'codex' }
const idle: AttemptObservation = { ref, nodeIncarnation: 'agent-host', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 1, conversation }
const tools = { bindingId: 'bind-att', schemaRevision: 'v1', toolNames: ['orchestrator_report'] }

let store: Store
let remote: Store
let driver: HostedAgentDriver
let effects: Effects
let dir: string

beforeEach(() => {
  vi.useFakeTimers()
  dir = mkdtempSync(join(tmpdir(), 'hosted-resilience-'))
  store = new Store(join(dir, 'control.sqlite'))
  remote = new Store(join(dir, 'remote.sqlite'))
})

afterEach(async () => {
  driver?.dispose()
  await effects?.drain()
  store.close()
  remote.close()
  rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

function fixture(withAttempt = true, restoring = false, resolveAttachments?: () => Promise<never>) {
  const ticket: Ticket = {
    id: 'ticket', title: 'Task', decisionId: 'd', channels: [], createdAt, updatedAt: createdAt,
    mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'addressed', sender: 'user', addressed: 'mention' },
      actor: { source: 'dingtalk', id: 'user' }, scope: 'repo' },
    assignments: [{ id: 'asg', state: withAttempt ? 'running' : 'pending', createdAt,
      ...(withAttempt ? { report: { state: 'waiting' as const, summary: 'Waiting for details', at: createdAt }, idleAt: createdAt } : {}) }],
    origin: { triggerId: 'origin', triggerIds: ['origin'] }, inputs: [], undelivered: [],
    execution: { name: 'task', directory: 'virtual', assignment: 'Work on task' },
  }
  store.triggers.save({ id: 'origin', at: createdAt, source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'thread' }],
    actor: ticket.mandate.actor, human: true, text: 'Task', meta: {} })
  if (!restoring) {
    store.tickets.save(ticket)
    store.execution.saveRun({ runId: 'run', scope, target, createdAt, configDigest: '1' })
  }
  if (withAttempt && !restoring) {
    const spec = { target, tools, negotiated: CODEX_CAPABILITIES, brief: { prompt: { revision: '1' } } } as StartSpec
    store.execution.saveAttempt({ ...ref, nodeIncarnation: 'remote', adapterVersion: '1', createdAt, observation: idle }, spec)
    store.execution.updateRunConversation(ref.runId, conversation)
    remote.execution.appendEvent(ref, 'old-turn', { kind: 'turn.ended', status: 'completed', turnId: 'old' })
  }
  const dispatch = vi.fn(async (cmd: ExecutionCommand): Promise<CommandReceipt> => ({
    commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'ack', state: 'durably-accepted', recordedAt: createdAt,
  }))
  const remoteIdle = () => ({ ...idle, lastEventSeq: Math.max(1, remote.execution.latestEventSeq(ref.attemptId)) })
  const gateway: ExecutionGateway = {
    dispatch, inspect: async () => remoteIdle(),
    reconcile: async () => ({ ref, disposition: 'still-running', observation: remoteIdle(), evidence: [] }),
    readEvents: async (r, cursor, limit) => remote.execution.readEvents(r, cursor, limit),
    readTranscript: async () => ({ entries: [] }),
  }
  const slots = new WorkerSlots(() => driver.runningTicketIds(), () => 1)
  const sourceLink = vi.fn(async () => ({}))
  const report = vi.fn(() => store.tickets.get(ticket.id)!)
  const relay = vi.fn()
  const turnEnded = vi.fn()
  effects = new Effects(store, { claim: () => ({ get: () => undefined, set: () => {}, release: () => {} }) })
  const assignments = new Assignments({ repo: store, executor: { deliver: () => driver.deliver(ticket, ticket.assignments[0]!) } } as never,
    { checkAuthorization: () => true, restart: () => { throw new Error('A waiting ticket should not restart') } } as never, {} as never)
  driver = new HostedAgentDriver({
    store, gateway, effects, slots, context: { logger: { warn: console.warn, error: console.error } } as never,
    engine: { assignmentStarted: assignments.started.bind(assignments), inputsDelivered: assignments.delivered.bind(assignments),
      assignmentInterrupted: assignments.interrupted.bind(assignments), inputsRead: vi.fn(), deliveryFailed: assignments.deliveryFailed.bind(assignments), report, turnEnded },
    health: {} as never, lifetime: new AbortController().signal, sessions: { relay } as never,
    machine: { stateDir: 'virtual', profileId: scope.profileId }, controllerId: scope.controllerId,
    targetResolver: { resolve: () => ({ ok: true, plan: { target, effectiveConfigDigest: '1', negotiated: CODEX_CAPABILITIES } }) } as never,
    prompts: { current: () => ({ revision: 1, config: {} }), compose: () => '' } as never,
    toolNamesForTicket: () => tools.toolNames, closing: () => false, paused: () => false,
    environment: () => [], repliedTo: () => undefined, sourceLink, resolveAttachments,
  })
  return { ticket, sourceLink, slots, gateway, report, relay, turnEnded, dispatch }
}

function queueInput(id: string) {
  const ticket = store.tickets.get(scope.ticketId)!
  ticket.inputs.push({ kind: 'text', text: id, id, at: createdAt })
  ticket.undelivered.push(id)
  store.tickets.save(ticket)
  driver.deliver(ticket, ticket.assignments[0]!)
}

function fixtureWithInitialInput() {
  const setup = fixture(false)
  setup.ticket.inputs = [{ kind: 'text', text: 'initial', id: 'initial', at: createdAt }]
  setup.ticket.undelivered = ['initial']
  store.tickets.save(setup.ticket)
  return setup
}

async function runRetry(gateway: ExecutionGateway, elapsed = 15001) {
  const observation = { ...idle, lastEventSeq: 3 }
  remote.execution.appendEvent(ref, 'timeout', { kind: 'turn.ended', turnId: 'bad', status: 'failed',
    error: { code: 'CODEX_TURN_TIMEOUT', phase: 'observe', message: 'Turn timed out', retryable: true } })
  remote.execution.appendEvent(ref, 'idle', { kind: 'attempt.status', observation })
  gateway.inspect = async () => observation
  await driver.resume()
  effects.start()
  await vi.advanceTimersByTimeAsync(elapsed)
  await effects.idle()
}

async function reopenController() {
  await effects.drain()
  driver.dispose()
  store.close()
  store = new Store(join(dir, 'control.sqlite'))
  return fixture(true, true)
}

describe('remote watcher evidence across controller restarts', () => {
  const missed = async () => { throw new Error('offline') }
  const history = () => store.get(KV.hosted.outages(ref.attemptId)) ?? []

  it('counts failures across restarts, keeps the original clock, coalesces missed levels and identifies a new outage', async () => {
    const first = fixture()
    first.gateway.readEvents = missed
    const since = new Date().toISOString()
    await driver.resume(); await vi.advanceTimersByTimeAsync(1050)
    expect(history()).toEqual([{ id: expect.any(String), failures: 2, level: -1, since }])
    const id = history()[0]!.id
    const restarted = await reopenController()
    restarted.gateway.readEvents = missed
    await driver.resume(); await vi.advanceTimersByTimeAsync(50)
    expect(history()).toMatchObject([{ id, since, failures: 3, level: 0 }])
    expect(restarted.relay.mock.calls.map(([key]) => key)).toEqual([`hosted-remote:att:${id}:unavailable:0`])
    driver.dispose()
    vi.setSystemTime(Date.parse(since) + 6 * 60_000)
    const again = await reopenController()
    const read = again.gateway.readEvents
    again.gateway.readEvents = missed
    await driver.resume(); await vi.advanceTimersByTimeAsync(100)
    expect(again.relay.mock.calls.map(([key]) => key)).toEqual([`hosted-remote:att:${id}:unavailable:2`])
    expect(history()).toMatchObject([{ id, since, level: 2 }])
    // One real, owned event keeps the recovered watcher attached instead of settling an idle attempt.
    remote.execution.appendEvent(ref, 'online', { kind: 'turn.started', turnId: 'new' })
    again.gateway.readEvents = read
    await vi.advanceTimersByTimeAsync(2200)
    expect(again.relay.mock.calls[1]?.[0]).toBe(`hosted-remote:att:${id}:reconnected`)
    expect(history()[0]).toMatchObject({ id, since, level: 2, recoveredAt: expect.any(String), recoveryQueuedAt: expect.any(String) })
    again.gateway.readEvents = missed
    await vi.advanceTimersByTimeAsync(2400)
    expect(history()).toHaveLength(2)
    const second = history()[1]!
    expect(second.id).not.toBe(id)
    expect(second.level).toBe(0)
    expect(again.relay.mock.calls[2]?.[0]).toBe(`hosted-remote:att:${second.id}:unavailable:0`)
  })

  it('retries failed enqueue operations and persists recovery even if its notification is interrupted', async () => {
    const setup = fixture()
    const read = setup.gateway.readEvents
    setup.gateway.readEvents = missed
    setup.relay.mockImplementationOnce(() => { throw new Error('relay unavailable') })
    await driver.resume(); await vi.advanceTimersByTimeAsync(2100)
    const id = history()[0]!.id
    expect(history()[0]).toMatchObject({ id, level: -1 })
    expect(history()[0]?.queuedAt).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1050)
    expect(history()[0]).toMatchObject({ id, level: 0, queuedAt: expect.any(String) })
    expect(setup.relay.mock.calls.map(([key]) => key)).toEqual(Array(2).fill(`hosted-remote:att:${id}:unavailable:0`))
    setup.gateway.readEvents = read
    setup.relay.mockImplementationOnce(() => { throw new Error('relay interrupted') })
    remote.execution.appendEvent(ref, 'online', { kind: 'turn.started', turnId: 'another' })
    await vi.advanceTimersByTimeAsync(2000)
    const recoveredAt = history()[0]?.recoveredAt
    expect(recoveredAt).toBeDefined()
    expect(history()[0]?.recoveryQueuedAt).toBeUndefined()
    const restarted = await reopenController()
    await driver.resume(); await vi.advanceTimersByTimeAsync(2000)
    expect(restarted.relay.mock.calls.map(([key]) => key)).toEqual([`hosted-remote:att:${id}:reconnected`])
    expect(history()[0]).toMatchObject({ id, recoveredAt, recoveryQueuedAt: expect.any(String) })
  })

  async function finishWithFailedRecovery() {
    const first = fixture()
    const read = first.gateway.readEvents
    first.gateway.readEvents = missed
    await driver.resume(); await vi.advanceTimersByTimeAsync(2100)
    first.gateway.readEvents = read
    first.relay.mockImplementationOnce(() => { throw new Error('temporary enqueue failure') })
    remote.execution.appendEvent(ref, 'finished', { kind: 'attempt.terminal', observation: { ...idle, lastEventSeq: 2,
      state: 'terminal', exit: { kind: 'success', at: createdAt } } })
    await vi.advanceTimersByTimeAsync(950)
    expect(driver.runningTicketIds()).toEqual([])
    expect(store.execution.getAttempt(ref.attemptId)?.observation.state).toBe('terminal')
    const ticket = store.tickets.get(scope.ticketId)!
    ticket.ended = { at: createdAt, by: 'executor', outcome: 'completed' }
    ticket.assignments[0]!.state = 'ended'
    store.tickets.save(ticket)
    expect(history()[0]).toMatchObject({ recoveredAt: expect.any(String), recoveryAttempts: 1 })
    expect(history()[0]?.recoveryQueuedAt).toBeUndefined()
    const entry = store.get(KV.hosted.pendingRecoveries)![0]!
    return { due: entry.due, request: `hosted-remote:att:${entry.outageId}:reconnected` }
  }

  it('retries an ended attempt’s recovery independently of workers and preserves its due date over a restart', async () => {
    const { due, request } = await finishWithFailedRecovery()
    const restarted = await reopenController()
    const read = vi.spyOn(restarted.gateway, 'readEvents'), reconcile = vi.spyOn(restarted.gateway, 'reconcile')
    await driver.resume(); await vi.advanceTimersByTimeAsync(due - Date.now() - 1)
    expect(restarted.relay).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(restarted.relay.mock.calls.map(([key]) => key)).toEqual([request])
    expect(history()[0]).toMatchObject({ recoveryAttempts: 2, recoveryQueuedAt: new Date(due).toISOString() })
    expect(store.get(KV.hosted.pendingRecoveries)).toEqual([])
    expect(read).not.toHaveBeenCalled(); expect(reconcile).not.toHaveBeenCalled()
    expect(restarted.dispatch).not.toHaveBeenCalled()
    expect(store.tickets.get(scope.ticketId)?.ended?.outcome).toBe('completed')
    expect(driver.runningTicketIds()).toEqual([])
    const again = await reopenController()
    await driver.resume(); await vi.advanceTimersByTimeAsync(120_000)
    expect(again.relay).not.toHaveBeenCalled()
  })

  it('keeps the recovery retry budget through restarts and records exhaustion without a new assignment', async () => {
    const { due, request } = await finishWithFailedRecovery()
    const failed = () => { throw new Error('still down') }
    const next = await reopenController()
    next.relay.mockImplementation(failed)
    await driver.resume(); await vi.advanceTimersByTimeAsync(due - Date.now() + 10_000)
    expect(next.relay.mock.calls.map(([key]) => key)).toEqual([request, request])
    expect(history()[0]?.recoveryAttempts).toBe(3)
    const last = await reopenController()
    last.relay.mockImplementation(failed)
    await driver.resume(); await vi.advanceTimersByTimeAsync(240_000)
    expect(last.relay.mock.calls.map(([key]) => key)).toEqual([request])
    expect(history()[0]).toMatchObject({ recoveryAttempts: 4, recoveryFailedAt: expect.any(String) })
    expect(history()[0]?.recoveryQueuedAt).toBeUndefined()
    expect(store.get(KV.hosted.pendingRecoveries)).toEqual([])
    expect(store.tickets.get(scope.ticketId)?.assignments).toHaveLength(1)
    expect(last.dispatch).not.toHaveBeenCalled()
    const again = await reopenController()
    await driver.resume(); await vi.advanceTimersByTimeAsync(120_000)
    expect(again.relay).not.toHaveBeenCalled()
  })

  it('keeps eight ordered summaries, rejects foreign and replayed events and does not write on empty polls', async () => {
    fixture()
    for (let i = 0; i < 9; i++) remote.execution.appendEvent(ref, `sensitive-id-${i}`, {
      kind: 'progress', text: 'sensitive prompt', tool: {
        category: 'command', status: 'error', name: 'sensitive name', summary: 'sensitive command',
        output: 'sensitive output', detail: 'sensitive path', exitCode: 23,
      },
    })
    await driver.resume(); await vi.advanceTimersByTimeAsync(50)
    const summaries = hostedObservations(store, ref.attemptId)
    expect(summaries.map(item => item.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
    expect(summaries[0]).toEqual({ seq: 3, at: expect.any(String), type: 'progress', tool: 'command', status: 'error', exitCode: 23, digest: expect.any(String) })
    expect(summaries[0]?.digest).toBe(summaries.at(-1)?.digest)
    expect(JSON.stringify(summaries)).not.toContain('sensitive')
    const set = vi.spyOn(store, 'set')
    const last = remote.execution.readAllEvents(ref).at(-1)!
    recordHostedObservations(store, ref, [last, { ...last, seq: 11, ref: { ...ref, fence: 999 } },
      { ...last, seq: 12, payload: { kind: 'sensitive' } as never }])
    await vi.advanceTimersByTimeAsync(2000)
    expect(set).not.toHaveBeenCalled()
    expect(hostedObservations(store, ref.attemptId)).toEqual(summaries)
    set.mockRestore()
    await reopenController()
    expect(hostedObservations(store, ref.attemptId)).toEqual(summaries)
  })
})

function previousWriter(fence = 1, active = false): AttemptRef {
  const previous: AttemptRef = { ...ref, scope: { ...scope, assignmentId: `prior-${fence}` }, runId: `run-${fence}`,
    attemptId: `old-${fence}`, attemptNumber: fence, fence }
  store.execution.saveRun({ runId: previous.runId, scope: previous.scope, target, createdAt, configDigest: '1' })
  store.execution.saveAttempt({ ...previous, nodeIncarnation: 'remote', adapterVersion: '1', createdAt,
    observation: { ...idle, ref: previous, state: active ? 'running' : 'terminal', ownedWork: active ? 'active' : 'unknown' },
  }, { target, tools } as StartSpec)
  return previous
}

describe('workspace writer reconciliation', () => {
  it('refuses a stale launch of an Assignment after a manual stop, even with a native thread id', async () => {
    const { ticket, gateway, dispatch, slots, report } = fixture()
    store.execution.updateAttemptObservation(ref.attemptId, { ...idle, state: 'terminal', ownedWork: 'unknown' })
    const observation = store.execution.resolveUnknownAttemptStopped(ref, { at: createdAt, operator: 'tester', evidence: 'Worker tree gone' })
    gateway.reconcile = async () => ({ ref, disposition: 'terminal', observation, evidence: [] })
    driver.start(ticket, ticket.assignments[0]!)
    await driver.resume()
    effects.start()
    await effects.idle()
    expect(dispatch).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledWith('ticket', { state: 'failed', summary: expect.stringContaining('new Assignment') })
    expect(effects.pending('hosted-launch')).toBe(false)
    expect(slots.used()).toBe(0)
  })

  it('keeps an interrupted terminal worker fenced without creating a replacement Assignment or retrying the command', async () => {
    const { ticket, gateway, report, dispatch, slots } = fixture()
    ticket.assignments[0]!.report = undefined
    store.tickets.save(ticket)
    store.execution.updateAttemptObservation(ref.attemptId, { ...idle, state: 'running', ownedWork: 'active' })
    const observation: AttemptObservation = { ...idle, state: 'terminal', ownedWork: 'unknown', lastEventSeq: 2,
      exit: { kind: 'failure', at: createdAt, error: { phase: 'recover', code: 'COMMAND_INTERRUPTED', retryable: false, message: 'Check original process tree' } } }
    gateway.reconcile = async () => ({ ref, disposition: 'orphaned', observation, evidence: [] })
    await driver.resume()
    effects.start()
    await effects.idle()
    expect(dispatch).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledWith('ticket', { state: 'failed', summary: 'Check original process tree' })
    expect(store.execution.getAttempt(ref.attemptId)?.observation).toEqual(observation)
    expect(slots.used()).toBe(0)
  })

  it.each(['native-resumable', 'terminal'] as const)('consumes a finished pending start once after a crash (%s) without losing later messages', async disposition => {
    const { ticket, gateway, report, dispatch, turnEnded } = fixture()
    ticket.assignments = [{ id: 'asg', state: 'pending', createdAt }]
    ticket.inputs = ['initial', 'later'].map(id => ({ id, kind: 'text', text: id, at: createdAt }))
    ticket.undelivered = ['initial', 'later']
    store.tickets.save(ticket)
    store.execution.updateAttemptObservation(ref.attemptId, { ...idle, state: 'starting', ownedWork: 'active', lastEventSeq: 0 })
    store.execution.recordCommand({ version: 1, commandId: 'start:att', ref, kind: 'start', ordinal: 1, issuedAt: createdAt,
      spec: store.execution.getAttempt(ref.attemptId)!.startSpec!, initialTurn: { id: 'old', mode: 'next-turn', providedThroughSeq: 1,
        inputs: [{ id: 'initial', source: 'request', ticketSeq: 1, content: [{ kind: 'text', text: 'initial' }] }] } }, 'start-digest')
    const observation: AttemptObservation = { ...idle, state: disposition === 'terminal' ? 'terminal' : 'idle' }
    gateway.reconcile = async () => ({ ref, disposition, observation, evidence: [] })
    effects.enqueue('hosted-launch', 'asg', { ticketId: 'ticket', assignmentId: 'asg' })
    await driver.resume()
    await vi.advanceTimersByTimeAsync(10)
    expect(store.tickets.get('ticket')?.undelivered).toEqual(['later'])
    expect(turnEnded).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledWith('ticket', expect.objectContaining({ state: 'waiting' }))
    expect(store.execution.getCommandRecord('start:att')?.status).toBe('settled')
    effects.start()
    await effects.idle()
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ kind: 'start', initialTurn: { inputs: [{ id: 'later' }] } })
    expect(store.tickets.get('ticket')?.undelivered).toEqual([])
  })

  it('checks every unknown writer during pending Assignment recovery and dispatches just one replacement', async () => {
    const { gateway, dispatch, report } = fixture(false)
    const first = previousWriter(1), second = previousWriter(2)
    const reconcile = vi.fn<ExecutionGateway['reconcile']>(async previous => ({
      ref: previous, disposition: 'terminal', evidence: [],
      observation: { ...idle, ref: previous, state: 'terminal', lastEventSeq: 4,
        exit: { kind: 'failure', at: createdAt, error: { code: 'STOP_MANUALLY_CONFIRMED', phase: 'recover', retryable: false, message: 'stopped' } } },
    }))
    gateway.reconcile = reconcile
    await driver.resume()
    effects.start()
    await effects.idle()
    expect(reconcile.mock.calls.map(([r]) => r)).toEqual([first, second])
    for (const old of [first, second]) {
      expect(store.execution.getAttempt(old.attemptId)).toMatchObject({ cancelled: true,
        observation: { ref: old, state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 4, exit: { kind: 'failure' } } })
      expect(store.execution.getStopResolution(old.attemptId)).toBeUndefined()
    }
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ kind: 'start', ref: { runId: 'run', scope, fence: 3 } })
    expect(report).not.toHaveBeenCalled()
  })

  it.each(['offline', 'different-node', 'wrong-fence', 'orphaned', 'idle', 'unknown', 'active', 'old-assignment'] as const)(
    'blocks replacement and never reassigns the old session when the node reports %s', async result => {
      const { gateway, dispatch, report, slots } = fixture(false)
      const old = previousWriter(1, result === 'old-assignment')
      gateway.reconcile = async previous => {
        if (result === 'offline') throw new Error('remote node offline')
        return {
          ref: result === 'different-node' ? { ...previous, scope: { ...previous.scope, nodeId: 'other' } } : previous,
          disposition: result === 'orphaned' || result === 'unknown' ? result : result === 'old-assignment' ? 'still-running' : 'terminal', evidence: [],
          observation: { ...idle, ref: result === 'wrong-fence' ? { ...previous, fence: 9 } : previous,
            state: result === 'idle' ? 'idle' : result === 'old-assignment' ? 'running' : 'terminal',
            ownedWork: result === 'active' || result === 'old-assignment' ? 'active' : 'confirmed-stopped' },
        }
      }
      await driver.resume()
      effects.start()
      await effects.idle()
      expect(dispatch).not.toHaveBeenCalled()
      expect(report).toHaveBeenCalledWith('ticket', { state: 'failed', summary: expect.stringContaining(old.attemptId) })
      expect(store.execution.getAttempt(old.attemptId)?.observation.ownedWork).toBe(result === 'old-assignment' ? 'active' : 'unknown')
      expect(store.tickets.get('ticket')?.assignments[0]?.state).toBe('pending')
      expect(slots.used()).toBe(0)
    },
  )

  it('does not dispatch or report after a human stops the Ticket during the ownership query', async () => {
    const { ticket, gateway, dispatch, report, slots } = fixture(false)
    const old = previousWriter()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    gateway.reconcile = async previous => {
      entered.resolve()
      await release.promise
      return { ref: previous, disposition: 'terminal', evidence: [], observation: { ...idle, ref: previous, state: 'terminal' } }
    }
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    const work = effects.idle()
    await entered.promise
    ticket.ended = { at: createdAt, by: 'human', outcome: 'stopped' }
    ticket.assignments[0]!.state = 'ended'
    store.tickets.save(ticket)
    driver.stop(ticket, ticket.assignments[0]!, 'Stopped by a person')
    release.resolve()
    await work
    expect(dispatch).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
    expect(store.execution.getAttempt(old.attemptId)?.observation.ownedWork).toBe('unknown')
    expect(slots.used()).toBe(0)
  })
})

describe('shared node capacity', () => {
  const full = async (cmd: ExecutionCommand): Promise<CommandReceipt> => ({
    commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'full', state: 'rejected',
    error: { code: 'NODE_CAPACITY_EXHAUSTED', retryable: true, phase: cmd.kind === 'start' ? 'start' : 'input', message: 'Full' },
  })

  it.each(['start', 'submit'] as const)('retries the same %s after restart without occupying a slot or acknowledging an input', async kind => {
    const first = kind === 'start' ? fixtureWithInitialInput() : fixture()
    first.dispatch.mockImplementationOnce(full)
    if (kind === 'start') driver.start(first.ticket, first.ticket.assignments[0]!)
    else queueInput('initial')
    effects.start()
    await effects.idle()
    expect(first.dispatch).toHaveBeenCalledOnce()
    const command = first.dispatch.mock.calls[0]![0]
    expect(command.kind).toBe(kind)
    expect(first.slots.used()).toBe(0)
    expect(first.report).not.toHaveBeenCalled()
    expect(store.tickets.get('ticket')?.delivery).toBeUndefined()
    expect(store.tickets.get('ticket')?.undelivered).toEqual(['initial'])
    expect(capacityWait(store.execution, command.ref)).toMatchObject({ nodeId: 'node', kind })
    const next = await reopenController()
    const reconcile = vi.spyOn(next.gateway, 'reconcile')
    await driver.resume()
    effects.start()
    await effects.idle()
    expect(reconcile).not.toHaveBeenCalled()
    expect(next.dispatch).not.toHaveBeenCalled()
    expect(next.slots.used()).toBe(0)
    await vi.advanceTimersByTimeAsync(20_001)
    await effects.idle()
    expect(next.dispatch).toHaveBeenCalledExactlyOnceWith(command)
    expect(capacityWait(store.execution, command.ref)).toBeUndefined()
    expect(next.slots.used()).toBe(1)
    expect(store.execution.listAttemptsForTicket('ticket')).toHaveLength(1)
    expect(store.tickets.get('ticket')?.undelivered).toEqual([])
    expect(store.execution.getCommandRecord(command.commandId)?.status).toBe('settled')
  })

  it('keeps the previous writer protected across restart while the next turn is refused as busy', async () => {
    const first = fixture()
    first.dispatch.mockImplementationOnce(async cmd => ({ ...await full(cmd), state: 'rejected',
      error: { code: 'ATTEMPT_BUSY', phase: 'input', retryable: true, message: 'previous turn' } }))
    queueInput('follow-up')
    effects.start()
    await effects.idle()
    const command = first.dispatch.mock.calls[0]![0]
    expect(capacityWait(store.execution, command.ref)).toMatchObject({ kind: 'submit', previousTurn: true })
    expect(first.slots.used()).toBe(1)
    expect(store.execution.getAttempt(command.ref.attemptId)?.observation.ownedWork).toBe('active')
    expect(store.tickets.get('ticket')?.undelivered).toEqual(['follow-up'])
    const next = await reopenController()
    await driver.resume()
    expect(next.slots.used()).toBe(1)
    effects.start()
    await vi.advanceTimersByTimeAsync(20_001)
    await effects.idle()
    expect(next.dispatch).toHaveBeenCalledExactlyOnceWith(command)
    expect(store.tickets.get('ticket')?.undelivered).toEqual([])
    expect(store.execution.getCommandRecord(command.commandId)?.status).toBe('settled')
  })

  it('keeps a follow-up queued while a replacement start has not reached the node', async () => {
    const { ticket, dispatch, gateway } = fixtureWithInitialInput()
    ticket.assignments[0]!.state = 'running'
    store.tickets.save(ticket)
    dispatch.mockImplementationOnce(full)
    const reconcile = vi.spyOn(gateway, 'reconcile')
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    const command = dispatch.mock.calls[0]![0]
    expect(capacityWait(store.execution, command.ref)?.kind).toBe('start')
    queueInput('follow-up')
    await effects.idle()
    expect(reconcile).not.toHaveBeenCalled()
    expect(store.tickets.get('ticket')?.delivery).toBeUndefined()
    expect(store.tickets.get('ticket')?.undelivered).toEqual(['initial', 'follow-up'])
    await vi.advanceTimersByTimeAsync(6500)
    await effects.idle()
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch).toHaveBeenLastCalledWith(command)
    expect(store.tickets.get('ticket')?.undelivered).toEqual(['follow-up'])
  })

  it('cancels an unadmitted start locally without waiting for a nonexistent writer', async () => {
    const { ticket, dispatch, slots } = fixtureWithInitialInput()
    dispatch.mockImplementationOnce(full)
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    const command = dispatch.mock.calls[0]![0]
    ticket.assignments[0]!.state = 'ended'
    store.tickets.save(ticket)
    driver.stop(ticket, ticket.assignments[0]!, 'cancelled')
    await vi.advanceTimersByTimeAsync(20_001)
    await effects.idle()
    expect(dispatch).toHaveBeenCalledOnce()
    expect(slots.used()).toBe(0)
    expect(effects.pending('hosted-cancel')).toBe(false)
    expect(store.execution.getAttempt(command.ref.attemptId)).toMatchObject({ cancelled: true,
      observation: { state: 'terminal', ownedWork: 'confirmed-stopped' } })
  })

  it('does not drop ownership if an ambiguous start is later refused for capacity', async () => {
    const { ticket, dispatch, slots } = fixtureWithInitialInput()
    dispatch.mockRejectedValueOnce(new Error('lost receipt')).mockImplementationOnce(full)
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    await vi.advanceTimersByTimeAsync(5100)
    await effects.idle()
    const command = dispatch.mock.calls[0]![0]
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(slots.used()).toBe(1)
    expect(store.execution.getCommandRecord(command.commandId)?.status).toBe('unknown')
    expect(store.tickets.get('ticket')?.undelivered).toEqual(['initial'])
  })
})

describe('durable remote follow-up delivery', () => {
  it('preserves pending review until a new human follow-up is classified and ignores an old handoff after acceptance', () => {
    const { ticket, report, turnEnded, relay } = fixture()
    const assignment = ticket.assignments[0]!
    assignment.report = { state: 'ready', summary: 'Previous result', at: createdAt, turnId: 'first', version: 'v1', coveredInputIds: [] }
    assignment.deliveredAt = createdAt
    ticket.review = { state: 'approved', at: createdAt, reportVersion: 'v1' }
    ticket.inputs.push({ kind: 'trigger', id: 'input', triggerId: 'request', at: createdAt, human: true, disposition: 'pending' })
    store.tickets.save(ticket)
    const host = { store, engine: { report, turnEnded }, sessions: { relay } }
    settleHostedOutcome(host, ticket.id, assignment.id, { state: 'waiting', summary: 'Done' })
    expect(turnEnded).toHaveBeenCalledOnce()
    expect(report).not.toHaveBeenCalled()
    expect(relay).not.toHaveBeenCalled()
    expect(store.tickets.get(ticket.id)?.review).toEqual(ticket.review)
    expect(hostedHandedOff(assignment, 'first')).toBe(true)
    expect(hostedHandedOff(assignment, 'second')).toBe(false)
    assignment.followupsResolved = true
    expect(hostedHandedOff(assignment, 'second')).toBe(true)
  })

  it('rolls back an unannounced launch failure and never records a fictitious completed turn', () => {
    const { ticket, report, turnEnded, relay } = fixture(false)
    report.mockImplementation(() => {
      const next = store.tickets.get(ticket.id)!
      next.assignments[0]!.report = { state: 'failed', summary: 'No runtime', at: createdAt }
      store.tickets.save(next)
      return next
    })
    relay.mockImplementationOnce(() => { throw new Error('relay unavailable') })
    const host = { store, engine: { report, turnEnded }, sessions: { relay } }
    expect(() => failHostedAssignment(host, ticket.id, 'asg', 'No runtime')).toThrow('relay unavailable')
    expect(store.tickets.get(ticket.id)?.assignments[0]?.report).toBeUndefined()
    failHostedAssignment(host, ticket.id, 'asg', 'No runtime')
    expect(turnEnded).not.toHaveBeenCalled()
    expect(store.tickets.get(ticket.id)?.assignments[0]?.report?.state).toBe('failed')
    expect(relay).toHaveBeenLastCalledWith(expect.any(String), expect.stringContaining('No runtime'))
  })

  it('repeats proactive authorization limits on empty native resume turns', () => {
    const prompt = formatExternalAgentTurnPrompt({ brief: { title: 'Task', mandate: {
      strength: 'inferred', scope: 'Only internal changes', policyVersion: 'policy-3',
    } } } as StartSpec, { id: 'next', mode: 'next-turn', inputs: [], providedThroughSeq: 0 }, false)
    expect(prompt).toContain('Only internal changes')
    expect(prompt).toContain('policy-3')
    expect(prompt).toContain('stop and report dropped')
    expect(prompt).toContain('Continue working on ticket')
  })

  it('keeps the replacement queued across a restart until cancellation is confirmed', async () => {
    const { ticket, dispatch } = fixture()
    store.execution.updateAttemptObservation(ref.attemptId, { ...idle, state: 'running', ownedWork: 'active' })
    dispatch.mockImplementationOnce(async cmd => ({ commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'offline', state: 'rejected',
      error: { code: 'NODE_UNAVAILABLE', phase: 'stop', retryable: true, message: 'Node offline' } }))
    driver.stop(ticket, ticket.assignments[0]!, 'manual retry')
    ticket.assignments[0]!.state = 'ended'
    ticket.assignments.push({ id: 'asg-2', state: 'pending', createdAt })
    store.tickets.save(ticket)
    driver.start(ticket, ticket.assignments[1]!)
    effects.start()
    await effects.idle()
    expect(effects.pending('hosted-cancel')).toBe(true)
    expect(effects.pending('hosted-launch')).toBe(true)
    expect(dispatch.mock.calls.map(([command]) => command.kind)).toEqual(['cancel'])
    const next = await reopenController()
    next.gateway.inspect = async () => ({ ...idle, state: 'terminal' })
    await driver.resume()
    effects.start()
    await effects.idle()
    expect(next.dispatch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2100)
    await effects.idle()
    expect(next.dispatch.mock.calls.map(([command]) => command.kind)).toEqual(['cancel'])
    expect(effects.pending('hosted-cancel')).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    await effects.idle()
    expect(next.report).not.toHaveBeenCalled()
    expect(effects.pending('hosted-launch')).toBe(false)
    expect(next.dispatch.mock.calls.map(([command]) => command.kind)).toEqual(['cancel', 'start'])
    expect(next.dispatch.mock.calls[0]![0].commandId).toBe(dispatch.mock.calls[0]![0].commandId)
    expect(next.dispatch.mock.calls[1]![0].ref.scope.assignmentId).toBe('asg-2')
    expect(store.execution.getAttempt(ref.attemptId)?.observation).toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped' })
  })

  it('keeps a current idle session fenced when cancellation is refused', async () => {
    const { ticket, dispatch, relay } = fixture()
    dispatch.mockImplementationOnce(async cmd => ({ commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'denied', state: 'rejected',
      error: { code: 'COMMAND_CONFLICT', phase: 'stop', retryable: false, message: 'Cancellation rejected' } }))
    driver.stop(ticket, ticket.assignments[0]!, 'manual stop')
    effects.start()
    await effects.idle()
    expect(effects.pending('hosted-cancel')).toBe(false)
    expect(store.execution.getAttempt(ref.attemptId)?.observation.ownedWork).toBe('unknown')
    expect(relay).toHaveBeenCalledWith(`hosted-cancel:${ref.attemptId}:unconfirmed`, expect.stringContaining('Cancellation rejected'))
  })

  it('tracks a refused cancellation after the Ticket ends and only accepts proof for the original fence after restart', async () => {
    const { ticket, dispatch, report } = fixture()
    ticket.ended = { at: createdAt, by: 'human', outcome: 'stopped' }
    ticket.assignments[0]!.state = 'ended'
    store.tickets.save(ticket)
    dispatch.mockImplementationOnce(async cmd => ({ commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'denied', state: 'rejected',
      error: { code: 'COMMAND_CONFLICT', phase: 'stop', retryable: false, message: 'Cancellation rejected' } }))
    driver.stop(ticket, ticket.assignments[0]!, 'manual stop')
    effects.start()
    await effects.idle()
    expect(dispatch.mock.calls.map(([cmd]) => cmd.kind)).toEqual(['cancel'])
    expect(report).not.toHaveBeenCalled()
    expect(effects.pending('hosted-cancel')).toBe(false)
    expect(effects.pending('hosted-stop-check', ref.attemptId)).toBe(true)
    expect(store.execution.getAttempt(ref.attemptId)).toMatchObject({ cancelled: true, observation: { ownedWork: 'unknown' } })
    const relay = vi.fn()
    const before = new Watchdog({ store, relay, paused: () => false })
    expect(before.tick(true)).toMatchObject([{ kind: 'cancellation_waiting', attemptId: ref.attemptId, ticketId: ticket.id }])
    const id = before.status!.active[0]!.id

    const next = await reopenController()
    const other = { ...ref, fence: ref.fence + 1 }
    const reconcile = vi.spyOn(next.gateway, 'reconcile')
      .mockResolvedValueOnce({ ref: other, disposition: 'terminal', observation: { ...idle, ref: other, state: 'terminal' }, evidence: [] })
      .mockResolvedValueOnce({ ref, disposition: 'terminal', observation: { ...idle, state: 'terminal' }, evidence: [] })
    const watchdog = new Watchdog({ store, relay, paused: () => false })
    await driver.resume()
    effects.start()
    await vi.advanceTimersByTimeAsync(60_001)
    await effects.idle()
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(ref)
    expect(store.execution.getAttempt(ref.attemptId)?.observation.ownedWork).toBe('unknown')
    expect(watchdog.tick(true)).toHaveLength(1)
    expect(watchdog.status!.active[0]?.id).toBe(id)
    expect(relay).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(60_001)
    await effects.idle()
    expect(effects.pending('hosted-stop-check')).toBe(false)
    expect(store.execution.getAttempt(ref.attemptId)?.observation).toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped' })
    expect(watchdog.tick(true)).toEqual([])
    expect(watchdog.status!.recent[0]).toMatchObject({ id, resolution: 'original worker confirmed stopped' })
    expect(next.dispatch).not.toHaveBeenCalled()
    expect(next.report).not.toHaveBeenCalled()
    expect(store.tickets.get(ticket.id)?.ended).toEqual(ticket.ended)
    expect(driver.runningTicketIds()).toEqual([])
  })

  it('does not reuse a previous handoff after the latest submitted turn dies without producing events', async () => {
    const { ticket, gateway, report } = fixture()
    ticket.assignments[0]!.report = { state: 'blocked', turnId: 'old', summary: 'Earlier blocker', at: createdAt }
    ticket.assignments[0]!.deliveredAt = '2026-01-01T00:00:01.000Z'
    store.tickets.save(ticket)
    store.execution.appendEvent(ref, 'previous-turn', { kind: 'turn.ended', status: 'completed', turnId: 'old' })
    store.execution.recordCommand({ version: 1, kind: 'submit', ref, issuedAt: createdAt, commandId: 'submit-latest', ordinal: 2,
      turn: { id: 'latest', mode: 'next-turn', providedThroughSeq: 1, inputs: [] } }, 'latest-digest')
    store.execution.settleCommand('submit-latest')
    gateway.reconcile = async () => ({ ref, disposition: 'terminal', observation: { ...idle, state: 'terminal',
      exit: { kind: 'failure', at: createdAt, error: { phase: 'observe', code: 'PROVIDER_EXIT', retryable: false, message: 'New turn failed' } } }, evidence: [] })
    await driver.resume()
    expect(report).toHaveBeenCalledWith('ticket', { state: 'failed', summary: 'New turn failed' })
  })

  it('retains an offline queue and its first outage time through unknown state and stale cursors', async () => {
    const { gateway, dispatch } = fixture()
    const key = KV.hosted.deliveryWait(scope.assignmentId)
    const reconcile = vi.spyOn(gateway, 'reconcile')
    reconcile.mockRejectedValueOnce(new Error('node offline'))
      .mockResolvedValueOnce({ ref, disposition: 'unknown', observation: { ...idle, state: 'unknown', ownedWork: 'unknown', lastEventSeq: 0 }, evidence: [] })
      .mockResolvedValueOnce({ ref, disposition: 'still-running', observation: { ...idle, lastEventSeq: 0 }, evidence: [] })
    queueInput('followup')
    effects.start()
    await effects.idle()
    const initial = store.get(key)
    expect(initial).toMatchObject({ ticketId: scope.ticketId, assignmentId: scope.assignmentId, attemptId: ref.attemptId, nodeId: scope.nodeId })
    for (let index = 0; index < 2; index++) {
      await vi.advanceTimersByTimeAsync(2000)
      await effects.idle()
      expect(dispatch).not.toHaveBeenCalled()
      expect(store.get(key)?.since).toBe(initial?.since)
      expect(store.get(key)?.at).not.toBe(initial?.at)
      expect(store.tickets.get('ticket')?.undelivered).toEqual(['followup'])
      expect(store.tickets.get('ticket')?.delivery).toBeUndefined()
    }
    await vi.advanceTimersByTimeAsync(2100)
    await effects.idle()
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ ref, kind: 'submit', turn: { inputs: [{ id: 'followup' }] } })
    expect(store.get(key)).toBeUndefined()
    expect(store.tickets.get('ticket')?.undelivered).toEqual([])
  })

  it('settles a missed result before forwarding a follow-up to a reconnected idle node', async () => {
    const { gateway, dispatch, report, turnEnded } = fixture()
    const unblock = Promise.withResolvers<void>()
    gateway.readEvents = async (r, cursor, limit) => {
      await unblock.promise
      return remote.execution.readEvents(r, cursor, limit)
    }
    remote.execution.appendEvent(ref, 'start', { kind: 'turn.started', turnId: 'remote' })
    remote.execution.appendEvent(ref, 'result', { kind: 'result.candidate', turnId: 'remote', content: [{ kind: 'text', text: 'Last remote result' }] })
    remote.execution.appendEvent(ref, 'end', { kind: 'turn.ended', turnId: 'remote', status: 'completed' })
    remote.execution.appendEvent(ref, 'log', { kind: 'user.input', turnId: 'remote', text: 'stored transcript' })
    queueInput('next')
    effects.start()
    await effects.idle()
    expect(dispatch).not.toHaveBeenCalled()
    expect(store.tickets.get('ticket')?.undelivered).toEqual(['next'])
    unblock.resolve()
    await vi.advanceTimersByTimeAsync(2100)
    await effects.idle()
    expect(turnEnded).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledWith('ticket', { state: 'waiting', summary: 'Last remote result' })
    expect(dispatch).toHaveBeenCalledOnce()
    expect(report.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!)
    expect(store.execution.getAttempt(ref.attemptId)?.observation.lastEventSeq).toBe(5)
    expect(store.tickets.get('ticket')?.undelivered).toEqual([])
  })

  it('keeps a queued correction with the original request and avoids duplicating the batch origin', async () => {
    const { ticket, dispatch } = fixtureWithInitialInput()
    ticket.origin.triggerIds = ['origin', 'origin']
    ticket.undelivered.push('initial')
    store.tickets.save(ticket)
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ kind: 'start', initialTurn: {
      inputs: [{ id: 'origin', ticketSeq: 1 }, { id: 'initial', ticketSeq: 2 }], providedThroughSeq: 2,
    } })
  })
})

describe('hosted execution ownership across stop, delivery and recovery', () => {
  it.each(['CODEX_TURN_TIMEOUT', 'ACP_TURN_TIMEOUT'])('rebuilds a stopped %s without a thread and carries undigested corrections', async code => {
    const { ticket, gateway, dispatch } = fixture()
    ticket.inputs.push({ id: 'edit', kind: 'trigger', triggerId: 'amend', at: createdAt, deliveredTo: 'asg', readAt: null })
    store.triggers.save({ ...store.triggers.get('origin')!, id: 'amend', text: 'Use blue instead' })
    store.tickets.save(ticket)
    const observation = { ...idle, lastEventSeq: 3, conversation: undefined }
    remote.execution.appendEvent(ref, 'timeout', { kind: 'turn.ended', turnId: 'bad', status: 'failed',
      error: { code, phase: 'observe', message: 'Timeout', retryable: true } })
    remote.execution.appendEvent(ref, 'idle', { kind: 'attempt.status', observation })
    gateway.inspect = async () => observation
    await driver.resume()
    effects.start()
    await vi.advanceTimersByTimeAsync(15001)
    await effects.idle()
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ kind: 'start', ref: { fence: 2 }, spec: { continuity: { kind: 'new' } },
      initialTurn: { inputs: [{ id: 'origin' }, { id: 'edit' }] } })
  })

  it('keeps a quiet live worker, backs off on missing events and accounts for a verified stop without a final event', async () => {
    const { gateway, report, dispatch, slots } = fixture()
    const active = { ...idle, state: 'running' as const, ownedWork: 'active' as const }
    store.execution.updateAttemptObservation(ref.attemptId, active)
    gateway.reconcile = async () => ({ ref, disposition: 'still-running', observation: active, evidence: [] })
    await driver.resume()
    await vi.advanceTimersByTimeAsync(32_000)
    expect(report).not.toHaveBeenCalled()
    expect(slots.launches()).toBe(0)
    const gap = vi.fn<ExecutionGateway['reconcile']>(async () => ({ ref, disposition: 'still-running', observation: { ...active, lastEventSeq: 2 }, evidence: [] }))
    gateway.reconcile = gap
    await vi.advanceTimersByTimeAsync(40_000)
    expect(gap.mock.calls.length).toBeLessThan(10)
    expect(report).not.toHaveBeenCalled()
    gateway.reconcile = async () => ({ ref, disposition: 'terminal', observation: { ...idle, state: 'terminal',
      exit: { kind: 'failure', at: createdAt, error: { code: 'STOPPED', phase: 'observe', message: 'Node exited', retryable: false } } }, evidence: [] })
    await vi.advanceTimersByTimeAsync(16_000)
    expect(report).toHaveBeenCalledExactlyOnceWith('ticket', { state: 'failed', summary: 'Node exited' })
    expect(slots.launches()).toBe(1)
    expect(store.execution.getAttempt('att')!.observation.state).toBe('terminal')
    expect(dispatch).not.toHaveBeenCalled()
  })

  it.each(['orphaned', 'unknown'] as const)('quarantines a lost writer on empty pages after reconnect (%s)', async disposition => {
    const { gateway, report, slots, dispatch } = fixture()
    const active = { ...idle, state: 'running' as const, ownedWork: 'active' as const }
    store.execution.updateAttemptObservation(ref.attemptId, active)
    gateway.reconcile = async () => ({ ref, disposition: 'still-running', observation: active, evidence: [] })
    const read = gateway.readEvents
    gateway.readEvents = async () => { throw new Error('offline') }
    await driver.resume()
    await vi.advanceTimersByTimeAsync(1)
    gateway.readEvents = read
    gateway.reconcile = async () => ({ ref, disposition, observation: { ...active, ownedWork: 'unknown' }, evidence: ['no-ledger-record'] })
    await vi.advanceTimersByTimeAsync(32_000)
    expect(slots.launches()).toBe(1)
    expect(store.execution.getAttempt('att')!.observation.ownedWork).toBe('unknown')
    expect(dispatch).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledExactlyOnceWith('ticket', expect.objectContaining({ state: 'failed' }))
    const ticket = store.tickets.get('ticket')!
    store.tickets.save({ ...ticket, ended: { by: 'human', at: createdAt, outcome: 'stopped' } })
    const relay = vi.fn()
    const patrol = new Watchdog({ store, paused: () => false, relay })
    expect(patrol.tick(true)).toMatchObject([{ kind: 'writer_unconfirmed', attemptId: 'att', ticketId: 'ticket' }])
    patrol.tick(true)
    expect(relay).toHaveBeenCalledOnce()
    store.execution.updateAttemptObservation('att', { ...idle, state: 'terminal' })
    expect(patrol.tick(true)).toEqual([])
    expect(patrol.status?.recent[0]?.resolution).toBe('original worker confirmed stopped')
  })

  it('recovers a remote timeout interrupted during inspect and settles its retry exactly once', async () => {
    const first = fixture()
    remote.execution.appendEvent(ref, 'timeout', { kind: 'turn.ended', turnId: 'bad', status: 'failed',
      error: { code: 'CODEX_TURN_TIMEOUT', phase: 'observe', message: 'Turn timed out', retryable: true } })
    remote.execution.appendEvent(ref, 'idle', { kind: 'attempt.status', observation: { ...idle, lastEventSeq: 3 } })
    first.gateway.readEvents = async (r, cursor) => remote.execution.readEvents(r, cursor, 1)
    const inspect = vi.fn(async () => { throw new Error('Remote disconnected before inspect') })
    first.gateway.inspect = inspect
    await driver.resume()
    effects.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(inspect).toHaveBeenCalledOnce()
    expect(first.report).not.toHaveBeenCalled()
    expect(first.dispatch).not.toHaveBeenCalled()

    const next = await reopenController()
    next.dispatch.mockImplementationOnce(async cmd => {
      if (cmd.kind !== 'submit') throw new Error('Must reuse the same attempt')
      remote.execution.appendEvent(ref, 'retry-ended', { kind: 'turn.ended', turnId: cmd.turn.id, status: 'completed' })
      remote.execution.appendEvent(ref, 'retry-idle', { kind: 'attempt.status', observation: { ...idle, lastEventSeq: 5 } })
      return { commandId: cmd.commandId, ref, requestDigest: 'ack', state: 'durably-accepted', recordedAt: createdAt }
    })
    await driver.resume()
    effects.start()
    await vi.advanceTimersByTimeAsync(14999)
    expect(next.dispatch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await effects.idle()
    expect(next.dispatch).toHaveBeenCalledOnce()
    expect(next.dispatch.mock.calls[0]![0]).toMatchObject({ kind: 'submit', ref, ordinal: 2,
      turn: { inputs: [{ id: 'retry:asg:1' }] } })
    expect(next.turnEnded).toHaveBeenCalledOnce()
    expect(next.report).toHaveBeenCalledExactlyOnceWith('ticket', expect.objectContaining({ state: 'waiting' }))
    expect(store.execution.getAttempt(ref.attemptId)?.observation.lastEventSeq).toBe(5)

    const settled = await reopenController()
    await driver.resume()
    effects.start()
    await vi.advanceTimersByTimeAsync(120000)
    expect(settled.dispatch).not.toHaveBeenCalled()
    expect(settled.report).not.toHaveBeenCalled()
    expect(settled.turnEnded).not.toHaveBeenCalled()
    expect(settled.slots.used()).toBe(0)
  })

  it('keeps the remaining backoff and the three-retry limit across controller restarts', async () => {
    const first = fixture()
    await runRetry(first.gateway, 5000)
    expect(first.dispatch).not.toHaveBeenCalled()
    expect(first.slots.used()).toBe(0)
    for (const [index, remaining] of [10000, 30000, 60000].entries()) {
      const next = await reopenController()
      const observation = { ...idle, lastEventSeq: 3 + 2 * index }
      next.gateway.inspect = async () => observation
      next.dispatch.mockImplementationOnce(async command => {
        if (command.kind !== 'submit') throw new Error('Expected a submit')
        remote.execution.appendEvent(ref, `timeout-${index}`, { kind: 'turn.ended', turnId: command.turn.id, status: 'failed',
          error: { code: 'CODEX_TURN_TIMEOUT', phase: 'observe', message: 'Still timed out', retryable: true } })
        observation.lastEventSeq += 2
        remote.execution.appendEvent(ref, `idle-${index}`, { kind: 'attempt.status', observation })
        return { commandId: command.commandId, ref, requestDigest: 'ack', state: 'durably-accepted', recordedAt: createdAt }
      })
      await driver.resume()
      effects.start()
      await vi.advanceTimersByTimeAsync(remaining - 1)
      expect(next.dispatch).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await effects.idle()
      expect(next.dispatch).toHaveBeenCalledOnce()
      expect(next.dispatch.mock.calls[0]![0]).toMatchObject({ kind: 'submit', ordinal: index + 2 })
      if (index < 2) expect(next.report).not.toHaveBeenCalled()
      else {
        expect(next.report).toHaveBeenCalledExactlyOnceWith('ticket', { state: 'failed', summary: 'Still timed out' })
        await vi.advanceTimersByTimeAsync(120000)
        expect(next.dispatch).toHaveBeenCalledOnce()
      }
    }
  })

  it('does not restore a timer cancelled before its first submission', async () => {
    const first = fixture()
    await runRetry(first.gateway, 5000)
    const terminal: AttemptObservation = { ...idle, lastEventSeq: 3, state: 'terminal', exit: { kind: 'cancelled', at: createdAt } }
    first.gateway.inspect = async () => terminal
    await driver.cancelWorkers()
    expect(first.dispatch.mock.calls.map(([cmd]) => cmd.kind)).toEqual(['cancel'])
    const next = await reopenController()
    next.gateway.reconcile = async () => ({ ref, observation: terminal, disposition: 'terminal', evidence: [] })
    await driver.resume()
    effects.start()
    await vi.advanceTimersByTimeAsync(20000)
    expect(next.dispatch).not.toHaveBeenCalled()
    expect(next.slots.used()).toBe(0)
  })

  it('replays a lost retry receipt after restart, observing the prior result before delivering new user input', async () => {
    const first = fixture()
    first.dispatch.mockImplementationOnce(async command => {
      if (command.kind !== 'submit') throw new Error('Expected a submit')
      remote.execution.appendEvent(ref, 'retry-ended', { kind: 'turn.ended', status: 'completed', turnId: command.turn.id })
      return { commandId: command.commandId, ref, requestDigest: 'rpc-error', state: 'rejected',
        error: { code: 'REQUEST_TIMEOUT', message: 'Lost reply', retryable: true, phase: 'observe' } }
    })
    await runRetry(first.gateway)
    expect(first.dispatch).toHaveBeenCalledOnce()
    const original = first.dispatch.mock.calls[0]![0]
    expect(original).toMatchObject({ kind: 'submit', ordinal: 2, ref, turn: { inputs: [{ source: 'system-note' }] } })
    expect(store.execution.pendingSubmit(ref.attemptId)).toMatchObject({ status: 'unknown', command: original })
    expect(store.execution.getAttempt(ref.attemptId)?.observation).toMatchObject({ lastEventSeq: 3, ownedWork: 'active' })
    expect(first.slots.used()).toBe(1)
    expect(first.report).not.toHaveBeenCalled()
    expect(store.tickets.get(scope.ticketId)?.delivery).toBeUndefined()
    const next = await reopenController()
    const read = vi.spyOn(next.gateway, 'readEvents')
    queueInput('later')
    await driver.resume()
    effects.start()
    await effects.idle()
    await vi.advanceTimersByTimeAsync(2100)
    await effects.idle()
    expect(next.dispatch.mock.calls[0]![0]).toEqual(original)
    expect(read.mock.calls[0]![1]).toBe(3)
    expect(next.turnEnded).toHaveBeenCalledOnce()
    expect(store.execution.getCommandRecord(original.commandId)?.status).toBe('settled')
    expect(next.dispatch).toHaveBeenCalledTimes(2)
    expect(next.dispatch.mock.calls[1]![0]).toMatchObject({ kind: 'submit', ordinal: 3, turn: { inputs: [{ id: 'later' }] } })
    expect(store.tickets.get(scope.ticketId)?.undelivered).toEqual([])
  })

  it('reports a rejected automatic retry as an execution failure without a fictitious user delivery', async () => {
    const { gateway, dispatch, report, slots } = fixture()
    dispatch.mockImplementationOnce(async command => ({ commandId: command.commandId, ref, requestDigest: 'rpc-error', state: 'rejected',
      error: { code: 'SESSION_NOT_OPEN', message: 'Thread unavailable', retryable: false, phase: 'input' } }))
    await runRetry(gateway)
    expect(report).toHaveBeenCalledExactlyOnceWith('ticket', { state: 'failed', summary: 'Thread unavailable' })
    expect(store.execution.pendingSubmit(ref.attemptId)).toBeUndefined()
    expect(store.tickets.get(scope.ticketId)?.delivery).toBeUndefined()
    expect(slots.used()).toBe(0)
  })

  it('never replays an unacknowledged automatic retry once cancelWorkers has stopped it', async () => {
    const { gateway, dispatch, slots } = fixture()
    dispatch.mockRejectedValueOnce(new Error('remote transport closed'))
    await runRetry(gateway)
    const terminal: AttemptObservation = { ...idle, lastEventSeq: 3, state: 'terminal', exit: { kind: 'cancelled', at: createdAt } }
    gateway.inspect = async () => terminal
    await driver.cancelWorkers()
    expect(dispatch.mock.calls.map(([cmd]) => cmd.kind)).toEqual(['submit', 'cancel'])
    expect(store.execution.listRecoverableCommands()).toEqual([])
    expect(slots.used()).toBe(0)
    const next = await reopenController()
    next.gateway.reconcile = async () => ({ ref, observation: terminal, disposition: 'terminal', evidence: [] })
    await driver.resume()
    effects.start()
    await vi.advanceTimersByTimeAsync(20000)
    await effects.idle()
    expect(next.dispatch).not.toHaveBeenCalled()
    expect(next.slots.used()).toBe(0)
  })

  it.each(['accepted', 'timeout'] as const)('ignores a late %s result after cancelWorkers cancelled an in-flight start', async late => {
    const { ticket, dispatch, gateway, slots, report } = fixture(false)
    const receipt = Promise.withResolvers<CommandReceipt>()
    dispatch.mockImplementationOnce(() => receipt.promise)
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await vi.advanceTimersByTimeAsync(0)
    const command = dispatch.mock.calls[0]![0]
    expect(command.kind).toBe('start')
    gateway.inspect = async r => ({ ...idle, ref: r, state: 'terminal', exit: { kind: 'cancelled', at: createdAt } })
    await driver.cancelWorkers()
    if (late === 'accepted') receipt.resolve({ commandId: command.commandId, ref: command.ref, state: 'durably-accepted', requestDigest: 'late', recordedAt: createdAt })
    else receipt.reject(new Error('timeout'))
    await effects.idle()
    await vi.advanceTimersByTimeAsync(5100)
    await effects.idle()
    expect(store.execution.getCommandRecord(command.commandId)).toMatchObject({ status: 'failed', error: { code: 'ATTEMPT_CANCELLED' } })
    expect(dispatch.mock.calls.map(([cmd]) => cmd.kind)).toEqual(['start', 'cancel'])
    expect(report).not.toHaveBeenCalled()
    expect(slots.used()).toBe(0)
  })

  it('replays the same follow-up after restart and never acknowledges a newer input with the older receipt', async () => {
    const first = fixture()
    first.dispatch.mockImplementationOnce(async cmd => {
      if (cmd.kind !== 'submit') throw new Error('Expected a submit')
      expect(store.execution.verifiedTurnInputs(ref, cmd.turn.id)).toEqual(['first'])
      expect(store.execution.verifiedTurnInputs({ ...ref, fence: ref.fence + 1 }, cmd.turn.id)).toBeUndefined()
      expect(store.execution.verifiedTurnInputs(ref, 'old')).toBeUndefined()
      remote.execution.appendEvent(ref, 'first-result', { kind: 'turn.ended', status: 'completed', turnId: cmd.turn.id })
      return { commandId: cmd.commandId, ref: cmd.ref, state: 'rejected', requestDigest: 'rpc-error',
        error: { code: 'REQUEST_TIMEOUT', message: 'No acknowledgement', retryable: true, phase: 'observe' } }
    })
    queueInput('first')
    effects.start()
    await effects.idle()
    const original = first.dispatch.mock.calls[0]![0]
    expect(original.ref).toEqual(ref)
    expect(first.slots.used()).toBe(1)
    expect(store.tickets.get(scope.ticketId)?.undelivered).toEqual(['first'])
    expect(store.execution.getCommandRecord(original.commandId)?.status).toBe('unknown')
    expect(store.get(KV.hosted.deliveryWait(scope.assignmentId))).toMatchObject({ attemptId: ref.attemptId })
    const next = await reopenController()
    queueInput('second')
    const read = vi.spyOn(next.gateway, 'readEvents')
    await driver.resume()
    effects.start()
    await effects.idle()
    await vi.advanceTimersByTimeAsync(2100)
    await effects.idle()
    expect(next.dispatch.mock.calls[0]![0]).toEqual(original)
    expect(read.mock.calls[0]![1]).toBe(1)
    expect(next.turnEnded).toHaveBeenCalledOnce()
    expect(store.execution.getCommandRecord(original.commandId)?.status).toBe('settled')
    expect(next.dispatch).toHaveBeenCalledTimes(2)
    const second = next.dispatch.mock.calls[1]![0]
    expect(second).toMatchObject({ kind: 'submit', ordinal: 3, turn: { inputs: [{ id: 'second' }] } })
    expect(second.commandId).not.toBe(original.commandId)
    if (original.kind !== 'submit' || second.kind !== 'submit') throw new Error('Expected two input submissions')
    expect(second.turn.inputs[0]!.ticketSeq).toBeGreaterThan(original.turn.inputs[0]!.ticketSeq)
    expect(store.get(KV.hosted.deliveryWait(scope.assignmentId))).toBeUndefined()
    expect(store.tickets.get(scope.ticketId)?.undelivered).toEqual([])
    expect(store.tickets.get(scope.ticketId)?.delivery).toBeUndefined()
    expect(next.slots.used()).toBe(1)
  })

  it('cancels an indeterminate submission without ever resending after stop', async () => {
    const { dispatch, slots, gateway } = fixture()
    dispatch.mockRejectedValueOnce(new Error('remote transport closed'))
    queueInput('first')
    effects.start()
    await effects.idle()
    expect(slots.used()).toBe(1)
    gateway.inspect = async () => ({ ...idle, state: 'terminal' })
    const ticket = store.tickets.get(scope.ticketId)!
    ticket.ended = { at: createdAt, by: 'human', outcome: 'stopped' }
    ticket.assignments[0]!.state = 'ended'
    store.tickets.save(ticket)
    driver.stop(ticket, ticket.assignments[0]!, 'manual stop')
    expect(store.get(KV.hosted.deliveryWait(scope.assignmentId))).toBeUndefined()
    await effects.idle()
    await vi.advanceTimersByTimeAsync(5100)
    await effects.idle()
    expect(dispatch.mock.calls.map(([command]) => command.kind)).toEqual(['submit', 'cancel'])
    expect(store.execution.listRecoverableCommands()).toEqual([])
    expect(slots.used()).toBe(0)
  })

  it('leaves remote outbox recovery to the controller and isolates input evidence by owner', async () => {
    fixture()
    const host = new AgentHost({ ledger: store.execution, registry: {} as never, toolService: {} as never,
      resolveBinding: () => undefined, resolveRuntime: () => undefined })
    store.execution.recordCommand({ commandId: 'queued', ref, kind: 'submit', issuedAt: createdAt, ordinal: 2, version: 1,
      turn: { id: 'second', mode: 'next-turn', inputs: [], providedThroughSeq: 0 } }, 'test')
    expect(await host.recoverCommands()).toEqual([{ commandId: 'queued', outcome: 'skipped' }])
    expect(store.execution.getCommandRecord('queued')?.status).toBe('accepted')
    const other = { ...ref, scope: { ...scope, profileId: 'other' } }
    remote.execution.recordInput(ref, 'msg', 1, 'turn-a', 'consumed')
    remote.execution.recordInput(other, 'msg', 1, 'turn-b', 'process-started')
    expect(remote.execution.getInput(ref, 'msg')).toEqual({ evidence: 'consumed', turnId: 'turn-a' })
    expect(remote.execution.getInput(other, 'msg')).toEqual({ evidence: 'process-started', turnId: 'turn-b' })
    await host.shutdown()
  })

  it('blocks a remote launch when attachment resolution fails before command creation', async () => {
    const resolve = vi.fn(async () => { throw new Error('read failed') })
    const { ticket, dispatch, report, relay, slots } = fixture(false, false, resolve)
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    expect(dispatch).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledWith(ticket.id, expect.objectContaining({ state: 'blocked', summary: expect.stringContaining('必需附件') }))
    expect(relay).toHaveBeenCalledOnce()
    expect(store.execution.listAttemptsForTicket(ticket.id)).toEqual([])
    expect(slots.used()).toBe(0)
    ticket.assignments[0]!.report = { state: 'blocked', summary: 'Missing required attachment', at: createdAt }
    store.tickets.save(ticket)
    await driver.resume()
    await effects.idle()
    driver.start(ticket, ticket.assignments[0]!) // stale launch effect replayed after a crash
    await effects.idle()
    expect(resolve).toHaveBeenCalledOnce()
    ticket.inputs.push({ id: 'retry', kind: 'trigger', triggerId: 'origin', human: true, at: '2026-01-01T00:00:01.000Z' })
    store.tickets.save(ticket)
    await driver.resume()
    await effects.idle()
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('preserves a remote follow-up on attachment error without automatic command replay', async () => {
    const { ticket, dispatch, slots } = fixture(true, false, async () => { throw new Error('read failed') })
    ticket.inputs.push({ id: 'correct', kind: 'trigger', triggerId: 'origin', at: createdAt, human: true })
    ticket.undelivered.push('correct')
    store.tickets.save(ticket)
    driver.deliver(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    expect(store.tickets.get(ticket.id)).toMatchObject({ undelivered: ['correct'], delivery: { error: expect.stringContaining('必需附件') } })
    expect(dispatch).not.toHaveBeenCalled()
    expect(effects.pending('hosted-delivery')).toBe(false)
    expect(slots.used()).toBe(0)
  })

  it('does not start a stopped ticket after delayed source preparation', async () => {
    const { sourceLink, ticket, dispatch, slots } = fixture(false)
    const staged = Promise.withResolvers<{}>()
    sourceLink.mockReturnValueOnce(staged.promise)
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(sourceLink).toHaveBeenCalledOnce()
    ticket.ended = { at: createdAt, by: 'human', outcome: 'stopped' }
    ticket.assignments[0]!.state = 'ended'
    store.tickets.save(ticket)
    driver.stop(ticket, ticket.assignments[0]!, 'Stopped by a person')
    staged.resolve({})
    await effects.idle()
    expect(dispatch).not.toHaveBeenCalled()
    expect(store.execution.listAttemptsForTicket(ticket.id)).toEqual([])
    expect(slots.used()).toBe(0)
  })

  it('reuses the reserved slot and original command when a remote start loses its acknowledgement', async () => {
    const { ticket, dispatch, slots } = fixtureWithInitialInput()
    dispatch.mockImplementationOnce(async cmd => ({
      commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'rpc-error', state: 'rejected',
      error: { code: 'REQUEST_TIMEOUT', retryable: true, phase: 'observe', message: 'No response' },
    }))
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    expect(slots.launches()).toBe(0)
    expect(effects.pending('hosted-launch')).toBe(true)
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual(['initial'])
    queueInput('later')
    await vi.advanceTimersByTimeAsync(5001)
    await effects.idle()
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch.mock.calls[1]![0]).toEqual(dispatch.mock.calls[0]![0])
    expect(store.execution.listAttemptsForTicket(ticket.id)).toHaveLength(1)
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual(['later'])
  })

  it('confirms only the original inputs when a verified remote event arrives before the start replay', async () => {
    const { ticket, dispatch } = fixtureWithInitialInput()
    dispatch.mockRejectedValueOnce(new Error('lost acknowledgement'))
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    const command = dispatch.mock.calls[0]![0]
    if (command.kind !== 'start') throw new Error('Expected a start')
    queueInput('later')
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual(['initial', 'later'])
    remote.execution.appendEvent(command.ref, 'began', { kind: 'turn.started', turnId: command.initialTurn.id })
    await vi.advanceTimersByTimeAsync(200)
    await effects.idle()
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual(['later'])
    expect(store.execution.getCommandRecord(command.commandId)?.status).toBe('settled')
    await vi.advanceTimersByTimeAsync(5001)
    await effects.idle()
    expect(dispatch).toHaveBeenCalledOnce()
    expect(effects.pending('hosted-launch')).toBe(false)
  })

  it('keeps the workspace fenced if a replay is rejected after a lost start receipt', async () => {
    const { ticket, dispatch, slots, report, gateway } = fixtureWithInitialInput()
    const read = vi.spyOn(gateway, 'readEvents')
    dispatch.mockRejectedValueOnce(new Error('lost acknowledgement'))
    dispatch.mockImplementationOnce(async cmd => ({ commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'denied', state: 'rejected',
      error: { code: 'PERMISSION_DENIED', phase: 'start', message: 'Permission revoked', retryable: false } }))
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    const command = dispatch.mock.calls[0]![0]
    await vi.advanceTimersByTimeAsync(5100)
    await effects.idle()
    expect(store.execution.getCommandRecord(command.commandId)?.status).toBe('failed')
    expect(store.execution.getAttempt(command.ref.attemptId)?.observation).toMatchObject({ state: 'unknown', ownedWork: 'unknown' })
    expect(report).toHaveBeenCalledExactlyOnceWith(ticket.id, { state: 'failed', summary: 'Permission revoked' })
    expect(slots.used()).toBe(0)
    read.mockClear()
    await vi.advanceTimersByTimeAsync(10000)
    await effects.idle()
    expect(read).not.toHaveBeenCalled()
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual(['initial'])
  })

  it('only restores persisted tools for the current attempt', async () => {
    fixture()
    await driver.resume()
    expect(driver.getBinding(ref.attemptId)).toEqual(tools)
    store.execution.markAttemptCancelled(ref, 'cancelled')
    expect(driver.getBinding(ref.attemptId)).toBeUndefined()
  })

  it('settles an unacknowledged start when the turn ends before the next scheduled replay', async () => {
    const { ticket, dispatch, turnEnded } = fixtureWithInitialInput()
    dispatch.mockImplementationOnce(async cmd => {
      if (cmd.kind !== 'start') throw new Error('Expected a start')
      remote.execution.appendEvent(cmd.ref, 'end', { kind: 'turn.ended', status: 'completed', turnId: cmd.initialTurn.id })
      return { commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'rpc-error', state: 'rejected',
        error: { code: 'REQUEST_TIMEOUT', retryable: true, phase: 'observe', message: 'No response' } }
    })
    driver.start(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    await vi.advanceTimersByTimeAsync(5001)
    await effects.idle()
    expect(turnEnded).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledOnce()
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual([])
    expect(store.execution.listRecoverableCommands()).toEqual([])
    expect(effects.pending('hosted-launch')).toBe(false)
  })

  it('frees a recovered slot after the offline node confirms idle with no unseen events', async () => {
    const { gateway, slots, report, turnEnded } = fixture()
    let offline = true
    gateway.reconcile = async () => ({ ref, disposition: 'unknown', observation: { ...idle, state: 'unknown', ownedWork: 'unknown' }, evidence: [] })
    gateway.readEvents = async (r, cursor, limit) => {
      if (offline) throw new Error('Offline')
      return remote.execution.readEvents(r, cursor, limit)
    }
    await driver.resume()
    expect(slots.launches()).toBe(0)
    offline = false
    await vi.advanceTimersByTimeAsync(1100)
    expect(slots.launches()).toBe(1)
    expect(report).not.toHaveBeenCalled()
    expect(turnEnded).not.toHaveBeenCalled()
  })

  it('replays a remote turn completed during controller downtime before restarting its assignment', async () => {
    const { gateway, report, turnEnded } = fixture()
    const ticket = store.tickets.get(scope.ticketId)!
    ticket.assignments[0]!.deliveredAt = '2026-01-01T00:00:01.000Z'
    store.tickets.save(ticket)
    remote.execution.appendEvent(ref, 'missed-turn-start', { kind: 'turn.started', turnId: 'completed-remotely' })
    remote.execution.appendEvent(ref, 'missed-result', {
      kind: 'result.candidate', turnId: 'completed-remotely', content: [{ kind: 'text', text: 'Finished before controller recovery' }],
    })
    remote.execution.appendEvent(ref, 'missed-turn-end', { kind: 'turn.ended', status: 'completed', turnId: 'completed-remotely' })
    const remoteSeq = remote.execution.readEvents(ref, 0, 100).throughSeq
    gateway.reconcile = async () => ({ ref, disposition: 'native-resumable', observation: { ...idle, lastEventSeq: remoteSeq }, evidence: [] })

    await driver.resume()
    await vi.advanceTimersByTimeAsync(1)

    expect(turnEnded).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledWith('ticket', { state: 'waiting', summary: 'Finished before controller recovery' })
    expect(store.tickets.get(scope.ticketId)?.assignments).toHaveLength(1)
  })

  it.each(['native-resumable', 'needs-context-rebuild'] as const)('keeps waiting tickets idle after %s', async disposition => {
    const { gateway } = fixture()
    gateway.reconcile = async () => ({ ref, disposition, observation: idle, evidence: [] })
    await driver.resume()
    expect(effects.pending('hosted-launch')).toBe(false)
    expect(effects.pending('hosted-delivery')).toBe(false)
  })

  it('reopens an idle session with no live handle only once a new input arrives', async () => {
    const { ticket, gateway, dispatch } = fixture()
    gateway.reconcile = async () => ({ ref, disposition: 'native-resumable', observation: idle, evidence: [] })
    await driver.resume()
    effects.start()
    await effects.idle()
    expect(dispatch).not.toHaveBeenCalled()
    ticket.inputs.push({ kind: 'text', text: 'continue', id: 'followup', at: createdAt })
    ticket.undelivered.push('followup')
    store.tickets.save(ticket)
    driver.deliver(ticket, ticket.assignments[0]!)
    await effects.idle()
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      kind: 'start', spec: { continuity: { kind: 'resume', conversation } },
      initialTurn: { inputs: [{ id: 'followup' }] },
    })
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual([])
  })

  it('waits for the previous turn to settle before sending the next turn and observes its result', async () => {
    const { gateway, ticket, dispatch, turnEnded, slots } = fixture()
    const previous = Promise.withResolvers<void>()
    store.execution.updateAttemptObservation(ref.attemptId, { ...idle, state: 'running', lastEventSeq: 0, ownedWork: 'active' })
    gateway.readEvents = async (r, cursor, limit) => {
      await previous.promise
      return remote.execution.readEvents(r, cursor, limit)
    }
    await driver.resume()
    ticket.inputs.push({ kind: 'text', text: 'Next turn', id: 'next', at: createdAt })
    ticket.undelivered.push('next')
    store.tickets.save(ticket)
    driver.deliver(ticket, ticket.assignments[0]!)
    effects.start()
    await effects.idle()
    expect(dispatch).not.toHaveBeenCalled()
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual(['next'])
    previous.resolve()
    await vi.advanceTimersByTimeAsync(2100)
    await effects.idle()
    expect(dispatch).toHaveBeenCalledOnce()
    const cmd = dispatch.mock.calls[0]![0]
    if (cmd.kind !== 'submit') throw new Error('Expected a new turn on the original attempt')
    expect(slots.used()).toBe(1)
    expect(store.tickets.get(ticket.id)?.undelivered).toEqual([])
    remote.execution.appendEvent(ref, 'next-turn', { kind: 'turn.ended', status: 'completed', turnId: cmd.turn.id })
    await vi.advanceTimersByTimeAsync(250)
    expect(turnEnded).toHaveBeenCalledTimes(2)
    expect(slots.used()).toBe(0)
  })
})
