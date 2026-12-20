import { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import type { AgentModelTestCapability, AgentModelTestResult } from '../src/shared/agent-model-test.js'
import type { AgentAuthTerminalCapability } from '../src/shared/agent-auth-terminal.js'
import type { ExecutionHubProvider, LocalAgentProbeOutcome } from '../src/shared/types.js'
import type { AgentRuntimeRegistry } from '../src/server/services/local-agents/registry.js'

const nodeId = 'model-test-worker'
const initialIncarnation = 'initial-instance'
const managerSession = 'pm-token=test-manager-session'
const provider: ExecutionHubProvider = {
  providerId: 'codex', adapterVersion: '1.0.0',
  probe: {
    runtimeId: 'test-codex', state: 'available', adapterVersion: '1.0.0', configDigest: 'test',
    authentication: 'known-valid', checkedAt: '2026-01-01T00:00:00.000Z',
    capabilities: {
      inputModes: ['next-turn'], inputEvidence: [], resume: ['none'], reattach: false,
      cancellation: 'process-tree', toolBridges: [], images: [], promptUpdate: 'next-turn',
      background: 'none', subagents: 'none', usage: [],
    },
  },
}
const capability: AgentModelTestCapability = { version: 1, providers: [{ providerId: 'codex', modelOverride: true }] }
const authCapability: AgentAuthTerminalCapability = { version: 1, providers: [{ providerId: 'codex', credentialCompatibility: 'conflicts' }] }
const passed: AgentModelTestResult = {
  providerId: 'codex', model: 'test-model', modelSource: 'override', durationMs: 42, status: 'passed', output: 'test reply',
}

interface RpcFrame { jsonrpc?: string; id?: string; method?: string; params?: unknown; result?: unknown }
interface ModelTestHttpOptions {
  body?: object
  credentialId?: string
  incarnation?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

async function testHub() {
  const stateDir = mkdtempSync(join(tmpdir(), 'manager-hub-model-test-'))
  vi.resetModules()
  vi.stubEnv('SUPERAGENT_MANAGER_HUB_STATE_FILE', join(stateDir, 'hub.json'))
  const [{ ExecutionHub, routeExecutionHub }, { createHubClient }] = await Promise.all([
    import('../src/server/services/execution-hub/hub.js'), import('../src/server/services/execution-hub/store.js'),
  ])
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    const handled = await routeExecutionHub(request, response, url, hub, {
      managerAuthorized: request.headers.cookie === managerSession,
      readBody: async (req, limit = 1024 * 1024) => {
        let data = ''
        for await (const chunk of req) {
          data += chunk.toString()
          if (Buffer.byteLength(data) > limit) throw new Error('Request is too large')
        }
        return JSON.parse(data)
      },
      json: (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)),
    })
    if (!handled) response.writeHead(404).end()
  })
  const hub = new ExecutionHub(server)
  const sockets: WebSocket[] = []
  const close = async () => {
    for (const socket of sockets) socket.terminate()
    hub.close()
    const stopped = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await stopped
    vi.unstubAllEnvs()
    rmSync(stateDir, { recursive: true, force: true })
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Hub test listener did not start')
    const base = `http://127.0.0.1:${addr.port}`
    const executor = createHubClient({ name: 'executor', type: 'executor' })
    const other = createHubClient({ name: 'other executor', type: 'executor' })
    const controller = createHubClient({ name: 'controller', type: 'superagent' })

    async function register(incarnation = initialIncarnation, agentModelTest: unknown = capability, agentAuthTerminal?: unknown) {
      const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws/execution-hub/node', ['dsh-agent-v1', `bearer.${executor.token}`])
      sockets.push(socket)
      const inbox: RpcFrame[] = []
      socket.on('message', data => inbox.push(JSON.parse(data.toString())))
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      const send = (frame: object) => socket.send(JSON.stringify({ jsonrpc: '2.0', ...frame }))
      const receive = () => vi.waitFor(() => {
        expect(inbox.length).toBeGreaterThan(0)
        return inbox.shift()!
      }, { timeout: 2000 })
      send({ id: 'register', method: 'hub.register', params: {
        version: 2, nodeId, nodeIncarnation: incarnation, hostname: 'fake-node', platform: 'linux', arch: 'x64',
        agentHostVersion: 'fixture', providers: [provider], agentModelTest,
        ...(agentAuthTerminal !== undefined ? { agentAuthTerminal } : {}),
      } })
      const ack = await receive()
      expect(ack).toMatchObject({ jsonrpc: '2.0', id: 'register', result: { version: 2 } })
      return { socket, send, receive, inbox, ack }
    }

    async function request({ body = {}, credentialId = executor.id, incarnation = initialIncarnation,
      headers = { cookie: managerSession }, signal }: ModelTestHttpOptions = {}) {
      const url = new URL(`/api/execution-hub/nodes/${nodeId}/agents/codex/model-test`, base)
      url.searchParams.set('executorClientId', credentialId)
      url.searchParams.set('nodeIncarnation', incarnation)
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body), signal })
      return { status: response.status, body: await response.json() }
    }

    return { hub, other, controller, executor, server, base, register, request, close }
  } catch (error) {
    await close()
    throw error
  }
}

