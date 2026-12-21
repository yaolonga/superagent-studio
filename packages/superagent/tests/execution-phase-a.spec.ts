import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { AgentHost, LocalExecutionGateway } from '@superagent-studio/agent-host/host'
import { ControlToolService } from '../src/execution/agent-host/tool-service.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { CODEX_CAPABILITIES, CodexAdapter } from '@superagent-studio/agent-host/providers/codex/adapter'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import { Engine, reportFreshness, type Ticket } from '@superagent-studio/core'
import type { AttemptRef, StartSpec, ToolBinding } from '@superagent-studio/contracts/hosted'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hosted-phase-a-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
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

const makeSpec = (ticketId: string): StartSpec => ({
  target: {
    id: 'local-codex',
    placement: 'local',
    nodeId: 'self',
    providerId: 'codex',
    runtimeId: 'local-codex',
    configRevision: 'rev-1',
  },
  effectiveConfigDigest: 'cfg-1',
  workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
  brief: {
    title: 'Fix test',
    assignment: 'Fix bug',
    acceptanceCriteria: ['All green'],
    mandate: { digest: 'm1', policyVersion: 'p1', strength: 'explicit', scope: 'fix' },
    prompt: { revision: '1', digest: 'pd1', content: [{ kind: 'text', text: 'System prompt' }] },
    skills: [],
  },
  requirements: {
    inputMode: 'next-turn',
    resume: 'native-session',
    requireConsumedEvidence: false,
    requireImages: false,
    requireOwnedCancellation: true,
    allowInternalSubagents: true,
  },
  negotiated: CODEX_CAPABILITIES,
  tools: { bindingId: `bind-${ticketId}`, toolNames: ['orchestrator_report'], schemaRevision: 'v1' },
  budget: { maxTurnMs: 30_000 },
  continuity: { kind: 'new', conversationKey: `conv-${ticketId}` },
})

const makeRef = (ticketId: string, attemptId: string, fence: number, attemptNumber = fence): AttemptRef => ({
  scope: { profileId: 'default', ticketId, assignmentId: `asg-${ticketId}` },
  runId: `run-${ticketId}`,
  attemptId,
  attemptNumber,
  fence,
})

it('accepts an early callback only for the dispatched turn and keeps later ticket messages pending', async () => {
  const store = new Store(join(dir, 'turn-inputs.sqlite'))
  try {
    const at = '2026-01-01T00:00:01Z'
    const ticket = makeTicket('follow', {
      inputs: ['one', 'two'].map(id => ({ id, kind: 'trigger', at, triggerId: `trigger-${id}`, human: true, disposition: 'pending' })),
      undelivered: ['one', 'two'],
    })
    store.tickets.save(ticket)
    const engine = new Engine({ repo: store, policy: () => ({ reviewGate: true }) } as never)
    const ledger = store.execution, spec = makeSpec(ticket.id)
    const ref = makeRef(ticket.id, 'first', 1)
    ref.scope.nodeId = 'self'
    ledger.saveRun({ runId: ref.runId, scope: ref.scope, target: spec.target, configDigest: 'r1', createdAt: at })
    ledger.saveAttempt({ ...ref, nodeIncarnation: 'n1', createdAt: at, adapterVersion: '1', observation: {
      ref, nodeIncarnation: 'n1', state: 'running', ownedWork: 'active', lastEventSeq: 0,
    } })
    ledger.recordCommand({ version: 1, kind: 'start', commandId: 'start', issuedAt: at, ref, ordinal: 1, spec, initialTurn: {
      id: 'turn-1', mode: 'next-turn', providedThroughSeq: 1, inputs: [{ id: 'one', source: 'request', ticketSeq: 1, content: [] }],
    } }, 'start-digest')
    ledger.markCommandExecuting('start')
    const service = new ControlToolService({
      store, ledger, executorToolsHost: { store, engine, sessions: { relay() {} }, resources: {}, github: { deployment: { github: { login: 'bot' } } } } as never,
      stateDir: dir, skillEnvFile: join(dir, 'none.json'), lifetime: new AbortController().signal,
      subprocess: { spawn: () => { throw new Error('unused') } },
    })
    const invoke = (callId: string, turnId: string, inputIds: string[]) => service.invoke({
      kind: 'agent-host', ref, bindingId: spec.tools.bindingId, deadline: new Date(Date.now() + 30000).toISOString(),
    }, spec.tools, { kind: 'tool', callId, name: 'orchestrator_report', turnId, inputIds,
      arguments: { state: 'ready', summary: 'done', processed_trigger_ids: ['trigger-one'] } }, new AbortController().signal)
    expect(await invoke('old', 'old-turn', ['one'])).toMatchObject({ state: 'denied', error: { code: 'STALE_TURN' } })
    expect(await invoke('forged', 'turn-1', ['one', 'two'])).toMatchObject({ state: 'denied', error: { code: 'STALE_TURN' } })
    expect(store.tickets.get(ticket.id)!.undelivered).toEqual(['one', 'two'])
    expect(await invoke('valid', 'turn-1', ['one'])).toMatchObject({ state: 'ok' })
    const updated = store.tickets.get(ticket.id)!
    expect(updated.undelivered).toEqual(['two'])
    expect(updated.inputs[0]).toMatchObject({ deliveredTo: ref.scope.assignmentId, readTurnId: 'turn-1', disposition: 'accepted' })
    expect(updated.assignments.at(-1)!.report).toMatchObject({ turnId: 'turn-1', coveredInputIds: ['one'] })
    expect(reportFreshness(updated)).toBe('pending')
  } finally { store.close() }
})

