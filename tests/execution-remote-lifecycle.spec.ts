import { afterEach, expect, it, vi } from 'vitest'
import type { RemoteTransport } from '../src/execution/contracts/remote-protocol.ts'
import * as websocket from '../src/execution/remote/ws-transport.ts'
import { HubDiscoveryClient } from '../src/execution/remote/hub-client.ts'
import { RemoteHostBridge } from '../src/execution/remote/host-bridge.ts'
import { RemoteNodeRegistry } from '../src/execution/remote/node-registry.ts'
import { createLoopbackTransportPair, JsonRpcPeer } from '../src/execution/remote/json-rpc-peer.ts'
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
  await vi.waitFor(() => expect(bind).toHaveBeenCalledWith(direct))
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
    expect(registry.getNode('direct')?.nodeIncarnation).toBe('first')
    expect(registry.getPeer('direct')).toBe(first.peer)
    second.confirm()
    await vi.waitFor(() => expect(registry.getPeer('direct')).toBe(second.peer))
    expect(registry.getNode('direct')).toMatchObject({ status: 'online', nodeIncarnation: 'second' })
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
