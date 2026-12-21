import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, assert, expect, it, vi } from 'vitest'
import type { ExecutionCommand, JsonValue } from '@superagent-studio/contracts/hosted'
import { ACP_CAPABILITIES, AcpAdapter } from '@superagent-studio/agent-host/providers/acp/adapter'
import * as acp from '@superagent-studio/agent-host/providers/acp/discovery'
import * as claude from '@superagent-studio/agent-host/providers/claude/discovery'
import * as codex from '@superagent-studio/agent-host/providers/codex/discovery'
import { CODEX_CAPABILITIES } from '@superagent-studio/agent-host/providers/codex/adapter'
import { defaultLocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'
import { startRemoteAgentHost } from '@superagent-studio/agent-host/remote/cli'
import { RemoteExecutionGateway } from '@superagent-studio/agent-host/remote/gateway'
import { NodeAgentConfigService } from '@superagent-studio/agent-host/remote/management/agent-config'
import { NodeAgentConfigStore } from '@superagent-studio/agent-host/remote/management/agent-config-store'
import { writeAgentHostConfig } from '@superagent-studio/agent-host/remote/management/config'
import { startAgentHostWeb } from '@superagent-studio/agent-host/remote/management/web'
import { RemoteNodeRegistry } from '@superagent-studio/agent-host/remote/node-registry'
import { connectWebSocketTransport, RemoteWsServer } from '@superagent-studio/agent-host/remote/ws-transport'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import { feishu, startRuntime } from './fixtures/host.ts'
import { installedProviderRuntime, missingProviderRuntime } from './fixtures/provider-probe.ts'

const checkedAt = '2026-12-14T08:00:00.000Z'
const nodeId = 'node-1'
const owner = { controllerId: 'controller', profileId: 'project' }
const gemini = { id: 'gemini', title: 'Gemini CLI', available: true, binary: '/node/gemini', version: '0.73', checkedAt }
const directories: string[] = []

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-providers-'))
  directories.push(stateDir)
  vi.spyOn(codex, 'discoverCodexRuntime').mockResolvedValue({
    state: 'available', binaryPath: '/node/codex', source: 'system-path', binaryVersion: '1.2', checkedAt,
    authentication: 'known-valid', codexHome: '/local-only', defaultModel: 'node-default', models: [{ slug: 'node-default' }],
  })
  vi.spyOn(claude, 'discoverClaudeRuntime').mockRejectedValue(new Error('private runtime failure'))
  const discovery = vi.spyOn(acp, 'discoverAcpRuntime').mockImplementation(async ({ id }) => id === 'gemini'
    ? installedProviderRuntime(gemini.binary, gemini.version) : missingProviderRuntime)
  return { stateDir, discovery }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

it('管理 API 在节点停止时也能探测并区分未安装、探测故障和未握手的 CLI', async () => {
  const { stateDir, discovery } = fixture()
  const config = join(stateDir, 'test.json')
  writeAgentHostConfig({ nodeId, stateDir, servers: [] }, config)
  const web = startAgentHostWeb(config, { host: '127.0.0.1', port: 0 })
  try {
    await once(web, 'listening')
    const address = web.address()
    if (!address || typeof address === 'string') throw new Error('Missing AgentHost Web test address')
    const response = await fetch(`http://127.0.0.1:${address.port}/api/providers`)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'codex', available: true, version: '1.2', source: 'system-path', capabilities: expect.objectContaining({ images: ['local-file'] }) }),
      expect.objectContaining({ id: 'claude-code', available: false, error: expect.any(String) }),
      expect.objectContaining({ id: gemini.id, version: gemini.version, connection: 'acp', capabilities: ACP_CAPABILITIES }),
      expect.objectContaining({ id: 'trae', available: false }),
    ]))
    const codexStatus = body.providers.find((provider: { id: string }) => provider.id === 'codex')
    expect(codexStatus).toMatchObject({ defaultModel: 'node-default', modelCount: 1, models: ['node-default'] })
    expect(JSON.stringify(body)).not.toMatch(/local-only|private runtime failure/)
    expect(discovery.mock.calls.filter(([provider]) => provider.id === 'gemini')).toEqual([[expect.objectContaining({ id: 'gemini' }), { stateDir }]])
  } finally { await new Promise<void>(resolve => web.close(() => resolve())) }
})

