import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentModelTestResult } from '../src/execution/contracts/agent-model-test.ts'
import * as acp from '../src/execution/providers/acp/discovery.ts'
import * as claude from '../src/execution/providers/claude/discovery.ts'
import * as codex from '../src/execution/providers/codex/discovery.ts'
import { defaultLocalProviderCatalog } from '../src/execution/providers/registry.ts'
import { startRemoteAgentHost } from '../src/execution/remote/cli.ts'
import { JsonRpcPeer } from '../src/execution/remote/json-rpc-peer.ts'
import { NodeAgentConfigStore } from '../src/execution/remote/management/agent-config-store.ts'
import { NodeAgentConfigService } from '../src/execution/remote/management/agent-config.ts'
import { runAgentModelTest } from '../src/execution/remote/management/model-test.ts'
import { RemoteWsServer } from '../src/execution/remote/ws-transport.ts'
import { missingProviderRuntime } from './fixtures/provider-probe.ts'

const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-test-agent-model-'))
  directories.push(dir)
  const binary = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
  const script = join(dir, 'codex-fixture.mjs')
  writeFileSync(script, String.raw`
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const model = args.includes('-m') ? args[args.indexOf('-m') + 1] : null
const prompt = readFileSync(0, 'utf8')
appendFileSync(new URL('./invocations.jsonl', import.meta.url), JSON.stringify({ model, prompt, directory: process.cwd(),
  marker: process.env.MODEL_TEST_FIXTURE_MARKER }) + '\n')
const frame = value => console.log(JSON.stringify(value))
if (model === 'hang') setInterval(() => {}, 1000)
else if (model === 'auth-error') {
  console.error('401 Unauthorized: fake-provider-secret')
  process.exitCode = 1
} else if (model === 'not-logged-in') {
  console.error('Not logged in. Please run /login.')
  process.exitCode = 1
} else if (model === 'login-required-zh') {
  console.error('请先登录后再继续。')
  process.exitCode = 1
} else {
  const answer = model === 'wrong' ? 'wrong reply' : prompt.includes('7 × 8') ? '42' : 'MODEL_OK'
  if (model !== 'empty') frame({ type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: answer } })
  if (model !== 'incomplete') frame({ type: 'turn.completed' })
}
`)
  writeFileSync(binary, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "%~dp0codex-fixture.mjs" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/codex-fixture.mjs" "$@"\n`, { mode: 0o755 })
  const traceFile = join(dir, 'invocations.jsonl')
  const trace = () => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map(line =>
    JSON.parse(line) as { model: string; directory: string; prompt: string; marker?: string }) : []
  return { dir, binary, trace }
}

const entry = fileURLToPath(new URL('../src/execution/remote/cli.ts', import.meta.url))

