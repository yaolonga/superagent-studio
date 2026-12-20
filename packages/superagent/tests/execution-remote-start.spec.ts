import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { dispatchRemoteStart, RemoteStartDispatchError } from '../src/execution/application/hosted/remote-start-command.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { resumeHostedTickets } from '../src/execution/application/hosted/recovery.ts'
import { RemoteExecutionGateway } from '@superagent-studio/agent-host/remote/gateway'
import { createLoopbackTransportPair, JsonRpcPeer } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import { CODEX_CAPABILITIES } from '@superagent-studio/agent-host/providers/codex/adapter'
import type { AttemptRef, ExecutionCommand, StartSpec } from '@superagent-studio/contracts/hosted'
import type { Ticket } from '@superagent-studio/core'

let dir: string
let store: Store

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'remote-start-outbox-'))
  store = new Store(join(dir, 'store.sqlite'))
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function makeStartCommand(): Extract<ExecutionCommand, { kind: 'start' }> {
  const target = { id: 'remote-codex', placement: 'remote' as const, nodeId: 'node-1', providerId: 'codex', runtimeId: 'codex-1', configRevision: 'c1' }
  const ref: AttemptRef = {
    scope: { profileId: 'default', ticketId: 'ticket-1', assignmentId: 'assignment-1', nodeId: 'node-1' },
    runId: 'run-1', attemptId: 'attempt-1', attemptNumber: 1, fence: 1,
  }
  const spec: StartSpec = {
    target,
    effectiveConfigDigest: 'c1',
    workspace: { nodeId: 'node-1', workspaceId: '/workspace/ticket-1', directory: '/workspace/ticket-1', repository: null, verifiedAt: new Date().toISOString() },
    brief: { title: 'test', assignment: 'test assignment', acceptanceCriteria: [], mandate: { digest: 'm1', policyVersion: '1', strength: 'explicit', scope: 'repo' }, prompt: { revision: '1', digest: 'p1', content: [] }, skills: [] },
    requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: false },
    negotiated: CODEX_CAPABILITIES,
    tools: { bindingId: 'binding-1', toolNames: [], schemaRevision: 'v1' },
    budget: { maxTurnMs: 60_000 },
    continuity: { kind: 'new', conversationKey: 'conversation-1' },
  }
  store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target, createdAt: new Date().toISOString(), configDigest: 'c1' })
  store.execution.saveAttempt({
    ...ref,
    nodeIncarnation: 'remote',
    createdAt: new Date().toISOString(),
    adapterVersion: 'remote-pending',
    observation: { ref, nodeIncarnation: 'remote', state: 'starting', lastEventSeq: 0, ownedWork: 'active' },
  }, spec)
  return {
    version: 1,
    commandId: 'start:attempt-1',
    ordinal: 1,
    ref,
    issuedAt: new Date().toISOString(),
    kind: 'start',
    spec,
    initialTurn: { id: 'turn-1', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
  }
}