it('只协商有效的模型测试能力，且仅向 SuperAgent Studio 管理列表展示', async () => {
  const fixture = await testHub()
  try {
    const invalid = await fixture.register(initialIncarnation, { version: 1, providers: [{ providerId: 'unknown-worker', modelOverride: true }] })
    expect(invalid.ack.result).not.toHaveProperty('agentModelTestVersion')
    expect(await fixture.request()).toMatchObject({ status: 409, body: { code: 'unsupportedProvider' } })
    expect(invalid.inbox).toEqual([])

    const ready = await fixture.register('supported-instance')
    expect(ready.ack.result).toEqual({ version: 2, agentModelTestVersion: 1 })
    expect(fixture.hub.listManagementNodes()).toMatchObject([{ nodeConnected: true, node: { agentModelTest: capability } }])
    expect(fixture.hub.discoverNodes(fixture.controller.token)[0]?.node).not.toHaveProperty('agentModelTest')

    const fixedModel = await fixture.register('fixed-model', { version: 1, providers: [{ providerId: 'codex', modelOverride: false }] })
    expect(await fixture.request({ incarnation: 'fixed-model', body: { model: 'any-model' } })).toMatchObject({
      status: 400, body: { code: 'modelOverrideUnsupported' },
    })
    expect(fixedModel.inbox).toEqual([])
  } finally { await fixture.close() }
})

it('只向SuperAgent Studio开放受支持的远程登录会话，并将输入输出绑定到节点身份和会话ID', async () => {
  const fixture = await testHub()
  try {
    const registered = await fixture.register('auth-node-instance', capability, authCapability)
    expect(registered.ack.result).toMatchObject({ agentAuthTerminalVersion: 1 })
    expect(fixture.hub.listManagementNodes()).toMatchObject([{ node: { agentAuthTerminal: authCapability } }])
    expect(fixture.hub.discoverNodes(fixture.controller.token)[0]?.node).not.toHaveProperty('agentAuthTerminal')

    const sessionId = '00000000-0000-4000-8000-000000000001'
    const events: unknown[] = []
    const opened = fixture.hub.openAgentAuthTerminal(nodeId, fixture.executor.id, 'auth-node-instance', 'codex', sessionId,
      event => events.push(event), new AbortController().signal)
    const start = await registered.receive()
    expect(start).toEqual({ jsonrpc: '2.0', id: expect.any(String), method: 'node.agentAuthTerminal.start', params: { sessionId, providerId: 'codex' } })
    registered.send({ id: start.id, result: { sessionId, instructions: '在这里登录' } })
    const terminal = await opened

    registered.send({ method: 'node.agentAuthTerminal.event', params: { sessionId, type: 'output', data: 'login prompt' } })
    await vi.waitFor(() => expect(events).toEqual([{ type: 'output', data: 'login prompt' }]))
    terminal.input('secret\r')
    expect(await registered.receive()).toEqual({ jsonrpc: '2.0', method: 'hub.agentAuthTerminal.input', params: { sessionId, data: 'secret\r' } })
    terminal.resize(120, 40)
    expect(await registered.receive()).toEqual({ jsonrpc: '2.0', method: 'hub.agentAuthTerminal.resize', params: { sessionId, cols: 120, rows: 40 } })
    terminal.close('finished')
    expect(await registered.receive()).toEqual({ jsonrpc: '2.0', method: 'hub.agentAuthTerminal.close', params: { sessionId, reason: 'finished' } })
  } finally { await fixture.close() }
})

