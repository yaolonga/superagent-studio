import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CODEX_CAPABILITIES, CodexAdapter } from '@superagent-studio/agent-host/providers/codex/adapter'
import { AgentHost, LocalExecutionGateway } from '@superagent-studio/agent-host/host'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { ControlToolService } from '../src/execution/agent-host/tool-service.ts'
import { sliceTranscriptPage } from '@superagent-studio/contracts/transcript-page'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { DefaultTargetResolver } from '../src/execution/application/target-resolver.ts'
import { Store } from '../src/app/store.ts'
import { Effects, Later } from '../src/app/effects.ts'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import type { Ticket } from '@superagent-studio/core'
import type { AttemptObservation, AttemptRef, ExecutionEventPayload, ExecutionGateway, StartSpec } from '@superagent-studio/contracts/hosted'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hosted-codex-test-'))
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

const makeSpec = (ticketId: string, threadId?: string): StartSpec => ({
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
  continuity: threadId
    ? { kind: 'resume', conversation: { key: `conv-${ticketId}`, providerId: 'codex', nodeId: 'self', runtimeId: 'local-codex', continuity: 'native-session', nativeThreadId: threadId } }
    : { kind: 'new', conversationKey: `conv-${ticketId}` },
})

const makeRef = (ticketId: string, attemptId: string, fence: number, attemptNumber = fence): AttemptRef => ({
  scope: { profileId: 'default', ticketId, assignmentId: `asg-${ticketId}` },
  runId: `run-${ticketId}`,
  attemptId,
  attemptNumber,
  fence,
})

function writeFakeWrapper(basePath: string, jsFile: string): string {
  if (process.platform === 'win32') {
    const cmdFile = `${basePath}.cmd`
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8')
    return cmdFile
  }
  const shFile = `${basePath}.sh`
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
  chmodSync(shFile, 0o755)
  return shFile
}

function writeFakeCodex(logFile: string, options: { threadId?: string } = {}): string {
  const jsFile = join(dir, `fake-codex-${Math.random().toString(36).slice(2)}.mjs`)
  writeFileSync(jsFile, `
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stdin = readFileSync(0, 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + '\\n')
const threadId = ${JSON.stringify(options.threadId ?? '11111111-2222-4333-8444-555555555555')}
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\\r\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'it-1', type: 'agent_message', text: 'Done coding without report' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }) + '\\n')
process.exit(0)
`, 'utf8')
  return writeFakeWrapper(join(dir, `fake-codex-${Math.random().toString(36).slice(2)}`), jsFile)
}

it('HostedAgentDriver marks Codex exit 0 without orchestrator_report as waiting (never ready) and serves transcript via reader', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const logFile = join(dir, 'driver-e2e.jsonl')
  const fakeCodex = writeFakeCodex(logFile, { threadId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })
  const workDir = join(dir, 'work-t-e2e')
  mkdirSync(workDir, { recursive: true })

  store.saveSettings(SettingsSchema.parse({
    executor: {
      routing: hostedRouting('codex'),
      maxWorkers: 2,
      codex: { model: 'o4-mini', sandbox: 'workspace-write' },
    },
  }))

  const ticket = makeTicket('t-e2e', {
    assignments: [{ id: 'asg-e2e', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-t-e2e', directory: workDir, assignment: 'Implement change' },
  })
  store.triggers.save({
    id: 'trig-1',
    source: 'github',
    threads: [{ source: 'github', id: '1' }],
    actor: { source: 'github', id: 'alice' },
    human: true,
    at: '2026-01-01T00:00:00Z',
    text: 'Please implement change',
    meta: {},
  })
  store.tickets.save(ticket)

  const reports: Array<{ state: string; summary: string }> = []
  const relays: string[] = []
  const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()

  const engine = {
    assignmentStarted: (tid: string, aid: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({
        ...t,
        assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a),
      })
    },
    inputsDelivered: () => {},
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string, r: { state: any; summary: string }) => {
      reports.push({ state: r.state, summary: r.summary })
      const t = store.tickets.get(tid)!
      const updated: Ticket = {
        ...t,
        assignments: t.assignments.map(a => a.state === 'running' ? { ...a, report: { state: r.state, summary: r.summary, at: new Date().toISOString() } } : a),
      }
      store.tickets.save(updated)
      return updated
    },
  }

  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { store, engine } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'missing-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: fakeCodex, configRevision: 'r1', options: { binary: fakeCodex } }),
    resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
  })
  const slots = new WorkerSlots(() => driver.runningTicketIds(), () => 2)
  driver = new HostedAgentDriver({
    context: {
      subprocess: {
        spawn: () => ({
          done: Promise.resolve({ exitCode: 0 }),
          collected: {
            stdout: { readFrom: () => ({ text: '' }) },
            stderr: { readFrom: () => ({ text: '' }) },
          },
        }),
      },
    } as never,
    engine,
    store,
    effects: {
      handle: (kind, fn) => { handlers.set(kind, fn as never) },
      enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) },
    },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir },
    lifetime: new AbortController().signal,
    sessions: { relay: (_id, text) => { relays.push(text) }, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: {
      current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      version: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      compose: () => 'Worker system prompt',
      skills: () => [],
    },
    slots,
    gateway: new LocalExecutionGateway(host),
    toolNamesForTicket: () => ['orchestrator_report'],
    closing: () => false,
    paused: () => false,
    environment: () => [],
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
  })

  driver.start(ticket, ticket.assignments[0]!)
  await vi.waitFor(() => expect(reports.length).toBe(1), { timeout: 5000 })

  expect(reports[0]!.state).toBe('waiting')
  expect(reports[0]!.summary).toContain('Done coding without report')
  expect(relays.length).toBe(1)

  const transcript = await driver.reader.readTranscript({ kind: 'control', subjectKey: 'master' }, 't-e2e')
  expect(transcript.entries.some(e => e.role === 'user')).toBe(true)
  expect(transcript.entries.some(e => e.role === 'assistant' && e.text.includes('Done coding without report'))).toBe(true)

  const storedAfterTurn1 = store.tickets.get('t-e2e')!
  const retryAssignment = { id: 'asg-e2e-retry', state: 'pending' as const, createdAt: '2026-01-01T00:02:00Z' }
  const retriedTicket: Ticket = {
    ...storedAfterTurn1,
    assignments: [
      { ...storedAfterTurn1.assignments[0]!, state: 'ended', endedAt: '2026-01-01T00:01:59Z', endedReason: 'retried' },
      retryAssignment,
    ],
  }
  store.tickets.save(retriedTicket)
  driver.start(retriedTicket, retryAssignment)
  await vi.waitFor(() => expect(reports.length).toBe(2), { timeout: 5000 })
  const e2eInvocations = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  expect(e2eInvocations).toHaveLength(2)
  expect(e2eInvocations[1].args).toContain('resume')
  expect(e2eInvocations[1].args).toContain('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  expect(e2eInvocations[1].args).toContain('approval_policy="never"')
  expect(e2eInvocations[1].args).toContain('sandbox_mode="workspace-write"')
  expect(e2eInvocations[1].stdin).toContain('A person retried this ticket.')

  await driver.shutdown()
  await host.shutdown()
  store.close()
})