it('enforces Phase A invariants: R04 concurrent pending/conflict control calls, R06 startup terminal failure, R03 non-read turn.failed, R01/R02/R05 durable cancel and orphan lock', async () => {
  const store = new Store(join(dir, 'phase-a.sqlite'))
  const ticketR04 = makeTicket('t-r04')
  store.tickets.save(ticketR04)
  let sideEffects = 0
  const r04Engine = { report: () => { sideEffects++; return ticketR04 } }
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { store, engine: r04Engine, github: { deployment: { github: { login: 'agent-bot' } } } } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'missing-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const refR04 = makeRef('t-r04', 'att-r04', 1, 1)
  store.execution.saveRun({ runId: refR04.runId, scope: refR04.scope, target: makeSpec('t-r04').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1' })
  store.execution.saveAttempt({ ...refR04, nodeIncarnation: 'n1', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref: refR04, nodeIncarnation: 'n1', state: 'running', ownedWork: 'active', lastEventSeq: 0 } })
  const r04Binding: ToolBinding = { bindingId: 'bind-r04', toolNames: ['orchestrator_report'], schemaRevision: 'v1' }
  const origToolsFor = toolService.toolsFor.bind(toolService)
  let slowExecCount = 0
  vi.spyOn(toolService, 'toolsFor').mockImplementation((tk: Ticket) => {
    const base = origToolsFor(tk)
    const reportTool = base.tools.get('orchestrator_report')!
    base.tools.set('orchestrator_report', {
      ...reportTool,
      execute: async () => {
        slowExecCount++
        await new Promise(r => setTimeout(r, 30))
        return { ok: true, count: slowExecCount }
      },
    })
    return base
  })

  const pendingEffects = new Set<Promise<unknown>>()
  try {
    const deadline = new Date(Date.now() + 30_000).toISOString()
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        toolService.invoke(
          { kind: 'agent-host', ref: refR04, bindingId: 'bind-r04', deadline },
          r04Binding,
          { callId: 'call-concurrent-1', kind: 'tool', name: 'orchestrator_report', arguments: { state: 'progress', summary: 'x' } },
          new AbortController().signal,
        ),
      ),
    )
    expect(slowExecCount).toBe(1)
    expect(results.every(r => r.state === 'ok')).toBe(true)

    const conflictArgs = await toolService.invoke(
      { kind: 'agent-host', ref: refR04, bindingId: 'bind-r04', deadline },
      r04Binding,
      { callId: 'call-concurrent-1', kind: 'tool', name: 'orchestrator_report', arguments: { state: 'ready', summary: 'different' } },
      new AbortController().signal,
    )
    expect(conflictArgs).toMatchObject({ state: 'error', error: { code: 'CALL_CONFLICT' } })
    expect(slowExecCount).toBe(1)

    store.execution.beginControlCall({
      version: 1,
      callId: 'call-crash-pending',
      kind: 'tool',
      name: 'orchestrator_report',
      arguments: { state: 'progress', summary: 'crashed' },
      ref: refR04,
      deadline,
    })
    expect(store.execution.markPendingControlCallsUnknown()).toBe(1)
    const afterCrash = await toolService.invoke(
      { kind: 'agent-host', ref: refR04, bindingId: 'bind-r04', deadline },
      r04Binding,
      { callId: 'call-crash-pending', kind: 'tool', name: 'orchestrator_report', arguments: { state: 'progress', summary: 'crashed' } },
      new AbortController().signal,
    )
    expect(afterCrash).toMatchObject({ state: 'unknown', error: { code: 'CALL_UNRESOLVED' } })
    expect(slowExecCount).toBe(1)

    // 2) R03: turn.started followed immediately by turn.failed never triggers inputsRead.
    const jsFailAfterTurnStart = join(dir, 'r03-fail.mjs')
    const binFail = join(dir, process.platform === 'win32' ? 'r03-fail.cmd' : 'r03-fail.sh')
    writeFileSync(jsFailAfterTurnStart, `
import { readFileSync } from 'node:fs'
readFileSync(0, 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'uuid-r03' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'Invalid API key' } }) + '\\n')
process.exit(1)
`, 'utf8')
    if (process.platform === 'win32') {
      writeFileSync(binFail, `@echo off\r\n"${process.execPath}" "${jsFailAfterTurnStart}" %*\r\n`, 'utf8')
    } else {
      writeFileSync(binFail, `#!/bin/sh\nexec "${process.execPath}" "${jsFailAfterTurnStart}" "$@"\n`, 'utf8')
      chmodSync(binFail, 0o755)
    }

    store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting('codex') } }))
    const r03Ticket = makeTicket('t-r03', {
      assignments: [{ id: 'asg-r03', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
      inputs: [{ id: 'in-r03', kind: 'trigger', triggerId: 'trig-r03', at: '2026-01-01T00:00:00Z', human: true }],
      undelivered: ['in-r03'],
    })
    store.triggers.save({ id: 'trig-r03', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'c1' }], actor: { source: 'dingtalk', id: 'u1' }, human: true, at: '2026-01-01T00:00:00Z', text: 'Do work', meta: {} })
    store.tickets.save(r03Ticket)

    const r03Reports: Array<{ ticketId: string; state: string; summary: string }> = []
    const r03ReadCalls: string[][] = []
    const r03Handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
    const registry = new DefaultAgentRegistry()
    registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
    let missingRuntime = false
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      resolveRuntime: id => missingRuntime ? undefined : ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFail, configRevision: 'r1', options: { binary: binFail } }),
      resolveBinding: () => undefined,
    })
    let driver!: HostedAgentDriver
    driver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine: {
        assignmentStarted: () => {},
        inputsDelivered: (tid, _aid, ids) => {
          const t = store.tickets.get(tid)!
          store.tickets.save({ ...t, undelivered: t.undelivered.filter(x => !ids.includes(x)), inputs: t.inputs.map(i => i.kind === 'trigger' ? { ...i, readAt: null } : i) })
        },
        inputsRead: (_tid, ids) => { r03ReadCalls.push(ids) },
        turnEnded: () => {},
        deliveryFailed: () => {},
        assignmentInterrupted: () => {},
        report: (tid, rep) => { r03Reports.push({ ticketId: tid, state: rep.state, summary: rep.summary }); return store.tickets.get(tid)! },
      },
      store,
      effects: {
        handle: (k, fn) => { r03Handlers.set(k, fn as never) },
        enqueue: (k, key, payload) => {
          const p = Promise.resolve(r03Handlers.get(k)?.(payload, key)).catch(() => {}).finally(() => { pendingEffects.delete(p) })
          pendingEffects.add(p)
        },
      },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir },
      lifetime: new AbortController().signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
      slots: new WorkerSlots(() => driver.runningTicketIds(), () => 4),
      gateway: new LocalExecutionGateway(host),
      toolNamesForTicket: () => [],
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })

    driver.start(r03Ticket, r03Ticket.assignments[0]!)
    await vi.waitFor(() => expect(r03Reports.some(r => r.ticketId === 't-r03')).toBe(true), { timeout: 5000 })
    expect(r03Reports.find(r => r.ticketId === 't-r03')!.state).toBe('failed')
    expect(r03ReadCalls).toEqual([])
    const r03After = store.tickets.get('t-r03')!
    expect(r03After.inputs[0]!.kind === 'trigger' && r03After.inputs[0]!.readAt).toBeNull()

    // 3) R06: ADAPTER_UNAVAILABLE surfaces as `failed`.
    missingRuntime = true
    const r06Ticket = makeTicket('t-r06', { assignments: [{ id: 'asg-r06', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }] })
    store.tickets.save(r06Ticket)
    driver.start(r06Ticket, r06Ticket.assignments[0]!)
    await vi.waitFor(() => expect(r03Reports.some(r => r.ticketId === 't-r06')).toBe(true), { timeout: 4000 })
    expect(r03Reports.find(r => r.ticketId === 't-r06')).toMatchObject({ state: 'failed', summary: expect.stringContaining('No adapter') })

    // 4) R02 + R05: Orphaned running attempt across host restart locks workspace instead of launching a second writer.
    missingRuntime = false
    const refOrphan = makeRef('t-orphan-lock', 'att-orphan-lock', 1, 1)
    const orphanTicket = makeTicket('t-orphan-lock', {
      assignments: [{ id: refOrphan.scope.assignmentId, state: 'running', createdAt: '2026-01-01T00:00:00Z' }],
    })
    store.tickets.save(orphanTicket)
    store.execution.saveRun({ runId: refOrphan.runId, scope: refOrphan.scope, target: makeSpec('t-orphan-lock').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1', currentAttemptId: refOrphan.attemptId })
    store.execution.saveAttempt({ ...refOrphan, nodeIncarnation: 'old-inc', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref: refOrphan, nodeIncarnation: 'old-inc', state: 'running', ownedWork: 'active', lastEventSeq: 1 } })
    const rec = await host.reconcile(refOrphan)
    expect(rec.disposition).toBe('orphaned')
    expect(rec.observation.ownedWork).toBe('unknown')

    driver.resume()
    await vi.waitFor(() => expect(store.execution.getAttempt('att-orphan-lock')?.observation.ownedWork).toBe('unknown'), { timeout: 4000 })
    await vi.waitFor(() => expect(r03Reports.some(r => r.ticketId === 't-orphan-lock')).toBe(true), { timeout: 4000 })
    expect(r03Reports.find(r => r.ticketId === 't-orphan-lock')).toMatchObject({ state: 'failed', summary: expect.stringContaining('orphaned') })

    r03Reports.length = 0
    driver.start(orphanTicket, orphanTicket.assignments[0]!)
    await vi.waitFor(() => expect(r03Reports.some(r => r.ticketId === 't-orphan-lock')).toBe(true), { timeout: 4000 })
    expect(r03Reports.find(r => r.ticketId === 't-orphan-lock')).toMatchObject({ state: 'failed', summary: expect.stringContaining('unconfirmed background work') })

    // 5) R01: stop() enqueues durable `hosted-cancel` effect.
    const cancelAttempt = makeRef('t-r01', 'att-r01', 1, 1)
    const r01Ticket = makeTicket('t-r01', { assignments: [{ id: cancelAttempt.scope.assignmentId, state: 'running', createdAt: '2026-01-01T00:00:00Z' }] })
    store.tickets.save(r01Ticket)
    store.execution.saveRun({ runId: cancelAttempt.runId, scope: cancelAttempt.scope, target: makeSpec('t-r01').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1', currentAttemptId: cancelAttempt.attemptId })
    store.execution.saveAttempt({ ...cancelAttempt, nodeIncarnation: 'old-inc', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref: cancelAttempt, nodeIncarnation: 'old-inc', state: 'running', ownedWork: 'active', lastEventSeq: 1 } })
    driver.stop(r01Ticket, r01Ticket.assignments[0]!, 'user stopped')
    await vi.waitFor(() => expect(store.execution.getAttempt('att-r01')?.observation.state).toBe('terminal'), { timeout: 4000 })
    expect(store.execution.getAttempt('att-r01')?.observation.ownedWork).toBe('unknown')

    await driver.shutdown()
    await host.shutdown()
    await Promise.allSettled([...pendingEffects])
  } finally {
    await Promise.allSettled([...pendingEffects])
    store.close()
  }
}, 15_000)