it('拒绝身份已更换或未声明的远程CLI登录', async () => {
  const fixture = await testHub()
  try {
    const node = await fixture.register('first-instance', capability, authCapability)
    await expect(fixture.hub.openAgentAuthTerminal(nodeId, fixture.other.id, 'first-instance', 'codex',
      '00000000-0000-4000-8000-000000000002', () => {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'nodeChanged' })
    await expect(fixture.hub.openAgentAuthTerminal(nodeId, fixture.executor.id, 'first-instance', 'gemini',
      '00000000-0000-4000-8000-000000000002', () => {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'unsupportedProvider' })
    expect(node.inbox).toEqual([])
  } finally { await fixture.close() }
})

it('远程登录终端WebSocket在同源SuperAgent Studio会话下转发终端帧', async () => {
  const fixture = await testHub()
  const { createRemoteAgentAuthTerminalManager } = await import('../src/server/services/execution-hub/auth-terminal.js')
  const terminals = createRemoteAgentAuthTerminalManager(fixture.server, fixture.hub, {
    isAuthenticated: request => request.headers.cookie === managerSession,
  })
  let node: Awaited<ReturnType<typeof fixture.register>> | undefined
  let client: WebSocket | undefined
  try {
    node = await fixture.register('terminal-instance', capability, authCapability)
    const url = new URL(`/ws/remote-agent-auth/${nodeId}/codex`, fixture.base.replace('http:', 'ws:'))
    url.searchParams.set('executorClientId', fixture.executor.id)
    url.searchParams.set('nodeIncarnation', 'terminal-instance')
    client = new WebSocket(url, { headers: { Cookie: managerSession, Origin: fixture.base } })
    client.on('error', () => {})
    const authRequest = await node.receive()
    expect(authRequest).toMatchObject({ method: 'node.agentAuthTerminal.start', params: { providerId: 'codex' } })
    node.send({ id: authRequest.id, result: { sessionId: authRequest.params && (authRequest.params as { sessionId: string }).sessionId, instructions: 'CLI 登录说明' } })
    const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
      client!.on('message', data => {
        const value = JSON.parse(data.toString()) as Record<string, unknown>
        if (value.type === 'ready') resolve(value)
        if (value.type === 'error') reject(new Error(String(value.message)))
      })
      client!.once('error', reject)
    })
    expect(ready).toMatchObject({ type: 'ready', instructions: 'CLI 登录说明' })
    client.send(JSON.stringify({ type: 'input', data: 'login\r' }))
    const input = await node.receive()
    expect(input).toMatchObject({ method: 'hub.agentAuthTerminal.input', params: { data: 'login\r' } })
    const sessionId = (input.params as { sessionId: string }).sessionId
    node.send({ method: 'node.agentAuthTerminal.event', params: { sessionId, type: 'output', data: 'OAuth URL' } })
    const output = await new Promise<Record<string, unknown>>(resolve => {
      client!.once('message', data => resolve(JSON.parse(data.toString()) as Record<string, unknown>))
    })
    expect(output).toEqual({ type: 'output', data: 'OAuth URL' })
    node.send({ method: 'node.agentAuthTerminal.event', params: { sessionId, type: 'error', message: 'PTY process ended' } })
    const terminalError = await new Promise<Record<string, unknown>>(resolve => {
      client!.once('message', data => resolve(JSON.parse(data.toString()) as Record<string, unknown>))
    })
    expect(terminalError).toEqual({ type: 'error', message: 'PTY process ended' })
    await new Promise<void>(resolve => client!.once('close', () => resolve()))
    expect(await node.receive()).toMatchObject({ method: 'hub.agentAuthTerminal.close', params: { sessionId, reason: 'PTY process ended' } })
  } finally {
    terminals.close()
    client?.terminate()
    await fixture.close()
  }
})

