import { expect, it, vi } from 'vitest'
import type { RemoteTransport } from '../src/execution/contracts/remote-protocol.ts'
import { RemoteNodeRegistry } from '../src/execution/remote/node-registry.ts'
import { createLoopbackTransportPair, JsonRpcPeer } from '../src/execution/remote/json-rpc-peer.ts'
import { HubDiscoveryClient } from '../src/execution/remote/hub-client.ts'

function fakeTransport(): RemoteTransport & { sent: unknown[] } {
  const closeHandlers = new Set<(code?: number, reason?: string) => void>()
  return {
    sent: [],
    send(message) { this.sent.push(message) },
    onMessage() { return () => {} },
    onClose(handler) { closeHandlers.add(handler); return () => closeHandlers.delete(handler) },
    close(code, reason) { for (const handler of closeHandlers) handler(code, reason) },
  }
}

it('discovers nodes, signals Hub readiness, and binds each connection to its node identity', async () => {
  const transport = fakeTransport()
  const provider = { providerId: 'codex', adapterVersion: '1', defaultModel: 'gpt-5-codex', models: [{ slug: 'gpt-5-codex', displayName: 'GPT-5 Codex' }], probe: { runtimeId: 'codex', state: 'available', authentication: 'known-valid', capabilities: { images: [], subagents: 'supported', cancellation: 'supported' }, checkedAt: '2026-01-01T00:00:00.000Z' } }
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ nodes: [{ relayVersion: 2, nodeId: 'worker-a', nodeConnected: true, controllerConnected: false, createdAt: '2026-01-01T00:00:00.000Z', nodeSeenAt: '2026-01-01T00:01:00.000Z', node: { nodeIncarnation: 'inc-1', hostname: 'build-host', platform: 'linux', arch: 'x64', agentHostVersion: '1.2.3', stateDir: '/agent/state', providers: [provider], activeAttemptCount: 0 } }] }), { status: 200 }))
  const connect = vi.fn(async () => transport)
  const bindTransport = vi.fn()
  const client = new HubDiscoveryClient({
    endpointUrl: 'wss://manager.example/ws/execution-hub/controller', token: 'controller-token',
    registry: { bindTransport, getNode: () => undefined, hasDirectBinding: () => false } as unknown as RemoteNodeRegistry,
    pollIntervalMs: 60_000,
    fetcher,
    connect: connect as unknown as typeof import('../src/execution/remote/ws-transport.ts').connectWebSocketTransport,
  })
  client.start()
  try {
    await vi.waitFor(() => expect(bindTransport).toHaveBeenCalledWith(transport, 'worker-a', expect.any(Function)))
    expect(fetcher).toHaveBeenCalledWith(new URL('https://manager.example/api/execution-hub/nodes'), expect.objectContaining({
      headers: { authorization: 'Bearer controller-token' },
    }))
    expect(connect).toHaveBeenCalledWith('wss://manager.example/ws/execution-hub/controller?nodeId=worker-a', 'controller-token')
    expect(transport.sent).toContainEqual({ jsonrpc: '2.0', method: 'hub.ready', params: { nodeId: 'worker-a', version: 2 } })
    expect(client.listInventory()).toEqual([{ nodeId: 'worker-a', controllerConnected: false, status: 'connecting', node: {
      nodeId: 'worker-a', nodeIncarnation: 'inc-1', hostname: 'build-host', platform: 'linux', arch: 'x64', agentHostVersion: '1.2.3', stateDir: '/agent/state',
      status: 'online', connectedAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:01:00.000Z', providers: [provider], activeAttempts: [],
    } }])
  } finally { client.stop() }
})

