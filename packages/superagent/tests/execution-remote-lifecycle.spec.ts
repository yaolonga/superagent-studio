import { afterEach, expect, it, vi } from 'vitest'
import type { RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import * as websocket from '@superagent-studio/agent-host/remote/ws-transport'
import { HubDiscoveryClient } from '@superagent-studio/agent-host/remote/hub-client'
import { DirectClientPool } from '@superagent-studio/agent-host/remote/direct/client-pool'
import { RemoteHostBridge } from '@superagent-studio/agent-host/remote/host-bridge'
import { RemoteNodeRegistry } from '@superagent-studio/agent-host/remote/node-registry'
import { createLoopbackTransportPair, JsonRpcPeer } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
afterEach(async () => { await host?.stop(); host = undefined; vi.restoreAllMocks() })

function transport() {
  const closeHandlers = new Set<() => void>()
  const result: RemoteTransport = {
    send: vi.fn(), onMessage: () => () => {},
    onClose: handler => { closeHandlers.add(handler); return () => closeHandlers.delete(handler) },
    close: vi.fn(() => { for (const handler of closeHandlers) handler() }),
  }
  return result
}

function configure(flags: { serverEnabled: boolean; clientEnabled: boolean; hubEnabled: boolean }) {
  const runtime = host!.runtime
  const settings = runtime.store.settings()
  runtime.store.saveSettings(SettingsSchema.parse({ ...settings, executor: { ...settings.executor, remoteServer: {
    serverEnabled: flags.serverEnabled, clientEnabled: flags.clientEnabled,
    endpointUrl: 'ws://direct.example/ws/nodes', clientToken: 'direct-token',
    hub: { enabled: flags.hubEnabled, endpointUrl: 'wss://hub.example', token: 'hub-token' },
  } } }))
  return (runtime as unknown as { syncRemoteWsServer(): Promise<void> }).syncRemoteWsServer()
}

it('enables three routes together and stops only the path whose switch changed', async () => {
  host = await startRuntime()
  const serverStart = vi.spyOn(websocket.RemoteWsServer.prototype, 'start').mockResolvedValue({ host: '127.0.0.1', port: 19830 })
  const serverStop = vi.spyOn(websocket.RemoteWsServer.prototype, 'stop').mockResolvedValue()
  const hubStart = vi.spyOn(HubDiscoveryClient.prototype, 'start').mockImplementation(() => {})
  const hubStop = vi.spyOn(HubDiscoveryClient.prototype, 'stop').mockImplementation(() => {})
  const direct = transport()
  const connect = vi.spyOn(websocket, 'connectWebSocketTransport').mockResolvedValue(direct)
  const bind = vi.spyOn(host.runtime.remoteRegistry, 'bindTransport')
  const clear = vi.spyOn(host.runtime.remoteRegistry, 'clear')

  await configure({ serverEnabled: true, clientEnabled: true, hubEnabled: true })
  await vi.waitFor(() => expect(bind.mock.calls[0]?.[0]).toBe(direct))
  expect(connect).toHaveBeenCalledWith('ws://direct.example/ws/nodes', 'direct-token')
  expect(serverStart).toHaveBeenCalledOnce()
  expect(hubStart).toHaveBeenCalledOnce()
  await configure({ serverEnabled: false, clientEnabled: true, hubEnabled: true })
  expect(serverStop).toHaveBeenCalledOnce()
  expect(direct.close).not.toHaveBeenCalled()
  expect(hubStop).not.toHaveBeenCalled()
  await configure({ serverEnabled: false, clientEnabled: true, hubEnabled: false })
  expect(hubStop).toHaveBeenCalledOnce()
  expect(direct.close).not.toHaveBeenCalled()
  expect(connect).toHaveBeenCalledOnce()
  await configure({ serverEnabled: true, clientEnabled: false, hubEnabled: true })
  expect(direct.close).toHaveBeenCalledOnce()
  expect(serverStart).toHaveBeenCalledTimes(2)
  expect(hubStart).toHaveBeenCalledTimes(2)
  expect(clear).not.toHaveBeenCalled()
})

it('never forwards a legacy credential to a new address or binds a socket after removing its row', async () => {
  const registry = new RemoteNodeRegistry()
  const pool = new DirectClientPool(registry, new AbortController().signal)
  const late = transport()
  const bind = vi.spyOn(registry, 'bindTransport')
  let opened!: (socket: RemoteTransport) => void
  const connect = vi.spyOn(websocket, 'connectWebSocketTransport').mockReturnValue(new Promise(resolve => { opened = resolve }))
  const legacy = { clientEnabled: true, endpointUrl: 'ws://old/ws/nodes', clientToken: 'old-token' }
  try {
    pool.sync({ ...legacy, clients: [{ url: 'ws://new/ws/nodes' }] })
    expect(connect).toHaveBeenCalledExactlyOnceWith('ws://new/ws/nodes', undefined)
    pool.sync({ ...legacy, clients: [] })
    opened(late)
    await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce())
    expect(bind).not.toHaveBeenCalled()
    expect(connect).toHaveBeenCalledOnce()
  } finally { pool.stop(); registry.clear() }
})

