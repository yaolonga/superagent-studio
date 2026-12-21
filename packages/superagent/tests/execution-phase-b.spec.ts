import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { AgentHost, LocalExecutionGateway } from '@superagent-studio/agent-host/host'
import { spawnProcessTree } from '@superagent-studio/agent-host/process-tree'
import { ControlToolService } from '../src/execution/agent-host/tool-service.ts'
import { ExecutionService } from '../src/execution/application/execution-service.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { HostedAttemptWatcher, syncObservedInputsRead } from '../src/execution/application/hosted/watcher.ts'
import { transient } from '@superagent-studio/agent-host/transient-error'
import { DefaultTargetResolver, canonicalDigest, negotiateCapabilities } from '../src/execution/application/target-resolver.ts'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { CODEX_CAPABILITIES, CodexAdapter } from '@superagent-studio/agent-host/providers/codex/adapter'
import { CLAUDE_CAPABILITIES } from '@superagent-studio/agent-host/providers/claude/adapter'
import { LocalProviderCatalog, createBuiltinLocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'
import { codexConfiguration } from '@superagent-studio/agent-host/providers/codex/configuration'
import { resolveAgentOptions } from '@superagent-studio/contracts/agent-defaults'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import { Store } from '../src/app/store.ts'
import type { Ticket } from '@superagent-studio/core'
import type {
  AgentAdapter,
  AgentHostServices,
  AgentOpenSpec,
  AgentSession,
  AttemptRef,
  ExecutionCapabilities,
  ExecutionCommand,
  ExecutionTurn,
  JsonValue,
  StartSpec,
} from '@superagent-studio/contracts/hosted'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hosted-phase-b-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const makeTicket = (id: string, overrides: Partial<Ticket> = {}): Ticket => ({
  id,
  title: `Ticket ${id}`,
  decisionId: 'dec-1',
  mandate: {
    strength: 'explicit',
    policyVersion: 'v1',
    basis: { via: 'addressed', sender: 'alice', addressed: 'mention' },
    actor: { source: 'github', id: 'alice' },
    scope: 'fix bug',
  },
  channels: [],
  assignments: [{ id: `asg-${id}`, state: 'running', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:01Z' }],
  inputs: [],
  undelivered: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  origin: { triggerId: 'trig-1', triggerIds: ['trig-1'] },
  execution: { name: `work-${id}`, directory: dir, assignment: 'Fix issue' },
  ...overrides,
})

const makeRef = (ticketId: string, attemptId: string, fence = 1): AttemptRef => ({
  scope: { profileId: 'default', ticketId, assignmentId: `asg-${ticketId}` },
  runId: `run-${ticketId}`,
  attemptId,
  attemptNumber: fence,
  fence,
})

describe('Phase B: R07-R10 general driver, command recovery, watcher filtering, and config consistency', () => {
  it('R07: drives a non-Codex custom adapter through HostedAgentDriver without touching HostedAgentDriver/Engine and rejects unsupported capabilities before open()', async () => {
    const store = new Store(join(dir, 'r07.sqlite'))
    store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting('mock-acp') } }))
    mkdirSync(join(dir, '.git'), { recursive: true })
    const customCaps: ExecutionCapabilities = {
      inputModes: ['next-turn'],
      inputEvidence: ['host-queued', 'process-started', 'turn-observed', 'consumed'],
      resume: ['native-session'],
      reattach: false,
      cancellation: 'native-with-owned-work',
      toolBridges: ['native-callback'],
      images: [],
      promptUpdate: 'next-turn',
      background: 'none',
      subagents: 'bounded',
      usage: ['tokens'],
    }
    const openedSpecs: AgentOpenSpec[] = []
    const submittedTurns: ExecutionTurn[] = []
    let cancelledReason: string | undefined

    const mockAdapter: AgentAdapter = {
      describe: () => ({
        id: 'mock-acp',
        title: 'Mock ACP Agent',
        adapterVersion: '0.1.0',
        configSchemaVersion: 1,
        configSchema: {},
        connections: ['acp'],
        capabilities: customCaps,
      }),
      probe: async rt => ({
        runtimeId: rt.id,
        state: 'available',
        adapterVersion: '0.1.0',
        configDigest: rt.configRevision,
        authentication: 'known-valid',
        capabilities: customCaps,
        checkedAt: new Date().toISOString(),
      }),
      open: async (openSpec, services): Promise<AgentSession> => {
        openedSpecs.push(openSpec)
        return {
          submit: async turn => {
            submittedTurns.push(turn)
            await services.emit({
              localEventId: `turn-start-${turn.id}`,
              payload: { kind: 'turn.started', turnId: turn.id },
            })
            await services.emit({
              localEventId: `progress-${turn.id}`,
              payload: { kind: 'progress', text: `Mock handled ${turn.id}`, turnId: turn.id },
            })
            await services.emit({
              localEventId: `consumed-${turn.id}`,
              payload: { kind: 'input.evidence', receipt: { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'consumed', at: new Date().toISOString() } },
            })
            await services.emit({
              localEventId: `ended-${turn.id}`,
              payload: { kind: 'turn.ended', turnId: turn.id, status: 'completed' },
            })
            await services.emit({
              localEventId: `idle-${turn.id}`,
              payload: {
                kind: 'attempt.status',
                observation: {
                  ref: openSpec.ref,
                  nodeIncarnation: 'self',
                  state: 'idle',
                  ownedWork: 'confirmed-stopped',
                  lastEventSeq: 0,
                  conversation: { key: `conv-${openSpec.ref.scope.ticketId}`, providerId: 'mock-acp', nodeId: 'self', runtimeId: openSpec.runtime.id, continuity: 'native-session', nativeThreadId: 'mock-thread-1' },
                },
              },
            })
            return { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'consumed', at: new Date().toISOString() }
          },
          cancel: async reason => {
            cancelledReason = reason
            return {
              ref: openSpec.ref,
              nodeIncarnation: 'self',
              state: 'terminal',
              ownedWork: 'confirmed-stopped',
              lastEventSeq: 0,
              exit: { kind: 'cancelled', at: new Date().toISOString(), error: { code: 'CANCELLED', message: reason, phase: 'stop', retryable: false } },
            }
          },
          inspect: async () => ({
            ref: openSpec.ref,
            nodeIncarnation: 'self',
            state: 'idle',
            ownedWork: 'confirmed-stopped',
            lastEventSeq: 0,
            conversation: { key: `conv-${openSpec.ref.scope.ticketId}`, providerId: 'mock-acp', nodeId: 'self', runtimeId: openSpec.runtime.id, continuity: 'native-session', nativeThreadId: 'mock-thread-1' },
          }),
          close: async () => {},
        }
      },
    }

    const registry = new DefaultAgentRegistry()
    registry.register(mockAdapter)
    const reports: Array<{ ticketId: string; state: string; summary: string }> = []
    const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
    const toolService = new ControlToolService({
      store, ledger: store.execution, executorToolsHost: { store, engine: {} } as never,
      stateDir: dir, skillEnvFile: join(dir, 'missing.json'),
      subprocess: { spawn: () => { throw new Error('unused') } }, lifetime: new AbortController().signal,
    })
    let driver!: HostedAgentDriver
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      verifyConfigRevision: true,
      resolveRuntime: (id, spec) => ({
        id, nodeId: 'self', providerId: 'mock-acp', connection: 'acp', installationRef: 'mock-bin',
        configRevision: spec.target.configRevision, options: {},
      }),
      resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
    })

    const resolver = new DefaultTargetResolver({ registry })
    store.triggers.save({ id: 'trig-mock', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'c1' }], actor: { source: 'dingtalk', id: 'alice' }, human: true, at: '2026-01-01T00:00:00Z', text: 'Run mock provider', meta: {} })
    const tk = makeTicket('t-mock', {
      assignments: [{ id: 'asg-mock', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
      origin: { triggerId: 'trig-mock', triggerIds: ['trig-mock'] },
      inputs: [{ id: 'in-mock-1', kind: 'trigger', triggerId: 'trig-mock', at: '2026-01-01T00:00:00Z', human: true }],
      undelivered: ['in-mock-1'],
    })
    store.tickets.save(tk)

    driver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine: {
        assignmentStarted: (tid, aid) => {
          const cur = store.tickets.get(tid)!
          store.tickets.save({ ...cur, assignments: cur.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a) })
        },
        inputsDelivered: (tid, _aid, ids) => {
          const cur = store.tickets.get(tid)!
          store.tickets.save({ ...cur, undelivered: cur.undelivered.filter(x => !ids.includes(x)) })
        },
        inputsRead: () => {},
        turnEnded: () => {},
        deliveryFailed: () => {},
        assignmentInterrupted: () => {},
        report: (tid, rep) => { reports.push({ ticketId: tid, state: rep.state, summary: rep.summary }); return store.tickets.get(tid)! },
      },
      store,
      effects: { handle: (k, fn) => { handlers.set(k, fn as never) }, enqueue: (k, key, payload) => { void handlers.get(k)?.(payload, key) } },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir },
      lifetime: new AbortController().signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
      slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
      gateway: new LocalExecutionGateway(host),
      registry,
      targetResolver: resolver,
      toolNamesForTicket: () => [],
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })

    try {
      driver.start(tk, tk.assignments[0]!)
      await vi.waitFor(() => expect(reports.length).toBe(1), { timeout: 4000 })
      expect(openedSpecs[0]?.spec.target.providerId).toBe('mock-acp')
      expect(submittedTurns).toHaveLength(1)

      // Deliver a second turn through the same non-Codex driver
      store.triggers.save({ id: 'trig-mock-2', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'c1' }], actor: { source: 'dingtalk', id: 'alice' }, human: true, at: '2026-01-01T00:01:00Z', text: 'Second turn', meta: {} })
      const curTk = store.tickets.get('t-mock')!
      store.tickets.save({
        ...curTk,
        inputs: [...curTk.inputs, { id: 'in-mock-2', kind: 'trigger', triggerId: 'trig-mock-2', at: '2026-01-01T00:01:00Z', human: true }],
        undelivered: ['in-mock-2'],
      })
      driver.deliver(store.tickets.get('t-mock')!, store.tickets.get('t-mock')!.assignments[0]!)
      await vi.waitFor(() => expect(submittedTurns).toHaveLength(2), { timeout: 4000 })

      const page = await driver.reader.readTranscript({ kind: 'control', subjectKey: 'master' }, 't-mock')
      expect(page.entries.some(e => e.role === 'user' && e.text.includes('Run mock provider'))).toBe(true)

      // Cancel cleanly via durable hosted-cancel
      driver.stop(store.tickets.get('t-mock')!, store.tickets.get('t-mock')!.assignments[0]!, 'done')
      await vi.waitFor(() => expect(cancelledReason).toBe('done'), { timeout: 4000 })

      // Capability negotiation rejections BEFORE open()
      expect(negotiateCapabilities({
        inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: true, requireOwnedCancellation: true, allowInternalSubagents: false,
      }, customCaps)).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNSUPPORTED' } })

      expect(negotiateCapabilities({
        inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: false,
      }, CODEX_CAPABILITIES)).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNSUPPORTED' } })

      const strictDriver = new HostedAgentDriver({
        context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
        engine: { assignmentStarted: () => {}, inputsDelivered: () => {}, inputsRead: () => {}, turnEnded: () => {}, deliveryFailed: () => {}, assignmentInterrupted: () => {}, report: (tid, rep) => { reports.push({ ticketId: tid, state: rep.state, summary: rep.summary }); return store.tickets.get(tid)! } },
        store,
        effects: { handle: () => {}, enqueue: () => {} },
        health: { get: () => undefined, set: () => {}, release: () => {} },
        machine: { stateDir: dir },
        lifetime: new AbortController().signal,
        sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
        prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
        slots: new WorkerSlots(() => [], () => 2),
        gateway: new LocalExecutionGateway(host),
        targetResolver: new DefaultTargetResolver({ registry, defaultRequirements: { requireImages: true } }),
        toolNamesForTicket: () => [],
        closing: () => false,
        paused: () => false,
        environment: () => [],
        sourceLink: async () => ({}),
        repliedTo: () => undefined,
      })
      const badTk = makeTicket('t-bad-cap', { assignments: [{ id: 'asg-bad-cap', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }] })
      store.tickets.save(badTk)
      const opensBefore = openedSpecs.length
      strictDriver.start(badTk, badTk.assignments[0]!)
      expect(reports.at(-1)).toMatchObject({ ticketId: 't-bad-cap', state: 'failed', summary: expect.stringContaining('image attachments') })
      expect(openedSpecs).toHaveLength(opensBefore)

      await driver.shutdown()
      await strictDriver.shutdown()
      await host.shutdown()
    } finally {
      store.close()
    }
  })

  it('R08: tracks accepted -> executing -> settled/unknown command states, enforces ordinal ordering, and avoids double execution on recovery', async () => {
    const store = new Store(join(dir, 'r08.sqlite'))
    let openCalls = 0
    const mockAdapter: AgentAdapter = {
      describe: () => ({ id: 'mock', title: 'Mock', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: ['acp'] }),
      probe: async rt => ({ runtimeId: rt.id, state: 'available', adapterVersion: '1', configDigest: rt.configRevision, authentication: 'known-valid', capabilities: CODEX_CAPABILITIES, checkedAt: '' }),
      open: async openSpec => {
        openCalls++
        return {
          submit: async turn => ({ turnId: turn.id, inputIds: [], evidence: 'consumed', at: '' }),
          cancel: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
          inspect: async () => ({
            ref: openSpec.ref,
            nodeIncarnation: 'self',
            state: 'idle',
            ownedWork: 'confirmed-stopped',
            lastEventSeq: 0,
            conversation: { key: `conv-${openSpec.ref.scope.ticketId}`, providerId: 'mock-acp', nodeId: 'self', runtimeId: openSpec.runtime.id, continuity: 'native-session', nativeThreadId: 'mock-thread-1' },
          }),
          close: async () => {},
        }
      },
    }
    const registry = new DefaultAgentRegistry()
    registry.register(mockAdapter)
    const toolService = new ControlToolService({
      store, ledger: store.execution, executorToolsHost: { store, engine: {} } as never,
      stateDir: dir, skillEnvFile: join(dir, 'missing.json'),
      subprocess: { spawn: () => { throw new Error('unused') } }, lifetime: new AbortController().signal,
    })

    const specFor = (ticketId: string): StartSpec => ({
      target: { id: 'local-mock', placement: 'local', nodeId: 'self', providerId: 'mock', runtimeId: 'local-mock', configRevision: 'c1' },
      effectiveConfigDigest: 'c1',
      workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
      brief: { title: 't', assignment: 'a', acceptanceCriteria: [], mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 's' }, prompt: { revision: '0', digest: 'd', content: [] }, skills: [] },
      requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
      negotiated: CODEX_CAPABILITIES,
      tools: { bindingId: 'b1', toolNames: [], schemaRevision: 'v1' },
      budget: { maxTurnMs: 5000 },
      continuity: { kind: 'new', conversationKey: `conv-${ticketId}` },
    })

    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'mock', connection: 'acp', installationRef: 'x', configRevision: 'c1', options: {} }),
      resolveBinding: () => undefined,
    })

    try {
      const ref1 = makeRef('t-cmd-1', 'att-cmd-1', 1)
      store.execution.saveRun({ runId: ref1.runId, scope: ref1.scope, target: specFor('t-cmd-1').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'c1' })
      const startCmd: ExecutionCommand = {
        version: 1, commandId: 'cmd-1', ordinal: 1, ref: ref1, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: specFor('t-cmd-1'), initialTurn: { id: 'turn-1', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }
      await host.dispatch(startCmd)
      expect(await host.getCommand('cmd-1')).toMatchObject({ status: 'settled' })
      expect(openCalls).toBe(1)

      // Out-of-order ordinal (<= 1) must be rejected before executing handler
      const staleOrd = await host.dispatch({
        version: 1, commandId: 'cmd-ord-conflict', ordinal: 1, ref: ref1, issuedAt: '2026-01-01T00:00:01Z',
        kind: 'submit', turn: { id: 'turn-x', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      })
      expect(staleOrd).toMatchObject({ state: 'rejected', error: { code: 'ORDINAL_CONFLICT' } })

      // Crash window A: durably accepted command that never entered handler -> recovered & executed cleanly on fresh host
      const refAccepted = makeRef('t-cmd-acc', 'att-cmd-acc', 1)
      store.execution.saveRun({ runId: refAccepted.runId, scope: refAccepted.scope, target: specFor('t-cmd-acc').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'c1' })
      const acceptedCmd: ExecutionCommand = {
        version: 1, commandId: 'cmd-crash-accepted', ordinal: 1, ref: refAccepted, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: specFor('t-cmd-acc'), initialTurn: { id: 'turn-a1', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }
      store.execution.recordCommand(acceptedCmd, 'digest-acc')
      expect(store.execution.getCommandRecord('cmd-crash-accepted')?.status).toBe('accepted')

      // Crash window B: command interrupted mid-executing -> transitions to unknown and NEVER blindly re-spawns
      const refExec = makeRef('t-cmd-exec', 'att-cmd-exec', 1)
      store.execution.saveRun({ runId: refExec.runId, scope: refExec.scope, target: specFor('t-cmd-exec').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'c1' })
      const execCmd: ExecutionCommand = {
        version: 1, commandId: 'cmd-crash-executing', ordinal: 1, ref: refExec, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: specFor('t-cmd-exec'), initialTurn: { id: 'turn-e1', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }
      store.execution.recordCommand(execCmd, 'digest-exec')
      expect(store.execution.markCommandExecuting('cmd-crash-executing')).toBe(true)

      const freshHost = new AgentHost({
        ledger: store.execution,
        registry,
        toolService,
        resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'mock', connection: 'acp', installationRef: 'x', configRevision: 'c1', options: {} }),
        resolveBinding: () => undefined,
      })
      const recovery = await freshHost.recoverCommands()
      expect(recovery).toContainEqual({ commandId: 'cmd-crash-accepted', outcome: 'recovered' })
      expect(recovery).toContainEqual({ commandId: 'cmd-crash-executing', outcome: 'unknown' })
      expect(openCalls).toBe(2) // Only cmd-1 and cmd-crash-accepted opened; cmd-crash-executing did NOT blind-replay!
      expect(await freshHost.getCommand('cmd-crash-accepted')).toMatchObject({ status: 'settled' })
      expect(await freshHost.getCommand('cmd-crash-executing')).toMatchObject({ status: 'unknown' })
      expect(store.execution.getAttempt('att-cmd-exec')?.observation.ownedWork).toBe('unknown')

      await host.shutdown()
      await freshHost.shutdown()
    } finally {
      store.close()
    }
  })

  it('cancels and closes a session when the initial turn fails instead of recording a false stopped state', async () => {
    const store = new Store(join(dir, 'initial-turn-failure.sqlite'))
    const ref = makeRef('t-initial-turn-failure', 'att-initial-turn-failure')
    const target = { id: 'local-mock', placement: 'local' as const, nodeId: 'self', providerId: 'mock', runtimeId: 'mock-1', configRevision: 'c1' }
    const spec: StartSpec = {
      target,
      effectiveConfigDigest: 'c1',
      workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: new Date().toISOString() },
      brief: { title: 'test', assignment: 'test assignment', acceptanceCriteria: [], mandate: { digest: 'm1', policyVersion: '1', strength: 'explicit', scope: 'repo' }, prompt: { revision: '1', digest: 'p1', content: [] }, skills: [] },
      requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
      negotiated: CODEX_CAPABILITIES,
      tools: { bindingId: 'b1', toolNames: [], schemaRevision: 'v1' },
      budget: { maxTurnMs: 5000 },
      continuity: { kind: 'new', conversationKey: 'conv-initial-turn-failure' },
    }
    store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target, createdAt: new Date().toISOString(), configDigest: 'c1' })
    const cancel = vi.fn(async () => ({ ref, nodeIncarnation: 'self', state: 'terminal' as const, ownedWork: 'confirmed-stopped' as const, lastEventSeq: 0 }))
    const close = vi.fn(async () => {})
    const adapter: AgentAdapter = {
      describe: () => ({ id: 'mock', title: 'Mock', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: ['acp'], capabilities: CODEX_CAPABILITIES }),
      probe: async runtime => ({ runtimeId: runtime.id, state: 'available', adapterVersion: '1', configDigest: runtime.configRevision, authentication: 'known-valid', capabilities: CODEX_CAPABILITIES, checkedAt: new Date().toISOString() }),
      open: async () => ({
        submit: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) },
        cancel,
        inspect: async () => ({ ref, nodeIncarnation: 'self', state: 'running', ownedWork: 'active', lastEventSeq: 0 }),
        close,
      }),
    }
    const registry = new DefaultAgentRegistry()
    registry.register(adapter)
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService: { invoke: async () => ({ callId: 'x', state: 'ok', result: {} }), revokeAttempt: () => {} },
      resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'mock', connection: 'acp', installationRef: 'mock', configRevision: 'c1', options: {} }),
      resolveBinding: () => undefined,
    })
    try {
      const receipt = host.accept({
        version: 1,
        commandId: 'start:att-initial-turn-failure',
        ordinal: 1,
        ref,
        issuedAt: new Date().toISOString(),
        kind: 'start',
        spec,
        initialTurn: { id: 'turn-1', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      })
      expect(receipt.state).toBe('durably-accepted')
      await vi.waitFor(async () => expect(await host.getCommand(receipt.commandId)).toMatchObject({ status: 'failed', error: { code: 'START_FAILED' } }))
      expect(cancel).toHaveBeenCalledOnce()
      expect(close).toHaveBeenCalledOnce()
      const events = await host.readEvents(ref, 0, 10)
      expect(events.events.at(-1)?.payload).toMatchObject({
        kind: 'attempt.terminal',
        observation: { state: 'terminal', ownedWork: 'confirmed-stopped', exit: { kind: 'failure', error: { retryable: true } } },
      })
    } finally {
      await host.shutdown()
      store.close()
    }
  })

  it('acknowledges remote-style commands before preparation and never starts a cancelled command after preparation', async () => {
    const store = new Store(join(dir, 'accepted-before-prepare.sqlite'))
    let openCalls = 0
    let releasePreparation!: () => void
    let preparationStarted!: () => void
    const preparationGate = new Promise<void>(resolve => { releasePreparation = resolve })
    const preparationSeen = new Promise<void>(resolve => { preparationStarted = resolve })
    const mockAdapter: AgentAdapter = {
      describe: () => ({ id: 'mock', title: 'Mock', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: ['acp'] }),
      probe: async rt => ({ runtimeId: rt.id, state: 'available', adapterVersion: '1', configDigest: rt.configRevision, authentication: 'known-valid', capabilities: CODEX_CAPABILITIES, checkedAt: '' }),
      open: async openSpec => {
        openCalls++
        return {
          submit: async turn => ({ turnId: turn.id, inputIds: [], evidence: 'consumed', at: '' }),
          cancel: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
          inspect: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
          close: async () => {},
        }
      },
    }
    const registry = new DefaultAgentRegistry()
    registry.register(mockAdapter)
    const toolService = new ControlToolService({
      store, ledger: store.execution, executorToolsHost: { store, engine: {} } as never,
      stateDir: dir, skillEnvFile: join(dir, 'missing.json'),
      subprocess: { spawn: () => { throw new Error('unused') } }, lifetime: new AbortController().signal,
    })
    const spec: StartSpec = {
      target: { id: 'local-mock', placement: 'local', nodeId: 'self', providerId: 'mock', runtimeId: 'local-mock', configRevision: 'c1' },
      effectiveConfigDigest: 'c1',
      workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
      brief: { title: 't', assignment: 'a', acceptanceCriteria: [], mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 's' }, prompt: { revision: '0', digest: 'd', content: [] }, skills: [] },
      requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
      negotiated: CODEX_CAPABILITIES,
      tools: { bindingId: 'b1', toolNames: [], schemaRevision: 'v1' },
      budget: { maxTurnMs: 5000 },
      continuity: { kind: 'new', conversationKey: 'conv-accepted-before-prepare' },
    }
    const ref = makeRef('t-accepted-before-prepare', 'att-accepted-before-prepare')
    store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target: spec.target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'c1' })
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'mock', connection: 'acp', installationRef: 'x', configRevision: 'c1', options: {} }),
      resolveBinding: () => undefined,
      prepareCommand: async command => {
        if (command.ref.attemptId === ref.attemptId && command.kind === 'start') {
          preparationStarted()
          await preparationGate
        }
        return command
      },
    })
    try {
      const start: ExecutionCommand = {
        version: 1, commandId: 'start:att-accepted-before-prepare', ordinal: 1, ref, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec, initialTurn: { id: 'turn-1', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }
      const receipt = host.accept(start)
      expect(receipt.state).toBe('durably-accepted')
      await preparationSeen
      expect(await host.getCommand(start.commandId)).toMatchObject({ status: 'executing' })

      host.accept({
        version: 1, commandId: 'cancel:att-accepted-before-prepare', ordinal: 2, ref, issuedAt: '2026-01-01T00:00:01Z',
        kind: 'cancel', reason: 'operator cancelled during repository preparation', deadline: new Date(Date.now() + 5000).toISOString(),
      })
      await vi.waitFor(async () => expect(await host.getCommand('cancel:att-accepted-before-prepare')).toMatchObject({ status: 'settled' }))
      releasePreparation()
      await vi.waitFor(async () => expect(await host.getCommand(start.commandId)).toMatchObject({ status: 'settled' }))
      expect(openCalls).toBe(0)
      expect(store.execution.getAttempt(ref.attemptId)?.observation.exit?.kind).toBe('cancelled')
    } finally {
      releasePreparation()
      await host.shutdown()
      store.close()
    }
  })

  it('turns remote command preparation failures into terminal events instead of silent watcher hangs', async () => {
    const store = new Store(join(dir, 'prepare-failure.sqlite'))
    const ref = makeRef('t-prepare-failure', 'att-prepare-failure')
    const target = { id: 'remote-codex', placement: 'remote' as const, nodeId: 'node-1', providerId: 'codex', runtimeId: 'codex-1', configRevision: 'c1' }
    store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'c1' })
    const registry = new DefaultAgentRegistry()
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService: { invoke: async () => ({ callId: 'x', state: 'ok', result: {} }), revokeAttempt: () => {} },
      resolveRuntime: () => undefined,
      resolveBinding: () => undefined,
      nodeIncarnation: 'node-1',
      prepareCommand: async () => { throw new Error('repository fetch timed out') },
    })
    try {
      const receipt = host.accept({
        version: 1,
        commandId: 'start:att-prepare-failure',
        ordinal: 1,
        ref,
        issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start',
        spec: {
          target,
          effectiveConfigDigest: 'c1',
          workspace: { nodeId: 'node-1', workspaceId: '/w/t-prepare-failure', directory: '/w/t-prepare-failure', repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
          brief: { title: 't', assignment: 'a', acceptanceCriteria: [], mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 's' }, prompt: { revision: '0', digest: 'd', content: [] }, skills: [] },
          requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
          negotiated: CODEX_CAPABILITIES,
          tools: { bindingId: 'b1', toolNames: [], schemaRevision: 'v1' },
          budget: { maxTurnMs: 5000 },
          continuity: { kind: 'new', conversationKey: 'conv-prepare-failure' },
        },
        initialTurn: { id: 'turn-1', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      })
      expect(receipt.state).toBe('durably-accepted')
      await vi.waitFor(async () => expect(await host.getCommand(receipt.commandId)).toMatchObject({ status: 'failed', error: { code: 'COMMAND_PREPARATION_FAILED' } }))
      const events = await host.readEvents(ref, 0, 10)
      expect(events.events.at(-1)?.payload).toMatchObject({
        kind: 'attempt.terminal',
        observation: { state: 'terminal', ownedWork: 'confirmed-stopped', exit: { error: { code: 'COMMAND_PREPARATION_FAILED', message: 'repository fetch timed out' } } },
      })
    } finally {
      await host.shutdown()
      store.close()
    }
  })

  it('turns a lost remote AgentSession into a terminal, observable failure and retries only when ownership is known stopped', async () => {
    const store = new Store(join(dir, 'missing-agent-session.sqlite'))
    const registry = new DefaultAgentRegistry()
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService: { invoke: async () => ({ callId: 'x', state: 'ok', result: {} }), revokeAttempt: () => {} },
      resolveRuntime: () => undefined,
      resolveBinding: () => undefined,
      nodeIncarnation: 'node-1',
    })
    const cases = [
      { ticketId: 't-session-stopped', state: 'idle' as const, ownedWork: 'confirmed-stopped' as const, retryable: true },
      { ticketId: 't-session-unknown', state: 'running' as const, ownedWork: 'active' as const, retryable: false },
    ]
    try {
      for (const item of cases) {
        const ref = makeRef(item.ticketId, `att-${item.ticketId}`)
        const target = { id: 'remote-codex', placement: 'remote' as const, nodeId: 'node-1', providerId: 'codex', runtimeId: 'codex-1', configRevision: 'c1' }
        store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'c1' })
        store.execution.saveAttempt({
          ...ref,
          nodeIncarnation: 'node-1',
          createdAt: '2026-01-01T00:00:00Z',
          adapterVersion: 'codex-cli',
          observation: {
            ref,
            nodeIncarnation: 'node-1',
            state: item.state,
            ownedWork: item.ownedWork,
            lastEventSeq: 0,
            conversation: { key: `conv-${item.ticketId}`, providerId: 'codex', nodeId: 'node-1', runtimeId: 'codex-1', continuity: 'native-session', nativeThreadId: `thread-${item.ticketId}` },
          },
        })

        const receipt = host.accept({
          version: 1,
          commandId: `submit:${item.ticketId}`,
          ordinal: 2,
          ref,
          issuedAt: '2026-01-01T00:00:02Z',
          kind: 'submit',
          turn: { id: `turn-${item.ticketId}`, mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
        })
        expect(receipt.state).toBe('durably-accepted')
        await vi.waitFor(async () => expect(await host.getCommand(receipt.commandId)).toMatchObject({
          status: 'failed', error: { code: 'SESSION_NOT_OPEN' },
        }))

        const events = await host.readEvents(ref, 0, 10)
        expect(events.events.map(event => event.payload.kind)).toContain('turn.ended')
        expect(events.events.at(-1)?.payload).toMatchObject({
          kind: 'attempt.terminal',
          observation: {
            state: 'terminal',
            ownedWork: item.retryable ? 'confirmed-stopped' : 'unknown',
            exit: { error: { code: 'SESSION_NOT_OPEN', retryable: item.retryable } },
          },
        })
      }
    } finally {
      await host.shutdown()
      store.close()
    }
  })

  it('retries transient provider failures but reports authentication, permission, and exhausted-quota failures', () => {
    expect(transient({ code: 'CODEX_TURN_FAILED', providerCode: 'rate_limit_exceeded', message: 'Rate limit reached; retry later' })).toBe(true)
    expect(transient({ code: 'CODEX_TURN_FAILED', providerCode: 'authentication_error', message: '401 invalid API key' })).toBe(false)
    expect(transient({ status: 429, message: 'Monthly quota exceeded' })).toBe(false)
    expect(transient({ code: 'REMOTE_WORKSPACE_INVALID', message: 'Permission denied' })).toBe(false)
    expect(transient('repository fetch timed out')).toBe(true)
  })

  it('reports repeated remote event-read failures as unknown while keeping the Assignment active', async () => {
    const store = new Store(join(dir, 'remote-watcher-outage.sqlite'))
    const ticket = makeTicket('t-remote-watcher', { assignments: [{ id: 'asg-t-remote-watcher', state: 'running', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:01Z' }] })
    store.tickets.save(ticket)
    const ref = makeRef(ticket.id, 'att-remote-watcher')
    const target = { id: 'remote-codex', placement: 'remote' as const, nodeId: 'node-1', providerId: 'codex', runtimeId: 'codex-1', configRevision: 'c1' }
    store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'c1' })
    store.execution.saveAttempt({
      ...ref,
      nodeIncarnation: 'remote',
      createdAt: '2026-01-01T00:00:00Z',
      adapterVersion: '1',
      observation: { ref, nodeIncarnation: 'remote', state: 'running', lastEventSeq: 0, ownedWork: 'active' },
    })
    const relays: Array<{ id: string; text: string }> = []
    const turnEnded = vi.fn()
    const lifetime = new AbortController()
    const watcher = new HostedAttemptWatcher({
      engine: { inputsRead: () => {}, turnEnded, report: () => ticket },
      store,
      effects: { enqueue: () => {} },
      lifetime: lifetime.signal,
      sessions: { relay: (id, text) => relays.push({ id, text }) },
      slots: new WorkerSlots(() => [], () => 2),
      gateway: {
        dispatch: async () => { throw new Error('unused') },
        inspect: async () => { throw new Error('unused') },
        reconcile: async () => { throw new Error('unused') },
        readEvents: async () => { throw new Error('Remote node offline') },
      },
      runningTickets: new Set([ticket.id]),
      closing: () => false,
      paused: () => false,
    })
    try {
      watcher.watch(ref, ticket.assignments[0]!.id, 0)
      await vi.waitFor(() => expect(relays).toHaveLength(1), { timeout: 5000 })
      expect(JSON.parse(relays[0]!.text)).toMatchObject({ kind: 'hosted_execution_unavailable', ticket_id: ticket.id, attempt_id: ref.attemptId })
      expect(store.tickets.get(ticket.id)?.assignments.at(-1)?.state).toBe('running')
      expect(turnEnded).not.toHaveBeenCalled()
    } finally {
      watcher.abortTicket(ticket.id)
      lifetime.abort()
      store.close()
    }
  })

  it('R09: filters historical turn.ended events and drops delayed readEvents responses after watcher abort or fence change', async () => {
    const store = new Store(join(dir, 'r09.sqlite'))
    let resolveDelayedRead!: (page: any) => void
    let readCall = 0
    const ref1 = makeRef('t-r09', 'att-r09-1', 1)
    store.execution.saveRun({ runId: ref1.runId, scope: ref1.scope, target: { id: 'local-codex', placement: 'local', nodeId: 'self', providerId: 'codex', runtimeId: 'local-codex', configRevision: 'r1' }, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1' })
    store.execution.saveAttempt({ ...ref1, nodeIncarnation: 'self', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref: ref1, nodeIncarnation: 'self', state: 'running', ownedWork: 'active', lastEventSeq: 0 } })
    // Seed a historical turn-1 turn.ended followed by active turn-2 turn.started before watcher attaches from seq=0
    store.execution.appendEvent(ref1, 'ev-1', { kind: 'turn.ended', turnId: 'turn-old', status: 'failed', error: { code: 'ERR', message: 'Historical failure', phase: 'observe', retryable: true } })
    store.execution.appendEvent(ref1, 'ev-2', { kind: 'turn.started', turnId: 'turn-live' })

    const tk = makeTicket('t-r09', {
      assignments: [{ id: ref1.scope.assignmentId, state: 'running', createdAt: '2026-01-01T00:00:00Z' }],
    })
    store.tickets.save(tk)

    const reportSpy = vi.fn(() => tk)
    const turnEndedSpy = vi.fn()
    const gateway = {
      dispatch: vi.fn(async () => ({ commandId: 'x', ref: ref1, requestDigest: 'd', state: 'durably-accepted' as const, recordedAt: '' })),
      inspect: vi.fn(async () => ({ ref: ref1, nodeIncarnation: 'self', state: 'running' as const, ownedWork: 'active' as const, lastEventSeq: 2 })),
      reconcile: vi.fn(),
      readTranscript: vi.fn(async () => ({ entries: [] })),
      readEvents: vi.fn(async (_ref: AttemptRef, afterSeq: number) => {
        readCall++
        if (readCall === 1) {
          // Replay historical turn-old ended + turn-live started
          return store.execution.readEvents(ref1, afterSeq, 100)
        }
        return new Promise<any>(resolve => {
          resolveDelayedRead = resolve
        })
      }),
    }

    const driver: HostedAgentDriver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine: {
        assignmentStarted: () => {}, inputsDelivered: () => {}, inputsRead: () => {},
        turnEnded: turnEndedSpy, deliveryFailed: () => {}, assignmentInterrupted: () => {}, report: reportSpy,
      },
      store,
      effects: { handle: () => {}, enqueue: () => {} },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir },
      lifetime: new AbortController().signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
      slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
      gateway: gateway as never,
      toolNamesForTicket: () => [],
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })

    try {
      // Attach watcher filtered specifically to turn-live from seq=0
      ;(driver as any).runningTickets.add('t-r09')
      ;(driver as any).startWatcher(ref1, ref1.scope.assignmentId, 0, 'turn-live')
      await vi.waitFor(() => expect(readCall).toBeGreaterThanOrEqual(2), { timeout: 2000 })
      // Historical turn-old ended must NOT have triggered turnEnded or failed report!
      expect(turnEndedSpy).not.toHaveBeenCalled()
      expect(reportSpy).not.toHaveBeenCalled()

      // Supersede fence & abort watcher BEFORE the in-flight delayed readEvents resolves
      store.execution.markAttemptCancelled(ref1, 'superseded')
      driver.stop(tk, tk.assignments[0]!, 'superseded')
      resolveDelayedRead({
        ref: ref1,
        firstAvailableSeq: 3,
        throughSeq: 3,
        hasMore: false,
        events: [{
          version: 1,
          eventId: 'ev-late',
          ref: ref1,
          seq: 3,
          occurredAt: '2026-01-01T00:00:05Z',
          recordedAt: '2026-01-01T00:00:05Z',
          payload: { kind: 'turn.ended', turnId: 'turn-live', status: 'failed', error: { code: 'LATE', message: 'Delayed old event', phase: 'observe', retryable: true } },
        }],
      })
      await new Promise(r => setTimeout(r, 40))
      expect(turnEndedSpy).not.toHaveBeenCalled()
      expect(reportSpy).not.toHaveBeenCalled()
      await driver.shutdown()
    } finally {
      store.close()
    }
  })

  it('R10: keeps Run, StartSpec, AgentRuntime, and effectiveConfigDigest synchronized when settings change before launch, and rejects drifted revisions on start', async () => {
    const store = new Store(join(dir, 'r10.sqlite'))
    mkdirSync(join(dir, '.git'), { recursive: true })
    let liveSettings: Settings = SettingsSchema.parse({
      executor: { routing: hostedRouting('codex'), codex: { model: 'o4-mini', reasoningEffort: 'low', sandbox: 'workspace-write' } },
    })
    store.settings = () => liveSettings

    const opened: AgentOpenSpec[] = []
    const mockCodex: AgentAdapter = {
      describe: () => ({ id: 'codex', title: 'Codex', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: ['exec-jsonl'], capabilities: CODEX_CAPABILITIES }),
      probe: async rt => ({ runtimeId: rt.id, state: 'available', adapterVersion: '1', configDigest: rt.configRevision, authentication: 'known-valid', capabilities: CODEX_CAPABILITIES, checkedAt: '' }),
      open: async (openSpec, services) => {
        opened.push(openSpec)
        return {
          submit: async turn => {
            await services.emit({ localEventId: `end-${turn.id}`, payload: { kind: 'turn.ended', turnId: turn.id, status: 'completed' } })
            return { turnId: turn.id, inputIds: [], evidence: 'consumed', at: '' }
          },
          cancel: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
          inspect: async () => ({
            ref: openSpec.ref,
            nodeIncarnation: 'self',
            state: 'idle',
            ownedWork: 'confirmed-stopped',
            lastEventSeq: 0,
            conversation: { key: `conv-${openSpec.ref.scope.ticketId}`, providerId: 'mock-acp', nodeId: 'self', runtimeId: openSpec.runtime.id, continuity: 'native-session', nativeThreadId: 'mock-thread-1' },
          }),
          close: async () => {},
        }
      },
    }

    const registry = new DefaultAgentRegistry()
    registry.register(mockCodex)
    const toolService = new ControlToolService({
      store, ledger: store.execution, executorToolsHost: { store, engine: {} } as never,
      stateDir: dir, skillEnvFile: join(dir, 'missing.json'),
      subprocess: { spawn: () => { throw new Error('unused') } }, lifetime: new AbortController().signal,
    })

    const reports: Array<{ ticketId: string; state: string; summary: string }> = []
    const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
    const queuedPayloads: Array<{ kind: string; key: string; payload: any }> = []
    let autoFlush = false
    let driver!: HostedAgentDriver

    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      verifyConfigRevision: true,
      resolveRuntime: runtimeId => {
        const publicOpts = resolveAgentOptions(codexConfiguration, liveSettings.executor)
        return {
          id: runtimeId,
          nodeId: 'self',
          providerId: 'codex',
          connection: 'exec-jsonl',
          installationRef: 'fake-codex',
          configRevision: canonicalDigest({ providerId: 'codex', runtimeId, options: publicOpts }),
          options: { binary: 'fake-codex', ...publicOpts },
        }
      },
      resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
    })

    driver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine: {
        assignmentStarted: (tid, aid) => {
          const cur = store.tickets.get(tid)!
          store.tickets.save({ ...cur, assignments: cur.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a) })
        },
        inputsDelivered: () => {},
        inputsRead: () => {},
        turnEnded: () => {},
        deliveryFailed: () => {},
        assignmentInterrupted: () => {},
        report: (tid, rep) => { reports.push({ ticketId: tid, state: rep.state, summary: rep.summary }); return store.tickets.get(tid)! },
      },
      store,
      effects: {
        handle: (k, fn) => { handlers.set(k, fn as never) },
        enqueue: (kind, key, payload) => {
          if (autoFlush) void handlers.get(kind)?.(payload, key)
          else queuedPayloads.push({ kind, key, payload })
        },
      },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir },
      lifetime: new AbortController().signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 1, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => 'prompt-v1', skills: () => [] },
      slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
      gateway: new LocalExecutionGateway(host),
      registry,
      toolNamesForTicket: () => [],
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })

    try {
      const tk = makeTicket('t-r10', { assignments: [{ id: 'asg-r10', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }] })
      store.tickets.save(tk)
      driver.start(tk, tk.assignments[0]!)
      const initialRun = store.execution.getRunByAssignment('asg-r10')!
      expect(initialRun).toBeDefined()

      // Settings change between start/prepare and launchQueued execution
      liveSettings = SettingsSchema.parse({
        executor: { routing: hostedRouting('codex'), codex: { model: 'gpt-5', reasoningEffort: 'high', sandbox: 'read-only' } },
      })
      autoFlush = true
      for (const item of queuedPayloads.splice(0)) {
        await handlers.get(item.kind)?.(item.payload, item.key)
      }

      await vi.waitFor(() => expect(opened.length).toBe(1), { timeout: 3000 })
      const updatedRun = store.execution.getRunByAssignment('asg-r10')!
      expect(updatedRun.configDigest).not.toBe(initialRun.configDigest)
      expect(opened[0]!.spec.target.configRevision).toBe(updatedRun.target.configRevision)
      expect(opened[0]!.runtime.configRevision).toBe(opened[0]!.spec.target.configRevision)
      expect(opened[0]!.runtime.options).toMatchObject({ model: 'gpt-5', reasoningEffort: 'high', sandbox: 'read-only' })

      // Also verify direct gateway dispatch rejects stale target.configRevision vs live runtime.configRevision
      const refMismatch = makeRef('t-r10-mismatch', 'att-r10-mismatch', 1)
      store.execution.saveRun({ runId: refMismatch.runId, scope: refMismatch.scope, target: updatedRun.target, createdAt: '2026-01-01T00:00:00Z', configDigest: updatedRun.configDigest })
      await host.dispatch({
        version: 1,
        commandId: 'cmd-mismatch',
        ordinal: 1,
        ref: refMismatch,
        issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start',
        spec: { ...opened[0]!.spec, target: { ...opened[0]!.spec.target, configRevision: 'outdated-rev' } },
        initialTurn: { id: 't-m', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      })
      const misAttempt = store.execution.getAttempt('att-r10-mismatch')!
      expect(misAttempt.observation.state).toBe('terminal')
      expect(misAttempt.observation.exit?.error?.code).toBe('CONFIG_MISMATCH')
      expect(opened).toHaveLength(1)

      await driver.shutdown()
      await host.shutdown()
    } finally {
      store.close()
    }
  })

  it('R11+R12+R13+R15+R16: wires ExecutionService.recover() into startup, rejects per-turn unsupported images, registers FakeProvider without core branching, narrows historical completed fallback, and validates process-tree stop confirmation', async () => {
    const store = new Store(join(dir, 'phase2-contracts.sqlite'))
    let fakeOpenCount = 0
    const noImgCaps: ExecutionCapabilities = {
      ...CODEX_CAPABILITIES,
      images: [],
      subagents: 'bounded',
    }
    const fakeProviderCatalog = new LocalProviderCatalog([{
      id: 'fake-provider',
      optionsFromSettings: s => ({ tag: (s['fake-provider'] ?? 'default') as JsonValue }),
      createAdapter: () => ({
        describe: () => ({
          id: 'fake-provider',
          title: 'Fake Contract Provider',
          adapterVersion: '1.0.0',
          configSchemaVersion: 1,
          configSchema: { type: 'object' },
          connections: ['acp'],
          capabilities: noImgCaps,
        }),
        probe: async rt => ({
          runtimeId: rt.id, state: 'available', adapterVersion: '1.0.0', configDigest: rt.configRevision,
          authentication: 'known-valid', capabilities: noImgCaps, checkedAt: '2026-01-01T00:00:00Z',
        }),
        open: async openSpec => {
          fakeOpenCount++
          return {
            submit: async turn => ({ turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'consumed', at: '2026-01-01T00:00:01Z' }),
            cancel: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
            inspect: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
            close: async () => {},
          }
        },
      }),
      resolveRuntime: (runtimeId, s) => ({
        id: runtimeId,
        nodeId: 'self',
        providerId: 'fake-provider',
        connection: 'acp',
        installationRef: 'fake-bin',
        configRevision: canonicalDigest({ providerId: 'fake-provider', runtimeId, options: { tag: s['fake-provider'] ?? 'default' } }),
        options: { tag: 'v1' },
      }),
    }])

    const registry = new DefaultAgentRegistry()
    for (const p of fakeProviderCatalog.list()) {
      registry.register(p.createAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
    }

    const resolver = new DefaultTargetResolver({
      registry,
      resolveProviderOptions: (id, s, placement) => fakeProviderCatalog.resolveOptions(id, s.executor, placement),
    })

    // R13: Unknown provider fails closed instead of falling back to Codex.
    const unknownRes = resolver.resolve({
      settings: SettingsSchema.parse({ executor: { routing: hostedRouting('nonexistent-provider') } }),
      ticket: makeTicket('t-unk'),
      promptRevision: '1',
      promptDigest: 'pd',
      skillsDigest: 'sd',
    })
    expect(unknownRes.ok).toBe(false)
    if (!unknownRes.ok) expect(unknownRes.error.code).toBe('ADAPTER_UNAVAILABLE')

    // R13: Custom registered FakeProvider resolves end-to-end without editing TargetResolver or AgentHost.
    const fakeSettings = SettingsSchema.parse({ executor: { routing: hostedRouting('fake-provider'), allowInternalSubagents: false } })
    const fakeRes = resolver.resolve({
      settings: fakeSettings,
      ticket: makeTicket('t-fake'),
      promptRevision: '1',
      promptDigest: 'pd',
      skillsDigest: 'sd',
    })
    expect(fakeRes.ok).toBe(true)
    if (!fakeRes.ok) return
    expect(fakeRes.plan.target.providerId).toBe('fake-provider')

    const toolService = new ControlToolService({
      store, ledger: store.execution, executorToolsHost: { store, engine: {} } as never,
      stateDir: dir, skillEnvFile: join(dir, 'missing.json'),
      subprocess: { spawn: () => { throw new Error('unused') } }, lifetime: new AbortController().signal,
    })

    const makeHost = () => new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      resolveRuntime: (runtimeId, spec) => fakeProviderCatalog.resolveRuntime(spec.target.providerId, runtimeId, fakeSettings.executor, { stateDir: dir }),
      resolveBinding: () => undefined,
    })

    const freshHost = makeHost()
    const embeddedStub = {
      kind: 'embedded-dsh' as const,
      reader: { inspect: async () => ({}), readTranscript: async () => ({ entries: [] }), readPromptBindings: async () => ({}), readPromptVersion: async () => '' } as never,
      prepare: (t: Ticket) => t,
      start: () => {},
      deliver: () => {},
      stop: () => {},
      install: () => {},
      resume: () => {},
      activeCount: () => 0,
      shutdown: async () => {},
      dispose: () => {},
    }
    const readSyncCalls: string[][] = []
    const hostedDriver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine: {
        assignmentStarted: () => {}, inputsDelivered: () => {},
        inputsRead: (_tid, ids) => { readSyncCalls.push(ids) },
        turnEnded: () => {}, deliveryFailed: () => {}, assignmentInterrupted: () => {},
        report: tid => store.tickets.get(tid)!,
      },
      store,
      effects: { handle: () => {}, enqueue: () => {} },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir },
      lifetime: new AbortController().signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
      slots: new WorkerSlots(() => [], () => 2),
      gateway: new LocalExecutionGateway(freshHost),
      registry,
      toolNamesForTicket: () => [],
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })
    const service = new ExecutionService({
      embedded: embeddedStub,
      hosted: hostedDriver,
      settings: () => fakeSettings,
      ledger: store.execution,
      onRecover: () => freshHost.recoverCommands().then(() => undefined),
      onShutdown: () => freshHost.shutdown(),
    })

    try {
      // R12: Adapter with images:[] rejects a turn that actually includes an image block with UNSUPPORTED_INPUT_IMAGES.
      const imgFile = join(dir, 'sample.png')
      writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const refImg = makeRef('t-fake-img', 'att-fake-img', 1)
      const imgSpec: StartSpec = {
        target: fakeRes.plan.target,
        effectiveConfigDigest: fakeRes.plan.effectiveConfigDigest,
        workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
        brief: { title: 't', assignment: 'a', acceptanceCriteria: [], mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 's' }, prompt: { revision: '0', digest: 'd', content: [] }, skills: [] },
        requirements: fakeRes.plan.requirements,
        negotiated: fakeRes.plan.negotiated,
        tools: { bindingId: 'b-img', toolNames: [], schemaRevision: 'v1' },
        budget: { maxTurnMs: 5000 },
        continuity: { kind: 'new', conversationKey: 'conv-img' },
      }
      store.execution.saveRun({ runId: refImg.runId, scope: refImg.scope, target: imgSpec.target, createdAt: '2026-01-01T00:00:00Z', configDigest: fakeRes.plan.effectiveConfigDigest })
      await freshHost.dispatch({
        version: 1, commandId: 'cmd-fake-img', ordinal: 1, ref: refImg, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: imgSpec,
        initialTurn: { id: 't-i', mode: 'next-turn', inputs: [{ id: 'in-i', ticketSeq: 1, source: 'request', content: [{ kind: 'image', path: imgFile }] }], providedThroughSeq: 1 },
      })
      expect(store.execution.getAttempt('att-fake-img')?.observation.exit?.error?.code).toBe('UNSUPPORTED_INPUT_IMAGES')
      expect(fakeOpenCount).toBe(0)

      // R11: Production ExecutionService.recover() recovers durably accepted command before resume() and marks interrupted executing command unknown.
      const refAcc = makeRef('t-prod-acc', 'att-prod-acc', 1)
      store.execution.saveRun({ runId: refAcc.runId, scope: refAcc.scope, target: imgSpec.target, createdAt: '2026-01-01T00:00:00Z', configDigest: imgSpec.effectiveConfigDigest })
      const acceptedCmd: ExecutionCommand = {
        version: 1, commandId: 'cmd-prod-acc', ordinal: 1, ref: refAcc, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: { ...imgSpec, continuity: { kind: 'new', conversationKey: 'conv-acc' } },
        initialTurn: { id: 'turn-prod-acc', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }
      store.execution.recordCommand(acceptedCmd, 'digest-prod-acc')

      const refExec = makeRef('t-prod-exec', 'att-prod-exec', 1)
      store.execution.saveRun({ runId: refExec.runId, scope: refExec.scope, target: imgSpec.target, createdAt: '2026-01-01T00:00:00Z', configDigest: imgSpec.effectiveConfigDigest })
      const execCmd: ExecutionCommand = {
        version: 1, commandId: 'cmd-prod-exec', ordinal: 1, ref: refExec, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: { ...imgSpec, continuity: { kind: 'new', conversationKey: 'conv-exec' } },
        initialTurn: { id: 'turn-prod-exec', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }
      store.execution.recordCommand(execCmd, 'digest-prod-exec')
      store.execution.markCommandExecuting('cmd-prod-exec')

      await service.recover()
      service.resume()
      expect(fakeOpenCount).toBe(1)
      expect(await freshHost.getCommand('cmd-prod-acc')).toMatchObject({ status: 'settled' })
      expect(await freshHost.getCommand('cmd-prod-exec')).toMatchObject({ status: 'unknown' })
      expect(store.execution.getAttempt('att-prod-exec')?.observation.ownedWork).toBe('unknown')

      // R16: Modern attempt with native `consumed` on turn 2 must NOT retroactively upgrade turn-observed on turn 1 when turn 1 completes.
      const tk16 = makeTicket('t-r16', {
        inputs: [
          { id: 'in-1', kind: 'trigger', triggerId: 'tr-1', at: '2026-01-01T00:00:00Z', human: true, readAt: null },
          { id: 'in-2', kind: 'trigger', triggerId: 'tr-2', at: '2026-01-01T00:00:01Z', human: true, readAt: null },
        ],
      })
      store.tickets.save(tk16)
      syncObservedInputsRead({
        store,
        engine: { inputsRead: (_tid, ids) => readSyncCalls.push(ids), turnEnded: () => {}, report: tid => store.tickets.get(tid)! },
      }, 't-r16', [
        { version: 1, seq: 1, eventId: 'e1', occurredAt: 't', recordedAt: 't', ref: refAcc, payload: { kind: 'input.evidence', receipt: { turnId: 't1', inputIds: ['in-1'], evidence: 'turn-observed', at: 't' } } },
        { version: 1, seq: 2, eventId: 'e2', occurredAt: 't', recordedAt: 't', ref: refAcc, payload: { kind: 'turn.ended', turnId: 't1', status: 'completed' } },
        { version: 1, seq: 3, eventId: 'e3', occurredAt: 't', recordedAt: 't', ref: refAcc, payload: { kind: 'input.evidence', receipt: { turnId: 't2', inputIds: ['in-2'], evidence: 'consumed', at: 't' } } },
      ], true)
      expect(readSyncCalls).toEqual([['in-2']])

      // R15: Process tree repeated terminate and premature parent exit with pipe-holding child.
      const proc = spawnProcessTree({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: dir,
        env: process.env,
      })
      expect(await proc.terminate(200)).toBe('confirmed-stopped')
      expect(await proc.terminate(200)).toBe('confirmed-stopped')

      await service.shutdown()
    } finally {
      store.close()
    }
  })

  it('R17: built-in Codex and Claude catalog runtime configRevisions match DefaultTargetResolver with verifyConfigRevision=true', async () => {
    const store = new Store(join(dir, 'r17-digest.sqlite'))
    const catalog = createBuiltinLocalProviderCatalog()
    const registry = new DefaultAgentRegistry()
    const openedProviders: string[] = []
    const stubCaps: Record<string, ExecutionCapabilities> = {
      codex: CODEX_CAPABILITIES,
      'claude-code': CLAUDE_CAPABILITIES,
    }
    for (const providerId of ['codex', 'claude-code'] as const) {
      registry.register({
        describe: () => ({
          id: providerId,
          title: providerId,
          adapterVersion: '1.0.0',
          configSchemaVersion: 1,
          configSchema: {},
          connections: ['exec-jsonl'],
          capabilities: stubCaps[providerId]!,
        }),
        probe: async rt => ({
          runtimeId: rt.id, state: 'available', adapterVersion: '1.0.0', configDigest: rt.configRevision,
          authentication: 'known-valid', capabilities: stubCaps[providerId]!, checkedAt: '2026-01-01T00:00:00Z',
        }),
        open: async openSpec => {
          openedProviders.push(openSpec.runtime.providerId)
          return {
            submit: async turn => ({ turnId: turn.id, inputIds: [], evidence: 'consumed', at: '2026-01-01T00:00:00Z' }),
            cancel: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
            inspect: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
            close: async () => {},
          }
        },
      })
    }

    let currentSettings = SettingsSchema.parse({
      executor: {
        routing: hostedRouting('codex'),
        codex: { model: 'o4-mini', reasoningEffort: 'medium', sandbox: 'workspace-write' },
        claude: { model: 'sonnet', effort: 'high', permissionMode: 'bypassPermissions' },
      },
    })

    const toolService = new ControlToolService({
      store, ledger: store.execution, executorToolsHost: { store, engine: {} } as never,
      stateDir: dir, skillEnvFile: join(dir, 'missing.json'),
      subprocess: { spawn: () => { throw new Error('unused') } }, lifetime: new AbortController().signal,
    })
    const resolver = new DefaultTargetResolver({ registry })
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      verifyConfigRevision: true,
      resolveRuntime: (runtimeId, spec) => catalog.resolveRuntime(spec.target.providerId, runtimeId, currentSettings.executor, {
        stateDir: dir,
        cachedBinaryPath: p => join(dir, `${p}-bin`),
      }),
      resolveBinding: () => undefined,
    })

    try {
      for (const providerId of ['codex', 'claude-code'] as const) {
        currentSettings = SettingsSchema.parse({ ...currentSettings, executor: { ...currentSettings.executor, routing: hostedRouting(providerId) } })
        const res = resolver.resolve({
          settings: currentSettings,
          ticket: makeTicket(`t-r17-${providerId}`),
          promptRevision: '1',
          promptDigest: 'pd',
          skillsDigest: 'sd',
        })
        expect(res.ok).toBe(true)
        if (!res.ok) continue
        const ref = makeRef(`t-r17-${providerId}`, `att-r17-${providerId}`, 1)
        store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target: res.plan.target, createdAt: '2026-01-01T00:00:00Z', configDigest: res.plan.effectiveConfigDigest })
        await host.dispatch({
          version: 1, commandId: `cmd-r17-${providerId}`, ordinal: 1, ref, issuedAt: '2026-01-01T00:00:00Z',
          kind: 'start',
          spec: {
            target: res.plan.target,
            effectiveConfigDigest: res.plan.effectiveConfigDigest,
            workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
            brief: { title: 't', assignment: 'a', acceptanceCriteria: [], mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 's' }, prompt: { revision: '0', digest: 'd', content: [] }, skills: [] },
            requirements: res.plan.requirements,
            negotiated: res.plan.negotiated,
            tools: { bindingId: 'b', toolNames: [], schemaRevision: 'v1' },
            budget: { maxTurnMs: 5000 },
            continuity: { kind: 'new', conversationKey: `conv-${providerId}` },
          },
          initialTurn: { id: 't1', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
        })
        const att = store.execution.getAttempt(`att-r17-${providerId}`)
        expect(att?.observation.exit?.error?.code).not.toBe('CONFIG_MISMATCH')
      }
      expect(openedProviders).toEqual(['codex', 'claude-code'])
      await host.shutdown()
    } finally {
      store.close()
    }
  })

  it('R18+R19+R22: coordinates recovered accepted start with pending Assignment/Effects, enforces authorization checks, allows paused cancel, and safely aborts slow open on shutdown', async () => {
    const store = new Store(join(dir, 'r18-r19-r22.sqlite'))
    const board = new HealthBoard()
    const effects = new Effects(store, board)
    const ac = new AbortController()
    let openCount = 0
    let submitCount = 0
    let slowOpenGate!: () => void
    let slowOpenStarted!: () => void
    const slowOpenStartedPromise = new Promise<void>(r => { slowOpenStarted = r })
    let slowMode = false
    let cancelCalledOnSlow = false
    let closeCalledOnSlow = false

    const adapter: AgentAdapter = {
      describe: () => ({ id: 'codex', title: 'Codex', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: ['exec-jsonl'], capabilities: CODEX_CAPABILITIES }),
      probe: async rt => ({ runtimeId: rt.id, state: 'available', adapterVersion: '1', configDigest: rt.configRevision, authentication: 'known-valid', capabilities: CODEX_CAPABILITIES, checkedAt: '' }),
      open: async openSpec => {
        openCount++
        if (slowMode) {
          slowOpenStarted()
          await new Promise<void>(r => { slowOpenGate = r })
          return {
            submit: async turn => { submitCount++; return { turnId: turn.id, inputIds: [], evidence: 'consumed', at: '' } },
            cancel: async () => { cancelCalledOnSlow = true; return { ref: openSpec.ref, nodeIncarnation: 'self', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 } },
            inspect: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
            close: async () => { closeCalledOnSlow = true },
          }
        }
        return {
          submit: async turn => { submitCount++; return { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'consumed', at: '2026-01-01T00:00:01Z' } },
          cancel: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
          inspect: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'running', ownedWork: 'active', lastEventSeq: 0 }),
          close: async () => {},
        }
      },
    }
    const registry = new DefaultAgentRegistry()
    registry.register(adapter)
    const toolService = new ControlToolService({
      store, ledger: store.execution, executorToolsHost: { store, engine: {} } as never,
      stateDir: dir, skillEnvFile: join(dir, 'missing.json'),
      subprocess: { spawn: () => { throw new Error('unused') } }, lifetime: ac.signal,
    })

    const settings = SettingsSchema.parse({ executor: { routing: hostedRouting('codex') } })
    const resolver = new DefaultTargetResolver({ registry })
    const resolved = resolver.resolve({ settings, ticket: makeTicket('t-r18'), promptRevision: '1', promptDigest: 'pd', skillsDigest: 'sd' })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return

    let pausedFlag = false
    const allowedTicketIds = new Set(['t-r18', 't-r22'])
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      canRecoverCommand: cmd => {
        if (cmd.kind === 'cancel') return { ok: true }
        if (pausedFlag) return { ok: false, code: 'PROFILE_PAUSED', reason: 'paused' }
        if (!allowedTicketIds.has(cmd.ref.scope.ticketId)) return { ok: false, code: 'MANDATE_INVALID', reason: 'revoked' }
        return { ok: true }
      },
      resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: 'x', configRevision: resolved.plan.runtimeConfigRevision, options: resolved.plan.runtimeOptions }),
      resolveBinding: () => undefined,
    })

    const startedAsgs: string[] = []
    const deliveredInputs: string[][] = []
    let driver!: HostedAgentDriver
    driver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine: {
        assignmentStarted: (tid, aid) => {
          startedAsgs.push(aid)
          const t = store.tickets.get(tid)!
          store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: '2026-01-01T00:00:01Z' } : a) })
        },
        inputsDelivered: (tid, aid, ids) => {
          deliveredInputs.push(ids)
          const t = store.tickets.get(tid)!
          store.tickets.save({ ...t, undelivered: t.undelivered.filter(x => !ids.includes(x)), assignments: t.assignments.map(a => a.id === aid ? { ...a, deliveredAt: '2026-01-01T00:00:01Z' } : a) })
        },
        inputsRead: () => {}, turnEnded: () => {}, deliveryFailed: () => {}, assignmentInterrupted: () => {},
        report: tid => store.tickets.get(tid)!,
      },
      store,
      effects,
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir },
      lifetime: ac.signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 1, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
      slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
      gateway: new LocalExecutionGateway(host),
      registry,
      toolNamesForTicket: () => [],
      closing: () => false,
      paused: () => pausedFlag,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })

    const specFor = (ticketId: string): StartSpec => ({
      target: resolved.plan.target,
      effectiveConfigDigest: resolved.plan.effectiveConfigDigest,
      workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
      brief: { title: ticketId, assignment: 'a', acceptanceCriteria: [], mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 's' }, prompt: { revision: '1', digest: 'pd', content: [] }, skills: [] },
      requirements: resolved.plan.requirements,
      negotiated: resolved.plan.negotiated,
      tools: { bindingId: 'b', toolNames: [], schemaRevision: 'v1' },
      budget: { maxTurnMs: 5000 },
      continuity: { kind: 'new', conversationKey: `conv-${ticketId}` },
    })

    try {
      // R18: Pending ticket + queued hosted-launch + accepted start -> recovers once, marks running/delivered, effects never open a 2nd writer!
      const t18 = makeTicket('t-r18', {
        assignments: [{ id: 'asg-t-r18', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
        inputs: [{ id: 'in-18', kind: 'text', text: 'go', at: '2026-01-01T00:00:00Z' }],
        undelivered: ['in-18'],
      })
      store.tickets.save(t18)
      const ref18 = makeRef('t-r18', 'att-r18', 1)
      store.execution.saveRun({ runId: ref18.runId, scope: ref18.scope, target: resolved.plan.target, createdAt: '2026-01-01T00:00:00Z', configDigest: resolved.plan.effectiveConfigDigest })
      store.execution.recordCommand({
        version: 1, commandId: 'start:att-r18', ordinal: 1, ref: ref18, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: specFor('t-r18'),
        initialTurn: { id: 'turn-18', mode: 'next-turn', inputs: [{ id: 'in-18', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'go' }] }], providedThroughSeq: 1 },
      }, 'dig-18')
      effects.enqueue('hosted-launch', 'asg-t-r18', { ticketId: 't-r18', assignmentId: 'asg-t-r18' })

      await host.recoverCommands()
      driver.resume()
      effects.start()
      await vi.waitFor(() => expect(startedAsgs).toContain('asg-t-r18'), { timeout: 3000 })
      await new Promise(r => setTimeout(r, 80))
      expect(openCount).toBe(1)
      expect(deliveredInputs).toEqual([['in-18']])
      expect(store.execution.listAttemptsForTicket('t-r18')).toHaveLength(1)

      // R19: Paused Profile denies accepted start recovery, revoked ticket denies accepted start, while cancel still recovers while paused.
      pausedFlag = true
      const refPaused = makeRef('t-r19-paused', 'att-r19-p', 1)
      store.execution.saveRun({ runId: refPaused.runId, scope: refPaused.scope, target: resolved.plan.target, createdAt: '2026-01-01T00:00:00Z', configDigest: resolved.plan.effectiveConfigDigest })
      store.execution.recordCommand({
        version: 1, commandId: 'start:att-r19-p', ordinal: 1, ref: refPaused, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: specFor('t-r19-paused'), initialTurn: { id: 'tp', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }, 'dig-p')
      const refRevoked = makeRef('t-r19-revoked', 'att-r19-r', 1)
      store.execution.saveRun({ runId: refRevoked.runId, scope: refRevoked.scope, target: resolved.plan.target, createdAt: '2026-01-01T00:00:00Z', configDigest: resolved.plan.effectiveConfigDigest })
      store.execution.recordCommand({
        version: 1, commandId: 'start:att-r19-r', ordinal: 1, ref: refRevoked, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: specFor('t-r19-revoked'), initialTurn: { id: 'tr', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }, 'dig-r')
      const cancelRec = await host.recoverCommands()
      expect(cancelRec).toContainEqual({ commandId: 'start:att-r19-p', outcome: 'skipped' })
      expect(cancelRec).toContainEqual({ commandId: 'start:att-r19-r', outcome: 'skipped' })
      expect(openCount).toBe(1)

      // Cancel command still recovers while paused
      store.execution.recordCommand({
        version: 1, commandId: 'cancel:att-r18', ordinal: 99, ref: ref18, issuedAt: '2026-01-01T00:00:02Z',
        kind: 'cancel', reason: 'paused stop', deadline: '2026-01-01T00:01:00Z',
      }, 'dig-c')
      const pauseCancelRes = await host.recoverCommands()
      expect(pauseCancelRes).toContainEqual({ commandId: 'cancel:att-r18', outcome: 'recovered' })

      // R22: Slow adapter.open() during shutdown never calls session.submit and cleanly cancels+closes.
      pausedFlag = false
      slowMode = true
      const ref22 = makeRef('t-r22', 'att-r22', 1)
      store.execution.saveRun({ runId: ref22.runId, scope: ref22.scope, target: resolved.plan.target, createdAt: '2026-01-01T00:00:00Z', configDigest: resolved.plan.effectiveConfigDigest })
      store.execution.recordCommand({
        version: 1, commandId: 'start:att-r22', ordinal: 1, ref: ref22, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: specFor('t-r22'), initialTurn: { id: 't22', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
      }, 'dig-22')
      const submitBeforeSlow = submitCount
      const recPromise = host.recoverCommands()
      await slowOpenStartedPromise
      const shutdownPromise = host.shutdown()
      slowOpenGate()
      await Promise.all([recPromise, shutdownPromise])
      expect(submitCount).toBe(submitBeforeSlow)
      expect(cancelCalledOnSlow).toBe(true)
      expect(closeCalledOnSlow).toBe(true)

      ac.abort()
      await effects.drain()
      await driver.shutdown()
    } finally {
      store.close()
    }
  })

  it('R20+R21: reaps detached no-stdio grandchild processes via Win32 Job / POSIX PGID and rejects turns exceeding 5 images without partial consumed mark', async () => {
    // R20: exact repro — parent spawns detached stdio:ignore grandchild, prints PID, exits 0.
    const gcPidFile = join(dir, 'gc-r20.pid')
    const parentScript = join(dir, 'parent-r20.mjs')
    writeFileSync(parentScript, `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: process.platform === 'win32', stdio: 'ignore' })
gc.unref()
writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), 'utf8')
process.exit(0)
`, 'utf8')

    const proc = spawnProcessTree({ command: process.execPath, args: [parentScript], cwd: dir, env: process.env })
    await proc.exited
    expect(await proc.terminate(100)).toBe('confirmed-stopped')
    const gcPid = Number(readFileSync(gcPidFile, 'utf8').trim())
    expect(gcPid).toBeGreaterThan(0)
    let alive = false
    try { process.kill(gcPid, 0); alive = true } catch { alive = false }
    expect(alive).toBe(false)

    if (process.platform === 'win32') {
      const prevDisable = process.env.SUPERAGENT_AGENT_HOST_DISABLE_WIN_JOB
      process.env.SUPERAGENT_AGENT_HOST_DISABLE_WIN_JOB = '1'
      try {
        const adapter = new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) })
        await expect(adapter.open({} as AgentOpenSpec, {} as AgentHostServices, new AbortController().signal)).rejects.toMatchObject({
          executionError: { code: 'WORKER_PROCESS_SUPERVISION_UNAVAILABLE', retryable: false },
        })
        const conservativeProc = spawnProcessTree({
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          cwd: dir,
          env: process.env,
        })
        await conservativeProc.exited
        expect(await conservativeProc.terminate(100)).toBe('unknown')
      } finally {
        if (prevDisable === undefined) delete process.env.SUPERAGENT_AGENT_HOST_DISABLE_WIN_JOB
        else process.env.SUPERAGENT_AGENT_HOST_DISABLE_WIN_JOB = prevDisable
      }
    }

    // R21: boundary 5 images passes while 6 images is explicitly rejected without marking consumed.
    const store = new Store(join(dir, 'r21-img-limit.sqlite'))
    let opens = 0
    const adapter: AgentAdapter = {
      describe: () => ({ id: 'codex', title: 'Codex', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: ['exec-jsonl'], capabilities: CODEX_CAPABILITIES }),
      probe: async rt => ({ runtimeId: rt.id, state: 'available', adapterVersion: '1', configDigest: rt.configRevision, authentication: 'known-valid', capabilities: CODEX_CAPABILITIES, checkedAt: '' }),
      open: async openSpec => {
        opens++
        return {
          submit: async turn => ({ turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'consumed', at: '2026-01-01T00:00:00Z' }),
          cancel: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
          inspect: async () => ({ ref: openSpec.ref, nodeIncarnation: 'self', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
          close: async () => {},
        }
      },
    }
    const registry = new DefaultAgentRegistry()
    registry.register(adapter)
    const toolService = new ControlToolService({
      store, ledger: store.execution, executorToolsHost: { store, engine: {} } as never,
      stateDir: dir, skillEnvFile: join(dir, 'missing.json'),
      subprocess: { spawn: () => { throw new Error('unused') } }, lifetime: new AbortController().signal,
    })
    const host = new AgentHost({
      ledger: store.execution, registry, toolService,
      resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: 'x', configRevision: 'r1', options: {} }),
      resolveBinding: () => undefined,
    })

    const mkImages = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'image' as const, path: join(dir, `img-${i}.png`) }))
    const baseSpec = (tid: string): StartSpec => ({
      target: { id: 'local-codex', placement: 'local', nodeId: 'self', providerId: 'codex', runtimeId: 'local-codex', configRevision: 'r1' },
      effectiveConfigDigest: 'r1',
      workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
      brief: { title: tid, assignment: 'a', acceptanceCriteria: [], mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 's' }, prompt: { revision: '0', digest: 'd', content: [] }, skills: [] },
      requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: true, requireOwnedCancellation: true, allowInternalSubagents: true },
      negotiated: CODEX_CAPABILITIES,
      tools: { bindingId: 'b', toolNames: [], schemaRevision: 'v1' },
      budget: { maxTurnMs: 5000 },
      continuity: { kind: 'new', conversationKey: `conv-${tid}` },
    })

    try {
      // 5 images succeeds
      const ref5 = makeRef('t-img-5', 'att-img-5', 1)
      store.execution.saveRun({ runId: ref5.runId, scope: ref5.scope, target: baseSpec('t-img-5').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1' })
      await host.dispatch({
        version: 1, commandId: 'cmd-img-5', ordinal: 1, ref: ref5, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: baseSpec('t-img-5'),
        initialTurn: { id: 't5', mode: 'next-turn', inputs: [{ id: 'in-5', ticketSeq: 1, source: 'request', content: mkImages(5) }], providedThroughSeq: 1 },
      })
      expect(opens).toBe(1)
      expect(store.execution.getInput('t-img-5', 'in-5')?.evidence).toBe('consumed')

      // 6 images is rejected with IMAGE_LIMIT_EXCEEDED without spawning or marking consumed
      const ref6 = makeRef('t-img-6', 'att-img-6', 1)
      store.execution.saveRun({ runId: ref6.runId, scope: ref6.scope, target: baseSpec('t-img-6').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1' })
      await host.dispatch({
        version: 1, commandId: 'cmd-img-6', ordinal: 1, ref: ref6, issuedAt: '2026-01-01T00:00:00Z',
        kind: 'start', spec: baseSpec('t-img-6'),
        initialTurn: { id: 't6', mode: 'next-turn', inputs: [{ id: 'in-6', ticketSeq: 1, source: 'request', content: mkImages(6) }], providedThroughSeq: 1 },
      })
      expect(opens).toBe(1)
      expect(store.execution.getAttempt('att-img-6')?.observation.exit?.error?.code).toBe('IMAGE_LIMIT_EXCEEDED')
      expect(store.execution.getInput('t-img-6', 'in-6')).toBeUndefined()

      await host.shutdown()
    } finally {
      store.close()
    }
  })
})