it('reports incompatible old relays without competing for a connection', async () => {
  const connect = vi.fn()
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ nodes: [{ nodeId: 'worker-a', controllerConnected: true, node: { nodeIncarnation: 'inc-2', hostname: 'busy-host', platform: 'win32', arch: 'x64', agentHostVersion: '2.0.0', providers: [] } }] }), { status: 200 }))
  const client = new HubDiscoveryClient({
    endpointUrl: 'wss://manager.example/ws/execution-hub/controller', token: 'controller-token',
    registry: { hasDirectBinding: () => false } as unknown as RemoteNodeRegistry, pollIntervalMs: 60_000,
    fetcher,
    connect: connect as unknown as typeof import('../src/execution/remote/ws-transport.ts').connectWebSocketTransport,
  })
  client.start()
  try {
    await vi.waitFor(() => expect(client.listInventory()).toEqual([{ nodeId: 'worker-a', controllerConnected: true, status: 'failed', error: expect.stringContaining('协议版本'), node: {
      nodeId: 'worker-a', nodeIncarnation: 'inc-2', hostname: 'busy-host', platform: 'win32', arch: 'x64', agentHostVersion: '2.0.0', status: 'online',
      connectedAt: expect.any(String), lastSeenAt: expect.any(String), providers: [], activeAttempts: [],
    } }]))
    expect(connect).not.toHaveBeenCalled()
  }
  finally { client.stop() }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function discoveryResponse(nodeId = 'worker-a'): Response {
  return new Response(JSON.stringify({ nodes: [{ nodeId, relayVersion: 2, nodeConnected: true, controllerConnected: true }] }))
}

it('keeps an online direct node and does not open a competing Hub route', async () => {
  const connect = vi.fn()
  const getNode = vi.fn(() => ({ status: 'online' }))
  const fetcher = vi.fn(async () => discoveryResponse())
  const client = new HubDiscoveryClient({
    endpointUrl: 'wss://manager.example', token: 'token',
    registry: { getNode, hasDirectBinding: () => false } as unknown as RemoteNodeRegistry, fetcher, connect,
  })
  client.start()
  try {
    await vi.waitFor(() => expect(getNode).toHaveBeenCalledWith('worker-a'))
    expect(connect).not.toHaveBeenCalled()
  } finally { client.stop() }
})

it('skips a pinned direct node while offline and starts attaching after its address is removed', async () => {
  const registry = new RemoteNodeRegistry({ directBindings: { initial: [['worker-a', 'original-url']], save: vi.fn() } })
  const connect = vi.fn(async () => fakeTransport())
  const client = new HubDiscoveryClient({ endpointUrl: 'wss://manager.example', token: 'dummy', registry,
    fetcher: async () => discoveryResponse(), connect, pollIntervalMs: 25 })
  client.start()
  try {
    await vi.waitFor(() => expect(client.listInventory()[0]?.status).toBe('direct'))
    expect(connect).not.toHaveBeenCalled()
    registry.retainDirectClients(new Set())
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
  } finally { client.stop(); registry.closeAll() }
})

it('closes a pending Hub socket if a direct node becomes online while it opens', async () => {
  const pending = deferred<RemoteTransport>()
  const transport = fakeTransport()
  const close = vi.spyOn(transport, 'close')
  const getNode = vi.fn<RemoteNodeRegistry['getNode']>(() => undefined)
  const bindTransport = vi.fn()
  const connect = vi.fn(() => pending.promise)
  const client = new HubDiscoveryClient({
    endpointUrl: 'wss://manager.example', token: 'token',
    registry: { getNode, bindTransport, hasDirectBinding: () => false } as unknown as RemoteNodeRegistry,
    fetcher: vi.fn(async () => discoveryResponse()), connect,
  })
  client.start()
  try {
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
    getNode.mockReturnValue({ status: 'online' } as ReturnType<RemoteNodeRegistry['getNode']>)
    pending.resolve(transport)
    await vi.waitFor(() => expect(close).toHaveBeenCalledWith(1000, 'Node already connected directly'))
    expect(bindTransport).not.toHaveBeenCalled()
    expect(transport.sent).toEqual([])
  } finally { client.stop() }
})

it('closes a socket that finishes opening after stop without binding it', async () => {
  const pending = deferred<RemoteTransport>()
  const transport = fakeTransport()
  const close = vi.spyOn(transport, 'close')
  const bindTransport = vi.fn()
  const connect = vi.fn(() => pending.promise)
  const client = new HubDiscoveryClient({
    endpointUrl: 'wss://manager.example', token: 'token',
    registry: { getNode: () => undefined, bindTransport, hasDirectBinding: () => false } as unknown as RemoteNodeRegistry,
    fetcher: vi.fn(async () => discoveryResponse()), connect,
  })
  client.start()
  await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce())
  client.stop()
  pending.resolve(transport)
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(1000, 'Hub client stopped'))
  expect(bindTransport).not.toHaveBeenCalled()
  expect(client.listInventory()).toEqual([])
})