it('recovers full >500-event streams on resume & transcript reads, and enforces ControlToolService guardDecision on blocked commands and credential paths', async () => {
  const store = new Store(join(dir, 'boundary.sqlite'))
  store.saveSettings(SettingsSchema.parse({ executor: { blockedCommands: ['curl'] } }))

  const ref = makeRef('t-550', 'att-550', 1, 1)
  const tk = makeTicket('t-550', {
    assignments: [{ id: ref.scope.assignmentId, state: 'running', createdAt: '2026-01-01T00:00:00Z' }],
    inputs: [{ id: 'in-late', kind: 'trigger', triggerId: 'trig-late', at: '2026-01-01T00:00:00Z', human: true, readAt: null }],
  })
  store.triggers.save({ id: 'trig-late', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'c1' }], actor: { source: 'dingtalk', id: 'u1' }, human: true, at: '2026-01-01T00:00:00Z', text: 'Late input past 500 events', meta: {} })
  store.tickets.save(tk)
  store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target: makeSpec('t-550').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1', currentAttemptId: ref.attemptId })
  store.execution.saveAttempt({ ...ref, nodeIncarnation: 'n1', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref, nodeIncarnation: 'n1', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0 } })

  for (let i = 1; i <= 520; i++) {
    store.execution.appendEvent(ref, `ev-pad-${i}`, { kind: 'progress', text: `step ${i}`, nativeKind: 'agent_message', turnId: 'turn-big' })
  }
  store.execution.appendEvent(ref, 'ev-consumed-late', {
    kind: 'input.evidence',
    receipt: { turnId: 'turn-big', inputIds: ['in-late'], evidence: 'consumed', at: '2026-01-01T00:10:00Z' },
  })
  store.execution.appendEvent(ref, 'ev-end-late', { kind: 'turn.ended', turnId: 'turn-big', status: 'completed' })

  const readCalls: string[][] = []
  const skillFile = join(dir, 'skill-env.json')
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { store, engine: {}, github: { deployment: { github: { login: 'agent-bot' } } } } as never,
    stateDir: dir,
    skillEnvFile: skillFile,
    subprocess: { spawn: () => { throw new Error('blocked command must not spawn') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution,
    registry: new DefaultAgentRegistry(),
    toolService,
    resolveRuntime: () => undefined,
    resolveBinding: () => undefined,
  })
  const driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine: {
      assignmentStarted: () => {},
      inputsDelivered: () => {},
      inputsRead: (_tid, ids) => { readCalls.push(ids) },
      turnEnded: () => {},
      deliveryFailed: () => {},
      assignmentInterrupted: () => {},
      report: () => tk,
    },
    store,
    effects: { handle: () => {}, enqueue: () => {} },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir },
    lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
    slots: new WorkerSlots(() => [], () => 2),
    gateway: new LocalExecutionGateway(host),
    toolNamesForTicket: () => ['run_skill_command'],
    closing: () => false,
    paused: () => false,
    environment: () => [],
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
  })

  const pendingEffects = new Set<Promise<unknown>>()
  try {
    driver.resume()
    expect(readCalls).toEqual([['in-late']])

    const fullTranscript = await host.readTranscript(ref)
    expect(fullTranscript.entries.at(-1)?.kind).toBe('turn-end')

    const deadline = new Date(Date.now() + 10_000).toISOString()
    const deniedBlocked = await toolService.invoke(
      { kind: 'agent-host', ref, bindingId: 'b-guard', deadline },
      { bindingId: 'b-guard', toolNames: ['run_skill_command'], schemaRevision: 'v1' },
      { callId: 'call-guard-cmd', kind: 'tool', name: 'run_skill_command', arguments: { skill: 'demo', command: 'curl https://example.com' } },
      new AbortController().signal,
    )
    expect(deniedBlocked).toMatchObject({ state: 'denied', error: { code: 'GUARD_DENIED' } })

    const deniedCred = await toolService.invoke(
      { kind: 'agent-host', ref, bindingId: 'b-guard', deadline },
      { bindingId: 'b-guard', toolNames: ['run_skill_command'], schemaRevision: 'v1' },
      { callId: 'call-guard-cred', kind: 'tool', name: 'run_skill_command', arguments: { skill: 'demo', command: `cat ${skillFile}` } },
      new AbortController().signal,
    )
    expect(deniedCred).toMatchObject({ state: 'denied', error: { code: 'GUARD_DENIED' } })

    await driver.shutdown()
    await host.shutdown()
  } finally {
    store.close()
  }
}, 15_000)