function start(attemptId: string, providerId = 'gemini', runtimeOptions: JsonValue = {}): Extract<ExecutionCommand, { kind: 'start' }> {
  return {
    kind: 'start', version: 1, ordinal: 1, issuedAt: checkedAt, commandId: `start-${attemptId}`,
    ref: { scope: { ...owner, nodeId, ticketId: `ticket-${attemptId}`, assignmentId: `assignment-${attemptId}` },
      attemptId, runId: `run-${attemptId}`, attemptNumber: 1, fence: 1 },
    spec: {
      target: { id: 'remote', placement: 'remote', nodeId, providerId, runtimeId: `remote-${providerId}`, configRevision: 'v1' },
      effectiveConfigDigest: 'v1', runtimeOptions,
      workspace: { nodeId, workspaceId: 'workspace', directory: '/control/work', repository: null, verifiedAt: checkedAt },
      brief: { title: 'fixture', assignment: 'fixture', acceptanceCriteria: [], skills: [],
        mandate: { digest: 'm', policyVersion: '1', strength: 'explicit', scope: 'test' },
        prompt: { revision: '1', digest: 'p', content: [] } },
      requirements: { inputMode: 'next-turn', resume: 'host-context', requireConsumedEvidence: false,
        requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
      negotiated: ACP_CAPABILITIES, tools: { bindingId: 'b', toolNames: [], schemaRevision: 'v1' },
      budget: { maxTurnMs: 10_000 }, continuity: { kind: 'new', conversationKey: 'new' },
    },
    initialTurn: { id: 'turn', mode: 'next-turn', providedThroughSeq: 1,
      inputs: [{ id: 'request', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'fixture' }] }] },
  }
}

