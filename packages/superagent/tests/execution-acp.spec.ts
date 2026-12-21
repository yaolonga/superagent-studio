import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { AgentHost } from '@superagent-studio/agent-host/host'
import { startMcpBridge } from '@superagent-studio/agent-host/mcp-bridge'
import type {
  AgentHostServices, AgentOpenSpec, AgentRuntime, AgentSession, AttemptRef, ExecutionEventPayload, ExecutionTurn,
  JsonValue, StartSpec, WorkerControlCall,
} from '@superagent-studio/contracts/hosted'
import { AcpAdapter, ACP_CAPABILITIES } from '@superagent-studio/agent-host/providers/acp/adapter'
import { ACP_CLI_PROVIDERS } from '@superagent-studio/agent-host/providers/acp/catalog'

let dir: string
let session: AgentSession | undefined
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'acp 工作区 ')) })
afterEach(async () => {
  await session?.close()
  session = undefined
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

// This process only records selected protocol metadata, never the MCP environment or bearer token.
const script = String.raw`
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
const mode = process.argv[2]
if (process.env.TEST_DISABLE_AUTO_UPDATE !== '1') process.exit(99)
const log = data => appendFileSync('trace.jsonl', JSON.stringify(data) + '\n')
const frame = obj => Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n')
const send = obj => process.stdout.write(frame(obj))
const update = (update, id = sessionId) => ({ method: 'session/update', params: { sessionId: id, update } })
const text = value => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
let sessionId = 'session-1', mcp, prompt

async function report() {
  const env = { ...process.env, ...Object.fromEntries(mcp.env.map(({ name, value }) => [name, value])) }
  const child = spawn(mcp.command, mcp.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const call = async (id, method, params) => {
    child.stdin.write(frame({ id, method, params }))
    return JSON.parse((await lines.next()).value).result
  }
  const list = await call(1, 'tools/list', {})
  const blocked = await call(2, 'tools/call', { name: 'unbound', arguments: {} })
  const response = await call(3, 'tools/call', { name: 'orchestrator_report', arguments: { summary: '检查完成', turnId: 'forged' } })
  log({ tools: list.tools.map(t => t.name), blocked: blocked.isError, accepted: !response.isError })
  child.stdin.end()
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, error, result } = JSON.parse(line)
  if (method) log({ method, sessionId: params.sessionId, hasId: id !== undefined, cwd: params.cwd,
    protocolVersion: params.protocolVersion, prompt: params.prompt?.[0].text.slice(0, 3500), server: params.mcpServers?.[0]?.name,
    modeId: params.modeId, modelId: params.modelId, argv: process.argv.slice(2), sandbox: process.env.GEMINI_SANDBOX,
    codebuddyConfig: process.env.CODEBUDDY_CONFIG_DIR })
  if (method === 'initialize') {
    send({ id: String(id), result: { protocolVersion: 999 } })
    send({ id, result: { protocolVersion: mode === 'wrong-version' ? 2 : 1, agentCapabilities: { loadSession: mode !== 'no-load' } } })
  } else if (method === 'session/new' || method === 'session/load') {
    mcp = params.mcpServers[0]
    sessionId = params.sessionId || sessionId
    const modes = [{ id: 'default', name: 'Default' }, { id: 'auto_edit', name: 'Auto Edit' }, { id: 'yolo', name: 'YOLO' },
      ...(mode === 'gemini-no-plan' ? [] : [{ id: 'plan', name: 'Plan' }])]
    if (method === 'session/load') {
      send(update(text('history should not count')))
      send({ id, result: mode === 'mismatch' ? { sessionId: 'other' } : {} })
    } else send({ id, result: { sessionId, ...(mode.startsWith('gemini-') ? { modes: { currentModeId: 'default', availableModes: modes },
      models: { currentModelId: 'default-model', availableModels: [{ modelId: 'chosen-model', name: 'Chosen Model' }] } } : {}) } })
  } else if (method === 'session/set_mode' || method === 'session/set_model') {
    send({ id, result: {} })
  } else if (method === 'session/prompt') {
    prompt = id
    if (mode === 'wait' || mode === 'ignore-cancel') continue
    if (mode === 'crash') process.exit(7)
    if (mode === 'bad-frame') { process.stdout.write('not JSON\n'); continue }
    if (mode === 'auth' || mode === 'rate') {
      const secret = mcp.env.find(x => x.name === 'DSH_WORKER_MCP_TOKEN').value
      process.stderr.write('do-not-log ' + secret)
      send({ id, error: { code: mode === 'auth' ? -32000 : -32603, message: 'do-not-log ' + secret + ' 429 rate limit' } })
      continue
    }
    if (mode === 'permissions') {
      const options = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_always', optionId: 'never' }]
      send({ id: 'unknown', method: 'fs/read_text_file', params: {} })
      send({ id: 'denied', method: 'session/request_permission', params: { sessionId, options: [...options, { kind: 'reject_once', optionId: 'no' }] } })
      send({ id: 'cancelled', method: 'session/request_permission', params: { sessionId, options } })
      continue
    }
    if (mode === 'gemini-permission') {
      send({ id: 'approval', method: 'session/request_permission', params: { sessionId,
        options: [{ kind: 'allow_once', optionId: 'allow-once' }, { kind: 'reject_once', optionId: 'reject-once' }],
        toolCall: { kind: 'execute', title: 'Run this command' } } })
      continue
    }
    if (mode === 'mcp') await report()
    if (mode === 'echo') send(update(text(mcp.env.find(item => item.name === 'DSH_WORKER_MCP_TOKEN').value)))
    send(update(text('different session'), 'other'))
    send(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } }))
    send(update({ sessionUpdate: 'tool_call', toolCallId: 'cmd', title: '检查命令', kind: 'execute', status: 'pending' }))
    send(update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '已完成' } }] }))
    send(update({ sessionUpdate: 'usage_update', used: 25, size: 120, cost: { amount: 1.2, currency: 'USD' } }))
    const bytes = frame(update(text('中文')))
    const split = bytes.indexOf(Buffer.from('中')) + 1
    process.stdout.write(bytes.subarray(0, split))
    await pause(12)
    process.stdout.write(bytes.subarray(split))
    send(update(text('回报')))
    send({ id, result: mode === 'empty' ? {} : { stopReason: mode === 'limit' ? 'max_tokens' : 'end_turn' } })
    send(update(text('late output')))
  } else if (method === 'session/cancel') {
    if (mode === 'ignore-cancel') setInterval(() => {}, 1000)
    else send({ id: prompt, result: { stopReason: 'cancelled' } })
  } else {
    log({ id, result, code: error?.code })
    if (id === 'approval') {
      send(update(text('Permission granted once')))
      send({ id: prompt, result: { stopReason: 'end_turn' } })
    }
    if (id === 'cancelled') send({ id: prompt, result: { stopReason: 'end_turn' } })
  }
}
`

const ref: AttemptRef = {
  scope: { profileId: 'p1', ticketId: 't1', assignmentId: 'a1', nodeId: 'self' },
  runId: 'r1', attemptId: 'attempt-1', attemptNumber: 1, fence: 1,
}
const runtime: AgentRuntime = {
  id: 'r-acp', nodeId: 'self', providerId: 'fake', connection: 'acp', installationRef: process.execPath,
  configRevision: 'rev', options: { binary: process.execPath },
}
const turn = (id = 'turn-1'): ExecutionTurn => ({
  id, mode: 'next-turn', inputs: [{ id: 'in-1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: '开始' }] }], providedThroughSeq: 1,
})
const resumed: StartSpec['continuity'] = { kind: 'resume', conversation: {
  key: 'c1', nodeId: 'self', providerId: 'fake', runtimeId: 'r-acp', continuity: 'native-session', nativeSessionId: 'prior', nativeThreadId: 'prior',
} }
const signal = new AbortController().signal
const trace = (): Record<string, unknown>[] => existsSync(join(dir, 'trace.jsonl'))
  ? readFileSync(join(dir, 'trace.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []

function fixture(mode = 'ok', continuity: StartSpec['continuity'] = { kind: 'new', conversationKey: 'c1' }, runtimeOptions?: JsonValue, selectedProvider?: string) {
  const scriptPath = join(dir, 'agent.mjs')
  writeFileSync(scriptPath, script)
  const providerId = selectedProvider ?? (runtimeOptions ? 'gemini' : 'fake')
  const source = ACP_CLI_PROVIDERS.find(entry => entry.id === providerId)
  const adapter = new AcpAdapter({ ...source, id: providerId, title: source?.title ?? 'Fake', binary: process.execPath, args: [scriptPath, mode], env: { TEST_DISABLE_AUTO_UPDATE: '1' } }, {
    stateDir: dir, toolsForTicket: () => [{ name: 'orchestrator_report', description: 'Report', parameters: {} }], environmentForTicket: () => ({}),
  })
  const spec: StartSpec = {
    target: { id: providerId, placement: 'local', nodeId: 'self', providerId, runtimeId: 'r-acp', configRevision: 'rev' },
    ...(runtimeOptions ? { runtimeOptions } : {}),
    effectiveConfigDigest: 'd', workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: new Date().toISOString() },
    brief: { title: 'ACP test', assignment: 'Fake assignment', acceptanceCriteria: ['report'],
      mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 'test' },
      prompt: { revision: '1', digest: 'd', content: [{ kind: 'text', text: 'System prompt' }] }, skills: [] },
    requirements: { inputMode: 'next-turn', resume: 'host-context', requireConsumedEvidence: true, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
    negotiated: ACP_CAPABILITIES, tools: { bindingId: 'b', toolNames: ['orchestrator_report'], schemaRevision: 'v1' }, budget: { maxTurnMs: 10_000 }, continuity,
  }
  const open: AgentOpenSpec = { ref, runtime: { ...runtime, providerId }, workspace: spec.workspace, spec }
  const events: ExecutionEventPayload[] = []
  const controlCalls: WorkerControlCall[] = []
  const services: AgentHostServices = {
    emit: async ({ payload }) => {
      if (payload.kind === 'progress') await new Promise(resolve => setTimeout(resolve, 2))
      events.push(payload)
    },
    controlCall: async call => {
      controlCalls.push(call)
      const result: JsonValue = call.kind === 'approval' ? { approved: true } : {}
      return { callId: call.callId, state: 'ok', result }
    },
  }
  const start = async () => {
    session = await adapter.open(open, services, signal)
    const receipt = await session.submit(turn(), signal)
    expect(receipt.evidence).toBe('process-started')
    return session
  }
  const finish = async (count = 1) => {
    await vi.waitFor(() => expect(events.filter(event => event.kind === 'attempt.status')).toHaveLength(count), { timeout: 5000 })
    return events.filter(event => event.kind === 'turn.ended').at(-1)
  }
  return { adapter, open, events, start, finish, services, controlCalls, trace }
}

describe('ACP v1 process and session lifecycle', () => {
  it('passes the Manager CodeBuddy configuration directory only to the CodeBuddy process', async () => {
    const managedHome = join(dir, 'managed codebuddy')
    const nativeHome = join(dir, 'native codebuddy')
    vi.stubEnv('DSH_SUPERAGENT_CODEBUDDY_HOME', managedHome)
    vi.stubEnv('CODEBUDDY_CONFIG_DIR', nativeHome)
    const codebuddy = fixture('ok', undefined, undefined, 'codebuddy')
    await codebuddy.start()
    await codebuddy.finish()
    expect(codebuddy.trace().find(item => item.method === 'session/prompt')?.codebuddyConfig).toBe(managedHome)
    await session?.close()
    session = undefined
    const other = fixture()
    await other.start()
    await other.finish()
    expect(other.trace().filter(item => item.method === 'session/prompt').at(-1)?.codebuddyConfig).toBe(nativeHome)
  })

  it('ignores a relative Manager CodeBuddy configuration path', async () => {
    const nativeHome = join(dir, 'native codebuddy')
    vi.stubEnv('DSH_SUPERAGENT_CODEBUDDY_HOME', 'relative/path')
    vi.stubEnv('CODEBUDDY_CONFIG_DIR', nativeHome)
    const codebuddy = fixture('ok', undefined, undefined, 'codebuddy')
    await codebuddy.start()
    await codebuddy.finish()
    expect(codebuddy.trace().find(item => item.method === 'session/prompt')?.codebuddyConfig).toBe(nativeHome)
  })

  it('applies Gemini model, sandbox and approval settings and routes default approval through the control plane', async () => {
    const { start, finish, trace, controlCalls } = fixture('gemini-permission', { kind: 'new', conversationKey: 'c1' },
      { model: 'chosen-model', sandbox: 'enabled', approvalMode: 'default' })
    await start()
    await finish()
    expect(trace().map(item => item.method).filter(Boolean)).toEqual(['initialize', 'session/new', 'session/set_mode', 'session/set_model', 'session/prompt'])
    expect(trace()[2]).toMatchObject({ modeId: 'default' })
    expect(trace()[3]).toMatchObject({ modelId: 'chosen-model' })
    expect(trace()[4]?.argv).toContain('--model')
    expect(trace()[4]?.argv).toContain('chosen-model')
    expect(trace()[4]?.argv).toContain('--sandbox=true')
    expect(trace()[4]?.argv).toContain('--approval-mode')
    expect(trace()[4]?.argv).toContain('default')
    expect(trace()[4]?.sandbox).toBe('true')
    expect(controlCalls).toHaveLength(1)
    expect(controlCalls[0]).toMatchObject({ kind: 'approval', category: 'command', description: 'Run this command', turnId: 'turn-1' })
    expect(trace().at(-1)).toMatchObject({ id: 'approval', result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } })
  })

  it('fails closed when Gemini cannot activate read-only plan mode', async () => {
    const { start, finish, trace } = fixture('gemini-no-plan', { kind: 'new', conversationKey: 'c1' },
      { model: '', sandbox: 'cli-default', approvalMode: 'plan' })
    await start()
    expect(await finish()).toMatchObject({ status: 'failed', error: { code: 'ACP_APPROVAL_MODE_UNSUPPORTED' } })
    expect(trace().some(item => item.method === 'session/prompt')).toBe(false)
    expect(trace().some(item => item.method === 'session/set_mode')).toBe(false)
  })

  it('starts a real stdio MCP subprocess and routes a scoped report through AgentHost', async () => {
    const { adapter, open } = fixture('mcp')
    const store = new Store(join(dir, 'test.sqlite'))
    const registry = new DefaultAgentRegistry()
    registry.register(adapter)
    const calls: WorkerControlCall[] = []
    const host = new AgentHost({
      ledger: store.execution, registry, resolveRuntime: () => runtime, resolveBinding: () => open.spec.tools,
      toolService: {
        revokeAttempt: () => {},
        invoke: async (context, binding, call) => {
          expect(context).toMatchObject({ kind: 'agent-host', ref, bindingId: 'b' })
          expect(binding).toEqual(open.spec.tools)
          calls.push(call)
          return { state: 'ok', callId: call.callId, result: { ok: true } }
        },
      },
    })
    try {
      store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target: open.spec.target, createdAt: new Date().toISOString(), configDigest: 'd' })
      await host.dispatch({ version: 1, commandId: 'start', ordinal: 1, ref, issuedAt: new Date().toISOString(), kind: 'start', spec: open.spec, initialTurn: turn() })
      await vi.waitFor(async () => {
        const page = await host.readEvents(ref, 0, 100)
        expect(page.events.find(event => event.payload.kind === 'turn.ended')?.payload).toMatchObject({ status: 'completed' })
      }, { timeout: 5000 })
      expect(await host.inspect(ref)).toMatchObject({ state: 'idle', ownedWork: 'confirmed-stopped' })
      expect(trace().at(-1)).toEqual({ tools: ['orchestrator_report'], blocked: true, accepted: true })
      expect(calls).toMatchObject([{
        kind: 'tool', name: 'orchestrator_report', turnId: 'turn-1', inputIds: ['in-1'], arguments: { summary: '检查完成', turnId: 'forged' },
      }])
    } finally {
      await host.shutdown()
      store.close()
    }
  })

  it('decodes a UTF-8 code point split between two MCP HTTP chunks', async () => {
    const calls: WorkerControlCall[] = []
    const bridge = await startMcpBridge(ref, [], async call => {
      calls.push(call)
      return { callId: call.callId, state: 'ok', result: {} }
    })
    try {
      const bytes = Buffer.from(JSON.stringify({ name: 'orchestrator_report', arguments: { summary: '完成' } }))
      const split = bytes.indexOf(Buffer.from('完')) + 1
      await new Promise<void>((resolve, reject) => {
        const req = request(bridge.env.DSH_WORKER_MCP_URL!, {
          method: 'POST', headers: { authorization: `Bearer ${bridge.env.DSH_WORKER_MCP_TOKEN}` },
        }, res => { res.resume(); res.on('end', resolve) })
        req.on('error', reject)
        req.write(bytes.subarray(0, split))
        setTimeout(() => req.end(bytes.subarray(split)), 20)
      })
      expect(calls).toMatchObject([{ arguments: { summary: '完成' } }])
    } finally { await bridge.close() }
  })

  it('orders split UTF-8 output, filters unrelated updates and loads the same session on the next turn', async () => {
    const { start, finish, events } = fixture()
    const live = await start()
    expect(await finish()).toMatchObject({ status: 'completed' })
    expect(await live.inspect()).toMatchObject({ state: 'idle', ownedWork: 'confirmed-stopped', conversation: { nativeSessionId: 'session-1' } })
    await live.submit(turn('turn-2'), signal)
    expect(await finish(2)).toMatchObject({ status: 'completed', turnId: 'turn-2' })
    expect(trace().map(item => item.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'initialize', 'session/load', 'session/prompt'])
    expect(trace()[0]).toMatchObject({ protocolVersion: 1 })
    expect(trace()[1]).toMatchObject({ cwd: dir, server: 'dsh_worker' })
    expect(trace()[2]?.prompt).toContain('System prompt')
    expect(trace()[4]).toMatchObject({ sessionId: 'session-1' })
    expect(trace()[5]?.prompt).not.toContain('System prompt')
    expect(trace()[5]?.prompt).toContain('ticket/t1/coverage')
    expect(events.filter(e => e.kind === 'result.candidate')).toEqual(['turn-1', 'turn-2'].map(turnId => ({
      kind: 'result.candidate', turnId, content: [{ kind: 'text', text: '中文回报' }],
    })))
    expect(events.filter(e => e.kind === 'progress')[1]).toMatchObject({
      tool: { category: 'command', name: '检查命令', status: 'done', output: '已完成' },
    })
    expect(events.filter(e => e.kind === 'input.evidence').map(e => e.receipt.evidence)).toEqual(['turn-observed', 'consumed', 'turn-observed', 'consumed'])
    expect(JSON.stringify(events)).not.toMatch(/history should not count|late output|different session|private thought/)
    expect(events.some(e => e.kind === 'usage')).toBe(false)
    expect(events.slice(-3).map(e => e.kind)).toEqual(['result.candidate', 'turn.ended', 'attempt.status'])
  })

  it('keeps the prior session ID on an empty load response', async () => {
    const { start, finish } = fixture('ok', resumed)
    await start()
    expect(await finish()).toMatchObject({ status: 'completed' })
    expect(trace().slice(1)).toMatchObject([{ method: 'session/load', sessionId: 'prior' }, { method: 'session/prompt', sessionId: 'prior' }])
  })

  it.each([['mismatch', 'ACP_INVALID_SESSION'], ['no-load', 'ACP_RESUME_UNSUPPORTED']])('refuses incompatible resume %s without new session', async (mode, code) => {
    const { start, finish } = fixture(mode, resumed)
    await start()
    expect(await finish()).toMatchObject({ status: 'failed', error: { code, retryable: false } })
    expect(trace().some(item => item.method === 'session/new' || item.method === 'session/prompt')).toBe(false)
  })

  it('does not claim native recovery when the agent has no load capability', async () => {
    const { adapter, open, start, finish } = fixture('no-load')
    const live = await start()
    await finish()
    const observation = await live.inspect()
    expect(observation.conversation).not.toHaveProperty('nativeThreadId')
    expect(await adapter.inspectRecovery(open, observation)).toMatchObject({ disposition: 'needs-context-rebuild' })
  })

  it('declines permissions, never selects permanent options and rejects unimplemented client methods', async () => {
    const { start, finish, events } = fixture('permissions')
    await start()
    expect(await finish()).toMatchObject({ status: 'completed' })
    expect(trace().slice(-3)).toEqual([
      { id: 'unknown', code: -32601 }, { id: 'denied', result: { outcome: { outcome: 'selected', optionId: 'no' } } },
      { id: 'cancelled', result: { outcome: { outcome: 'cancelled' } } },
    ])
    expect(events.filter(e => e.kind === 'warning').map(e => e.error.code)).toEqual(['ACP_PERMISSION_DENIED', 'ACP_PERMISSION_DENIED'])
  })

  it.each(['wait', 'ignore-cancel'])('can cancel a running prompt and reap its process tree (%s)', async mode => {
    const { start, events } = fixture(mode)
    const live = await start()
    await vi.waitFor(() => expect(trace().at(-1)?.method).toBe('session/prompt'), { timeout: 3000 })
    await expect(live.submit(turn('concurrent'), signal)).rejects.toMatchObject({ executionError: { code: 'ACP_SESSION_BUSY' } })
    const stopped = await live.cancel('stop', new Date(Date.now() + 5000).toISOString())
    expect(stopped).toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped', exit: { kind: 'cancelled' } })
    expect(trace().at(-1)).toMatchObject({ method: 'session/cancel', hasId: false, sessionId: 'session-1' })
    expect(events.filter(e => e.kind === 'turn.ended')).toMatchObject([{ status: 'interrupted' }])
    expect(events.some(e => e.kind === 'input.evidence')).toBe(false)
  })

  it('enforces a turn budget without requiring an external AbortSignal', async () => {
    const { open, start, finish } = fixture('wait')
    open.spec.budget.maxTurnMs = 900
    const live = await start()
    expect(await finish()).toMatchObject({ status: 'failed', error: { code: 'ACP_TURN_TIMEOUT', retryable: true } })
    expect(await live.inspect()).toMatchObject({ state: 'idle', ownedWork: 'confirmed-stopped' })
  })

  it('respects a host timeout signal with the internal turn timeout disabled', async () => {
    const { open, adapter, services, finish } = fixture('wait')
    open.spec.budget.maxTurnMs = 0
    const controller = new AbortController()
    session = await adapter.open(open, services, signal)
    await session.submit(turn(), controller.signal)
    await vi.waitFor(() => expect(trace().at(-1)?.method).toBe('session/prompt'), { timeout: 3000 })
    controller.abort(new DOMException('Host timeout', 'TimeoutError'))
    expect(await finish()).toMatchObject({ status: 'failed', error: { code: 'ACP_TURN_TIMEOUT' } })
    expect(trace().at(-1)).toMatchObject({ method: 'session/cancel', hasId: false })
  })

  it('redacts a bridge token echoed in an otherwise valid agent message', async () => {
    const { start, events, finish } = fixture('echo')
    await start()
    await finish()
    expect(events.find(e => e.kind === 'result.candidate')).toMatchObject({ content: [{ kind: 'text', text: '[redacted]中文回报' }] })
  })

  it('does not lose the terminal fact when a candidate write fails after process exit', async () => {
    const { start, events, services } = fixture()
    const original = services.emit
    services.emit = async event => {
      if (event.payload.kind === 'result.candidate') throw new Error('write failed')
      await original(event)
    }
    const live = await start()
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ kind: 'attempt.terminal', observation: { state: 'terminal',
      ownedWork: 'confirmed-stopped', exit: { kind: 'failure', error: { code: 'ACP_EVENT_FAILED' } } } }), { timeout: 3000 })
    await expect(live.submit(turn('turn-2'), signal)).rejects.toMatchObject({ executionError: { code: 'ACP_SESSION_BUSY' } })
  })

  it.each([
    ['wrong-version', 'ACP_PROTOCOL_INCOMPATIBLE', false], ['empty', 'ACP_TURN_FAILED', false], ['limit', 'ACP_TURN_FAILED', false],
    ['bad-frame', 'ACP_TURN_FAILED', false], ['crash', 'ACP_TURN_FAILED', false], ['auth', 'ACP_TURN_FAILED', false], ['rate', 'ACP_TURN_FAILED', true],
  ] as const)('reports %s as a failed turn without leaking provider diagnostics or candidate text', async (mode, code, retryable) => {
    const { start, finish, events } = fixture(mode)
    const live = await start()
    expect(await finish()).toMatchObject({ status: 'failed', error: { code, retryable } })
    expect(await live.inspect()).toMatchObject({ ownedWork: 'confirmed-stopped' })
    expect(events.some(e => e.kind === 'result.candidate')).toBe(false)
    expect(JSON.stringify(events)).not.toContain('do-not-log')
  })

  it('never accepts model selection, arbitrary commands, real-time input or images', async () => {
    const { open, services, adapter } = fixture()
    for (const invalid of [{ ...open, spec: { ...open.spec, runtimeOptions: { model: 'm' } } }, { ...open, runtime: { ...runtime, options: { model: 'm' } } }]) {
      await expect(adapter.open(invalid, services, signal)).rejects.toMatchObject({ executionError: { code: 'ACP_MODEL_UNSUPPORTED' } })
    }
    await expect(adapter.open({ ...open, spec: { ...open.spec, runtimeOptions: { binary: 'override' } } }, services, signal))
      .rejects.toMatchObject({ executionError: { code: 'ACP_OPTIONS_UNSUPPORTED' } })
    session = await adapter.open(open, services, signal)
    await expect(session.submit({ ...turn(), mode: 'live-queue' }, signal)).rejects.toMatchObject({ executionError: { code: 'ACP_INPUT_UNSUPPORTED' } })
    const image = turn()
    image.inputs[0]!.content = [{ kind: 'image', path: 'sample.png' }]
    await expect(session.submit(image, signal)).rejects.toMatchObject({ executionError: { code: 'UNSUPPORTED_INPUT_IMAGES' } })
    expect(await adapter.probe(runtime, signal)).toMatchObject({ state: 'available', authentication: 'unknown' })
    expect(trace()).toEqual([])
  })
})