it('登录CLI在SuperAgent Studio建立WebSocket之前退出时会关闭远端会话', async () => {
  const fixture = await testHub()
  const { createRemoteAgentAuthTerminalManager } = await import('../src/server/services/execution-hub/auth-terminal.js')
  const terminals = createRemoteAgentAuthTerminalManager(fixture.server, fixture.hub, {
    isAuthenticated: request => request.headers.cookie === managerSession,
  })
  let node: Awaited<ReturnType<typeof fixture.register>> | undefined
  let client: WebSocket | undefined
  try {
    node = await fixture.register('early-exit-instance', capability, authCapability)
    const url = new URL(`/ws/remote-agent-auth/${nodeId}/codex`, fixture.base.replace('http:', 'ws:'))
    url.searchParams.set('executorClientId', fixture.executor.id)
    url.searchParams.set('nodeIncarnation', 'early-exit-instance')
    client = new WebSocket(url, { headers: { Cookie: managerSession, Origin: fixture.base } })
    client.on('error', () => {})
    const start = await node.receive()
    const sessionId = (start.params as { sessionId: string }).sessionId
    node.send({ method: 'node.agentAuthTerminal.event', params: { sessionId, type: 'exit', exitCode: 1, signal: 0 } })
    node.send({ id: start.id, result: { sessionId, instructions: 'CLI 登录说明' } })
    const events = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const received: Record<string, unknown>[] = []
      client!.on('message', data => received.push(JSON.parse(data.toString()) as Record<string, unknown>))
      client!.once('close', () => resolve(received))
      client!.once('error', reject)
    })
    expect(events).toEqual([
      { type: 'ready', instructions: 'CLI 登录说明', cols: 100, rows: 30 },
      { type: 'exit', exitCode: 1, signal: 0 },
    ])
    expect(await node.receive()).toMatchObject({ method: 'hub.agentAuthTerminal.close', params: { sessionId, reason: 'CLI exited' } })
  } finally {
    terminals.close()
    client?.terminate()
    await fixture.close()
  }
})

it('模型测试要求 SuperAgent Studio 登录，节点重连后拒绝过期的身份', async () => {
  const fixture = await testHub()
  try {
    const current = await fixture.register()
    const unauthorizedHeaders: Record<string, string>[] = [{}, { authorization: `Bearer ${fixture.controller.token}` }]
    for (const headers of unauthorizedHeaders) {
      expect(await fixture.request({ headers })).toMatchObject({ status: 401, body: { code: 'unauthorized' } })
    }
    expect(await fixture.request({ credentialId: fixture.other.id })).toMatchObject({ status: 409, body: { code: 'nodeChanged' } })
    expect(current.inbox).toEqual([])

    const replacement = await fixture.register('replacement-instance')
    expect(await fixture.request()).toMatchObject({ status: 409, body: { code: 'nodeChanged' } })
    expect(replacement.inbox).toEqual([])
  } finally { await fixture.close() }
})

it('经节点注册连接转发模型测试参数并返回经校验的结果', async () => {
  const fixture = await testHub()
  try {
    const node = await fixture.register()
    const response = fixture.request({ body: { model: ' test-model ', sample: 'reasoning' } })
    const rpc = await node.receive()
    expect(rpc).toEqual({ jsonrpc: '2.0', id: expect.any(String), method: 'node.agentModelTest.run',
      params: { providerId: 'codex', model: 'test-model', sample: 'reasoning' } })
    node.send({ id: rpc.id, result: passed })
    expect(await response).toEqual({ status: 200, body: passed })

    const failure = fixture.request()
    const next = await node.receive()
    expect(next.params).toEqual({ providerId: 'codex', sample: 'reply' })
    const rawError = 'private diagnostic from fake node'
    node.send({ id: next.id, result: { ...passed, status: 'failed', error: { code: 'networkError', message: rawError } } })
    const rejected = await failure
    expect(rejected).toMatchObject({ status: 200, body: { status: 'failed', error: { code: 'networkError' } } })
    expect(JSON.stringify(rejected)).not.toContain(rawError)
    expect(rejected.body).not.toHaveProperty('output')
  } finally { await fixture.close() }
})