it('ignores discovery from a previous start and makes repeated start idempotent', async () => {
  const previous = deferred<Response>()
  const transport = fakeTransport()
  const bindTransport = vi.fn()
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => previous.promise)
    .mockImplementation(async () => discoveryResponse('new-worker'))
  const client = new HubDiscoveryClient({
    endpointUrl: 'wss://manager.example', token: 'token', pollIntervalMs: 60_000,
    registry: { getNode: () => undefined, bindTransport, hasDirectBinding: () => false } as unknown as RemoteNodeRegistry,
    fetcher, connect: vi.fn(async () => transport),
  })
  client.start()
  client.start()
  expect(fetcher).toHaveBeenCalledOnce()
  client.stop()
  client.start()
  try {
    await vi.waitFor(() => expect(bindTransport).toHaveBeenCalledWith(transport, 'new-worker', expect.any(Function)))
    previous.resolve(discoveryResponse('old-worker'))
    // Drain the old discovery through response.json(), without waiting for a poll.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(client.listInventory().map(node => node.nodeId)).toEqual(['new-worker'])
    expect(bindTransport).toHaveBeenCalledOnce()
  } finally { client.stop() }
})

it('requires a fresh remote ownership confirmation even when another Profile is already connected', async () => {
  const [control, host] = createLoopbackTransportPair()
  const peer = new JsonRpcPeer(host)
  const registry = new RemoteNodeRegistry({ owner: { controllerId: 'cp', profileId: 'alpha' } })
  const client = new HubDiscoveryClient({ endpointUrl: 'ws://manager.example', token: 'fake', registry,
    fetcher: async () => discoveryResponse(), connect: async () => control })
  client.start()
  try {
    await vi.waitFor(() => expect(client.listInventory()[0]?.status).toBe('connecting'))
    const hello = { nodeId: 'worker-a', nodeIncarnation: 'first', protocolVersion: 1, minSupportedVersion: 1, providers: [], activeAttempts: [] }
    const ack = await peer.request<typeof hello, { controlPlaneIncarnation: string }>('node.hello', hello)
    const incoming = () => {
      const [server, agent] = createLoopbackTransportPair()
      registry.bindTransport(server)
      return new JsonRpcPeer(agent).request('node.hello', { ...hello, nodeIncarnation: 'another' })
    }
    const conflict = { accepted: false, error: { code: 'NODE_IDENTITY_CONFLICT' } }
    await expect(incoming()).resolves.toMatchObject(conflict)
    expect(registry.getPeer('worker-a')).toBeUndefined()
    expect(registry.getNode('worker-a')).toBeUndefined()
    peer.notify('hub.bound', { ...hello, controlPlaneIncarnation: ack.controlPlaneIncarnation })
    await vi.waitFor(() => expect(client.listInventory()[0]?.status).toBe('connected-here'))
    await expect(incoming()).resolves.toMatchObject(conflict)
    expect(registry.getNode('worker-a')?.nodeIncarnation).toBe('first')
    expect(registry.getPeer('worker-a')).toBeDefined()
    peer.close()
    expect(registry.getNode('worker-a')?.status).toBe('offline')
    expect(client.listInventory()[0]?.status).toBe('failed')
    await expect(incoming()).resolves.toMatchObject({ accepted: true })
  } finally { client.stop(); registry.closeAll() }
})

it('surfaces discovery failures and closes a channel with a missing handshake', async () => {
  const registry = new RemoteNodeRegistry()
  const transport = fakeTransport()
  const client = new HubDiscoveryClient({ endpointUrl: 'ws://manager.example', token: 'fake', registry,
    pollIntervalMs: 80, handshakeTimeoutMs: 25, connect: async () => transport,
    fetcher: vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 401 })).mockImplementation(async () => discoveryResponse()) })
  client.start()
  try {
    await vi.waitFor(() => expect(() => client.listInventory()).toThrow('认证失败'), { interval: 5 })
    await vi.waitFor(() => expect(client.listInventory()[0]?.error).toContain('握手超时'))
    expect(registry.listNodes()).toEqual([])
  } finally { client.stop(); registry.closeAll() }
})