it('HostedAgentDriver retries transient turn failures with backoff, attaches repliedTo & devlog_priors, propagates promptUpdate, and yields Later when paused', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const workDir = join(dir, 'work-parity')
  mkdirSync(workDir, { recursive: true })
  const logFile = join(dir, 'parity-codex.jsonl')
  const countFile = join(dir, 'parity-count.txt')
  const jsFile = join(dir, 'parity-codex.mjs')
  writeFileSync(jsFile, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stdin = readFileSync(0, 'utf8')
const n = existsSync(${JSON.stringify(countFile)}) ? Number(readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1 : 1
writeFileSync(${JSON.stringify(countFile)}, String(n), 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ n, args, stdin }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'cccccccc-dddd-4eee-8fff-111111111111' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
if (n === 1) {
  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: '429 rate limit exceeded' } }) + '\\n')
  process.exit(1)
}
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'echo ok', status: 'completed', exit_code: 0 } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Recovered after transient backoff' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n')
process.exit(0)
`, 'utf8')
  const binFile = writeFakeWrapper(join(dir, 'parity-codex'), jsFile)

  store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting('codex'), maxWorkers: 2, codex: { model: 'o4-mini', sandbox: 'workspace-write' } } }))
  store.triggers.save({
    id: 'trig-parent', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: 'bob' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Parent context message', meta: {},
  })
  const parentTrig = store.triggers.get('trig-parent')!
  store.triggers.save({
    id: 'trig-main', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: 'alice' },
    human: true, at: '2026-01-01T00:00:05Z', text: 'Fix regression please', meta: {},
  })
  store.devlog.add({
    slug: 'prior-fix', hook: 'Check token expiry before retry', summary: 'Earlier regression summary',
    files: ['src/auth.ts'], tags: ['regression'],
  }, workDir)

  const ticket = makeTicket('t-parity', {
    origin: { triggerId: 'trig-main', triggerIds: ['trig-main'] },
    assignments: [{ id: 'asg-parity', state: 'pending', createdAt: '2026-01-01T00:00:05Z' }],
    execution: { name: 'work-parity', directory: workDir, assignment: 'Fix regression' },
  })
  store.tickets.save(ticket)

  let isPaused = true
  let promptRev = 0
  const reports: Array<{ state: string; summary: string }> = []
  const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
  const engine = {
    assignmentStarted: (tid: string, aid: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a) })
    },
    inputsDelivered: (tid: string, _aid: string, ids: string[]) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, undelivered: t.undelivered.filter(id => !ids.includes(id)) })
    },
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string, r: { state: any; summary: string }) => {
      reports.push({ state: r.state, summary: r.summary })
      const t = store.tickets.get(tid)!
      const updated = { ...t, assignments: t.assignments.map(a => a.state === 'running' ? { ...a, report: { state: r.state, summary: r.summary, at: new Date().toISOString() } } : a) }
      store.tickets.save(updated)
      return updated
    },
  }

  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile, reasoningEffort: 'high' } }),
    resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
  })
  const slots = new WorkerSlots(() => driver.runningTicketIds(), () => 2)
  driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine, store,
    effects: { handle: (kind, fn) => { handlers.set(kind, fn as never) }, enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) } },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir }, lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: {
      current: () => ({ revision: promptRev, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: `Rev ${promptRev}`, delivery: '', skills: {} } }),
      version: r => ({ revision: r, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: `Rev ${r}`, delivery: '', skills: {} } }),
      compose: cfg => `Worker prompt: ${cfg.scope}`,
      skills: () => [],
    },
    slots, gateway: new LocalExecutionGateway(host), toolNamesForTicket: () => ['orchestrator_report'],
    transientBackoffMs: 20,
    closing: () => false, paused: () => isPaused, environment: () => [],
    sourceLink: async () => ({}), repliedTo: trig => trig.id === 'trig-main' ? parentTrig : undefined,
  })

  try {
    await expect(handlers.get('hosted-launch')!({ ticketId: 't-parity', assignmentId: 'asg-parity' }, 'asg-parity')).rejects.toThrow(Later)
    expect(reports).toEqual([])

    isPaused = false
    driver.start(ticket, ticket.assignments[0]!)
    await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 5000 })
    expect(reports[0]!.state).toBe('waiting')
    expect(reports[0]!.summary).toContain('Recovered after transient backoff')

    const invocations = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(invocations).toHaveLength(2)
    expect(invocations[0].stdin).toContain('Parent context message')
    expect(invocations[0].stdin).toContain('prior-fix')
    expect(invocations[1].stdin).toContain('429 rate limit exceeded')

    const transcript = await driver.reader.readTranscript({ kind: 'control', subjectKey: 'master' }, 't-parity')
    expect(transcript.entries.some(e => e.role === 'tool' && e.text.includes('echo ok'))).toBe(true)

    promptRev = 1
    const withFollowup: Ticket = {
      ...store.tickets.get('t-parity')!,
      inputs: [{ id: 'in-follow', kind: 'text', text: 'Use new prompt', at: '2026-01-01T00:01:00Z' }],
      undelivered: ['in-follow'],
    }
    store.tickets.save(withFollowup)
    await handlers.get('hosted-delivery')!({ ticketId: 't-parity' }, 't-parity')
    await vi.waitFor(() => {
      const lines = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(lines).toHaveLength(3)
    })
    const third = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))[2]!
    expect(third.stdin).toContain('[Prompt update revision 1]')
    expect(third.stdin).toContain('Worker prompt: Rev 1')
  } finally {
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
}, 15_000)

it('HostedAgentDriver forwards downloaded image attachments via -i and workspace file paths in prompt', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const workDir = join(dir, 'work-attach')
  mkdirSync(workDir, { recursive: true })
  const imgFile = join(workDir, '.dsh-attachments', 'screen.png')
  const mdFile = join(workDir, '.dsh-attachments', 'spec.md')
  mkdirSync(join(workDir, '.dsh-attachments'), { recursive: true })
  writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(mdFile, '# Spec\n')
  const logFile = join(dir, 'attach-codex.jsonl')
  const jsFile = join(dir, 'attach-codex.mjs')
  writeFileSync(jsFile, `
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stdin = readFileSync(0, 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'dddddddd-1111-4222-8333-444444444444' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Reviewed image and spec' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n')
process.exit(0)
`, 'utf8')
  const binFile = writeFakeWrapper(join(dir, 'attach-codex'), jsFile)

  store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting('codex'), maxWorkers: 2, codex: { model: 'o4-mini', sandbox: 'workspace-write' } } }))
  store.triggers.save({
    id: 'trig-att', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'cid1' }], actor: { source: 'dingtalk', id: 'u1' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Review screenshot and spec [dingtalk-image:c1] [dingtalk-file:spec.md|c2]', meta: {},
  })
  const ticket = makeTicket('t-att', {
    origin: { triggerId: 'trig-att', triggerIds: ['trig-att'] },
    assignments: [{ id: 'asg-att', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-attach', directory: workDir, assignment: 'Inspect attachments' },
  })
  store.tickets.save(ticket)

  const reports: Array<{ state: string; summary: string }> = []
  const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
  const engine = {
    assignmentStarted: (tid: string, aid: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a) })
    },
    inputsDelivered: () => {},
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string, r: { state: any; summary: string }) => {
      reports.push({ state: r.state, summary: r.summary })
      return store.tickets.get(tid)!
    },
  }
  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile, reasoningEffort: 'high' } }),
    resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
  })
  driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine, store,
    effects: { handle: (kind, fn) => { handlers.set(kind, fn as never) }, enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) } },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir }, lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: {
      current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      version: r => ({ revision: r, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      compose: () => 'Worker prompt',
      skills: () => [],
    },
    slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
    gateway: new LocalExecutionGateway(host), registry, toolNamesForTicket: () => ['orchestrator_report'],
    resolveAttachments: async () => [
      { kind: 'image', path: imgFile, name: 'screen.png' },
      { kind: 'file', path: mdFile, name: 'spec.md' },
    ],
    closing: () => false, paused: () => false, environment: () => [],
    sourceLink: async () => ({}), repliedTo: () => undefined,
  })

  try {
    driver.start(ticket, ticket.assignments[0]!)
    await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 5000 })
    const call = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))[0]!
    expect(call.args).toContain('-i')
    expect(call.args[call.args.indexOf('-i') + 1]).toBe(imgFile)
    expect(call.args).toContain('model_reasoning_effort="high"')
    expect(call.stdin).toContain('## Downloaded Attachments (readable in workspace)')
    expect(call.stdin).toContain(mdFile)
  } finally {
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
})

it('CodexAdapter enforces maxTurnMs hard timeout and HostedAgentDriver exposes readModelRetry & cancelWorkers', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const workDir = join(dir, 'work-timeout')
  mkdirSync(workDir, { recursive: true })
  const jsFile = join(dir, 'hang-codex.mjs')
  writeFileSync(jsFile, `