it('Codex 新会话继承节点默认值，重复启动、直通和重启后恢复保留原配置', async () => {
  const { stateDir } = fixture()
  const trace = join(stateDir, 'codex.jsonl')
  const threadId = 'a2222222-3333-4444-8555-666666666666'
  const codexScript = join(stateDir, 'codex-fixture.mjs')
  writeFileSync(codexScript, String.raw`
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(new URL('./codex.jsonl', import.meta.url), JSON.stringify({ args: process.argv.slice(2), input: readFileSync(0, 'utf8') }) + '\n');
for (const message of [{ type: 'thread.started', thread_id: '${threadId}' }, { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: '结果待验收' } }, { type: 'turn.completed' }])
  process.stdout.write(JSON.stringify(message) + '\n');
`)
  const binaryPath = join(stateDir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
  writeFileSync(binaryPath, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "%~dp0codex-fixture.mjs" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/codex-fixture.mjs" "$@"\n`, { mode: 0o755 })
  vi.mocked(codex.discoverCodexRuntime).mockResolvedValue({ state: 'available', binaryPath, source: 'system-path',
    checkedAt, authentication: 'known-valid', codexHome: stateDir,
    models: [{ slug: 'node-default', supportedReasoningLevels: ['low'] }],
  })
  const configure = (operationId: string, sandbox: string) => {
    const db = new DatabaseSync(join(stateDir, 'agent-host.sqlite'))
    try {
      const service = new NodeAgentConfigService(new NodeAgentConfigStore(db), defaultLocalProviderCatalog)
      const { revision: baseRevision, schemaVersion } = service.get({ providerId: 'codex' }).snapshot
      return service.apply('local-web', { providerId: 'codex', operationId, baseRevision, schemaVersion,
        patch: { set: { sandbox, model: 'node-default', reasoningEffort: 'low' }, unset: [] } })
    } finally { db.close() }
  }
  const first = configure('initial-config', 'read-only')
  assert(first.status === 'applied')
  const registry = new RemoteNodeRegistry({ owner })
  const server = new RemoteWsServer({ host: '127.0.0.1', port: 0, registry })
  const address = await server.start()
  const config = { nodeId, stateDir, servers: [{ url: `ws://${address.host}:${address.port}/ws/nodes` }] }
  let host: Awaited<ReturnType<typeof startRemoteAgentHost>> | undefined
  const gateway = new RemoteExecutionGateway(registry, nodeId)
  const connect = async (providerPolicies?: Parameters<typeof startRemoteAgentHost>[0]['providerPolicies']) => {
    await host?.stop()
    host = await startRemoteAgentHost({ ...config, providerPolicies })
    await vi.waitFor(() => expect(registry.getNode(nodeId)).toMatchObject({ status: 'online', nodeIncarnation: host!.nodeIncarnation, nodeOptionOverridesVersion: 1 }), { timeout: 4000 })
  }
  const codexStart = (id: string, values?: Record<string, string>): ReturnType<typeof start> => {
    const command = start(id, 'codex', { sandbox: 'workspace-write', ...values })
    command.spec.negotiated = CODEX_CAPABILITIES
    command.spec.requirements.resume = 'native-session'
    if (values) command.spec.nodeOptionOverrides = { version: 1, values }
    return command
  }
  const idle = async (command: Pick<ExecutionCommand, 'commandId' | 'ref'>, revision: string) => {
    await vi.waitFor(async () => {
      expect(await gateway.getCommand(command.commandId)).toMatchObject({ status: 'settled' })
      expect(await gateway.inspect(command.ref)).toMatchObject({ state: 'idle', ownedWork: 'confirmed-stopped', nodeConfigRevision: revision,
        conversation: { nativeThreadId: threadId },
      })
    }, { timeout: 6000 })
    return (await gateway.inspect(command.ref)).conversation!
  }
  const invocations = () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; input: string })
  try {
    await connect()
    const legacy = codexStart('legacy')
    await expect(gateway.dispatch(legacy)).resolves.toMatchObject({ state: 'durably-accepted' })
    await idle(legacy, 'remote-default')
    const task = codexStart('pinned', {})
    await expect(gateway.dispatch(task)).resolves.toMatchObject({ state: 'durably-accepted' })
    const conversation = await idle(task, first.revision)
    expect(invocations().map(({ args }) => args[args.indexOf('-s') + 1])).toEqual(['workspace-write', 'read-only'])
    expect(invocations()[1]?.args).toEqual(expect.arrayContaining(['-m', 'node-default', 'model_reasoning_effort="low"']))
    const override = codexStart('override', { sandbox: 'workspace-write' })
    await expect(gateway.dispatch(override)).resolves.toMatchObject({ state: 'durably-accepted' })
    await idle(override, first.revision)
    expect(invocations()[2]?.args).toEqual(expect.arrayContaining(['-s', 'workspace-write']))

    const changed = configure('change-config', 'workspace-write')
    assert(changed.status === 'applied')
    await expect(gateway.dispatch(task)).resolves.toMatchObject({ state: 'durably-accepted' })
    const follow: ExecutionCommand = { ...task, kind: 'submit', ordinal: 2, commandId: 'follow-up', turn: {
      ...task.initialTurn, id: 'next-turn', providedThroughSeq: 2,
      inputs: [{ id: 'next', ticketSeq: 2, source: 'followup', content: [{ kind: 'text', text: '原线程的后续输入' }] }],
    } }
    await expect(gateway.dispatch(follow)).resolves.toMatchObject({ state: 'durably-accepted' })
    await idle(follow, first.revision)
    expect(invocations()).toHaveLength(4)
    expect(invocations()[3]).toMatchObject({ args: expect.arrayContaining(['resume', threadId, 'sandbox_mode="read-only"']),
      input: expect.stringContaining('原线程的后续输入'),
    })

    await connect()
    const resumed = codexStart('resumed', {})
    resumed.ref = { ...resumed.ref, fence: 2, attemptNumber: 2, scope: { ...resumed.ref.scope, ticketId: task.ref.scope.ticketId } }
    resumed.spec.continuity = { kind: 'resume', conversation }
    await expect(gateway.dispatch(resumed)).resolves.toMatchObject({ state: 'durably-accepted' })
    await idle(resumed, first.revision)
    expect(invocations()[4]?.args).toEqual(expect.arrayContaining(['resume', threadId, 'sandbox_mode="read-only"']))
    const fresh = codexStart('fresh', {})
    await expect(gateway.dispatch(fresh)).resolves.toMatchObject({ state: 'durably-accepted' })
    await idle(fresh, changed.revision)
    expect(invocations()[5]?.args).toEqual(expect.arrayContaining(['-s', 'workspace-write']))

    await connect({ codex: { sandbox: ['read-only'] } })
    const rejected = codexStart('policy-denied', { sandbox: 'danger-full-access' })
    await expect(gateway.dispatch(rejected)).resolves.toMatchObject({ state: 'durably-accepted' })
    await vi.waitFor(async () => expect(await gateway.inspect(rejected.ref)).toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped',
      exit: { error: { code: 'COMMAND_PREPARATION_FAILED', retryable: false, message: expect.stringContaining('超出执行节点允许的范围') } },
    }))
    expect(invocations()).toHaveLength(6)
  } finally {
    await host?.stop()
    await server.stop()
    registry.closeAll()
  }
}, 30_000)