it('HTTP 请求断开后向同一个节点发送原请求编号的取消消息，后续请求仍可完成', async () => {
  const fixture = await testHub()
  const abort = new AbortController()
  try {
    const node = await fixture.register()
    const response = fixture.request({ signal: abort.signal }).catch((error: unknown) => error)
    const pending = await node.receive()
    expect(pending).toMatchObject({ id: expect.any(String), method: 'node.agentModelTest.run' })
    abort.abort()
    expect(await response).toMatchObject({ name: 'AbortError' })
    expect(await node.receive()).toEqual({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id: pending.id } })

    const followUp = fixture.request({ body: { model: 'test-model' } })
    const next = await node.receive()
    expect(next.id).not.toBe(pending.id)
    node.send({ id: pending.id, result: { ...passed, output: 'late result' } })
    node.send({ id: next.id, result: passed })
    expect(await followUp).toEqual({ status: 200, body: passed })
  } finally {
    abort.abort()
    await fixture.close()
  }
})

it('本机能力探测只读，测试使用受管 CLI 路径和执行默认值', async () => {
  vi.resetModules()
  const [exec, runtime] = await Promise.all([
    import('../src/server/infra/exec.js'), import('../src/server/infra/runtime.js'),
  ])
  const probe = vi.spyOn(exec, 'run').mockResolvedValue({ ok: true, code: 0, stdout: JSON.stringify(capability), stderr: '' })
  vi.spyOn(exec, 'proxyEnv').mockReturnValue({})
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr })
  const spawn = vi.spyOn(runtime, 'rtSpawn').mockReturnValue(child)
  const modelTestRuntime = vi.fn<AgentRuntimeRegistry['modelTestRuntime']>().mockResolvedValue({
    binary: '/fixture/codex/bin/codex', pathDirs: ['/fixture/node/bin'],
    env: { FIXTURE_CREDENTIAL: 'dummy-value' }, defaults: { model: 'saved-model' },
  })
  const registry = { modelTestRuntime } as unknown as AgentRuntimeRegistry
  try {
    const { testLocalAgentModel, withLocalModelTestCapability } = await import('../src/server/services/local-agents/model-test.js')
    const installed = { id: 'codex', available: true } as LocalAgentProbeOutcome
    expect(await withLocalModelTestCapability(installed)).toEqual({ ...installed, agentModelTest: { modelOverride: true } })
    expect(installed).not.toHaveProperty('agentModelTest')
    expect(probe).toHaveBeenCalledWith(expect.any(String), [expect.stringMatching(/\/bundles\/dsh-superagent\/agent-host\/lib\/agent-host\.js$/), 'model-test', '--capabilities'],
      expect.any(Number), {}, undefined, expect.any(Number))
    expect(spawn).not.toHaveBeenCalled()
    await expect(testLocalAgentModel(registry, 'gemini', {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'unsupportedProvider' })
    expect(modelTestRuntime).not.toHaveBeenCalled()

    let invocation: unknown
    stdin.once('data', data => {
      invocation = JSON.parse(data.toString())
      stdout.end(JSON.stringify(passed))
      queueMicrotask(() => child.emit('close', 0))
    })
    await expect(testLocalAgentModel(registry, 'codex', { model: 'test-model', sample: 'reply' }, new AbortController().signal)).resolves.toEqual(passed)
    expect(modelTestRuntime).toHaveBeenCalledOnce()
    expect(modelTestRuntime).toHaveBeenCalledWith('codex')
    expect(spawn).toHaveBeenCalledWith(expect.any(String), [expect.stringMatching(/\/bundles\/dsh-superagent\/agent-host\/lib\/agent-host\.js$/), 'model-test'], {
      env: { ...exec.RUNTIME_BASE_ENV, HOME: runtime.RUNTIME_HOME },
    })
    expect(invocation).toEqual({
      request: { providerId: 'codex', model: 'test-model', sample: 'reply' },
      binary: '/fixture/codex/bin/codex', executionDefaults: { model: 'saved-model' },
      environment: { FIXTURE_CREDENTIAL: 'dummy-value', PATH: expect.stringMatching(/^\/fixture\/codex\/bin:\/fixture\/node\/bin:/) },
    })
  } finally {
    stdin.destroy(); stdout.destroy(); stderr.destroy()
    vi.restoreAllMocks()
  }
})