import { readFileSync } from 'node:fs'
readFileSync(0, 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'eeeeeeee-1111-4222-8333-555555555555' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
setInterval(() => {}, 1000)
`, 'utf8')
  const binFile = writeFakeWrapper(join(dir, 'hang-codex'), jsFile)

  store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting('codex'), maxWorkers: 2 } }))
  store.triggers.save({
    id: 'trig-to', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: 'u1' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Timeout test', meta: {},
  })
  const ticket = makeTicket('t-timeout', {
    origin: { triggerId: 'trig-to', triggerIds: ['trig-to'] },
    assignments: [{ id: 'asg-to', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-timeout', directory: workDir, assignment: 'Hang check' },
  })
  store.tickets.save(ticket)

  const engine = {
    assignmentStarted: () => {},
    inputsDelivered: () => {},
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string) => store.tickets.get(tid)!,
  }
  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile } }),
    resolveBinding: (_ref, bindingId) => ({ bindingId, toolNames: [], schemaRevision: 'v1' }),
  })
  try {
    const run = {
      runId: 'run-to',
      scope: { profileId: 'default', ticketId: 't-timeout', assignmentId: 'asg-to' },
      target: { id: 'local-codex', placement: 'local' as const, nodeId: 'self', providerId: 'codex', runtimeId: 'local-codex', configRevision: 'r1' },
      createdAt: '2026-01-01T00:00:00Z',
      configDigest: 'r1',
    }
    store.execution.saveRun(run)
    const ref = { scope: run.scope, runId: run.runId, attemptId: 'att-to', attemptNumber: 1, fence: 1 }
    await host.dispatch({
      version: 1, commandId: 'start-to', ordinal: 1, ref, issuedAt: '2026-01-01T00:00:00Z', kind: 'start',
      spec: {
        target: run.target, effectiveConfigDigest: 'r1',
        workspace: { nodeId: 'self', workspaceId: workDir, directory: workDir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
        brief: { title: 'Timeout test', assignment: 'Hang', acceptanceCriteria: [], mandate: { digest: 'd', policyVersion: '1', strength: 'explicit', scope: 'test' }, prompt: { revision: '0', digest: 'd', content: [] }, skills: [] },
        requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
        negotiated: CODEX_CAPABILITIES, tools: { bindingId: 'b1', toolNames: [], schemaRevision: 'v1' }, budget: { maxTurnMs: 250 }, continuity: { kind: 'new', conversationKey: 'conv-to' },
      },
      initialTurn: { id: 'turn-to', mode: 'next-turn', inputs: [{ id: 'i1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'hang' }] }], providedThroughSeq: 1 },
    })

    await vi.waitFor(async () => {
      const page = await host.readEvents(ref, 0, 50)
      const ended = page.events.find(e => e.payload.kind === 'turn.ended')
      expect(ended?.payload.kind).toBe('turn.ended')
      if (ended?.payload.kind === 'turn.ended') {
        expect(ended.payload.status).toBe('failed')
        expect(ended.payload.error?.code).toBe('CODEX_TURN_TIMEOUT')
        expect(ended.payload.error?.message).toContain('250ms')
      }
    }, { timeout: 3000 })

    let driver!: HostedAgentDriver
    driver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine, store,
      effects: { handle: () => {}, enqueue: () => {} },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir }, lifetime: new AbortController().signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
      slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
      gateway: new LocalExecutionGateway(host), toolNamesForTicket: () => [],
      closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
    })
    expect(driver.legacyReader?.readModelRetry({ kind: 'control', subjectKey: 'master' }, 't-timeout')).toEqual({})
    ;(driver as any).watcher.modelRetries.set('t-timeout', { attempt: 1, delayMs: 20, at: '2026-01-01T00:00:00Z', error: '429 rate limit' })
    expect(driver.legacyReader?.readModelRetry({ kind: 'control', subjectKey: 'master' }, 't-timeout')).toMatchObject({
      model_retry: { attempt: 1, delayMs: 20, error: '429 rate limit' },
    })
    await driver.cancelWorkers()
    expect(driver.legacyReader?.readModelRetry({ kind: 'control', subjectKey: 'master' }, 't-timeout')).toEqual({})
    expect(driver.activeCount()).toBe(0)
  } finally {
    await host.shutdown()
    store.close()
  }
})

it('HostedAgentDriver records inputsRead on turn-observed evidence and heals already-merged ready tickets on resume', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const workDir = join(dir, 'work-read-sync')
  mkdirSync(workDir, { recursive: true })
  const logFile = join(dir, 'read-sync-codex.jsonl')
  const binFile = writeFakeCodex(logFile, { threadId: 'ffffffff-1111-4222-8333-666666666666' })

  store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting('codex'), maxWorkers: 2 } }))
  store.triggers.save({
    id: 'trig-init', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'cid1' }], actor: { source: 'dingtalk', id: 'u1' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Initial request', meta: {},
  })
  store.triggers.save({
    id: 'trig-followup', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'cid1' }], actor: { source: 'dingtalk', id: 'u1' },
    human: true, at: '2026-01-01T00:01:00Z', text: 'Fix image 404 in PR description', meta: {},
  })
  store.triggers.saveDisposition('trig-followup', { fanout: ['t-sync'], acked: ['t-sync'], at: '2026-01-01T00:01:00Z' })

  const followTicket = makeTicket('t-sync', {
    origin: { triggerId: 'trig-init', triggerIds: ['trig-init'] },
    assignments: [{ id: 'asg-sync', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-read-sync', directory: workDir, assignment: 'Initial work' },
    inputs: [{ id: 'in-follow-1', kind: 'trigger', triggerId: 'trig-followup', at: '2026-01-01T00:01:00Z', human: true }],
    undelivered: ['in-follow-1'],
    follows: [{ thread: 'github:gitea:https://git.example.com:a/b:18', own: true }],
  })
  store.tickets.save(followTicket)

  const readCalls: Array<{ ticketId: string; inputIds: string[]; at?: string }> = []
  const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
  const engine = {
    assignmentStarted: (tid: string, aid: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a) })
    },
    inputsDelivered: (tid: string, aid: string, ids: string[]) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({
        ...t,
        undelivered: t.undelivered.filter(id => !ids.includes(id)),
        assignments: t.assignments.map(a => a.id === aid ? { ...a, deliveredAt: new Date().toISOString() } : a),
        inputs: t.inputs.map(i => i.kind === 'trigger' && ids.includes(i.id) ? { ...i, readAt: i.readAt ?? null, deliveredTo: aid } : i),
      })
    },
    inputsRead: (tid: string, ids: string[], at?: string) => {
      readCalls.push({ ticketId: tid, inputIds: ids, ...(at ? { at } : {}) })
      const t = store.tickets.get(tid)!
      store.tickets.save({
        ...t,
        inputs: t.inputs.map(i => i.kind === 'trigger' && ids.includes(i.id) ? { ...i, readAt: i.readAt || at || new Date().toISOString() } : i),
      })
    },
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string) => store.tickets.get(tid)!,
  }

  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile } }),
    resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
  })
  driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine, store,
    effects: { handle: (kind, fn) => { handlers.set(kind, fn as never) }, enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) } },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir }, lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
    slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
    gateway: new LocalExecutionGateway(host), toolNamesForTicket: () => [],
    closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
  })

  try {
    driver.start(followTicket, followTicket.assignments[0]!)
    await vi.waitFor(() => expect(readCalls.some(c => c.inputIds.includes('in-follow-1'))).toBe(true), { timeout: 4000 })
    const updated = store.tickets.get('t-sync')!
    expect(updated.inputs[0]!.kind === 'trigger' && typeof updated.inputs[0]!.readAt === 'string').toBe(true)
    expect(store.execution.getInput('t-sync', 'in-follow-1')?.evidence).toBe('consumed')

    store.tickets.save({
      ...updated,
      inputs: updated.inputs.map(i => i.kind === 'trigger' ? { ...i, readAt: null } : i),
      follows: [{ thread: 'github:gitea:https://git.example.com:a/b:18', own: true, closed: { at: '2026-01-01T00:05:00Z', outcome: 'merged' } }],
    })
    readCalls.length = 0
    driver.resume()
    expect(readCalls.some(c => c.ticketId === 't-sync' && c.inputIds.includes('in-follow-1'))).toBe(true)
    const healed = store.tickets.get('t-sync')!
    expect(healed.inputs[0]!.kind === 'trigger' && typeof healed.inputs[0]!.readAt === 'string').toBe(true)
  } finally {
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
})

it('AgentHost.readTranscript merges paired tool start/complete events, separates reasoning, deduplicates trailing candidate, and paginates latest-first', async () => {
  const store = new Store(join(dir, 'transcript.sqlite'))
  const registry = new DefaultAgentRegistry()
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine: {} as never } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: 'codex', configRevision: 'r1', options: {} }),
    resolveBinding: () => undefined,
  })
  const ref: AttemptRef = {
    scope: { profileId: 'default', ticketId: 't-tr', assignmentId: 'asg-tr' },
    runId: 'run-tr', attemptId: 'att-tr', attemptNumber: 1, fence: 1,
  }
  const emit = (seq: number, payload: ExecutionEventPayload) => {
    store.execution.appendEvent(ref, `ev-${seq}`, payload, `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`)
  }
  try {
    store.execution.saveRun({
      runId: 'run-tr', scope: ref.scope,
      target: { id: 'local-codex', placement: 'local', nodeId: 'self', providerId: 'codex', runtimeId: 'local-codex', configRevision: 'r1' },
      createdAt: '2026-01-01T00:00:00Z', configDigest: 'd1', currentAttemptId: 'att-tr',
    })
    store.execution.saveAttempt({
      attemptId: 'att-tr', runId: 'run-tr', scope: ref.scope,
      attemptNumber: 1, fence: 1, nodeIncarnation: 'inc-1', adapterVersion: '1', createdAt: '2026-01-01T00:00:00Z',
      observation: { ref, nodeIncarnation: 'inc-1', state: 'idle', lastEventSeq: 0, ownedWork: 'confirmed-stopped' },
    })

    emit(1, { kind: 'user.input', turnId: 'turn-1', text: 'Please inspect package files', inputIds: ['in-1'] })
    emit(2, { kind: 'turn.started', turnId: 'turn-1' })
    emit(3, { kind: 'progress', text: 'Let me inspect package files first.', nativeKind: 'reasoning' })
    emit(4, { kind: 'progress', text: 'Running command: ls -la', nativeKind: 'command_execution' })
    emit(5, { kind: 'progress', text: 'Command completed (exit 0): ls -la', nativeKind: 'command_execution' })
    emit(6, { kind: 'progress', text: 'Calling MCP dsh_worker.orchestrator_read', nativeKind: 'mcp_tool_call' })
    emit(7, { kind: 'progress', text: 'MCP dsh_worker.orchestrator_read completed', nativeKind: 'mcp_tool_call' })
    emit(8, { kind: 'progress', text: 'Inspected files and read ticket details.', nativeKind: 'agent_message' })
    emit(9, { kind: 'result.candidate', turnId: 'turn-1', content: [{ kind: 'text', text: 'Inspected files and read ticket details.' }] })
    emit(10, { kind: 'progress', text: 'Calling MCP dsh_worker.orchestrator_report', nativeKind: 'mcp_tool_call' })
    emit(11, { kind: 'turn.ended', turnId: 'turn-1', status: 'completed' })

    const page = await host.readTranscript(ref)
    expect(page.entries.map(e => ({ role: e.role, kind: e.kind }))).toEqual([
      { role: 'system', kind: 'turn-start' },
      { role: 'user', kind: 'message' },
      { role: 'assistant', kind: 'reasoning' },
      { role: 'tool', kind: 'tool' },
      { role: 'tool', kind: 'tool' },
      { role: 'assistant', kind: 'message' },
      { role: 'tool', kind: 'tool' },
      { role: 'system', kind: 'turn-end' },
    ])
    expect(page.entries[1]!.text).toBe('Please inspect package files')
    expect(page.entries[3]!.tool).toMatchObject({ category: 'command', summary: 'ls -la', status: 'done', exitCode: 0 })
    expect(page.entries[4]!.tool).toMatchObject({ category: 'mcp', name: 'dsh_worker.orchestrator_read', status: 'done' })
    expect(page.entries[6]!.tool).toMatchObject({ category: 'mcp', name: 'dsh_worker.orchestrator_report', status: 'done' })

    const many = Array.from({ length: 65 }, (_, idx) => ({ id: `m-${idx}`, at: '', role: 'assistant' as const, kind: 'message' as const, text: `msg-${idx}` }))
    const latest = sliceTranscriptPage(many, undefined, 25)
    expect(latest.entries).toHaveLength(25)
    expect(latest.entries[0]!.id).toBe('m-40')
    expect(latest.entries[24]!.id).toBe('m-64')
    expect(latest.nextCursor).toBe('before:40')
    const earlier = sliceTranscriptPage(many, latest.nextCursor, 25)
    expect(earlier.entries).toHaveLength(25)
    expect(earlier.entries[0]!.id).toBe('m-15')
    expect(earlier.nextCursor).toBe('before:15')
  } finally {
    await host.shutdown()
    store.close()
  }
})

it('CodexAdapter cleans up background grandchild processes left behind after codex exits 0', async () => {
  const orphanPidFile = join(dir, 'orphan.pid')
  const promptLog = join(dir, 'orphan-prompt.txt')
  const jsFile = join(dir, 'orphan-codex.mjs')
  writeFileSync(jsFile, `
import { readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
writeFileSync(${JSON.stringify(promptLog)}, readFileSync(0, 'utf8'), 'utf8')
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(orphanPidFile)}, String(child.pid), 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'uuid-orphan' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'it-1', type: 'agent_message', text: 'Started bg server and exited' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n')
process.exit(0)
`, 'utf8')
  const binFile = writeFakeWrapper(join(dir, 'orphan-codex'), jsFile)

  const adapter = new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) })
  const emitted: ExecutionEventPayload[] = []
  const session = await adapter.open({
    ref: makeRef('t-orphan', 'att-orphan', 1),
    runtime: { id: 'local-codex', nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile } },
    workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
    spec: makeSpec('t-orphan'),
  }, {
    emit: async ({ payload }) => { emitted.push(payload) },
    controlCall: async () => { throw new Error('unused') },
  }, new AbortController().signal)

  try {
    await session.submit({
      id: 'turn-orphan',
      mode: 'next-turn',
      inputs: [{ id: 'in-1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'Run test server' }] }],
      providedThroughSeq: 1,
    }, new AbortController().signal)

    await vi.waitFor(() => expect(emitted.some(e => e.kind === 'turn.ended')).toBe(true), { timeout: 5000 })
    const orphanPid = Number(readFileSync(orphanPidFile, 'utf8').trim())
    expect(orphanPid).toBeGreaterThan(0)
    expect(readFileSync(promptLog, 'utf8')).toContain('Do not leave background servers')
    let alive = false
    try { process.kill(orphanPid, 0); alive = true } catch { alive = false }
    expect(alive).toBe(false)
  } finally {
    await session.close()
  }
})

it('HostedAgentDriver automatically resumes and retries after CODEX_TURN_TIMEOUT', async () => {
  const store = new Store(join(dir, 'orchestrator-timeout-retry.sqlite'))
  const workDir = join(dir, 'work-timeout-retry')
  mkdirSync(workDir, { recursive: true })
  const invocationsFile = join(dir, 'timeout-retry-invocations.txt')
  const jsFile = join(dir, 'timeout-then-ok-codex.mjs')
  writeFileSync(jsFile, `
import { appendFileSync, readFileSync } from 'node:fs'
const prompt = readFileSync(0, 'utf8')
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8')
const isResume = process.argv.includes('resume')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'ffffffff-1111-4222-8333-666666666666' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
if (!isResume) {
  // Hang on the first turn so CodexAdapter hits maxTurnMs timeout
  setInterval(() => {}, 1000)
} else {
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'it-ok', type: 'agent_message', text: 'Resumed and completed after timeout' } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n')
  process.exit(0)
}
`, 'utf8')
  const binFile = writeFakeWrapper(join(dir, 'timeout-then-ok-codex'), jsFile)

  store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting('codex'), maxWorkers: 2 } }))
  store.triggers.save({
    id: 'trig-tr', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: 'u1' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Timeout retry test', meta: {},
  })
  const ticket = makeTicket('t-timeout-retry', {
    origin: { triggerId: 'trig-tr', triggerIds: ['trig-tr'] },
    assignments: [{ id: 'asg-tr', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-timeout-retry', directory: workDir, assignment: 'Retry after timeout' },
  })
  store.tickets.save(ticket)

  const reports: Array<{ state: string; summary: string }> = []
  const handlers = new Map<string, (payload: unknown, key: string) => Promise<void>>()
  const engine = {
    assignmentStarted: (tid: string, asgId: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === asgId ? { ...a, state: 'running' as const } : a) })
    },
    inputsDelivered: () => {},
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string, r: { state: 'waiting' | 'failed'; summary: string }) => {
      reports.push({ state: r.state, summary: r.summary })
      const t = store.tickets.get(tid)!
      const updated = {
        ...t,
        assignments: t.assignments.map(a => a.id === 'asg-tr' ? { ...a, report: { state: r.state, summary: r.summary, at: new Date().toISOString() } } : a),
      }
      store.tickets.save(updated)
      return updated
    },
  }
  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile } }),
    resolveBinding: (_ref, bindingId) => ({ bindingId, toolNames: [], schemaRevision: 'v1' }),
  })

  let driver!: HostedAgentDriver
  driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine, store,
    effects: { handle: (kind, fn) => { handlers.set(kind, fn as never) }, enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) } },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir }, lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
    slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
    gateway: new LocalExecutionGateway(host), toolNamesForTicket: () => [],
    targetResolver: new DefaultTargetResolver({ registry, defaultBudget: { maxTurnMs: 1500 } }),
    transientBackoffMs: 20,
    closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
  })

  try {
    driver.start(ticket, ticket.assignments[0]!)
    await vi.waitFor(() => {
      expect(reports).toHaveLength(1)
      expect(reports[0]!.state).toBe('waiting')
      expect(reports[0]!.summary).toContain('Resumed and completed after timeout')
    }, { timeout: 8000 })

    const lines = readFileSync(invocationsFile, 'utf8').trim().split('\n')
    expect(lines.length).toBe(2)
    expect(JSON.parse(lines[1]!)).toContain('resume')
  } finally {
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
})

it.each([false, true])('HostedAgentDriver survives an event-read disconnect with stale cancellation replay=%s', async staleCancellation => {
  const store = new Store(join(dir, 'orchestrator-watcher-offline.sqlite'))
  const workDir = join(dir, 'work-watcher-offline')
  mkdirSync(workDir, { recursive: true })
  const jsFile = join(dir, 'ok-codex-offline.mjs')
  writeFileSync(jsFile, `