it('两个直连控制面只能看到共享节点的活跃轮次总数，轮次结束后空闲会话不占用负载', async () => {
  const { stateDir } = fixture()
  const finish = new Map<string, () => Promise<void>>()
  vi.spyOn(AcpAdapter.prototype, 'open').mockImplementation(async ({ ref }, services) => {
    const observation = { ref, nodeIncarnation: 'fixture', state: 'idle', lastEventSeq: 0, ownedWork: 'confirmed-stopped' } as const
    return {
      async submit(turn) {
        finish.set(ref.attemptId, () => services.emit({ localEventId: `finished-${ref.attemptId}`,
          payload: ref.attemptId === 'private-first' ? { kind: 'turn.ended', turnId: turn.id, status: 'completed' } : { kind: 'attempt.status', observation } }))
        return { turnId: turn.id, inputIds: turn.inputs.map(input => input.id), evidence: 'process-started', at: checkedAt }
      },
      async inspect() { return observation },
      async cancel() { return { ...observation, state: 'terminal' } },
      async close() {},
    }
  })
  const other = { controllerId: 'another', profileId: 'other' }
  const first = new RemoteNodeRegistry({ owner, heartbeatIntervalMs: 30 })
  const second = new RemoteNodeRegistry({ owner: other, heartbeatIntervalMs: 30 })
  const server = new RemoteWsServer({ host: '127.0.0.1', port: 0, registry: first })
  const address = await server.start()
  const host = await startRemoteAgentHost({ nodeId, stateDir, servers: [{ url: `ws://${address.host}:${address.port}/ws/nodes` }],
    listen: { host: '127.0.0.1', port: 0, token: 'fixture' } })
  try {
    await vi.waitFor(() => expect(first.getNode(nodeId)?.runningCount).toBe(0))
    await new RemoteExecutionGateway(first, nodeId).dispatch(start('private-first'))
    await vi.waitFor(() => expect(first.getNode(nodeId)?.runningCount).toBe(1))
    const connection = await connectWebSocketTransport(`ws://${host.listening!.host}:${host.listening!.port}/ws/nodes`, 'fixture')
    const messages: string[] = []
    connection.onMessage(message => { if ('method' in message) messages.push(JSON.stringify(message)) })
    second.bindTransport(connection)
    await vi.waitFor(() => expect(second.getNode(nodeId)).toMatchObject({ runningCount: 1, activeAttempts: [] }))
    const command = start('private-second')
    Object.assign(command.ref.scope, other)
    await new RemoteExecutionGateway(second, nodeId).dispatch(command)
    const check = (count: number) => vi.waitFor(() => {
      expect(first.getNode(nodeId)?.runningCount).toBe(count)
      expect(second.getNode(nodeId)?.runningCount).toBe(count)
    })
    await check(2)
    await finish.get('private-first')!()
    await check(1)
    await finish.get('private-second')!()
    await check(0)
    expect(messages.join('')).not.toContain('private-first')
  } finally {
    await host.stop()
    await server.stop()
    first.closeAll()
    second.closeAll()
  }
})

