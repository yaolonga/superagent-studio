import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import type { ExecutionHubProvider } from '../src/shared/types.js'

const dir = mkdtempSync(join(tmpdir(), 'dsh-execution-hub-'))
const stateFile = join(dir, 'hub.json')
vi.stubEnv('SUPERAGENT_MANAGER_HUB_STATE_FILE', stateFile)
const { createHubClient, authenticateHubToken } = await import('../src/server/services/execution-hub/store.js')
const { ExecutionHub, routeExecutionHub } = await import('../src/server/services/execution-hub/hub.js')
const { listHubConnectionAddresses } = await import('../src/server/services/execution-hub/connection-addresses.js')
const connect = (url: string, token: string) => new Promise<WebSocket>((resolve, reject) => {
  const ws = new WebSocket(url, ['dsh-agent-v1', `bearer.${token}`])
  ws.once('open', () => resolve(ws)); ws.once('error', reject)
})
const receive = (ws: WebSocket) => new Promise<{ data: Buffer; binary: boolean }>(resolve =>
  ws.once('message', (data, binary) => resolve({ data: Buffer.from(data as Buffer), binary })))
const identity = { nodeId: 'worker-a', nodeIncarnation: 'inc-1', controlPlaneIncarnation: 'control-1' }
const nodeRegistration = {
  version: 2, nodeId: identity.nodeId, nodeIncarnation: identity.nodeIncarnation,
  hostname: 'build-host', platform: 'linux', arch: 'x64', agentHostVersion: '1.2.3', stateDir: '/var/lib/agent-host', providers: [],
}
const providerSnapshot: ExecutionHubProvider = {
  providerId: 'codex', adapterVersion: '1.0.0', binaryPath: '/usr/bin/codex', source: 'system-path',
  defaultModel: 'gpt-5-codex', models: [{ slug: 'gpt-5-codex', supportedReasoningLevels: ['medium', 'high'] }],
  probe: {
    runtimeId: 'codex-default', state: 'available', adapterVersion: '1.0.0', configDigest: 'remote-default',
    authentication: 'known-valid', checkedAt: '2026-01-01T00:00:00.000Z',
    capabilities: {
      inputModes: ['next-turn'], inputEvidence: ['host-queued', 'process-started', 'turn-observed', 'consumed'],
      resume: ['native-session', 'host-context'], reattach: false, cancellation: 'process-tree', toolBridges: ['mcp'],
      images: ['local-file'], promptUpdate: 'next-turn', background: 'none', subagents: 'uncontrolled', usage: ['tokens'],
    },
  },
}

async function withTestHub(run: (hub: InstanceType<typeof ExecutionHub>, root: string) => Promise<void>) {
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    routeExecutionHub(request, response, url, hub, {
      readBody: async () => ({ type: 'executor', name: 'test' }),
      json: (res, status, body) => res.writeHead(status).end(JSON.stringify(body)),
    })
  })
  const hub = new ExecutionHub(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No test server address')
    await run(hub, `ws://127.0.0.1:${address.port}/ws/execution-hub`)
  } finally {
    hub.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

beforeEach(() => mkdirSync(dir, { recursive: true }))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('损坏或不支持的状态文件不会被创建和撤销操作覆盖，恢复后可以重新连接', async () => {
  const client = createHubClient({ name: 'worker', type: 'executor' })
  const valid = readFileSync(stateFile, 'utf8')
  await withTestHub(async (hub, root) => {
    const api = new URL('/api/execution-hub', root.replace('ws:', 'http:')).href
    for (const content of [
      '{', JSON.stringify({ version: 0, clients: [] }), JSON.stringify({ version: 1, clients: {} }),
      JSON.stringify({ version: 1, clients: [null] }), JSON.stringify({ version: 1, clients: [client, client] }),
      JSON.stringify({ version: 1, clients: [{ ...client, token: 42 }] }),
    ]) {
      writeFileSync(stateFile, content)
      for (const [suffix, method] of [['', 'GET'], ['/clients', 'POST'], [`/clients/${client.id}/revoke`, 'POST'], ['/nodes', 'GET']]) {
        const result = await fetch(api + suffix, { method, headers: { authorization: `Bearer ${client.token}` } })
        expect(result.status).toBe(503)
        const message = await result.text()
        expect(message).toContain('Hub 状态文件')
        expect(message).not.toContain(client.token)
      }
      await expect(connect(`${root}/node`, client.token)).rejects.toThrow('503')
      expect(readFileSync(stateFile, 'utf8')).toBe(content)
    }
    writeFileSync(stateFile, valid)
    const socket = await connect(`${root}/node`, client.token)
    const ack = receive(socket)
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 'register', method: 'hub.register', params: nodeRegistration }))
    await ack
    expect(hub.listNodes()).toMatchObject([{ executorClientId: client.id }])
  })
})

