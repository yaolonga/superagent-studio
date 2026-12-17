import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentAdapter, AgentOpenSpec, AgentSession, ExecutionEventPayload, ExecutionTurn, JsonValue } from '../src/execution/contracts/hosted.ts'
import { AcpAdapter } from '../src/execution/providers/acp/adapter.ts'
import { ACP_CLI_PROVIDERS } from '../src/execution/providers/acp/catalog.ts'
import { runAgentModelTest } from '../src/execution/remote/management/model-test.ts'
import { ClaudeAdapter } from '../src/execution/providers/claude/adapter.ts'
import { codeBuddyProvider } from '../src/execution/providers/codebuddy/provider.ts'
import { CodexAdapter } from '../src/execution/providers/codex/adapter.ts'
import { geminiProvider } from '../src/execution/providers/gemini/provider.ts'

const fixedPrompt = 'Reply exactly: MODEL_TEST_OK. Do not use any tools.'
const answer = 'MODEL_TEST_OK'
const now = '2026-12-16T00:00:00.000Z'
let dir: string
let session: AgentSession | undefined
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dsh-test-model-')) })
afterEach(async () => {
  await session?.close()
  session = undefined
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const fakeCli = String.raw`
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const [vendor, completion, ...args] = process.argv.slice(2)
const log = record => appendFileSync('trace.jsonl', JSON.stringify(record) + '\n')
const send = data => process.stdout.write(JSON.stringify(data) + '\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const argument = name => args[args.indexOf(name) + 1]
if (vendor === 'codex') {
  log({ args, prompt: readFileSync(0, 'utf8') })
  send({ type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'MODEL_TEST_OK' } })
  if (completion === 'confirmed') send({ type: 'turn.completed' })
} else if (vendor === 'claude') {
  log({ args, prompt: readFileSync(0, 'utf8'), settings: JSON.parse(readFileSync(argument('--settings'), 'utf8')),
    mcp: JSON.parse(readFileSync(argument('--mcp-config'), 'utf8')) })
  send({ type: 'assistant', message: { content: [{ type: 'text', text: 'MODEL_TEST_OK' }] } })
  if (completion === 'confirmed') send({ type: 'result', subtype: 'success', result: 'MODEL_TEST_OK', is_error: false })
} else {
  let promptId
  const options = currentValue => [{ id: 'session-model', type: 'select', category: 'model', currentValue,
    options: [{ group: 'account', name: 'Account', options: [{ value: 'provider/one', name: 'One' }] }] }]
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params, result } = JSON.parse(line)
    if (method === 'initialize') {
      log({ args })
      reply(id, { protocolVersion: 1, agentCapabilities: {} })
    } else if (method === 'session/new') {
      log({ mcp: params.mcpServers })
      reply(id, { sessionId: 'test', configOptions: completion === 'legacy' ? [] : options('default'),
        modes: { currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan' }] } })
    } else if (method === 'session/set_config_option') {
      log({ change: params })
      reply(id, { configOptions: options(completion === 'ignore' ? 'default' : params.value) })
    } else if (method === 'session/set_mode' || method === 'session/set_model') {
      log({ model: params.modelId, mode: params.modeId })
      reply(id, {})
    } else if (method === 'session/prompt') {
      promptId = id
      log({ prompt: params.prompt[0].text })
      send({ jsonrpc: '2.0', id: 'approval', method: 'session/request_permission', params: {
        sessionId: 'test', options: [{ kind: 'allow_once', optionId: 'yes' }], toolCall: { kind: 'execute' },
      } })
    } else if (id === 'approval') {
      log({ approval: result })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'test',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MODEL_TEST_OK' } },
      } })
      reply(promptId, { stopReason: 'end_turn' })
    }
  }
}
`

async function run(adapter: AgentAdapter, providerId: string, binary: string, values: JsonValue) {
  const provider = adapter.describe()
  const [connection] = provider.connections
  if (!connection || !provider.capabilities) throw new Error('Fake CLI requires an executable adapter')
  const scope = { nodeId: 'self', profileId: 'test', ticketId: 'no-ticket', assignmentId: 'no-assignment' }
  const workspace = { nodeId: 'self', workspaceId: 'test', directory: dir, repository: null, verifiedAt: now }
  const spec: AgentOpenSpec = {
    purpose: 'model-test', ref: { scope, runId: 'test', attemptId: 'once', attemptNumber: 1, fence: 1 }, workspace,
    runtime: { id: 'test', nodeId: 'self', providerId, connection, installationRef: binary,
      configRevision: 'test', options: values },
    spec: {
      workspace, target: { id: 'self', placement: 'local', nodeId: 'self', providerId, runtimeId: 'test', configRevision: 'test' },
      effectiveConfigDigest: 'test', requirements: { inputMode: 'next-turn', resume: 'none', requireConsumedEvidence: false,
        requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: false }, negotiated: provider.capabilities,
      brief: { title: 'work order', assignment: 'work assignment', prompt: { digest: 'test', revision: 'test',
        content: [{ kind: 'text', text: 'worker prompt' }] }, acceptanceCriteria: ['worker acceptance'], skills: [],
        mandate: { digest: 'test', policyVersion: '1', strength: 'explicit', scope: 'worker mandate' } },
      tools: { bindingId: 'test', toolNames: ['orchestrator_report'], schemaRevision: 'test',
        toolSchemas: [{ name: 'orchestrator_report', description: 'ticket tool', parameters: {} }] },
      budget: { maxTurnMs: 8_000 }, continuity: { kind: 'new', conversationKey: 'test' },
    },
  }
  const turn: ExecutionTurn = { id: 'check', mode: 'next-turn', providedThroughSeq: 1,
    inputs: [{ id: 'prompt', source: 'request', ticketSeq: 1, content: [{ kind: 'text', text: fixedPrompt }] }] }
  const signal = AbortSignal.timeout(10_000)
  const events: ExecutionEventPayload[] = []
  const controlCall = vi.fn(async () => { throw new Error('Tests have no control tools') })
  let finish!: () => void
  const completed = new Promise<void>(resolve => { finish = resolve })
  session = await adapter.open(spec, { controlCall, emit: async ({ payload }) => {
    events.push(payload)
    if (payload.kind === 'turn.ended') finish()
  } }, signal)
  await session.submit(turn, signal)
  await completed
  expect(controlCall).not.toHaveBeenCalled()
  const trace = readFileSync(join(dir, 'trace.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { events, trace }
}

function cli(vendor: string, completion: string): string {
  writeFileSync(join(dir, 'cli.mjs'), fakeCli)
  const binary = join(dir, process.platform === 'win32' ? 'model-test.cmd' : 'model-test')
  writeFileSync(binary, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "%~dp0cli.mjs" ${vendor} ${completion} %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/cli.mjs" ${vendor} ${completion} "$@"\n`, { mode: 0o755 })
  return binary
}

const host = () => ({ stateDir: dir, codexHome: dir, claudeHome: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) })

it.each(['opencode', 'qwen', 'kimi', 'copilot', 'cursor'])('tests %s with a confirmed session model and no ticket tools', async id => {
  const provider = ACP_CLI_PROVIDERS.find(item => item.id === id)!
  const { trace, events } = await run(new AcpAdapter(provider, host()), id, cli(id, 'confirmed'), { model: 'provider/one' })
  expect(trace).toEqual([{ args: provider.args }, { mcp: [] }, { change: { sessionId: 'test', configId: 'session-model', value: 'provider/one' } },
    { prompt: fixedPrompt }, { approval: { outcome: { outcome: 'cancelled' } } }])
  expect(events).toContainEqual({ kind: 'turn.ended', turnId: 'check', status: 'completed' })
})

it.each([['ignore', 'provider/one'], ['legacy', 'provider/one'], ['confirmed', 'unknown']])('never prompts with unconfirmed model (%s, %s)', async (kind, model) => {
  const provider = ACP_CLI_PROVIDERS.find(item => item.id === 'kimi')!
  const { trace, events } = await run(new AcpAdapter(provider, host()), 'kimi', cli('kimi', kind), { model })
  expect(trace.some(item => item.prompt || item.model)).toBe(false)
  expect(events).toContainEqual(expect.objectContaining({ kind: 'turn.ended', status: 'failed',
    error: expect.objectContaining({ code: 'ACP_MODEL_UNAVAILABLE', retryable: false }) }))
})

it('uses generic ACP defaults for the test and rejects a fabricated override', async () => {
  const provider = ACP_CLI_PROVIDERS.find(item => item.id === 'trae')!
  const binary = cli('trae', 'legacy')
  const result = await runAgentModelTest({ providerId: 'trae', model: 'unknown', sample: 'reply' }, { nodeId: 'self', binary }, AbortSignal.timeout(2000))
  expect(result.error?.code).toBe('modelOverrideUnsupported')
  const { trace } = await run(new AcpAdapter(provider, host()), 'trae', binary, {})
  expect(trace).toEqual([{ args: ['acp', 'serve'] }, { mcp: [] }, { prompt: fixedPrompt }, { approval: { outcome: { outcome: 'cancelled' } } }])
})

it.each([
  ['codex', 'confirmed'], ['codex', 'progress-only'], ['claude', 'confirmed'], ['claude', 'progress-only'],
] as const)('uses an isolated %s invocation and requires a native completion frame (%s)', async (vendor, completion) => {
  const binary = cli(vendor, completion)
  const adapter = vendor === 'codex' ? new CodexAdapter(host()) : new ClaudeAdapter(host())
  const values: Record<string, JsonValue> = vendor === 'codex' ? { sandbox: 'danger-full-access' } : { permissionMode: 'bypassPermissions' }
  const { events, trace: [launch] } = await run(adapter, vendor, binary, values)
  expect(launch.prompt).toBe(fixedPrompt)
  if (vendor === 'codex') {
    expect(launch.args).toEqual(expect.arrayContaining(['read-only', '--ephemeral', 'features.hooks=false', 'features.shell_tool=false']))
    expect(launch.args.join(' ')).not.toMatch(/danger-full-access|mcp_servers\.dsh_worker/)
  } else {
    expect(launch.args).toEqual(expect.arrayContaining(['default', '--tools', '', '--strict-mcp-config', '--no-session-persistence']))
    expect(launch.args).not.toContain('bypassPermissions')
    expect(launch.mcp).toEqual({ mcpServers: {} })
    expect(launch.settings).toMatchObject({ disableAllHooks: true })
  }
  if (completion === 'confirmed') {
    expect(events).toContainEqual({ kind: 'result.candidate', turnId: 'check', content: [{ kind: 'text', text: answer }] })
    expect(events).toContainEqual({ kind: 'turn.ended', turnId: 'check', status: 'completed' })
  } else {
    expect(events.some(event => event.kind === 'result.candidate')).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({ kind: 'turn.ended', status: 'failed',
      error: expect.objectContaining({ code: 'MODEL_TEST_INCOMPLETE' }),
    }))
  }
})

it.each([geminiProvider, codeBuddyProvider])('uses $title in plan mode, retains the model and refuses ACP permissions', async provider => {
  const binary = cli(provider.id, 'confirmed')
  const options: Record<string, JsonValue> = provider.id === 'gemini'
    ? { approvalMode: 'yolo', sandbox: 'disabled', model: 'configured-model' }
    : { permissionMode: 'bypassPermissions', model: 'configured-model' }
  const { trace, events } = await run(new AcpAdapter(provider, host()), provider.id, binary, options)
  expect(trace).toContainEqual({ mcp: [] })
  expect(trace).toContainEqual({ prompt: fixedPrompt })
  expect(trace).toContainEqual({ approval: { outcome: { outcome: 'cancelled' } } })
  expect(trace[0].args).toEqual(expect.arrayContaining(['plan', '--model', 'configured-model']))
  expect(trace[0].args.join(' ')).not.toMatch(/yolo|bypassPermissions|sandbox=false/)
  if (provider.id === 'gemini') {
    expect(trace).toContainEqual({ model: 'configured-model' })
    expect(trace[0].args).toEqual(expect.arrayContaining(['--extensions', 'none', '--allowed-mcp-server-names']))
  } else {
    expect(trace[0].args).toEqual(expect.arrayContaining(['--tools', '', '--strict-mcp-config', '{"disableAllHooks":true}']))
  }
  expect(events).toContainEqual({ kind: 'turn.ended', turnId: 'check', status: 'completed' })
})

it('rejects an ACP provider without a model test execution mode before spawning a process', async () => {
  const binary = cli('acp', 'confirmed')
  const fallback = { id: 'acp', title: 'Example CLI', binary: 'acp', args: [] }
  await expect(run(new AcpAdapter(fallback, host()), fallback.id, binary, {})).rejects.toMatchObject({
    executionError: { code: 'ACP_MODEL_TEST_UNSUPPORTED' },
  })
})