it.each([true, false])('reserves a pending handshake in either direction (outbound: %s) until disconnect', async firstOutbound => {
  const registry = new RemoteNodeRegistry({ owner: { controllerId: 'controller', profileId: 'project' } })
  const hello = { protocolVersion: 1, minSupportedVersion: 1, directBindingVersion: 1,
    nodeId: 'same-id', nodeIncarnation: 'one', providers: [], activeAttempts: [] }
  const connect = (outbound: boolean) => {
    const [control, worker] = createLoopbackTransportPair()
    registry.bindTransport(control, undefined, undefined, outbound ? { directClientId: 'node-address' } : {})
    return new JsonRpcPeer(worker)
  }
  try {
    const first = connect(firstOutbound)
    await expect(first.request('node.hello', hello)).resolves.toMatchObject({ accepted: true })
    for (const outbound of [true, false]) {
      const second = connect(outbound)
      await expect(second.request('node.hello', { ...hello, nodeIncarnation: 'two' })).resolves.toMatchObject({
        accepted: false, error: { code: 'NODE_IDENTITY_CONFLICT', retryable: true },
      })
    }
    expect(registry.getPeer(hello.nodeId)).toBeUndefined()
    first.close()
    await expect(connect(true).request('node.hello', hello)).resolves.toMatchObject({ accepted: true })
  } finally { registry.clear() }
})

it('restores a confirmed node after restart and refuses both a changed identity and a different address', async () => {
  const hello = { protocolVersion: 1, minSupportedVersion: 1, directBindingVersion: 1,
    nodeId: 'worker-a', nodeIncarnation: 'first', providers: [], activeAttempts: [] }
  const bindings = { initial: [] as [string, string][], save(entries: [string, string][]) { this.initial = entries } }
  const create = () => new RemoteNodeRegistry({ controlPlaneIncarnation: 'cp', directBindings: bindings,
    owner: { controllerId: 'controller', profileId: 'project' } })
  let registry = create()
  const connect = (directClientId: string) => {
    const [control, worker] = createLoopbackTransportPair()
    registry.bindTransport(control, undefined, undefined, { directClientId })
    return new JsonRpcPeer(worker)
  }
  try {
    const first = connect('address-a')
    await expect(first.request('node.hello', hello)).resolves.toMatchObject({ accepted: true })
    expect(bindings.initial).toEqual([])
    first.notify('node.bound', { ...hello, controlPlaneIncarnation: 'cp' })
    await vi.waitFor(() => expect(bindings.initial).toEqual([['worker-a', 'address-a']]))
    registry.clear()
    registry = create()
    registry.retainDirectClients(new Set(['address-b', 'address-a']))
    const conflict = { accepted: false, error: { code: 'NODE_IDENTITY_CONFLICT' } }
    await expect(connect('address-b').request('node.hello', hello)).resolves.toMatchObject(conflict)
    await expect(connect('address-a').request('node.hello', { ...hello, nodeId: 'worker-b' })).resolves.toMatchObject(conflict)
    await expect(connect('address-b').request('node.hello', { ...hello, nodeId: 'self' })).resolves.toMatchObject({
      accepted: false, error: { code: 'INVALID_NODE_IDENTITY' },
    })
    const original = connect('address-a')
    await expect(original.request('node.hello', { ...hello, nodeIncarnation: 'second' })).resolves.toMatchObject({ accepted: true })
    original.close()
    registry.retainDirectClients(new Set(['address-b']))
    expect(bindings.initial).toEqual([])
    await expect(connect('address-b').request('node.hello', hello)).resolves.toMatchObject({ accepted: true })
  } finally { registry.clear() }
})

it('waits for a pending listener start on shutdown and prevents later routes from starting', async () => {
  host = await startRuntime()
  let finishStart!: (address: { host: string; port: number }) => void
  const pendingStart = new Promise<{ host: string; port: number }>(resolve => { finishStart = resolve })
  const serverStart = vi.spyOn(websocket.RemoteWsServer.prototype, 'start').mockReturnValue(pendingStart)
  const serverStop = vi.spyOn(websocket.RemoteWsServer.prototype, 'stop').mockResolvedValue()
  const hubStart = vi.spyOn(HubDiscoveryClient.prototype, 'start').mockImplementation(() => {})
  const connect = vi.spyOn(websocket, 'connectWebSocketTransport')
  const syncing = configure({ serverEnabled: true, clientEnabled: true, hubEnabled: true })
  await vi.waitFor(() => expect(serverStart).toHaveBeenCalledOnce())
  const queued = configure({ serverEnabled: true, clientEnabled: true, hubEnabled: true })
  let stopped = false
  const stopping = host.runtime.stop().then(() => { stopped = true })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(stopped).toBe(false)
  expect(serverStop).not.toHaveBeenCalled()
  finishStart({ host: '127.0.0.1', port: 19830 })
  await Promise.all([syncing, queued, stopping])
  expect(serverStop).toHaveBeenCalledOnce()
  expect(hubStart).not.toHaveBeenCalled()
  expect(connect).not.toHaveBeenCalled()
  expect(host.runtime.remoteRegistry.listNodes()).toEqual([])
})