it('creates named role-scoped clients with reusable tokens and revocation', () => {
  const executor = createHubClient({ name: 'worker-a', type: 'executor', token: 'executor-test-token-0001' })
  const controller = createHubClient({ name: 'sa-prod', type: 'superagent', token: 'superagent-test-token-001' })
  expect(executor).toMatchObject({ name: 'worker-a', type: 'executor', token: 'executor-test-token-0001' })
  expect(authenticateHubToken(executor.token, 'executor')?.id).toBe(executor.id)
  expect(authenticateHubToken(executor.token, 'superagent')).toBeUndefined()
  expect(authenticateHubToken(controller.token, 'superagent')?.id).toBe(controller.id)
  expect(() => createHubClient({ name: 'duplicate', type: 'executor', token: controller.token })).toThrow('已使用')
  expect(() => createHubClient({ name: 'invalid', type: 'superagent', token: 'not a websocket token' })).toThrow('WebSocket')
})

it('lists normal interface addresses for wildcard listeners and excludes unusable addresses', () => {
  const interfaces = {
    Ethernet: [
      { address: '192.168.1.20', family: 'IPv4', internal: false },
      { address: '169.254.1.2', family: 'IPv4', internal: false },
      { address: '127.0.0.1', family: 'IPv4', internal: true },
      { address: '2001:db8::20', family: 'IPv6', internal: false },
      { address: 'fe80::20', family: 'IPv6', internal: false },
      { address: 'febf::20', family: 'IPv6', internal: false },
    ],
    Loopback: [{ address: '::1', family: 'IPv6', internal: true }],
  } as unknown as ReturnType<typeof import('node:os').networkInterfaces>
  expect(listHubConnectionAddresses('0.0.0.0', 3090, 'ws', interfaces)).toEqual([
    { interfaceName: 'Ethernet', address: '192.168.1.20', url: 'ws://192.168.1.20:3090' },
  ])
  expect(listHubConnectionAddresses('::', 3090, 'ws', interfaces)).toEqual([
    { interfaceName: 'Ethernet', address: '192.168.1.20', url: 'ws://192.168.1.20:3090' },
    { interfaceName: 'Ethernet', address: '2001:db8::20', url: 'ws://[2001:db8::20]:3090' },
  ])
  expect(listHubConnectionAddresses('127.0.0.1', 3090, 'ws', interfaces)).toMatchObject([{ url: 'ws://127.0.0.1:3090' }])
  expect(listHubConnectionAddresses('::1', 3090, 'ws', interfaces)).toMatchObject([{ url: 'ws://[::1]:3090' }])
  expect(listHubConnectionAddresses('manager.test', 3090, 'wss', interfaces)).toMatchObject([{ url: 'wss://manager.test:3090' }])
  expect(listHubConnectionAddresses('192.168.1.9', 3090, 'wss', interfaces)).toEqual([
    { interfaceName: '已配置地址', address: '192.168.1.9', url: 'wss://192.168.1.9:3090' },
  ])
})

it('只公开注册快照中的约定字段，拒绝旧格式和无效的智能体数据且保留原连接', async () => {
  await withTestHub(async (hub, root) => {
    const executor = createHubClient({ name: 'worker', type: 'executor' })
    const controller = createHubClient({ name: 'controller', type: 'superagent' })
    const request = (params: object) => JSON.stringify({ jsonrpc: '2.0', id: 'register', method: 'hub.register', params })
    const online = await connect(`${root}/node`, executor.token)
    const ack = receive(online)
    const configuration = { model: true, sandbox: ['cli-default', 'enabled', 'disabled'],
      approvalMode: ['cli-default', 'default', 'auto_edit', 'yolo', 'plan'] }
    const plugin = { ...providerSnapshot, providerId: 'new-cli', configuration: { ...configuration, internal: 'private' }, internal: 'private' }
    online.send(request({ ...nodeRegistration, activeAttempts: [{ attemptId: 'private' }], providers: [plugin] }))
    await ack
    const snapshot = hub.discoverNodes(controller.token)[0].node
    expect(snapshot.providers).toEqual([{ ...providerSnapshot, providerId: 'new-cli', configuration }])
    expect(snapshot).not.toHaveProperty('activeAttemptCount')
    expect(snapshot).not.toHaveProperty('activeAttempts')
    for (const providers of [
      undefined, 'codex', ['codex'], [{ name: 'codex' }], [providerSnapshot, providerSnapshot],
      [{ ...providerSnapshot, models: [{ slug: {} }] }],
      [{ ...providerSnapshot, configuration: { model: true, sandbox: 'all', approvalMode: [] } }],
      [{ ...providerSnapshot, probe: { ...providerSnapshot.probe, capabilities: {} } }],
    ]) {
      const socket = await connect(`${root}/node`, executor.token)
      const closed = new Promise<number>(resolve => socket.once('close', resolve))
      socket.send(request({ ...nodeRegistration, providers }))
      expect(await closed).toBe(4002)
    }
    expect(hub.listNodes()).toMatchObject([{ nodeConnected: true, node: snapshot }])
    expect(online.readyState).toBe(WebSocket.OPEN)
  })
})

