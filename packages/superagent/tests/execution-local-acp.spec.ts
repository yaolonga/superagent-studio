import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { Engine } from '@superagent-studio/core/engine'
import type { Ticket } from '@superagent-studio/core'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { AgentHost, LocalExecutionGateway } from '@superagent-studio/agent-host/host'
import { ControlToolService } from '../src/execution/agent-host/tool-service.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { DefaultTargetResolver } from '../src/execution/application/target-resolver.ts'
import { createBuiltinLocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'dsh-local-acp ')) })
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

// This local executable speaks ACP and starts the actual dsh_worker stdio server without using an installed model client.
function fakeAcpCli(native: boolean, providerId: string): string {
  const script = join(root, 'agent.mjs')
  writeFileSync(script, String.raw`
import { appendFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
const frame = value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n'
const second = existsSync('turns.jsonl')
let setup, bridge
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  const reply = result => process.stdout.write(frame({ id, result }))
  if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: ${native} } })
  else if (method === 'session/new' || method === 'session/load') {
    setup = { method, cwd: params.cwd, savedId: params.sessionId, args: process.argv.slice(2), pid: process.pid }
    bridge = params.mcpServers.find(server => server.name === 'dsh_worker')
    reply(method === 'session/load' ? {} : { sessionId: second ? 'new-thread' : 'original-thread' })
  } else if (method === 'session/prompt') {
    const env = { ...process.env, ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) }
    const server = spawn(bridge.command, bridge.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const output = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
    const request = async (id, method, params) => {
      server.stdin.write(frame({ id, method, params }))
      return JSON.parse((await output.next()).value).result
    }
    const tools = await request(1, 'tools/list', {})
    const response = await request(2, 'tools/call', { name: 'orchestrator_report', arguments: {
      state: second ? 'ready' : 'blocked', summary: second ? '已按补充要求完成' : '等待补充要求',
      ...(second ? { processed_trigger_ids: ['follow'] } : {}),
    } })
    server.stdin.end()
    appendFileSync('turns.jsonl', JSON.stringify({ ...setup, sessionId: params.sessionId, prompt: params.prompt[0].text,
      tools: tools.tools.map(t => t.name), accepted: !response.isError, error: response.isError ? response.content[0].text : undefined }) + '\n')
    reply({ stopReason: 'end_turn' })
  }
}
`)
  const binary = join(root, process.platform === 'win32' ? `${providerId}.cmd` : providerId)
  writeFileSync(binary, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(binary, 0o755)
  return binary
}

interface Trace {
  method: string
  sessionId: string
  prompt: string
  cwd: string
  args: string[]
  pid: number
  tools: string[]
  accepted: boolean
  error?: string
}

function setup(native: boolean, removeSkill: boolean, providerId: 'gemini' | 'codebuddy' = 'gemini') {
  const binary = fakeAcpCli(native, providerId)
  const stateDir = join(root, 'state')
  const workDir = join(root, 'ticket workspace')
  mkdirSync(stateDir)
  mkdirSync(workDir)
  const store = new Store(join(stateDir, 'orchestrator.sqlite'))
  store.saveSettings(SettingsSchema.parse({ executor: { routing: hostedRouting(providerId), maxWorkers: 2 } }))
  const at = '2026-01-01T00:00:00Z'
  const actor = { source: 'dingtalk', id: 'person' }
  for (const [id, text] of [['origin', '请将导航栏改为蓝色'], ['follow', '还要适配窄屏']] as const) {
    store.triggers.save({ id, source: 'dingtalk', actor, threads: [{ source: 'dingtalk', id: 'chat' }], human: true, at, text, meta: {} })
  }
  const ticket: Ticket = {
    id: 'local-test', title: '修改导航栏', decisionId: 'decision', createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', scope: '仅修改导航栏', policyVersion: 'v1', actor, basis: { via: 'addressed', sender: 'person', addressed: 'mention' } },
    channels: [], assignments: [{ id: 'assignment', state: 'pending', createdAt: at }], inputs: [], undelivered: [],
    origin: { triggerId: 'origin', triggerIds: ['origin'] }, acceptanceCriteria: ['视觉验收'],
    execution: { name: 'work', directory: workDir, assignment: '完成导航栏修改' },
  }
  store.tickets.save(ticket)
  const board = new HealthBoard()
  const effects = new Effects(store, board)
  const ac = new AbortController()
  let engine!: Engine
  let driver!: HostedAgentDriver
  let revision = 1
  const sessions = { relay: vi.fn(), notify: vi.fn(), mayRead: () => true, promptVersion: () => ({} as never) }
  const service = new ControlToolService({
    store, ledger: store.execution, stateDir, skillEnvFile: join(stateDir, 'unused.json'), lifetime: ac.signal,
    executorToolsHost: { store, get engine() { return engine }, sessions, resources: { store } as never,
      github: { deployment: { github: { login: 'test' } } } as never, sendReplies: async () => {} },
    subprocess: { spawn: () => { throw new Error('No shell commands expected') } },
  })
  const catalog = createBuiltinLocalProviderCatalog()
  const registry = new DefaultAgentRegistry()
  for (const provider of catalog.list()) registry.register(provider.createAdapter({
    stateDir, toolsForTicket: id => service.toolsFor(store.tickets.get(id)!).schemas, environmentForTicket: () => ({}),
  }))
  const host = new AgentHost({
    ledger: store.execution, registry, toolService: service, verifyConfigRevision: true,
    resolveRuntime: (id, spec) => {
      if (spec.target.providerId !== providerId) throw new Error(`Unexpected provider ${spec.target.providerId}`)
      return catalog.resolveRuntime(providerId, id, store.settings().executor, { stateDir, cachedBinaryPath: () => binary })
    },
    resolveBinding: (_ref, bindingId) => driver.getBinding(bindingId.replace(/^bind-/, '')),
  })
  const prompt = (n: number) => ({ revision: n, previousRevision: null, savedAt: '', source: 'panel' as const,
    config: { communication: '', scope: `当前提示词版本${n}`, delivery: '',
      skills: n > 1 && removeSkill ? {} as Record<string, string> : { layout: `排版规则版本${n}` } } })
  driver = new HostedAgentDriver({
    get engine() { return engine }, store, effects, health: board.claim('worker'), lifetime: ac.signal, sessions, registry,
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: {
      stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) },
    } }) } } as never,
    machine: { stateDir, profileId: 'test-profile' }, controllerId: 'local-controller',
    targetResolver: new DefaultTargetResolver({ registry }), gateway: new LocalExecutionGateway(host),
    prompts: { current: () => prompt(revision), version: prompt, compose: config => config.scope, skills: config => Object.entries(config.skills ?? {}) },
    slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
    toolNamesForTicket: ticket => service.toolsFor(ticket).schemas.map(schema => schema.name),
    closing: () => ac.signal.aborted, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
  })
  engine = new Engine({
    repo: store, executor: driver, scope: { scope: () => ({ listened: true, observed: true }) },
    policy: () => ({ version: 'v1', paused: false, reviewGate: true, evalTimeoutMs: 10000,
      gate: () => ({ admissible: false, reason: 'unused' }), revalidate: () => true, admitsInferred: () => false }),
    assessor: { request: () => { throw new Error('A worker follow-up must not trigger assessment') } },
    outbox: { send: () => {}, withdraw: () => {}, status: () => undefined },
  })
  const readTurns = (): Trace[] => readFileSync(join(workDir, 'turns.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const waitForIdle = async (turns: number) => {
    await vi.waitFor(() => {
      const all = store.execution.listAttemptsForTicket(ticket.id)
      const ended = all.flatMap(attempt => store.execution.readAllEvents(attempt)).filter(e => e.payload.kind === 'turn.ended')
      expect(ended, JSON.stringify(store.tickets.get(ticket.id)?.assignments)).toHaveLength(turns)
      expect(driver.isTicketRunning(ticket.id)).toBe(false)
    }, { timeout: 9000 })
  }
  return {
    store, ticket, workDir, readTurns, waitForIdle,
    start() { effects.start(); driver.start(ticket, ticket.assignments[0]!) },
    follow() { revision = 2; engine.attach(ticket.id, 'follow') },
    async close() { ac.abort(); await effects.drain(); await driver.shutdown(); await host.shutdown(); store.close() },
  }
}