describe('remote observation integrity', () => {
  const invalid = { executionError: { code: 'INVALID_REMOTE_RESPONSE', phase: 'observe', retryable: true } }

  it('rejects observations for a different owner, assignment or attempt even if the attempt id matches', async () => {
    const { ref } = makeStartCommand()
    const observation = store.execution.getAttempt(ref.attemptId)!.observation
    const request = vi.fn().mockResolvedValue(observation)
    const gateway = new RemoteExecutionGateway({ getPeer: () => ({ request }) } as never, 'node-1')
    const mismatches = [
      ...['controllerId', 'nodeId', 'profileId', 'ticketId', 'assignmentId'].map(key => ({ ...ref, scope: { ...ref.scope, [key]: 'other' } })),
      { ...ref, runId: 'other' }, { ...ref, attemptId: 'other' }, { ...ref, attemptNumber: 2 }, { ...ref, fence: 2 },
    ]
    for (const other of mismatches) {
      request.mockResolvedValueOnce({ ...observation, ref: other, state: 'terminal', ownedWork: 'confirmed-stopped' })
      await expect(gateway.inspect(ref)).rejects.toMatchObject(invalid)
    }
    request.mockResolvedValueOnce({ ...observation, lastEventSeq: -1 })
    await expect(gateway.inspect(ref)).rejects.toMatchObject(invalid)
    await expect(gateway.inspect(ref)).resolves.toEqual(observation)
  })

  it('rejects a corrupt page before advancing and can retry the same cursor against the original ledger', async () => {
    const { ref } = makeStartCommand()
    const ledger = store.execution
    const observation = ledger.getAttempt(ref.attemptId)!.observation
    ledger.appendEvent(ref, 'one', { kind: 'progress', text: 'first' })
    ledger.appendEvent(ref, 'two', { kind: 'progress', text: 'second' })
    ledger.appendEvent(ref, 'three', { kind: 'attempt.status', observation })
    ledger.appendEvent(ref, 'four', { kind: 'attempt.terminal', observation: { ...observation, state: 'terminal' } })
    const page = ledger.readEvents(ref, 1, 2)
    const second = page.events[0]!
    const third = page.events[1]!
    const other = { ...ref, fence: ref.fence + 1 }
    const [client, node] = createLoopbackTransportPair()
    const caller = new JsonRpcPeer(client)
    const agent = new JsonRpcPeer(node)
    const gateway = new RemoteExecutionGateway({ getPeer: () => caller } as never, 'node-1')
    let response: unknown
    agent.onRequest('gateway.readEvents', async ({ afterSeq, limit }: { afterSeq: number; limit: number }) =>
      response ?? ledger.readEvents(ref, afterSeq, limit))
    try {
      for (const corrupt of [
        { ref: other }, { events: [second, { ...third, ref: other }] },
        { events: [third] }, { events: [second, second], throughSeq: 2 },
        { events: [second, { ...third, seq: 4 }], throughSeq: 4 },
        { throughSeq: 4 }, { throughSeq: 2 }, { events: [], throughSeq: 1, hasMore: true },
        { events: [], throughSeq: 2, hasMore: false }, { firstAvailableSeq: 3 },
        ...['attempt.status', 'attempt.terminal'].map(kind => ({
          events: [second, { ...third, payload: { kind, observation: { ...observation, ref: other } } }],
        })),
      ]) {
        response = { ...page, ...corrupt }
        await expect(gateway.readEvents(ref, 1, 2)).rejects.toMatchObject(invalid)
      }
      response = undefined
      await expect(gateway.readEvents(ref, 1, 2)).resolves.toEqual(page)
      await expect(gateway.readEvents(ref, 3, 2)).resolves.toEqual(ledger.readEvents(ref, 3, 2))
      await expect(gateway.readEvents(ref, 4, 2)).resolves.toMatchObject({ events: [], throughSeq: 4, hasMore: false })
    } finally { caller.close(); agent.close() }
  })
})