it('撤销执行器立即关闭该凭据下所有待注册连接，迟到的注册不能生效', async () => {
  await withTestHub(async (hub, root) => {
    const executor = createHubClient({ name: 'revoked', type: 'executor' })
    const other = createHubClient({ name: 'other', type: 'executor' })
    const pending = await connect(`${root}/node`, executor.token)
    const late = await connect(`${root}/node`, executor.token)
    const unaffected = await connect(`${root}/node`, other.token)
    const register = JSON.stringify({ jsonrpc: '2.0', id: 'register', method: 'hub.register', params: nodeRegistration })
    const acknowledgement = vi.fn()
    late.on('message', acknowledgement)
    expect(hub.revokeClient(executor.id)).toBe(true)
    late.send(register)
    await vi.waitFor(() => {
      expect(pending.readyState).toBe(WebSocket.CLOSED)
      expect(late.readyState).toBe(WebSocket.CLOSED)
    })
    expect(acknowledgement).not.toHaveBeenCalled()
    expect(hub.listNodes()).toEqual([])
    const registration = receive(unaffected)
    unaffected.send(register)
    expect(JSON.parse((await registration).data.toString())).toMatchObject({ id: 'register', result: { version: 2 } })
    expect(hub.listNodes()).toMatchObject([{ executorClientId: other.id }])
  })
})

it('hub.bound 身份缺失或与本次注册不符时关闭该通道，保留节点并允许重新绑定', async () => {
  await withTestHub(async (hub, root) => {
    const executor = createHubClient({ name: 'worker-a', type: 'executor' })
    const owner = createHubClient({ name: 'controller', type: 'superagent' })
    const node = await connect(`${root}/node`, executor.token)
    const registration = receive(node)
    node.send(JSON.stringify({ jsonrpc: '2.0', id: 'register', method: 'hub.register', params: nodeRegistration }))
    await registration
    const attach = async () => {
      const controller = await connect(`${root}/controller?nodeId=worker-a`, owner.token)
      const attached = receive(node)
      controller.send(JSON.stringify({ jsonrpc: '2.0', method: 'hub.ready', params: { nodeId: 'worker-a', version: 2 } }))
      const { params } = JSON.parse((await attached).data.toString())
      const relay = await connect(`${root}/channel?nodeId=worker-a&channelId=${params.channelId}`, executor.token)
      return { controller, relay }
    }
    for (const params of [
      { nodeId: 'worker-a' },
      { ...identity, nodeId: 'another-node' },
      { ...identity, nodeIncarnation: 'inc-previous' },
      { ...identity, controlPlaneIncarnation: '  ' },
    ]) {
      const { controller, relay } = await attach()
      const received = vi.fn()
      controller.on('message', received)
      relay.send(JSON.stringify({ jsonrpc: '2.0', method: 'hub.bound', params }))
      await vi.waitFor(() => {
        expect(controller.readyState).toBe(WebSocket.CLOSED)
        expect(relay.readyState).toBe(WebSocket.CLOSED)
      })
      expect(received).not.toHaveBeenCalled()
      expect(hub.attached('worker-a', owner.id)).toBe(false)
      expect(hub.listNodes()).toMatchObject([{ nodeConnected: true, controllerConnected: false }])
    }
    const { controller, relay } = await attach()
    const bound = receive(controller)
    relay.send(JSON.stringify({ jsonrpc: '2.0', method: 'hub.bound', params: identity }))
    expect(JSON.parse((await bound).data.toString())).toMatchObject({ method: 'hub.bound', params: identity })
    expect(hub.attached('worker-a', owner.id)).toBe(true)
  })
})