it('reconnects a direct socket that never sends node.hello and keeps the registered replacement', async () => {
  host = await startRuntime()
  vi.useFakeTimers()
  const silent = transport()
  const [control, worker] = createLoopbackTransportPair()
  const peer = new JsonRpcPeer(worker)
  const connect = vi.spyOn(websocket, 'connectWebSocketTransport').mockResolvedValueOnce(silent).mockResolvedValue(control)
  try {
    await configure({ serverEnabled: false, clientEnabled: true, hubEnabled: false })
    await vi.advanceTimersByTimeAsync(25_000)
    expect(silent.close).toHaveBeenCalledExactlyOnceWith(4008, 'Node handshake timeout')
    await vi.advanceTimersByTimeAsync(1000)
    expect(connect).toHaveBeenCalledTimes(2)
    await expect(peer.request('node.hello', { protocolVersion: 1, minSupportedVersion: 1,
      nodeId: 'connected', nodeIncarnation: 'second', providers: [], activeAttempts: [] })).resolves.toMatchObject({ accepted: true })
    await vi.advanceTimersByTimeAsync(26_000)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(host.runtime.remoteRegistry.getNode('connected')?.status).toBe('online')
  } finally {
    await configure({ serverEnabled: false, clientEnabled: false, hubEnabled: false })
    peer.close()
    vi.useRealTimers()
  }
})

it('waits for direct ownership binding before routing work, including after a node restart', async () => {
  const registry = new RemoteNodeRegistry({ owner: { controllerId: 'controller', profileId: 'project' } })
  const connect = async (nodeIncarnation: string) => {
    const [control, worker] = createLoopbackTransportPair()
    const peer = registry.bindTransport(control)
    const bridge = new RemoteHostBridge(worker, {
      nodeId: 'direct', nodeIncarnation, hostname: 'node', platform: 'linux', arch: 'x64', agentHostVersion: 'test',
      runningCount: () => nodeIncarnation === 'first' ? 1 : 2,
      directBindingVersion: 1, probeRuntime: () => [],
      gateway: { dispatch: vi.fn(), inspect: vi.fn(), readEvents: vi.fn(), reconcile: vi.fn(), readTranscript: vi.fn() },
    })
    const hello = await bridge.connectHandshake()
    if (!hello.accepted) throw new Error(hello.error.message)
    return { bridge, peer, confirm: () => bridge.confirmBinding(hello.controlPlaneIncarnation) }
  }
  try {
    const first = await connect('first')
    expect(registry.getPeer('direct')).toBeUndefined()
    expect(registry.getNode('direct')).toBeUndefined()
    first.confirm()
    await vi.waitFor(() => expect(registry.getPeer('direct')).toBe(first.peer))
    const invalid = await connect('invalid')
    invalid.bridge.confirmBinding('wrong-controller-process')
    await expect(invalid.bridge.peer.request('control.call', {})).rejects.toMatchObject({ executionError: { code: 'NODE_UNAVAILABLE' } })
    expect(registry.getPeer('direct')).toBe(first.peer)
    const second = await connect('second')
    second.bridge.peer.notify('heartbeat', { runningCount: 90 })
    await Promise.resolve()
    expect(registry.getNode('direct')).toMatchObject({ nodeIncarnation: 'first', runningCount: 1 })
    expect(registry.getPeer('direct')).toBe(first.peer)
    second.confirm()
    await vi.waitFor(() => expect(registry.getPeer('direct')).toBe(second.peer))
    expect(registry.getNode('direct')).toMatchObject({ status: 'online', nodeIncarnation: 'second', runningCount: 2 })
  } finally { registry.closeAll() }
})

it('closes a direct socket that receives an owner but never confirms binding', async () => {
  vi.useFakeTimers()
  const registry = new RemoteNodeRegistry({ owner: { controllerId: 'controller', profileId: 'project' } })
  const [control, worker] = createLoopbackTransportPair()
  registry.bindTransport(control)
  const peer = new JsonRpcPeer(worker)
  const closed = vi.fn()
  worker.onClose(closed)
  try {
    await expect(peer.request('node.hello', { protocolVersion: 1, minSupportedVersion: 1, directBindingVersion: 1,
      nodeId: 'direct', nodeIncarnation: 'waiting', providers: [], activeAttempts: [] })).resolves.toMatchObject({ accepted: true })
    await vi.advanceTimersByTimeAsync(25_000)
    expect(closed).toHaveBeenCalledExactlyOnceWith(4008, 'Node handshake timeout')
    expect(registry.listNodes()).toEqual([])
    expect(registry.getPeer('direct')).toBeUndefined()
  } finally { registry.closeAll(); vi.useRealTimers() }
})