it.each([
  { native: false, removeSkill: false }, { native: true, removeSkill: false }, { native: true, removeSkill: true },
])('delivers the second turn via the local catalog and Worker report binding (loadSession=$native, removed skill=$removeSkill)', async ({ native, removeSkill }) => {
  const test = setup(native, removeSkill)
  const { store, ticket, workDir, readTurns, waitForIdle } = test
  try {
    test.start()
    await waitForIdle(1)
    const first = readTurns()[0]!
    expect(first).toMatchObject({ method: 'session/new', cwd: workDir, args: ['--acp'], accepted: true })
    expect(first.tools).toContain('orchestrator_report')
    expect(first.prompt).toContain('请将导航栏改为蓝色')
    expect(first.prompt).toContain('排版规则版本1')
    expect(store.tickets.get(ticket.id)?.assignments[0]?.report).toMatchObject({ state: 'blocked', summary: '等待补充要求' })
    test.follow()
    await waitForIdle(2)
    const turns = readTurns()
    expect(turns).toHaveLength(2)
    const second = turns[1]!
    expect(second).toMatchObject({ method: native ? 'session/load' : 'session/new', cwd: workDir, args: ['--acp'], accepted: true })
    expect(second.pid).not.toBe(first.pid)
    expect(second.sessionId).toBe(native ? 'original-thread' : 'new-thread')
    expect(second.prompt).toContain('仅修改导航栏')
    expect(second.prompt).toContain('还要适配窄屏')
    expect(second.prompt).toContain('当前提示词版本2')
    expect(second.prompt).not.toContain('排版规则版本1')
    if (removeSkill) {
      expect(second.prompt).toContain('replaces the previous worker prompt and all previous skill instructions')
      expect(second.prompt).not.toContain('### layout')
    } else expect(second.prompt).toContain('排版规则版本2')
    if (!native) {
      expect(second.prompt).toContain('请将导航栏改为蓝色')
      expect(second.prompt).toContain('完成导航栏修改')
      expect(second.prompt).toContain('视觉验收')
    } else expect(second.prompt).not.toContain('请将导航栏改为蓝色')
    const runs = store.execution.listRunsForTicket(ticket.id)
    expect(runs).toMatchObject([{
      scope: { profileId: 'test-profile', controllerId: 'local-controller', nodeId: 'self', assignmentId: 'assignment' },
      target: { placement: 'local', providerId: 'gemini', runtimeId: 'local-gemini' },
    }])
    const attempts = store.execution.listAttemptsForTicket(ticket.id)
    expect(attempts).toHaveLength(native ? 1 : 2)
    if (!native) expect(attempts[1]!.fence).toBeGreaterThan(attempts[0]!.fence)
    const latest = store.tickets.get(ticket.id)!
    expect(latest.undelivered).toEqual([])
    expect(latest.review?.state).toBe('pending')
    expect(latest.ended).toBeUndefined()
    const report = latest.assignments[0]?.report
    expect(report).toMatchObject({ state: 'ready', summary: '已按补充要求完成', assignmentId: 'assignment' })
    expect(latest.inputs).toMatchObject([{ triggerId: 'follow', deliveredTo: 'assignment', readTurnId: report?.turnId, disposition: 'accepted' }])
  } finally { await test.close() }
}, 25000)

it('passes the Manager model and the Profile permission override to the local CodeBuddy process', async () => {
  const test = setup(true, false, 'codebuddy')
  try {
    const settings = test.store.settings()
    test.store.saveSettings(SettingsSchema.parse({ ...settings, executor: { ...settings.executor,
      managerAgentDefaults: [{ agentId: 'codebuddy', schemaVersion: 1, revision: 'a'.repeat(64),
        values: { model: 'fixture/manager-model', permissionMode: 'dontAsk' } }],
      codebuddy: { permissionMode: 'acceptEdits' },
    } }))
    test.start()
    await test.waitForIdle(1)
    expect(test.readTurns()).toMatchObject([{
      method: 'session/new', accepted: true,
      args: ['--acp', '--model', 'fixture/manager-model', '--permission-mode', 'acceptEdits'],
    }])
  } finally { await test.close() }
}, 15000)
