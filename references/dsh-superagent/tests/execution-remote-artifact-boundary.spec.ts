import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_PROTOCOL_VERSION, type ArtifactFetchParams, type NodeHelloParams } from '../src/execution/contracts/remote-protocol.ts'
import type { AttemptRef } from '../src/execution/contracts/hosted.ts'
import { JsonRpcPeer, JsonRpcRemoteError, createLoopbackTransportPair } from '../src/execution/remote/json-rpc-peer.ts'
import { RemoteHostBridge } from '../src/execution/remote/host-bridge.ts'
import { RemoteNodeRegistry } from '../src/execution/remote/node-registry.ts'

describe('remote artifact fetch boundary', () => {
  const registries: RemoteNodeRegistry[] = []
  const peers: JsonRpcPeer[] = []

  afterEach(() => {
    for (const peer of peers.splice(0)) peer.close()
    for (const registry of registries.splice(0)) registry.closeAll()
  })

  const ref: AttemptRef = {
    scope: { profileId: 'profile-a', ticketId: 'ticket-a', assignmentId: 'assignment-a' },
    runId: 'run-a', attemptId: 'attempt-a', attemptNumber: 2, fence: 7,
  }

  async function connect(maxArtifactBytes: number, onArtifactFetch: (nodeId: string, params: ArtifactFetchParams, signal: AbortSignal) => Promise<{ fileName: string; contentBase64: string }>) {
    const registry = new RemoteNodeRegistry({ maxArtifactBytes, onArtifactFetch })
    registries.push(registry)
    const [controlTransport, nodeTransport] = createLoopbackTransportPair()
    registry.bindTransport(controlTransport)
    const node = new JsonRpcPeer(nodeTransport)
    peers.push(node)
    const hello: NodeHelloParams = {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      minSupportedVersion: REMOTE_PROTOCOL_VERSION,
      nodeId: 'node-a', nodeIncarnation: 'inc-a', hostname: 'node-a', platform: 'linux', arch: 'x64',
      agentHostVersion: 'test', providers: [], activeAttempts: [],
    }
    await expect(node.request('node.hello', hello)).resolves.toMatchObject({ accepted: true })
    return { node, registry }
  }

  it('keeps node and complete attempt identity attached to an artifact fetch', async () => {
    const handler = vi.fn(async (_nodeId: string, _params: ArtifactFetchParams) => ({ fileName: 'screen.png', contentBase64: 'YWJj' }))
    const { node } = await connect(16, handler)

    const fetched = await node.request<ArtifactFetchParams, { fileName: string; contentBase64: string }>('artifact.fetch', { ref, path: '/work/.dsh-attachments/screen.png' })

    expect(fetched).toEqual({ fileName: 'screen.png', contentBase64: 'YWJj' })
    expect(handler.mock.calls[0]?.slice(0, 2)).toEqual(['node-a', { ref, path: '/work/.dsh-attachments/screen.png' }])
  })

  it('rejects malformed and oversized Base64 payloads before returning them over JSON-RPC', async () => {
    const { node: malformedNode } = await connect(16, async () => ({ fileName: 'bad.bin', contentBase64: '%%%not-base64%%%' }))
    await expect(malformedNode.request('artifact.fetch', { ref, path: '/work/bad.bin' })).rejects.toSatisfy(
      (error: unknown) => error instanceof JsonRpcRemoteError && error.executionError?.code === 'INVALID_ARTIFACT',
    )

    const { node: oversizedNode } = await connect(3, async () => ({ fileName: 'large.bin', contentBase64: 'YWJjZA==' }))
    await expect(oversizedNode.request('artifact.fetch', { ref, path: '/work/large.bin' })).rejects.toSatisfy(
      (error: unknown) => error instanceof JsonRpcRemoteError && error.executionError?.code === 'ARTIFACT_TOO_LARGE',
    )

    const { node: invalidNameNode } = await connect(16, async () => ({ fileName: '../escape.bin', contentBase64: 'YWJj' }))
    await expect(invalidNameNode.request('artifact.fetch', { ref, path: '/work/escape.bin' })).rejects.toSatisfy(
      (error: unknown) => error instanceof JsonRpcRemoteError && error.executionError?.code === 'INVALID_ARTIFACT',
    )
  })

  it('allows repeat reads as idempotent retrievals while retaining the same scoped reference', async () => {
    const handler = vi.fn(async (_nodeId: string, _params: ArtifactFetchParams) => ({ fileName: 'screen.png', contentBase64: 'YWJj' }))
    const { node } = await connect(16, handler)
    const params = { ref, path: '/work/.dsh-attachments/screen.png' }

    const first = await node.request('artifact.fetch', params)
    const second = await node.request('artifact.fetch', params)

    expect(first).toEqual(second)
    expect(handler).toHaveBeenCalledTimes(2)
    expect(handler.mock.calls.every(([nodeId, request]) => nodeId === 'node-a' && request.ref.fence === 7 && request.ref.scope.profileId === 'profile-a')).toBe(true)
  })

  it('does not allow a connected node to change its authenticated identity after hello', async () => {
    const registry = new RemoteNodeRegistry()
    registries.push(registry)
    const [controlTransport, nodeTransport] = createLoopbackTransportPair()
    registry.bindTransport(controlTransport)
    const node = new JsonRpcPeer(nodeTransport)
    peers.push(node)
    const hello: NodeHelloParams = {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      minSupportedVersion: REMOTE_PROTOCOL_VERSION,
      nodeId: 'node-a', nodeIncarnation: 'inc-a', hostname: 'node-a', platform: 'linux', arch: 'x64',
      agentHostVersion: 'test', providers: [], activeAttempts: [],
    }

    await expect(node.request('node.hello', hello)).resolves.toMatchObject({ accepted: true })
    await expect(node.request('node.hello', { ...hello, nodeId: 'node-b' })).resolves.toMatchObject({
      accepted: false, error: { code: 'CONNECTION_IDENTITY_CHANGED' },
    })
    expect(registry.getNode('node-a')?.status).toBe('online')
    expect(registry.getNode('node-b')).toBeUndefined()
  })

  it('propagates cancellation and disconnect to the artifact handler request', async () => {
    const startedSignals: AbortSignal[] = []
    const { node } = await connect(16, async (_nodeId, _params, signal) => {
      startedSignals.push(signal)
      return await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('fetch cancelled')), { once: true }))
    })
    const controller = new AbortController()
    const request = node.request('artifact.fetch', { ref, path: '/work/image.png' }, 5000, controller.signal)
    await vi.waitFor(() => expect(startedSignals).toHaveLength(1))

    controller.abort(new Error('Attempt stopped'))
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(startedSignals[0]?.aborted).toBe(true))
  })

  it('aborts in-flight artifact work when the authenticated node connection closes', async () => {
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let observedSignal: AbortSignal | undefined
    const { node, registry } = await connect(16, async (_nodeId, _params, signal) => {
      observedSignal = signal
      markStarted()
      return await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('connection closed')), { once: true }))
    })
    const pending = node.request('artifact.fetch', { ref, path: '/work/image.png' }, 5000)
    await started

    registry.getPeer('node-a')?.close(1001, 'test disconnect')
    await expect(pending).rejects.toMatchObject({ executionError: { code: 'NODE_UNAVAILABLE' } })
    await vi.waitFor(() => expect(observedSignal?.aborted).toBe(true))
  })

  it('passes cancellation from RemoteHostBridge.fetchArtifact through the authenticated connection', async () => {
    let observedSignal: AbortSignal | undefined
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const registry = new RemoteNodeRegistry({
      onArtifactFetch: async (_nodeId, _params, signal) => {
        observedSignal = signal
        markStarted()
        return await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('fetch cancelled')), { once: true }))
      },
    })
    registries.push(registry)
    const [controlTransport, nodeTransport] = createLoopbackTransportPair()
    registry.bindTransport(controlTransport)
    const bridge = new RemoteHostBridge(nodeTransport, {
      nodeId: 'node-a', nodeIncarnation: 'inc-a', hostname: 'node-a', platform: 'linux', arch: 'x64',
      agentHostVersion: 'test', gateway: {
        dispatch: vi.fn(), inspect: vi.fn(), readEvents: vi.fn(), reconcile: vi.fn(), readTranscript: vi.fn(),
      }, probeRuntime: () => [],
    })
    peers.push(bridge.peer)
    const controller = new AbortController()
    try {
      await expect(bridge.connectHandshake()).resolves.toMatchObject({ accepted: true })
      const request = bridge.fetchArtifact(ref, '/work/image.png', 5000, controller.signal)
      await started
      controller.abort(new Error('attempt stopped'))
      await expect(request).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => expect(observedSignal?.aborted).toBe(true))
    } finally {
      bridge.close()
    }
  })

  it('rejects duplicate in-flight JSON-RPC ids without replacing the original request handler', async () => {
    const [sender, receiver] = createLoopbackTransportPair()
    const peer = new JsonRpcPeer(receiver)
    peers.push(peer)
    const responses: Array<{ id?: string | number; result?: unknown; error?: { code: number } }> = []
    sender.onMessage(message => {
      if ('id' in message) responses.push(message)
    })
    let startedResolve!: () => void
    const started = new Promise<void>(resolve => { startedResolve = resolve })
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const handler = vi.fn(async () => {
      startedResolve()
      await blocked
      return { accepted: true }
    })
    peer.onRequest('slow', handler)
    const request = { jsonrpc: '2.0' as const, id: 'same-id', method: 'slow', params: {} }

    sender.send(request)
    await started
    sender.send(request)
    await vi.waitFor(() => expect(responses.some(message => message.error?.code === -32600)).toBe(true))
    release()
    await vi.waitFor(() => expect(responses.some(message => message.result !== undefined)).toBe(true))

    expect(handler).toHaveBeenCalledTimes(1)
    expect(responses.filter(message => message.id === 'same-id')).toHaveLength(2)
    sender.close()
  })
})