it('registers executor nodes and routes JSON-RPC and binary traffic through per-client credentials', async () => {
  const executor = createHubClient({ name: 'worker-a', type: 'executor', token: 'executor-test-token-0001' })
  const superagent = createHubClient({ name: 'sa-prod', type: 'superagent', token: 'superagent-test-token-001' })
  const server = createServer()
  const hub = new ExecutionHub(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test server address')
  const root = `ws://127.0.0.1:${address.port}`
  const node = await connect(`${root}/ws/execution-hub/node`, executor.token)
  const registration = receive(node)
  node.send(JSON.stringify({ jsonrpc: '2.0', id: 'register', method: 'hub.register', params: {
    ...nodeRegistration, providers: [providerSnapshot], runningCount: 2, maxConcurrentAttempts: 2,
  } }))
  expect(JSON.parse((await registration).data.toString())).toMatchObject({ id: 'register', result: { version: 2 } })
  expect(hub.listNodes()[0]?.node).toMatchObject({ runningCount: 2, maxConcurrentAttempts: 2 })
  const pong = receive(node)
  node.send(JSON.stringify({ jsonrpc: '2.0', id: 'heartbeat', method: 'hub.ping', params: { runningCount: 0, maxConcurrentAttempts: -1, hostname: 'unexpected' } }))
  expect(JSON.parse((await pong).data.toString())).toMatchObject({ id: 'heartbeat', result: { version: 2 } })
  expect(hub.listNodes()[0]?.node).toMatchObject({ runningCount: 0, maxConcurrentAttempts: 2, hostname: 'build-host' })
  await vi.waitFor(() => expect(hub.listNodes()).toMatchObject([{ nodeId: 'worker-a', nodeConnected: true, node: { nodeIncarnation: 'inc-1', hostname: 'build-host', platform: 'linux', arch: 'x64', agentHostVersion: '1.2.3', stateDir: '/var/lib/agent-host', providers: [providerSnapshot] } }]))
  const attach = async (token: string, profileId?: string) => {
    const controller = await connect(`${root}/ws/execution-hub/controller?nodeId=worker-a`, token)
    const attached = receive(node)
    controller.send(JSON.stringify({ jsonrpc: '2.0', method: 'hub.ready', params: { nodeId: 'worker-a', version: 2, ...(profileId ? { profileId } : {}) } }))
    const { params } = JSON.parse((await attached).data.toString())
    const channel = await connect(`${root}/ws/execution-hub/channel?nodeId=worker-a&channelId=${params.channelId}`, executor.token)
    const bound = receive(controller)
    channel.send(JSON.stringify({ jsonrpc: '2.0', method: 'hub.bound', params: identity }))
    await bound
    return { controller, channel }
  }
  const { controller, channel } = await attach(superagent.token, 'jubenrensheng-workbench')
  try {
    expect(hub.attachedProjects(superagent.id)).toEqual([{ profileId: 'jubenrensheng-workbench', nodeIds: ['worker-a'] }])
    const another = createHubClient({ type: 'superagent', name: 'second' })
    const other = await attach(another.token)
    expect(hub.attachedProjects(another.id)).toEqual([])
    const incoming = receive(channel)
    controller.send(JSON.stringify({ jsonrpc: '2.0', method: 'runtime.probe', params: {} }))
    expect((await incoming).data.toString()).toContain('runtime.probe')
    const binary = receive(controller)
    channel.send(Buffer.from([0, 255, 5]), { binary: true })
    expect(await binary).toMatchObject({ binary: true, data: Buffer.from([0, 255, 5]) })
    expect(hub.discoverNodes(superagent.token)).toMatchObject([{ nodeId: 'worker-a', nodeConnected: true, controllerConnected: true, node: {
      nodeIncarnation: 'inc-1', hostname: 'build-host', platform: 'linux', arch: 'x64', agentHostVersion: '1.2.3', stateDir: '/var/lib/agent-host', providers: [providerSnapshot],
    } }])
    expect(() => hub.discoverNodes(executor.token)).toThrow('无效的 SuperAgent Hub 令牌')
    const second = receive(other.controller)
    other.channel.send(Buffer.from([2]), { binary: true })
    expect((await second).data).toEqual(Buffer.from([2]))
    expect(hub.revokeClient(another.id)).toBe(true)
    await vi.waitFor(() => expect(other.channel.readyState).toBe(WebSocket.CLOSED))
    expect(hub.attached('worker-a', superagent.id)).toBe(true)
    controller.close()
    await vi.waitFor(() => expect(channel.readyState).toBe(WebSocket.CLOSED))
    expect(hub.discoverNodes(superagent.token)).toMatchObject([{ nodeConnected: true, controllerConnected: false }])
    const fresh = await attach(superagent.token)
    node.close()
    await vi.waitFor(() => expect(fresh.controller.readyState).toBe(WebSocket.CLOSED))
    expect(hub.listNodes()).toEqual([])
  } finally {
    node.close(); controller.close(); hub.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