function acpFixture(dir: string) {
  const binary = join(dir, process.platform === 'win32' ? 'acp.cmd' : 'acp')
  writeFileSync(join(dir, 'acp.mjs'), String.raw`
import { createInterface } from 'node:readline'
let model = 'default'
const configOptions = () => [{ type: 'select', id: 'model', currentValue: model,
  options: ['default', 'saved', 'other', 'login'].map(value => ({ name: value, value })) }]
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }))
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (method === 'session/new') send({ id, result: { sessionId: 'test', configOptions: configOptions() } })
  if (method === 'session/set_config_option') {
    model = params.value
    send({ id, result: { configOptions: configOptions() } })
  }
  if (method === 'session/prompt') {
    if (model === 'login') { send({ id, error: { code: -32000, message: 'Account unavailable' } }); continue }
    send({ method: 'session/update', params: { sessionId: 'test', update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: model === 'other' ? '42' : 'MODEL_OK' } } } })
    send({ id, result: { stopReason: 'end_turn' } })
  }
}`)
  writeFileSync(binary, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "%~dp0acp.mjs" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/acp.mjs" "$@"\n`, { mode: 0o755 })
  return binary
}

it('uses the selected installed agent and defaults through the local stdin protocol', async () => {
  const { dir, binary, trace } = fixture()
  const child = spawn(process.execPath, ['--experimental-transform-types', entry, 'model-test'], { windowsHide: true })
  const closed = once(child, 'close')
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdin.write(`${JSON.stringify({ request: { providerId: 'codex', sample: 'reasoning' }, binary,
    executionDefaults: { model: 'saved-model' }, environment: { DSH_SUPERAGENT_CODEX_HOME: dir, MODEL_TEST_FIXTURE_MARKER: 'runtime-env' },
  })}\n`)
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  try {
    expect(await closed).toEqual([0, null])
    expect(JSON.parse(stdout.trim())).toMatchObject({ status: 'passed', output: '42', model: 'saved-model', modelSource: 'execution-default' })
    expect(trace()).toEqual([expect.objectContaining({ model: 'saved-model', prompt: expect.stringContaining('7 × 8'), marker: 'runtime-env' })])
    expect(trace()[0]?.directory).not.toBe(dir)
    expect(existsSync(trace()[0]!.directory)).toBe(false)
  } finally {
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}, 12_000)

it.each([
  ['wrong', 'unexpectedReply', { output: 'wrong reply' }],
  ['auth-error', 'failed', { error: { code: 'authenticationRequired' } }],
  ['not-logged-in', 'failed', { error: { code: 'authenticationRequired' } }],
  ['login-required-zh', 'failed', { error: { code: 'authenticationRequired' } }],
  ['empty', 'failed', { error: { code: 'noReply' } }],
  ['incomplete', 'failed', { error: { code: 'incompleteTurn' } }],
  ['hang', 'timedOut', { error: { code: 'timedOut' } }],
] as const)('reports %s without leaking diagnostics and cleans the test workspace', async (model, status, details) => {
  const { binary, trace } = fixture()
  const result = await runAgentModelTest({ providerId: 'codex', sample: 'reply', model },
    { binary, nodeId: 'self', timeoutMs: model === 'hang' ? 1500 : 5000 }, new AbortController().signal)
  expect(result).toMatchObject({ model, modelSource: 'override', status, ...details })
  expect(JSON.stringify(result)).not.toContain('fake-provider-secret')
  expect(trace()).toHaveLength(1)
  expect(existsSync(trace()[0]!.directory)).toBe(false)
}, 8000)

it('runs a Hub test on the node using current defaults and policy, without writing back a temporary model', async () => {
  const { dir, binary, trace } = fixture()
  vi.spyOn(claude, 'discoverClaudeRuntime').mockResolvedValue(missingProviderRuntime)
  const acpBinary = acpFixture(dir)
  vi.spyOn(acp, 'discoverAcpRuntime').mockImplementation(async provider => ['qwen', 'trae'].includes(provider.id)
    ? { ...missingProviderRuntime, state: 'available', source: 'env-override', binaryPath: acpBinary }
    : missingProviderRuntime)
  vi.spyOn(codex, 'discoverCodexRuntime').mockResolvedValue({ ...missingProviderRuntime, state: 'available',
    source: 'env-override', binaryPath: binary, codexHome: dir })
  const db = new DatabaseSync(join(dir, 'agent-host.sqlite'))
  try {
    const config = new NodeAgentConfigService(new NodeAgentConfigStore(db), defaultLocalProviderCatalog)
    const { revision: baseRevision, schemaVersion } = config.get({ providerId: 'codex' }).snapshot
    expect(config.apply('local-web', { providerId: 'codex', operationId: 'setup-default', baseRevision, schemaVersion,
      patch: { set: { model: 'node-model' }, unset: [] } })).toMatchObject({ status: 'applied' })
    const qwen = config.get({ providerId: 'qwen' }).snapshot
    expect(config.apply('local-web', { providerId: 'qwen', operationId: 'setup-qwen', baseRevision: qwen.revision, schemaVersion: qwen.schemaVersion,
      patch: { set: { model: 'saved' }, unset: [] } })).toMatchObject({ status: 'applied' })
  } finally { db.close() }

  const registration = Promise.withResolvers<{ rpc: JsonRpcPeer; info: unknown }>()
  const hub = new RemoteWsServer({ host: '127.0.0.1', port: 0, path: '/ws/execution-hub/node',
    authTokens: ['fixture-token'], onTransport(transport) {
      const rpc = new JsonRpcPeer(transport)
      rpc.onRequest('hub.register', info => {
        registration.resolve({ rpc, info })
        return { version: 2, agentModelTestVersion: 1 }
      })
    } })
  const address = await hub.start()
  const host = await startRemoteAgentHost({ nodeId: 'fixture-node', stateDir: dir, servers: [],
    providerPolicies: { codex: { model: ['node-model', 'one-off', 'hang'] } },
    hub: { endpointUrl: `ws://${address.host}:${address.port}`, token: 'fixture-token' },
  })
  try {
    const { rpc, info } = await registration.promise
    expect(info).toMatchObject({ agentModelTest: { version: 1, providers: [{ providerId: 'codex', modelOverride: true },
      { providerId: 'qwen', modelOverride: true }, { providerId: 'trae', modelOverride: false }] } })
    const testCli = (providerId: string, model?: string) => rpc.request<unknown, AgentModelTestResult>(
      'node.agentModelTest.run', { providerId, model, sample: model === 'other' ? 'reasoning' : 'reply' }, 7000)
    await expect(testCli('qwen', 'other')).resolves.toMatchObject({ status: 'passed', output: '42', modelSource: 'override' })
    await expect(testCli('qwen')).resolves.toMatchObject({ status: 'passed', model: 'saved', modelSource: 'execution-default' })
    await expect(testCli('qwen', 'login')).resolves.toMatchObject({ status: 'failed', error: { code: 'authenticationRequired' } })
    await expect(testCli('trae')).resolves.toMatchObject({ status: 'passed', modelSource: 'cli-default' })
    await expect(testCli('trae', 'other')).resolves.toMatchObject({ status: 'failed', error: { code: 'modelOverrideUnsupported' } })
    const run = (model?: string, signal?: AbortSignal) => rpc.request<unknown, AgentModelTestResult>(
      'node.agentModelTest.run', { providerId: 'codex', model, sample: 'reply' }, 7000, signal)
    const inherited = await run()
    expect(inherited.error).toBeUndefined()
    expect(inherited).toMatchObject({ status: 'passed', model: 'node-model', modelSource: 'execution-default' })
    await expect(run('one-off')).resolves.toMatchObject({ status: 'passed', model: 'one-off', modelSource: 'override' })
    await expect(run('disallowed')).resolves.toMatchObject({ status: 'failed', error: { code: 'invalidConfiguration' } })
    await expect(run()).resolves.toMatchObject({ status: 'passed', model: 'node-model' })
    const cancel = new AbortController()
    const hanging = run('hang', cancel.signal)
    // Register this expectation before triggering cancellation to observe the rejection immediately.
    const cancelled = expect(hanging).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(trace()).toHaveLength(4), { timeout: 4000 })
    await expect(run()).resolves.toMatchObject({ status: 'failed', error: { code: 'busy' } })
    cancel.abort()
    await cancelled
    await vi.waitFor(() => expect(existsSync(trace()[3]!.directory)).toBe(false), { timeout: 5000 })
    expect(trace().map(item => item.model)).toEqual(['node-model', 'one-off', 'node-model', 'hang'])
  } finally {
    await host.stop()
    await hub.stop()
  }
}, 20_000)