it('真实直连只使用节点本地路径，拒绝远端指定命令，刷新后撤销卸载程序的绑定', async () => {
  const { stateDir, discovery } = fixture()
  const open = vi.spyOn(AcpAdapter.prototype, 'open').mockImplementation(async ({ ref }, services) => {
    const observation = { ref, nodeIncarnation: 'fixture', state: 'idle', lastEventSeq: 0, ownedWork: 'confirmed-stopped' } as const
    return {
      async submit(turn) {
        await services.emit({ localEventId: 'idle', payload: { kind: 'attempt.status', observation } })
        return { turnId: turn.id, inputIds: turn.inputs.map(input => input.id), evidence: 'consumed', at: checkedAt }
      },
      async inspect() { return observation },
      async cancel() { return { ...observation, state: 'terminal' } },
      async close() {},
    }
  })
  const registry = new RemoteNodeRegistry({ owner })
  const host = await startRemoteAgentHost({ nodeId, stateDir, servers: [], listen: { host: '127.0.0.1', port: 0, token: 'fixture' } })
  try {
    const { host: address, port } = host.listening!
    registry.bindTransport(await connectWebSocketTransport(`ws://${address}:${port}/ws/nodes`, 'fixture'))
    await vi.waitFor(() => expect(registry.getNode(nodeId)?.providers).toMatchObject([
      { providerId: 'codex', defaultModel: 'node-default', probe: { authentication: 'known-valid' } },
      { providerId: 'gemini', probe: { authentication: 'unknown', capabilities: ACP_CAPABILITIES } },
    ]))
    const gateway = new RemoteExecutionGateway(registry, nodeId)
    await expect(gateway.probeRuntime({ providerId: 'gemini' })).resolves.toMatchObject([{ providerId: 'gemini' }])
    const dispatch = async (command: ReturnType<typeof start>, code: string) => {
      await expect(gateway.dispatch(command)).resolves.toMatchObject({ state: 'durably-accepted' })
      await vi.waitFor(async () => expect(await gateway.inspect(command.ref)).toMatchObject({
        state: 'terminal', ownedWork: 'confirmed-stopped', exit: { error: { code, retryable: false } },
      }))
    }
    await dispatch(start('custom', 'gemini', { args: ['other'], env: { PATH: '/control' } }), 'COMMAND_PREPARATION_FAILED')
    await dispatch(start('custom-native', 'codex', { binary: '/control/path' }), 'COMMAND_PREPARATION_FAILED')
    expect(open).not.toHaveBeenCalled()
    const actual = start('actual')
    await expect(gateway.dispatch(actual)).resolves.toMatchObject({ state: 'durably-accepted' })
    await vi.waitFor(async () => expect((await gateway.readEvents(actual.ref, 0, 10)).events).toContainEqual(
      expect.objectContaining({ payload: { kind: 'input.evidence', receipt: expect.objectContaining({ evidence: 'consumed' }) } }),
    ))
    expect(open.mock.calls[0]?.[0]).toMatchObject({
      runtime: { nodeId, providerId: 'gemini', connection: 'acp', installationRef: '/node/gemini' },
      workspace: { directory: expect.stringContaining(stateDir) },
    })
    discovery.mockResolvedValue(missingProviderRuntime)
    await expect(gateway.probeRuntime()).resolves.toMatchObject([{ providerId: 'codex' }])
    await dispatch(start('removed'), 'ADAPTER_UNAVAILABLE')
    expect(open).toHaveBeenCalledTimes(1)
  } finally {
    await host.stop()
    registry.closeAll()
  }
})