describe('remote start command outbox', () => {
  it.each(['wrong-command', 'wrong-owner'] as const)('keeps ownership unknown for a %s receipt, even on rejection', async mismatch => {
    const command = makeStartCommand()
    const gateway = { dispatch: async () => ({
      commandId: mismatch === 'wrong-command' ? 'other-start' : command.commandId,
      ref: mismatch === 'wrong-owner' ? { ...command.ref, scope: { ...command.ref.scope, controllerId: 'other' } } : command.ref,
      requestDigest: 'invalid', state: 'rejected' as const,
      error: { code: 'STALE_FENCE', message: 'Rejected elsewhere', phase: 'start' as const, retryable: false },
    }) }
    await expect(dispatchRemoteStart(store.execution, gateway, command)).rejects.toMatchObject({ ownershipUnknown: true, retryable: true })
    expect(store.execution.getCommandRecord(command.commandId)).toMatchObject({ status: 'unknown', command })
    expect(store.execution.getAttempt(command.ref.attemptId)?.observation).toMatchObject({ state: 'starting', ownedWork: 'active' })
  })

  it('keeps ownership after a real dispatch timeout and replays only the original command', async () => {
    const command = makeStartCommand()
    const [client, node] = createLoopbackTransportPair()
    const caller = new JsonRpcPeer(client)
    const agent = new JsonRpcPeer(node)
    const gateway = new RemoteExecutionGateway({ getPeer: () => caller } as never, 'node-1', 50)
    const accepted = new Set<string>()
    const receipts: string[] = []
    agent.onRequest('gateway.dispatch', async (request: ExecutionCommand, signal) => {
      receipts.push(request.commandId)
      accepted.add(request.commandId)
      if (receipts.length === 1) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { state: 'durably-accepted', ref: request.ref, commandId: request.commandId, requestDigest: 'node', recordedAt: request.issuedAt }
    })
    try {
      await expect(dispatchRemoteStart(store.execution, gateway, command)).rejects.toMatchObject({
        executionError: { code: 'REQUEST_TIMEOUT' }, ownershipUnknown: true, retryable: true,
      })
      expect(store.execution.getAttempt(command.ref.attemptId)?.observation).toMatchObject({ state: 'starting', ownedWork: 'active' })
      expect(store.execution.getCommandRecord(command.commandId)?.status).toBe('unknown')
      await dispatchRemoteStart(store.execution, gateway, command)
      expect(receipts).toEqual([command.commandId, command.commandId])
      expect(accepted.size).toBe(1)
      expect(store.execution.getCommandRecord(command.commandId)?.status).toBe('settled')
    } finally { caller.close(); agent.close() }
  })

  it('replays the same durable command after an ambiguous RPC failure and settles duplicate delivery', async () => {
    const command = makeStartCommand()
    const lostAckGateway = { dispatch: vi.fn(async () => { throw new Error('socket hang up') }) }

    await expect(dispatchRemoteStart(store.execution, lostAckGateway, command))
      .rejects.toMatchObject({ name: 'RemoteStartDispatchError', ownershipUnknown: true, retryable: true })
    expect(store.execution.getCommandRecord(command.commandId)).toMatchObject({ status: 'unknown', command })

    const acceptedGateway = {
      dispatch: vi.fn(async (replayed: ExecutionCommand) => ({
        commandId: replayed.commandId,
        ref: replayed.ref,
        requestDigest: 'remote-digest',
        state: 'durably-accepted' as const,
        recordedAt: new Date().toISOString(),
      })),
    }
    await dispatchRemoteStart(store.execution, acceptedGateway, command)
    expect(acceptedGateway.dispatch).toHaveBeenCalledTimes(1)
    expect(acceptedGateway.dispatch).toHaveBeenCalledWith(command)
    expect(store.execution.getCommandRecord(command.commandId)?.status).toBe('settled')

    const noRedelivery = { dispatch: vi.fn() }
    await dispatchRemoteStart(store.execution, noRedelivery, command)
    expect(noRedelivery.dispatch).not.toHaveBeenCalled()
  })

  it('keeps a no-node response retryable under the original command id', async () => {
    const command = makeStartCommand()
    const gateway = {
      dispatch: vi.fn(async () => ({
        commandId: command.commandId,
        ref: command.ref,
        requestDigest: 'offline',
        state: 'rejected' as const,
        error: { code: 'NODE_UNAVAILABLE', message: 'Remote node offline', phase: 'observe' as const, retryable: true },
      })),
    }

    await expect(dispatchRemoteStart(store.execution, gateway, command))
      .rejects.toBeInstanceOf(RemoteStartDispatchError)
    expect(store.execution.getCommandRecord(command.commandId)).toMatchObject({ status: 'unknown', command })
    expect(store.execution.getAttempt(command.ref.attemptId)?.observation.state).toBe('starting')
  })

  it.each(['unknown', 'transport-error'] as const)(
    'requeues a remote start after process restart when reconciliation is %s instead of leaving a pending Ticket idle',
    async reconcileResult => {
    const command = makeStartCommand()
    const offlineGateway = {
      dispatch: vi.fn(async () => ({
        commandId: command.commandId,
        ref: command.ref,
        requestDigest: 'offline',
        state: 'rejected' as const,
        error: { code: 'NODE_UNAVAILABLE', message: 'Remote node offline', phase: 'observe' as const, retryable: true },
      })),
    }
    await expect(dispatchRemoteStart(store.execution, offlineGateway, command)).rejects.toBeInstanceOf(RemoteStartDispatchError)

    const ticket: Ticket = {
      id: command.ref.scope.ticketId,
      title: 'Remote start recovery',
      decisionId: 'decision-1',
      mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'addressed', sender: 'alice', addressed: 'mention' }, actor: { source: 'github', id: 'alice' }, scope: 'repo' },
      channels: [],
      assignments: [{ id: command.ref.scope.assignmentId, state: 'pending', createdAt: new Date().toISOString() }],
      inputs: [],
      undelivered: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] },
      execution: { name: 'remote-start-recovery', directory: dir, assignment: 'run remotely' },
    }
    store.tickets.save(ticket)
    const start = vi.fn()
    await resumeHostedTickets({
      engine: { assignmentStarted: () => {}, inputsDelivered: () => {}, inputsRead: () => {}, turnEnded: () => {}, deliveryFailed: () => {}, report: () => ticket, assignmentInterrupted: () => {} },
      store,
      effects: { enqueue: () => {} },
      gateway: {
        dispatch: async () => { throw new Error('unused') },
        inspect: async () => { throw new Error('unused') },
        readEvents: async () => ({ ref: command.ref, firstAvailableSeq: 0, throughSeq: 0, hasMore: false, events: [] }),
        readTranscript: async () => ({ entries: [] }),
        reconcile: async () => {
          if (reconcileResult === 'transport-error') throw new Error('remote node offline')
          return {
            ref: command.ref,
            disposition: 'unknown' as const,
            observation: { ref: command.ref, nodeIncarnation: 'remote', state: 'unknown' as const, lastEventSeq: 0, ownedWork: 'unknown' as const },
            evidence: ['remote node offline'],
          }
        },
      },
      sessions: { relay: () => {} },
      runningTickets: new Set(),
      cancellingTickets: new Set(),
      closing: () => false,
      start,
      startWatcher: () => {},
      syncRecoveredActiveAttempt: () => {},
    })

    expect(start).toHaveBeenCalledWith(ticket, ticket.assignments[0])
    },
  )

  it.each(['confirmed-stopped', 'unknown', 'permission-denied', 'offline'] as const)(
    'preserves the remote cancellation result when it is %s', async result => {
    const ref: AttemptRef = {
      scope: { profileId: 'default', ticketId: 'ticket-cancel', assignmentId: 'assignment-cancel', nodeId: 'node-1' },
      runId: 'run-cancel', attemptId: 'attempt-cancel', attemptNumber: 1, fence: 1,
    }
    const target = { id: 'remote-codex', placement: 'remote' as const, nodeId: 'node-1', providerId: 'codex', runtimeId: 'codex-1', configRevision: 'c1' }
    store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target, createdAt: new Date().toISOString(), configDigest: 'c1' })
    store.execution.saveAttempt({
      ...ref,
      nodeIncarnation: 'remote',
      createdAt: new Date().toISOString(),
      adapterVersion: 'codex',
      observation: { ref, nodeIncarnation: 'remote', state: 'running', lastEventSeq: 0, ownedWork: 'active' },
    })
    const ticket: Ticket = {
      id: ref.scope.ticketId,
      title: 'Remote cancel',
      decisionId: 'decision-cancel',
      mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'addressed', sender: 'alice', addressed: 'mention' }, actor: { source: 'github', id: 'alice' }, scope: 'repo' },
      channels: [],
      assignments: [{ id: ref.scope.assignmentId, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() }],
      inputs: [],
      undelivered: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      origin: { triggerId: 'trigger-cancel', triggerIds: ['trigger-cancel'] },
      execution: { name: 'remote-cancel', directory: dir, assignment: 'cancel safely' },
    }
    store.tickets.save(ticket)

    const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
    let inspections = 0
    const relay = vi.fn()
    const driver = new HostedAgentDriver({
      context: { logger: { warn: () => {} } } as never,
      engine: { assignmentStarted: () => {}, inputsDelivered: () => {}, inputsRead: () => {}, turnEnded: () => {}, deliveryFailed: () => {}, assignmentInterrupted: () => {}, report: () => ticket } as never,
      store,
      effects: {
        handle: (kind, run) => { handlers.set(kind, run as never) },
        enqueue: () => {},
        pending: () => false,
      },
      health: { get: () => undefined, set: () => {}, release: () => {} } as never,
      machine: { stateDir: dir } as never,
      lifetime: new AbortController().signal,
      sessions: { relay, promptVersion: () => ({} as never), mayRead: () => true } as never,
      prompts: { current: () => ({ revision: 0, config: {} }), version: () => ({} as never), compose: () => '', skills: () => [] } as never,
      slots: new WorkerSlots(() => [], () => 2),
      gateway: {
        dispatch: async (command: ExecutionCommand) => {
          const receipt = { commandId: command.commandId, ref: command.ref, requestDigest: 'receipt' }
          if (result === 'permission-denied' || result === 'offline') {
            const retryable = result === 'offline'
            return { ...receipt, state: 'rejected' as const,
              error: { code: retryable ? 'NODE_UNAVAILABLE' : 'UNAUTHORIZED', message: result, phase: 'stop' as const, retryable } }
          }
          return { ...receipt, state: 'durably-accepted' as const, recordedAt: new Date().toISOString() }
        },
        inspect: async () => {
          inspections++
          return inspections < 3
            ? { ref, nodeIncarnation: 'remote', state: 'running' as const, lastEventSeq: 0, ownedWork: 'active' as const }
            : { ref, nodeIncarnation: 'remote', state: 'terminal' as const, lastEventSeq: 1, ownedWork: result }
        },
        readEvents: async () => ({ ref, firstAvailableSeq: 0, throughSeq: 0, hasMore: false, events: [] }),
        reconcile: async () => ({ ref, disposition: 'unknown' as const, observation: { ref, nodeIncarnation: 'remote', state: 'unknown' as const, lastEventSeq: 0, ownedWork: 'unknown' as const }, evidence: [] }),
        readTranscript: async () => ({ entries: [] }),
      } as never,
      toolNamesForTicket: () => [],
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })

    const cancel = handlers.get('hosted-cancel')!({
      ticketId: ticket.id,
      assignmentId: ref.scope.assignmentId,
      attemptId: ref.attemptId,
      reason: 'operator requested cancellation',
      commandId: `cancel:${ref.attemptId}`,
    }, ref.attemptId)
    if (result === 'offline') await expect(cancel).rejects.toThrow('offline')
    else await cancel
    const rejected = result === 'permission-denied' || result === 'offline'
    expect(inspections).toBe(rejected ? 0 : 3)
    expect(store.execution.getAttempt(ref.attemptId)?.observation).toMatchObject({
      state: rejected ? 'running' : 'terminal',
      ownedWork: result === 'offline' ? 'active' : result === 'permission-denied' ? 'unknown' : result,
    })
    if (result === 'permission-denied') expect(relay).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('UNAUTHORIZED'))
    await driver.shutdown()
  })
})