import { readFileSync } from 'node:fs'
readFileSync(0, 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '11111111-2222-4333-8444-555555555555' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'it-1', type: 'agent_message', text: 'Completed after brief disconnect' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n')
process.exit(0)
`, 'utf8')
  const binFile = writeFakeWrapper(join(dir, 'ok-codex-offline'), jsFile)

  store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting('codex'), maxWorkers: 2 } }))
  store.triggers.save({
    id: 'trig-off', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: 'u1' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Watcher offline test', meta: {},
  })
  const ticket = makeTicket('t-watcher-off', {
    origin: { triggerId: 'trig-off', triggerIds: ['trig-off'] },
    assignments: [{ id: 'asg-off', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-watcher-offline', directory: workDir, assignment: 'Survive disconnect' },
  })
  store.tickets.save(ticket)

  const reports: Array<{ state: string; summary: string }> = []
  const handlers = new Map<string, (payload: unknown, key: string) => Promise<void>>()
  const engine = {
    assignmentStarted: (tid: string, asgId: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === asgId ? { ...a, state: 'running' as const } : a) })
    },
    inputsDelivered: () => {},
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string, r: { state: 'waiting' | 'failed'; summary: string }) => {
      reports.push({ state: r.state, summary: r.summary })
      const t = store.tickets.get(tid)!
      const updated = {
        ...t,
        assignments: t.assignments.map(a => a.id === 'asg-off' ? { ...a, report: { state: r.state, summary: r.summary, at: new Date().toISOString() } } : a),
      }
      store.tickets.save(updated)
      return updated
    },
  }
  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile } }),
    resolveBinding: (_ref, bindingId) => ({ bindingId, toolNames: [], schemaRevision: 'v1' }),
  })
  const innerGateway = new LocalExecutionGateway(host)
  const oldAttempt = { ...makeRef(ticket.id, 'old-attempt', 1), scope: { profileId: 'default', ticketId: ticket.id, assignmentId: 'old-assignment' } }
  if (staleCancellation) store.execution.saveAttempt({ ...oldAttempt, nodeIncarnation: 'remote', adapterVersion: '1', createdAt: ticket.createdAt,
    observation: { ref: oldAttempt, nodeIncarnation: 'remote', state: 'idle', lastEventSeq: 0, ownedWork: 'confirmed-stopped' } })
  let readCalls = 0
  const flakyGateway: ExecutionGateway = {
    dispatch: async cmd => cmd.kind === 'cancel' && cmd.ref.attemptId === oldAttempt.attemptId
      ? { commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'conflict', state: 'rejected',
          error: { code: 'COMMAND_CONFLICT', message: 'Old cancel command conflict', phase: 'stop', retryable: false } }
      : innerGateway.dispatch(cmd),
    inspect: ref => innerGateway.inspect(ref),
    readEvents: async (ref, afterSeq, limit) => {
      readCalls += 1
      if (readCalls === 1) throw new Error('Remote node win-dev-01 is offline')
      return innerGateway.readEvents(ref, afterSeq, limit)
    },
    reconcile: ref => innerGateway.reconcile(ref),
    readTranscript: (ref, cursor) => innerGateway.readTranscript(ref, cursor),
    getCommand: commandId => innerGateway.getCommand(commandId),
  }

  let driver!: HostedAgentDriver
  driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine, store,
    effects: { handle: (kind, fn) => { handlers.set(kind, fn as never) }, enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) } },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir }, lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
    slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
    gateway: flakyGateway, toolNamesForTicket: () => [],
    closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
  })

  try {
    driver.start(ticket, ticket.assignments[0]!)
    if (staleCancellation) {
      await vi.waitFor(() => expect(readCalls).toBe(1))
      await handlers.get('hosted-cancel')!({ ticketId: ticket.id, assignmentId: oldAttempt.scope.assignmentId,
        attemptId: oldAttempt.attemptId, reason: 'Old cancellation', commandId: 'cancel:old-attempt' }, 'old-attempt')
      expect(store.execution.getAttempt(oldAttempt.attemptId)?.observation.ownedWork).toBe('confirmed-stopped')
      expect(driver.isTicketRunning(ticket.id)).toBe(true)
    }
    await vi.waitFor(() => {
      expect(reports).toHaveLength(1)
      expect(reports[0]!.state).toBe('waiting')
      expect(reports[0]!.summary).toContain('Completed after brief disconnect')
    }, { timeout: 6000 })
    expect(readCalls).toBeGreaterThanOrEqual(2)
  } finally {
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
})

it('CodexAdapter applies spec.runtimeOptions model, reasoningEffort, and sandbox when runtime.options is empty', async () => {
  const workDir = join(dir, 'work-spec-opts')
  mkdirSync(workDir, { recursive: true })
  const argvLog = join(dir, 'spec-opts-argv.json')
  const jsFile = join(dir, 'capture-argv-codex.mjs')
  writeFileSync(jsFile, `
import { readFileSync, writeFileSync } from 'node:fs'
readFileSync(0, 'utf8')
writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)), 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '22222222-3333-4444-8555-666666666666' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'it-1', type: 'agent_message', text: 'ok' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n')
process.exit(0)
`, 'utf8')
  const binFile = writeFakeWrapper(join(dir, 'capture-argv-codex'), jsFile)

  const adapter = new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) })
  const emitted: ExecutionEventPayload[] = []
  const spec = {
    ...makeSpec('t-spec-opts'),
    runtimeOptions: { model: 'workbuddy/hy4flash-free', reasoningEffort: 'high', sandbox: 'danger-full-access' },
  }
  const session = await adapter.open({
    ref: makeRef('t-spec-opts', 'att-spec-opts', 1),
    runtime: { id: 'remote-codex', nodeId: 'win-dev-01', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: {} },
    workspace: { nodeId: 'self', workspaceId: workDir, directory: workDir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
    spec,
  }, {
    emit: async ({ payload }) => { emitted.push(payload) },
    controlCall: async () => { throw new Error('unused') },
  }, new AbortController().signal)

  try {
    await session.submit({
      id: 'turn-spec-opts',
      mode: 'next-turn',
      inputs: [{ id: 'i1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'test' }] }],
      providedThroughSeq: 1,
    }, new AbortController().signal)

    await vi.waitFor(() => expect(emitted.some(e => e.kind === 'turn.ended')).toBe(true), { timeout: 5000 })
    const argv = JSON.parse(readFileSync(argvLog, 'utf8')) as string[]
    expect(argv).toContain('-m')
    expect(argv[argv.indexOf('-m') + 1]).toBe('workbuddy/hy4flash-free')
    expect(argv).toContain('-s')
    expect(argv[argv.indexOf('-s') + 1]).toBe('danger-full-access')
    expect(argv).toContain('model_reasoning_effort="high"')
  } finally {
    await session.close()
  }
})


it.each([true, false])('reattaches to a remote attempt after reconnect (failed=%s), without sending a restart-only relay', async failed => {
  vi.useFakeTimers()
  const store = new Store(join(dir, 'recovery.sqlite'))
  const remote = new Store(join(dir, 'node.sqlite'))
  const lifetime = new AbortController()
  const ticket = makeTicket('t-recovery')
  const ref = makeRef(ticket.id, 'att-recovery', 1)
  ref.scope = { ...ref.scope, nodeId: 'worker', controllerId: 'controller-recovery' }
  const target = { ...makeSpec(ticket.id).target, placement: 'remote' as const, nodeId: 'worker' }
  const conversation = { key: 'conv-recovery', providerId: 'codex', nodeId: 'worker', runtimeId: 'codex', continuity: 'native-session' as const, nativeThreadId: 'thread-recovery' }
  const idle: AttemptObservation = { ref, nodeIncarnation: 'node-instance', state: 'idle', lastEventSeq: 3, conversation, ownedWork: 'confirmed-stopped' }
  store.tickets.save(ticket)
  store.execution.saveRun({ ...ref, target, configDigest: 'cfg-1', createdAt: ticket.createdAt })
  store.execution.saveAttempt({ ...ref, nodeIncarnation: 'remote', adapterVersion: '1', createdAt: ticket.createdAt,
    observation: { ...idle, nodeIncarnation: 'remote', state: 'running', lastEventSeq: 1, ownedWork: 'active' } })
  remote.execution.appendEvent(ref, 'started', { kind: 'attempt.started', conversation })
  remote.execution.appendEvent(ref, 'ended', { kind: 'turn.ended', turnId: 'initial', status: failed ? 'failed' : 'completed',
    ...(failed ? { error: { code: 'CODEX_TURN_FAILED', message: 'stream disconnected before completion: WorkBuddy: an empty reply', phase: 'observe' as const, retryable: true } } : {}) })
  remote.execution.appendEvent(ref, 'idle', { kind: 'attempt.status', observation: idle })

  const engine = { assignmentStarted: vi.fn(), assignmentInterrupted: vi.fn(), inputsRead: vi.fn(), inputsDelivered: vi.fn(),
    turnEnded: vi.fn(), deliveryFailed: vi.fn(), report: vi.fn(() => ticket) }
  const sessions = { relay: vi.fn() }
  const effects = new Effects(store, { claim: () => ({ get: () => undefined, set: () => {}, release: () => {} }) })
  let connected = false
  let inspectCalls = 0
  const gateway: ExecutionGateway = {
    reconcile: async () => connected ? { ref, observation: idle, disposition: 'still-running', evidence: [] }
      : { ref, observation: { ...idle, state: 'unknown', ownedWork: 'unknown' }, disposition: 'unknown', evidence: [] },
    inspect: async () => {
      if (++inspectCalls === 1) throw new Error('brief disconnect during inspect')
      return idle
    },
    readEvents: async (_ref, afterSeq, limit) => {
      if (!connected) throw new Error('remote node is offline')
      return remote.execution.readEvents(ref, afterSeq, Math.min(2, limit))
    },
    readTranscript: async () => ({ entries: [] }),
    dispatch: vi.fn(async command => {
      if (command.kind !== 'submit') throw new Error('Recovery must not launch another attempt')
      expect(command.ordinal).toBe(2)
      remote.execution.appendEvent(ref, 'retry-result', { kind: 'result.candidate', turnId: command.turn.id, content: [{ kind: 'text', text: 'Recovered result' }] })
      remote.execution.appendEvent(ref, 'retry-ended', { kind: 'turn.ended', turnId: command.turn.id, status: 'completed' })
      remote.execution.appendEvent(ref, 'retry-idle', { kind: 'attempt.status', observation: idle })
      return { state: 'durably-accepted' as const, commandId: command.commandId, ref, requestDigest: 'retry', recordedAt: ticket.createdAt }
    }),
  }
  let driver!: HostedAgentDriver
  driver = new HostedAgentDriver({ engine, store, gateway, effects, sessions: sessions as never, lifetime: lifetime.signal,
    machine: { stateDir: dir, profileId: ref.scope.profileId }, controllerId: ref.scope.controllerId,
    context: {} as never, health: {} as never, prompts: {} as never, toolNamesForTicket: () => [], environment: () => [],
    sourceLink: async () => ({}), repliedTo: () => undefined,
    slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2), closing: () => lifetime.signal.aborted, paused: () => false, transientBackoffMs: 20 })
  const start = vi.spyOn(driver, 'start')
  try {
    await driver.resume()
    effects.start()
    await vi.advanceTimersByTimeAsync(100)
    expect(engine.report).not.toHaveBeenCalled()
    expect(effects.pending('hosted-launch')).toBe(false)
    expect(effects.pending('hosted-delivery')).toBe(false)
    connected = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(engine.assignmentInterrupted).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1500)
    await effects.idle()
    expect(gateway.dispatch).toHaveBeenCalledTimes(failed ? 1 : 0)
    expect(engine.inputsDelivered).not.toHaveBeenCalled()
    expect(sessions.relay).toHaveBeenCalledTimes(failed ? 1 : 0)
    expect(engine.report).toHaveBeenCalledExactlyOnceWith(ticket.id, { state: 'waiting', summary: failed ? 'Recovered result' : 'Hosted execution ended without a status report.' })
    expect(store.execution.getAttempt(ref.attemptId)?.observation).toMatchObject({ state: 'idle', lastEventSeq: failed ? 6 : 3 })
  } finally {
    lifetime.abort()
    driver.dispose()
    await effects.drain()
    store.close()
    remote.close()
    vi.useRealTimers()
  }
})