// Keep the fixture's repository identity, but require Git to fetch exclusively from a temporary file origin.
function seedOrigin(root: string) {
  const origin = join(root, 'origin')
  const gitConfig = join(root, 'gitconfig')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig)
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file')
  vi.stubEnv('GIT_CONFIG_COUNT', '0')
  vi.stubEnv('DSH_SUPERAGENT_BASE_BRANCH', 'main')
  writeFileSync(gitConfig, `[url "${pathToFileURL(origin).href}"]\n\tinsteadOf = https://github.com/acme/widgets.git\n`)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', windowsHide: true })
  git('init', '-b', 'main', origin)
  writeFileSync(join(origin, 'README.md'), '首页标题为「工作台」\n')
  git('-C', origin, 'add', 'README.md')
  git('-C', origin, '-c', 'user.name=DSH', '-c', 'user.email=dsh@example.invalid', 'commit', '-m', 'seed')
}

function fakeOpenCode(root: string) {
  const bin = join(root, '节点 CLI')
  mkdirSync(bin)
  const binary = join(bin, process.platform === 'win32' ? 'opencode.cmd' : 'opencode')
  writeFileSync(binary, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "%~dp0agent.mjs" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/agent.mjs" "$@"\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'agent.mjs'), String.raw`
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const frame = message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
let bridge, cwd
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  const reply = result => process.stdout.write(frame({ id, result }))
  if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } })
  else if (method === 'session/new') {
    cwd = params.cwd
    bridge = params.mcpServers.find(s => s.name === 'dsh_worker')
    reply({ sessionId: 'opencode-remote' })
  } else if (method === 'session/prompt') {
    const prompt = params.prompt[0].text
    const env = { ...process.env, ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) }
    const server = spawn(bridge.command, bridge.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
    const request = async (id, method, params) => {
      server.stdin.write(frame({ id, method, params }))
      const { result } = JSON.parse((await lines.next()).value)
      if (result.isError) throw new Error(result.content[0].text)
      return result
    }
    try {
      const { tools } = await request(1, 'tools/list', {})
      const resource = prompt.match(/ticket\/[\w-]+\/coverage/)[0]
      const checklist = await request(2, 'tools/call', { name: 'orchestrator_read', arguments: { resource } })
      const { revision, items } = JSON.parse(checklist.content[0].text)
      const evidence = readFileSync('README.md', 'utf8').trim()
      const report = await request(3, 'tools/call', { name: 'orchestrator_report', arguments: {
        state: 'ready', summary: '标题已核对', coverage_revision: revision, coverage: [{ ...items[0], status: 'done', evidence }],
      } })
      writeFileSync(new URL('trace.json', import.meta.url), JSON.stringify({ cwd, actual: process.cwd(), args: process.argv.slice(2),
        resource, seen: prompt.includes('请检查首页的中文标题'), tools: tools.map(t => t.name), report: JSON.parse(report.content[0].text) }))
    } finally { server.stdin.end() }
    process.stdout.write(frame({ method: 'session/update', params: { sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '候选结果，等待审查' } } } }))
    reply({ stopReason: 'end_turn' })
  }
}
`)
  return { binary, trace: join(bin, 'trace.json') }
}

it('控制端未安装 OpenCode 时，远端节点按目录启动 ACP 并通过 MCP 读写中文验收清单', async () => {
  const { stateDir: root, discovery } = fixture()
  const { binary, trace } = fakeOpenCode(root)
  const stateDir = join(root, '远端 工作区')
  discovery.mockImplementation(async ({ id }, options) => id === 'opencode' && options.stateDir === stateDir
    ? installedProviderRuntime(binary) : missingProviderRuntime)
  const host = await startRemoteAgentHost({ nodeId, stateDir, servers: [], listen: { host: '127.0.0.1', port: 0, token: 'fixture' } })
  let panel: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    const { host: address, port } = host.listening!
    const url = `ws://${address}:${port}/ws/nodes`
    panel = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings(SettingsSchema.parse({ ...settings,
        executor: { ...settings.executor, routing: hostedRouting('opencode', nodeId), reviewGate: true, prepare: 'local-prepare-must-not-run',
          remoteServer: { serverEnabled: false, clientEnabled: true, clients: [{ url, token: 'fixture' }] } },
      }))
    }, { profileId: 'remote-acp' })
    // Runtime installs the controller's isolated Git config on startup. The test node shares the same process.
    seedOrigin(root)
    const { runtime, route, subprocess } = panel
    const { store, remoteRegistry } = runtime
    await vi.waitFor(() => expect(remoteRegistry.getNode(nodeId)).toMatchObject({ status: 'online',
      providers: expect.arrayContaining([expect.objectContaining({ providerId: 'opencode', binaryPath: binary })]),
    }), { timeout: 5000 })
    expect((await runtime.providerRuntimes(false, { id: 'opencode' })).providers).toMatchObject([{ id: 'opencode', state: 'missing' }])
    const trigger = feishu('901', '@bot 请检查首页的中文标题')
    runtime.receive(trigger)
    await runtime.idle()
    const accepted = await route({ kind: 'accept', trigger_id: trigger.id, title: '检查中文标题', worktree_name: 'check-title',
      acknowledgement: '收到，检查标题。', acceptance_criteria: ['标题正确'] })
    await runtime.idle()
    const id = (accepted.ticket as { ticket_id: string }).ticket_id
    const ticket = () => store.tickets.get(id)!
    const attempt = store.execution.listAttemptsForTicket(id)[0]
    assert(attempt, JSON.stringify(ticket().assignments))
    expect(attempt.scope).toMatchObject({ profileId: 'remote-acp', controllerId: runtime.masterId,
      nodeId, ticketId: id, assignmentId: ticket().assignments[0]!.id })
    expect(attempt.startSpec?.runtimeOptions).toEqual({})
    expect(subprocess.spawn).not.toHaveBeenCalledWith(expect.objectContaining({ argv: expect.arrayContaining(['local-prepare-must-not-run']) }))
    const gateway = new RemoteExecutionGateway(remoteRegistry, nodeId)
    const payloads = await vi.waitUntil(async () => {
      const { events } = await gateway.readEvents(attempt, 0, 100)
      if (events.some(e => e.payload.kind === 'attempt.terminal' || e.payload.kind === 'turn.ended')) return events.map(e => e.payload)
    }, { timeout: 15_000, interval: 200 })
    expect(payloads.find(p => p.kind === 'attempt.terminal')).toBeUndefined()
    expect(payloads).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'turn.ended', status: 'completed' }),
      expect.objectContaining({ kind: 'input.evidence', receipt: expect.objectContaining({ evidence: 'consumed' }) }),
      expect.objectContaining({ kind: 'result.candidate', content: [{ kind: 'text', text: '候选结果，等待审查' }] }),
    ]))
    await vi.waitFor(async () => expect(await gateway.inspect(attempt)).toMatchObject({ state: 'idle', ownedWork: 'confirmed-stopped' }))
    const execution = JSON.parse(readFileSync(trace, 'utf8'))
    expect(execution).toMatchObject({ args: ['acp'], cwd: expect.stringContaining(join(stateDir, 'work-by-owner')), actual: execution.cwd,
      resource: `ticket/${id}/coverage`, seen: true, report: { reported: true, coverage_revision: 2 },
      tools: expect.arrayContaining(['orchestrator_read', 'orchestrator_report', 'publish_artifact']),
    })
    expect(execution.tools).not.toContain('run_skill_command')
    expect(execution.tools).not.toContain('skill_env')
    await vi.waitFor(() => expect(store.execution.getAttempt(attempt.attemptId)?.observation.state).toBe('idle'), { timeout: 5000 })
    expect(ticket()).toMatchObject({
      assignments: [{ report: { state: 'ready', summary: '标题已核对' } }], review: { state: 'pending' },
      coverage: { revision: 2, items: [{ requirement: '标题正确', status: 'done', evidence: '首页标题为「工作台」' }] },
    })
    expect(ticket().ended).toBeUndefined()
  } finally {
    vi.unstubAllEnvs()
    try { await panel?.stop() } finally { await host.stop() }
  }
}, 35_000)
