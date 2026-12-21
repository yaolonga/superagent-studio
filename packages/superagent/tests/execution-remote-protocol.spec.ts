import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentHost, LocalExecutionGateway } from '@superagent-studio/agent-host/host'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import * as acp from '@superagent-studio/agent-host/providers/acp/discovery'
import * as claude from '@superagent-studio/agent-host/providers/claude/discovery'
import * as codex from '@superagent-studio/agent-host/providers/codex/discovery'
import type {
  AgentAdapter,
  AgentOpenSpec,
  AgentRuntime,
  AgentSession,
  AttemptRef,
  ControlRequest,
  ControlResponse,
  ExecutionCapabilities,
  ExecutionCommand,
  ExecutionTurn,
  ToolBinding,
} from '@superagent-studio/contracts/hosted'
import { REMOTE_PROTOCOL_VERSION, type EventsBatchNotification, type NodeHelloParams } from '@superagent-studio/contracts/remote-protocol'
import { RemoteExecutionGateway } from '@superagent-studio/agent-host/remote/gateway'
import { createEndpointGateway, EndpointOwnership } from '@superagent-studio/agent-host/remote/endpoint-ownership'
import { ARTIFACT_CHUNK_LIMIT, decodeArtifactChunk, encodeArtifactChunk } from '@superagent-studio/agent-host/remote/artifacts/chunk'
import { RemoteHostBridge } from '@superagent-studio/agent-host/remote/host-bridge'
import { createLoopbackTransportPair, JsonRpcPeer, JsonRpcRemoteError } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import { createRemoteControlToolService } from '@superagent-studio/agent-host/remote/control-tool-service'
import { DefaultTargetResolver } from '../src/execution/application/target-resolver.ts'
import { RemoteNodeRegistry } from '@superagent-studio/agent-host/remote/node-registry'
import { RoutedExecutionGateway } from '@superagent-studio/agent-host/remote/routed-gateway'
import { ensureRemoteWorkspace, startRemoteAgentHost } from '@superagent-studio/agent-host/remote/cli'
import { connectWebSocketTransport, RemoteWsServer } from '@superagent-studio/agent-host/remote/ws-transport'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import { Store } from '../src/app/store.ts'

const CAPABILITIES: ExecutionCapabilities = {
  inputModes: ['next-turn'],
  inputEvidence: ['consumed'],
  resume: ['native-session'],
  reattach: false,
  cancellation: 'native-with-owned-work',
  toolBridges: ['mcp'],
  images: [],
  promptUpdate: 'next-turn',
  background: 'none',
  subagents: 'none',
  usage: [],
}

describe('Remote JSON-RPC 2.0 protocol & loopback gateway', () => {
  it('abandons the socket when a peer accepts TCP but never completes the WebSocket upgrade', async () => {
    let pending: Socket | undefined
    const disconnected = vi.fn()
    const server = createServer(socket => {
      pending = socket
      socket.once('close', disconnected)
      socket.resume()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const { port } = server.address() as AddressInfo
      await expect(connectWebSocketTransport(`ws://127.0.0.1:${port}/ws/nodes`, undefined, 250)).rejects.toThrow('timed out')
      await vi.waitFor(() => expect(disconnected).toHaveBeenCalledOnce())
    } finally {
      pending?.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('closes once with the full local diagnostic even when the WebSocket close frame cannot carry it', async () => {
    const remoteClosed = vi.fn()
    const server = new RemoteWsServer({ port: 0, onTransport: peer => { peer.onClose(remoteClosed) } })
    const { host, port } = await server.start()
    try {
      const transport = await connectWebSocketTransport(`ws://${host}:${port}/ws/nodes`)
      const localClosed = vi.fn()
      transport.onClose(localClosed)
      const reason = '节点握手失败'.repeat(8) // 48 characters but 144 UTF-8 bytes, above the 123-byte wire limit.
      transport.close(1011, reason)
      transport.close()
      await vi.waitFor(() => expect(remoteClosed).toHaveBeenCalledExactlyOnceWith(4011, ''))
      expect(localClosed).toHaveBeenCalledExactlyOnceWith(1011, reason)
    } finally {
      await server.stop()
    }
  })

  it('requires credentials before binding a remote WebSocket server outside loopback', async () => {
    const server = new RemoteWsServer({
      host: '0.0.0.0', port: 0,
      registry: new RemoteNodeRegistry({ owner: { controllerId: 'owner', profileId: 'profile' } }),
    })
    await expect(server.start()).rejects.toThrow('REMOTE_AUTH_REQUIRED')
    await server.stop()
  })

  it('accepts an authenticated peer handler for direct AgentHost server mode', async () => {
    const accepted = vi.fn((transport: import('@superagent-studio/contracts/remote-protocol').RemoteTransport) => {
      const peer = new JsonRpcPeer(transport)
      peer.onRequest('test.echo', value => value)
    })
    const server = new RemoteWsServer({ host: '127.0.0.1', port: 0, authTokens: ['node-secret'], onTransport: accepted })
    const address = await server.start()
    try {
      const transport = await connectWebSocketTransport(`ws://${address.host}:${address.port}/ws/nodes`, 'node-secret')
      const peer = new JsonRpcPeer(transport)
      await expect(peer.request('test.echo', { role: 'superagent-client' })).resolves.toEqual({ role: 'superagent-client' })
      expect(accepted).toHaveBeenCalledOnce()
      peer.close()
    } finally {
      await server.stop()
    }
  })

  it('stops one listener without closing nodes from another connection path', async () => {
    const registry = new RemoteNodeRegistry({ owner: { controllerId: 'owner', profileId: 'profile' } })
    const [directController, directHost] = createLoopbackTransportPair()
    registry.bindTransport(directController)
    const directPeer = new JsonRpcPeer(directHost)
    const hello = (nodeId: string): NodeHelloParams => ({
      protocolVersion: REMOTE_PROTOCOL_VERSION, minSupportedVersion: REMOTE_PROTOCOL_VERSION,
      nodeId, nodeIncarnation: 'inc-1', hostname: nodeId, platform: 'linux', arch: 'x64',
      agentHostVersion: 'test', providers: [], activeAttempts: [],
    })
    const directClosed = vi.fn()
    directController.onClose(directClosed)
    const server = new RemoteWsServer({ host: '127.0.0.1', port: 0, registry })
    const address = await server.start()
    let listenerPeer: JsonRpcPeer | undefined
    try {
      expect(await directPeer.request('node.hello', hello('direct-node'))).toMatchObject({ accepted: true })
      const listenerTransport = await connectWebSocketTransport(`ws://${address.host}:${address.port}/ws/nodes`)
      listenerPeer = new JsonRpcPeer(listenerTransport)
      expect(await listenerPeer.request('node.hello', hello('listener-node'))).toMatchObject({ accepted: true })
      await server.stop()
      expect(registry.getNode('listener-node')?.status).toBe('offline')
      expect(registry.getNode('direct-node')?.status).toBe('online')
      expect(directClosed).not.toHaveBeenCalled()
      directPeer.onRequest('test.echo', value => value)
      await expect(registry.getPeer('direct-node')!.request('test.echo', { alive: true })).resolves.toEqual({ alive: true })
    } finally {
      listenerPeer?.close()
      directPeer.close()
      await server.stop()
      registry.clear()
    }
  })

  it('exchanges bounded binary frames in both directions alongside JSON-RPC', async () => {
    const registry = new RemoteNodeRegistry({ owner: { controllerId: 'owner', profileId: 'profile' } })
    const bindTransport = registry.bindTransport.bind(registry)
    const bind = vi.spyOn(registry, 'bindTransport').mockImplementation((transport, nodeId) => {
      transport.binary!.onMessage(bytes => { expect(transport.binary!.trySend(bytes)).toBe(true) })
      transport.onMessage(message => transport.send(message))
      return bindTransport(transport, nodeId)
    })
    const server = new RemoteWsServer({ port: 0, registry })
    const address = await server.start()
    try {
      const transport = await connectWebSocketTransport(`ws://${address.host}:${address.port}/ws/nodes`)
      try {
        const received = vi.fn()
        const json = vi.fn()
        transport.binary!.onMessage(received)
        transport.onMessage(json)
        const bytes = new Uint8Array(ARTIFACT_CHUNK_LIMIT)
        bytes.set([0, 255, 254, 128])
        const chunk = { transferId: '11111111-2222-4333-8444-555555555555', offset: 5 * 1024 ** 3, bytes }
        const frame = encodeArtifactChunk(chunk)
        const message = { jsonrpc: '2.0' as const, method: 'test', params: {} }
        expect(transport.binary!.trySend(frame)).toBe(true)
        transport.send(message)
        expect(() => transport.binary!.trySend(new Uint8Array(frame.length + 1))).toThrow('256 KiB')
        await vi.waitFor(() => {
          expect(received).toHaveBeenCalledTimes(1)
          expect(json).toHaveBeenCalledExactlyOnceWith(message)
        })
        const decoded = decodeArtifactChunk(received.mock.calls[0]![0])
        expect(decoded).toMatchObject({ transferId: chunk.transferId, offset: chunk.offset })
        expect(Buffer.compare(Buffer.from(decoded.bytes), Buffer.from(bytes))).toBe(0)
        expect(() => decodeArtifactChunk(frame.subarray(0, 27))).toThrow('chunk size')
        const wrongVersion = Uint8Array.from(frame)
        wrongVersion[3] = 2
        expect(() => decodeArtifactChunk(wrongVersion)).toThrow('Unsupported artifact chunk header')
        expect(() => encodeArtifactChunk({ ...chunk, offset: Number.MAX_SAFE_INTEGER })).toThrow('chunk offset')
      } finally {
        transport.close()
      }
    } finally {
      for (const [transport] of bind.mock.calls) transport.close()
      await server.stop()
      bind.mockRestore()
    }
  })

  const dirs: string[] = []
  const stores: Store[] = []
  afterEach(() => {
    vi.restoreAllMocks()
    for (const s of stores.splice(0)) s.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('propagates a cancelled control request to the remote JSON-RPC handler', async () => {
    const [callerTransport, handlerTransport] = createLoopbackTransportPair()
    const caller = new JsonRpcPeer(callerTransport)
    const handler = new JsonRpcPeer(handlerTransport)
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let handlerSignal: AbortSignal | undefined
    handler.onRequest('control.call', async (_params, signal) => {
      handlerSignal = signal
      markStarted()
      return await new Promise(resolve => signal.addEventListener('abort', () => resolve({ cancelled: true }), { once: true }))
    })

    const controller = new AbortController()
    const pending = caller.request('control.call', {}, 5000, controller.signal)
    await started
    controller.abort(new Error('Attempt stopped'))

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(handlerSignal?.aborted).toBe(true))
    caller.close()
    handler.close()
  })

  it('revokes all in-flight remote tool forwarding for a cancelled Attempt', async () => {
    const ref: AttemptRef = {
      scope: { profileId: 'default', ticketId: 't-tool-cancel', assignmentId: 'a-tool-cancel' },
      runId: 'run-tool-cancel', attemptId: 'att-tool-cancel', attemptNumber: 1, fence: 1,
    }
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let forwardedSignal: AbortSignal | undefined
    const service = createRemoteControlToolService(() => ({
      controlCall: async (_request, _timeoutMs, signal) => {
        forwardedSignal = signal
        markStarted()
        return await new Promise<ControlResponse>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      },
    }))
    const response = service.invoke(
      { kind: 'agent-host', ref, bindingId: 'bind-1', deadline: new Date(Date.now() + 5000).toISOString() },
      { bindingId: 'bind-1', toolNames: ['orchestrator_report'], schemaRevision: 'v1' },
      { callId: 'call-1', kind: 'tool', name: 'orchestrator_report', arguments: {} },
      new AbortController().signal,
    )

    await started
    service.revokeAttempt(ref.attemptId)
    await expect(response).resolves.toMatchObject({ callId: 'call-1', state: 'cancelled' })
    expect(forwardedSignal?.aborted).toBe(true)
  })

  it('marks a silent remote node offline when its heartbeat lease expires', async () => {
    vi.useFakeTimers()
    const registry = new RemoteNodeRegistry({ heartbeatTimeoutMs: 3000 })
    const [controlTransport, nodeTransport] = createLoopbackTransportPair()
    const controlPeer = registry.bindTransport(controlTransport)
    const nodePeer = new JsonRpcPeer(nodeTransport)
    try {
      await nodePeer.request('node.hello', {
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        minSupportedVersion: REMOTE_PROTOCOL_VERSION,
        nodeId: 'silent-node',
        nodeIncarnation: 'inc-silent',
        hostname: 'silent-node',
        platform: 'linux',
        arch: 'x64',
        agentHostVersion: '0.2.0',
        providers: [],
        activeAttempts: [],
      })
      expect(registry.getNode('silent-node')?.status).toBe('online')
      await vi.advanceTimersByTimeAsync(3000)
      expect(registry.getNode('silent-node')?.status).toBe('offline')
      expect(registry.getPeer('silent-node')).toBeUndefined()
    } finally {
      controlPeer.close()
      nodePeer.close()
      registry.closeAll()
      vi.useRealTimers()
    }
  })

  it('keeps a node alive and updates aggregate load on the negotiated heartbeat', async () => {
    vi.useFakeTimers()
    const registry = new RemoteNodeRegistry({ heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 5000 })
    const [controlTransport, hostTransport] = createLoopbackTransportPair()
    registry.bindTransport(controlTransport)
    const frames: unknown[] = []
    controlTransport.onMessage(message => { if ('method' in message && message.method === 'heartbeat') frames.push(message.params) })
    let runningCount = 2
    const bridge = new RemoteHostBridge(hostTransport, {
      nodeId: 'heartbeating-node', nodeIncarnation: 'inc-heartbeat', hostname: 'heartbeating-node',
      runningCount: () => runningCount,
      platform: 'linux', arch: 'x64', agentHostVersion: '0.2.0',
      gateway: {
        dispatch: vi.fn(), inspect: vi.fn(), readEvents: vi.fn(), reconcile: vi.fn(), readTranscript: vi.fn(),
      },
      probeRuntime: () => [],
    })
    try {
      const result = await bridge.connectHandshake()
      expect(result.accepted).toBe(true)
      const firstSeen = registry.getNode('heartbeating-node')?.lastSeenAt
      expect(registry.getNode('heartbeating-node')?.runningCount).toBe(2)
      runningCount = 0
      await vi.advanceTimersByTimeAsync(1000)
      expect(frames).toEqual([{ sentAt: expect.any(String), runningCount: 0 }])
      expect(registry.getNode('heartbeating-node')?.runningCount).toBe(0)
      expect(Date.parse(registry.getNode('heartbeating-node')!.lastSeenAt)).toBeGreaterThan(Date.parse(firstSeen!))
      expect(registry.getNode('heartbeating-node')?.status).toBe('online')
      bridge.close()
      expect(registry.getNode('heartbeating-node')?.runningCount).toBeUndefined()
    } finally {
      bridge.close()
      registry.closeAll()
      vi.useRealTimers()
    }
  })

  it('treats missing or invalid load as unknown without dropping the node', async () => {
    const registry = new RemoteNodeRegistry()
    const [control, host] = createLoopbackTransportPair()
    registry.bindTransport(control)
    const peer = new JsonRpcPeer(host)
    try {
      await peer.request('node.hello', { protocolVersion: 1, minSupportedVersion: 1, nodeId: 'worker',
        nodeIncarnation: 'first', providers: [], activeAttempts: [], runningCount: -1 })
      expect(registry.getNode('worker')).toMatchObject({ status: 'online' })
      expect(registry.getNode('worker')?.runningCount).toBeUndefined()
      for (const runningCount of [undefined, '0', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        peer.notify('heartbeat', { runningCount: 3 })
        await Promise.resolve()
        expect(registry.getNode('worker')?.runningCount).toBe(3)
        peer.notify('heartbeat', { runningCount })
        await Promise.resolve()
        expect(registry.getNode('worker')?.runningCount).toBeUndefined()
        expect(registry.getNode('worker')?.status).toBe('online')
      }
    } finally { registry.closeAll() }
  })

  it('registers nodes on node.hello, detects incarnation changes, and enforces handshake/version/auth', async () => {
    const incarnationChanges: Array<[string, string, string]> = []
    const registry = new RemoteNodeRegistry({
      authorizeNode: params => params.nodeId !== 'blocked-node',
      onNodeIncarnationChanged: (nodeId, prev, next) => incarnationChanges.push([nodeId, prev, next]),
    })

    // 1. Reject control.call before node.hello handshake
    const [ctrlT0, hostT0] = createLoopbackTransportPair()
    registry.bindTransport(ctrlT0)
    const rawHostPeer = new JsonRpcPeer(hostT0)
    await expect(rawHostPeer.request('control.call', {
      version: 1,
      callId: 'c1',
      ref: { scope: { profileId: 'default', ticketId: 't1', assignmentId: 'a1' }, runId: 'r1', attemptId: 'att-1', attemptNumber: 1, fence: 1 },
      deadline: new Date(Date.now() + 5000).toISOString(),
      kind: 'tool',
      name: 'orchestrator_report',
      arguments: {},
    })).rejects.toMatchObject({ executionError: { code: 'HANDSHAKE_REQUIRED' } })
    rawHostPeer.close()

    // 2. Reject incompatible protocol version
    const [ctrlT1, hostT1] = createLoopbackTransportPair()
    registry.bindTransport(ctrlT1)
    const oldPeer = new JsonRpcPeer(hostT1)
    const badHello = await oldPeer.request<NodeHelloParams, { accepted: boolean; error?: { code: string } }>('node.hello', {
      protocolVersion: 99,
      minSupportedVersion: 99,
      nodeId: 'gpu-1',
      nodeIncarnation: 'inc-1',
      hostname: 'gpu-1',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.1.0',
      providers: [],
      activeAttempts: [],
    })
    expect(badHello).toMatchObject({ accepted: false, error: { code: 'PROTOCOL_INCOMPATIBLE' } })

    // 3. Reject unauthorized nodeId
    const [ctrlT2, hostT2] = createLoopbackTransportPair()
    registry.bindTransport(ctrlT2)
    const blockedPeer = new JsonRpcPeer(hostT2)
    const blockedRes = await blockedPeer.request<NodeHelloParams, { accepted: boolean; error?: { code: string } }>('node.hello', {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      minSupportedVersion: REMOTE_PROTOCOL_VERSION,
      nodeId: 'blocked-node',
      nodeIncarnation: 'inc-1',
      hostname: 'blocked',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.1.0',
      providers: [],
      activeAttempts: [],
    })
    expect(blockedRes).toMatchObject({ accepted: false, error: { code: 'UNAUTHORIZED' } })

    // 4. Successful registration -> disconnect (offline) -> reconnect with new incarnation
    const [ctrlT3, hostT3] = createLoopbackTransportPair()
    registry.bindTransport(ctrlT3)
    const tmpDir = mkdtempSync(join(tmpdir(), 'rem-reg-'))
    dirs.push(tmpDir)
    const store = new Store(join(tmpDir, 'l.db'))
    stores.push(store)
    const bridge1 = new RemoteHostBridge(hostT3, {
      nodeId: 'gpu-box-01',
      nodeIncarnation: 'inc-a',
      hostname: 'gpu-box-01',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.1.0',
      gateway: new LocalExecutionGateway(new AgentHost({
        ledger: store.execution,
        registry: new DefaultAgentRegistry(),
        toolService: { invoke: async () => ({ callId: 'x', state: 'ok', result: {} }) } as never,
        resolveRuntime: () => undefined,
        resolveBinding: () => undefined,
      })),
      probeRuntime: () => [],
    })
    const ack1 = await bridge1.connectHandshake()
    expect(ack1.accepted).toBe(true)
    expect(registry.getNode('gpu-box-01')).toMatchObject({ status: 'online', nodeIncarnation: 'inc-a' })

    bridge1.close()
    expect(registry.getNode('gpu-box-01')?.status).toBe('offline')

    const [ctrlT4, hostT4] = createLoopbackTransportPair()
    registry.bindTransport(ctrlT4)
    const bridge2 = new RemoteHostBridge(hostT4, {
      nodeId: 'gpu-box-01',
      nodeIncarnation: 'inc-b',
      hostname: 'gpu-box-01',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.1.0',
      gateway: {
        dispatch: vi.fn(),
        inspect: vi.fn(),
        readEvents: vi.fn(),
        reconcile: vi.fn(),
        readTranscript: vi.fn(),
      },
      probeRuntime: () => [],
    })
    await bridge2.connectHandshake()
    expect(incarnationChanges).toEqual([['gpu-box-01', 'inc-a', 'inc-b']])
    registry.closeAll()
  })

  it('drives a full AgentHost lifecycle through RemoteExecutionGateway and forwards control.call + events.batch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-loopback-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'ledger.db'))
    stores.push(store)
    const ledger = store.execution
    const registryAgents = new DefaultAgentRegistry()

    const receivedControlCalls: Array<{ nodeId: string; req: ControlRequest }> = []
    const pushedBatches: Array<{ nodeId: string; batch: EventsBatchNotification }> = []

    const owner = { controllerId: 'controller-rem', profileId: 'team-rem' }
    const controlRegistry = new RemoteNodeRegistry({
      owner,
      onControlCall: async (nodeId, req): Promise<ControlResponse> => {
        receivedControlCalls.push({ nodeId, req })
        return { callId: req.callId, state: 'ok', result: { accepted: true, by: 'control-plane' } }
      },
      onEventsBatch: (nodeId, batch) => pushedBatches.push({ nodeId, batch }),
    })

    let bridgeRef!: RemoteHostBridge
    let openedDirectory = ''
    const mockAdapter: AgentAdapter = {
      describe: () => ({
        id: 'codex',
        title: 'Codex',
        adapterVersion: '1.0.0',
        configSchemaVersion: 1,
        configSchema: {},
        connections: ['exec-jsonl'],
        capabilities: CAPABILITIES,
      }),
      probe: async () => ({
        runtimeId: 'codex-remote',
        state: 'available',
        binaryVersion: 'codex-cli 0.174.0',
        adapterVersion: '1.0.0',
        configDigest: 'cfg-1',
        authentication: 'known-valid',
        capabilities: CAPABILITIES,
        checkedAt: new Date().toISOString(),
      }),
      open: async (spec: AgentOpenSpec, hostServices): Promise<AgentSession> => {
        openedDirectory = spec.workspace.directory
        await hostServices.emit({
          localEventId: 'ev-start',
          payload: { kind: 'attempt.started', conversation: { key: 'c1', providerId: 'codex', nodeId: 'gpu-box-01', runtimeId: 'codex-remote', continuity: 'native-session', nativeThreadId: 'th-1' } },
        })
        return {
          submit: async (turn: ExecutionTurn, signal: AbortSignal) => {
            await hostServices.emit({
              localEventId: `ev-turn-${turn.id}`,
              payload: { kind: 'turn.started', turnId: turn.id },
            })
            const toolRes = await bridgeRef.controlCall({
              version: 1,
              callId: `call-${turn.id}`,
              ref: spec.ref,
              turnId: turn.id,
              deadline: new Date(Date.now() + 5000).toISOString(),
              kind: 'tool',
              name: 'orchestrator_report',
              arguments: { state: 'ready', summary: 'Done remotely' },
            })
            expect(toolRes).toMatchObject({ state: 'ok', result: { accepted: true, by: 'control-plane' } })
            await hostServices.emit({
              localEventId: `ev-msg-${turn.id}`,
              payload: { kind: 'progress', text: 'Remote execution completed', turnId: turn.id },
            })
            await hostServices.emit({
              localEventId: `ev-end-${turn.id}`,
              payload: { kind: 'turn.ended', turnId: turn.id, status: 'completed' },
            })
            void signal
            return { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'consumed', at: new Date().toISOString() }
          },
          cancel: async () => ({
            ref: spec.ref,
            nodeIncarnation: 'inc-remote-1',
            state: 'terminal',
            lastEventSeq: 4,
            ownedWork: 'confirmed-stopped',
          }),
          inspect: async () => ({
            ref: spec.ref,
            nodeIncarnation: 'inc-remote-1',
            state: 'idle',
            lastEventSeq: 4,
            ownedWork: 'confirmed-stopped',
          }),
          close: async () => {},
        }
      },
      inspectRecovery: async (spec: AgentOpenSpec) => ({
        ref: spec.ref,
        disposition: 'terminal',
        observation: { ref: spec.ref, nodeIncarnation: 'inc-remote-1', state: 'terminal', lastEventSeq: 4, ownedWork: 'confirmed-stopped' },
        evidence: ['process exited'],
      }),
    }
    registryAgents.register(mockAdapter)

    const runtime: AgentRuntime = {
      id: 'codex-remote',
      nodeId: 'gpu-box-01',
      providerId: 'codex',
      connection: 'exec-jsonl',
      installationRef: '/usr/local/bin/codex',
      configRevision: 'cfg-1',
      options: {},
    }
    const binding: ToolBinding = { bindingId: 'bind-1', toolNames: ['orchestrator_report'], schemaRevision: 'v1' }
    const agentHost = new AgentHost({
      nodeId: 'gpu-box-01',
      nodeIncarnation: 'inc-remote-1',
      ledger,
      registry: registryAgents,
      toolService: { invoke: async () => ({ callId: 'x', state: 'ok', result: {} }) } as never,
      resolveRuntime: () => runtime,
      resolveBinding: () => binding,
      prepareCommand: async command => {
        if (command.kind !== 'start') return command
        const { workspace } = command.spec
        const directory = await ensureRemoteWorkspace(dir, command.ref, workspace.directory, workspace.repository)
        return { ...command, spec: { ...command.spec, workspace: { ...workspace, directory } } }
      },
    })

    const [ctrlT, hostT] = createLoopbackTransportPair()
    controlRegistry.bindTransport(ctrlT)
    const ownership = new EndpointOwnership(store.db)
    const endpoint = 'loopback'
    bridgeRef = new RemoteHostBridge(hostT, {
      nodeId: 'gpu-box-01',
      nodeIncarnation: 'inc-remote-1',
      hostname: 'gpu-box-01',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.1.0',
      gateway: createEndpointGateway({
        endpoint, nodeId: runtime.nodeId, ownership, ledger, ready: () => true,
        local: new LocalExecutionGateway(agentHost), accept: command => agentHost.accept(command),
      }),
      probeRuntime: async () => [{
        providerId: 'codex',
        adapterVersion: '1.0.0',
        probe: await mockAdapter.probe(runtime, new AbortController().signal),
      }],
    })
    const hello = await bridgeRef.connectHandshake()
    if (!hello.accepted || !hello.owner) throw new Error('Expected an authenticated controller for this remote attempt')
    expect(hello.owner).toEqual(owner)
    expect(ownership.pin(endpoint, hello.owner)).toBe(true)

    const remoteGateway = new RemoteExecutionGateway(controlRegistry, 'gpu-box-01')
    const probes = await remoteGateway.probeRuntime({ refresh: true })
    expect(probes).toHaveLength(1)
    expect(probes[0]?.providerId).toBe('codex')

    const ref: AttemptRef = {
      scope: { ...owner, nodeId: runtime.nodeId, ticketId: 't-rem', assignmentId: 'a-rem' },
      runId: 'run-rem',
      attemptId: 'att-rem',
      attemptNumber: 1,
      fence: 1,
    }
    const receipt = await remoteGateway.dispatch({
      version: 1,
      commandId: 'start:att-rem',
      ordinal: 1,
      ref,
      issuedAt: new Date().toISOString(),
      kind: 'start',
      spec: {
        target: { id: 'codex-remote', placement: 'remote', nodeId: 'gpu-box-01', providerId: 'codex', runtimeId: 'codex-remote', configRevision: 'cfg-1' },
        effectiveConfigDigest: 'cfg-1',
        workspace: { nodeId: 'self', workspaceId: '/w/t-rem', directory: '/w/t-rem', repository: null, verifiedAt: new Date().toISOString() },
        brief: {
          title: 'Remote task',
          assignment: 'Do remote work',
          acceptanceCriteria: [],
          mandate: { digest: 'm1', policyVersion: 'v1', strength: 'explicit', scope: 'all' },
          prompt: { revision: '1', digest: 'p1', content: [{ kind: 'text', text: 'sys' }] },
          skills: [],
        },
        requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: false, allowInternalSubagents: true },
        negotiated: CAPABILITIES,
        tools: binding,
        budget: { maxTurnMs: 60_000 },
        continuity: { kind: 'new', conversationKey: 'conv-rem' },
      },
      initialTurn: {
        id: 'turn-1',
        mode: 'next-turn',
        inputs: [{ id: 'in-1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'Run on remote GPU' }] }],
        providedThroughSeq: 1,
      },
    })
    expect(receipt.state).toBe('durably-accepted')

    // Wait briefly for the async submit inside AgentHost to finish
    await vi.waitFor(async () => {
      const page = await remoteGateway.readEvents(ref, 0, 50)
      expect(page.events.some(e => e.payload.kind === 'turn.ended')).toBe(true)
    })

    expect(receivedControlCalls).toHaveLength(1)
    expect(receivedControlCalls[0]).toMatchObject({ nodeId: 'gpu-box-01', req: { name: 'orchestrator_report' } })

    const page = await remoteGateway.readEvents(ref, 0, 50)
    expect(openedDirectory).toContain(join(dir, 'work-by-owner'))
    expect(page.events.find(e => e.payload.kind === 'attempt.status')?.payload).toMatchObject({
      observation: { ref, workspaceDirectory: openedDirectory },
    })
    expect(ledger.getAttempt(ref.attemptId)?.observation.workspaceDirectory).toBe(openedDirectory)
    bridgeRef.pushEvents({ ref, throughSeq: page.throughSeq, events: page.events })
    await vi.waitFor(() => expect(pushedBatches).toHaveLength(1))
    expect(pushedBatches[0]?.batch.throughSeq).toBe(page.throughSeq)

    const transcript = await remoteGateway.readTranscript(ref)
    expect(transcript.entries.some(e => e.text.includes('Remote execution completed'))).toBe(true)

    // When node disconnects, reconcile returns conservative unknown + dispatch rejects with NODE_UNAVAILABLE
    bridgeRef.close()
    const offlineRec = await remoteGateway.reconcile(ref)
    expect(offlineRec.disposition).toBe('unknown')
    expect(offlineRec.observation.ownedWork).toBe('unknown')
    const offlineDispatch = await remoteGateway.dispatch({
      version: 1,
      commandId: 'cancel:att-rem',
      ordinal: 2,
      ref,
      issuedAt: new Date().toISOString(),
      kind: 'cancel',
      reason: 'test',
      deadline: new Date(Date.now() + 5000).toISOString(),
    })
    expect(offlineDispatch).toMatchObject({ state: 'rejected', error: { code: 'NODE_UNAVAILABLE', retryable: true } })
    await agentHost.shutdown()
  })

  it('rejects outbound requests with REQUEST_TIMEOUT when remote peer does not reply in time', async () => {
    const [t1, t2] = createLoopbackTransportPair()
    const p1 = new JsonRpcPeer(t1)
    const p2 = new JsonRpcPeer(t2)
    p2.onRequest('slow', () => new Promise(() => {}))
    await expect(p1.request('slow', {}, 25)).rejects.toSatisfy(
      (err: unknown) => err instanceof JsonRpcRemoteError && err.executionError?.code === 'REQUEST_TIMEOUT',
    )
    p1.close()
    p2.close()
  })

  function noLocalCli() {
    const missing = { state: 'missing', source: 'none', authentication: 'unknown', checkedAt: new Date().toISOString() } as const
    vi.spyOn(acp, 'discoverAcpRuntime').mockResolvedValue(missing)
    vi.spyOn(claude, 'discoverClaudeRuntime').mockResolvedValue(missing)
    vi.spyOn(codex, 'discoverCodexRuntime').mockResolvedValue(missing)
  }

  it('accepts authenticated real WebSocket agent-host clients over /ws/nodes, supports multi-server, and rejects bad tokens', async () => {
    noLocalCli()
    const registryA = new RemoteNodeRegistry({ owner: { controllerId: 'owner-a', profileId: 'team' } })
    const registryB = new RemoteNodeRegistry({ owner: { controllerId: 'owner-b', profileId: 'team' } })
    const wsServerA = new RemoteWsServer({
      port: 0, authTokens: ['legacy-a'], nodeCredentials: [{ nodeId: 'remote-ws-node', token: 'secret-a' }], registry: registryA,
    })
    const wsServerB = new RemoteWsServer({ port: 0, authTokens: ['secret-b'], registry: registryB })
    const addrA = await wsServerA.start()
    const addrB = await wsServerB.start()
    const urlA = `ws://${addrA.host}:${addrA.port}/ws/nodes`
    const urlB = `ws://${addrB.host}:${addrB.port}/ws/nodes`

    const stateDir = mkdtempSync(join(tmpdir(), 'agent-host-ws-'))
    dirs.push(stateDir)
    let runningHost: Awaited<ReturnType<typeof startRemoteAgentHost>> | undefined
    try {
      await expect(connectWebSocketTransport(urlA, 'wrong-token')).rejects.toThrow()
      await expect(connectWebSocketTransport(urlA, 'legacy-a')).rejects.toThrow()

      const hostConfig = {
        nodeId: 'remote-ws-node',
        stateDir,
        servers: [
          { url: urlA, token: 'secret-a' },
          { url: urlB, token: 'secret-b' },
        ],
        reconnectDelaysMs: [50, 100],
      }
      runningHost = await startRemoteAgentHost(hostConfig)

      await vi.waitFor(() => {
        expect(registryA.getNode('remote-ws-node')?.status).toBe('online')
        expect(registryB.getNode('remote-ws-node')?.status).toBe('online')
      }, { timeout: 5000 })

      const wrongNodeTransport = await connectWebSocketTransport(urlA, 'secret-a')
      const wrongNode = new JsonRpcPeer(wrongNodeTransport)
      try {
        const hello = await wrongNode.request('node.hello', {
          protocolVersion: REMOTE_PROTOCOL_VERSION, minSupportedVersion: REMOTE_PROTOCOL_VERSION,
          nodeId: 'other-node', nodeIncarnation: 'other-incarnation', hostname: 'test', platform: 'linux', arch: 'x64',
          agentHostVersion: 'test', providers: [], activeAttempts: [],
        }, 1000)
        expect(hello).toMatchObject({ accepted: false, error: { code: 'UNAUTHORIZED' } })
        expect(registryA.getNode('other-node')).toBeUndefined()
      } finally {
        wrongNode.close()
      }

      const gwA = new RemoteExecutionGateway(registryA, 'remote-ws-node')
      const gwB = new RemoteExecutionGateway(registryB, 'remote-ws-node')
      const probes = await gwA.probeRuntime({ refresh: false })
      expect(Array.isArray(probes)).toBe(true)
      const ref: AttemptRef = {
        runId: 'shared-test-run', attemptId: 'test-attempt-a', attemptNumber: 5, fence: 5,
        scope: { controllerId: 'owner-a', profileId: 'team', nodeId: 'remote-ws-node', ticketId: 'shared-ticket', assignmentId: 'asg-a' },
      }
      const otherRef: AttemptRef = {
        ...ref, runId: 'test-run-b', attemptId: 'test-attempt-b', attemptNumber: 1, fence: 1,
        scope: { ...ref.scope, controllerId: 'owner-b', assignmentId: 'asg-b' },
      }
      const cancel = (attempt: AttemptRef): Extract<ExecutionCommand, { kind: 'cancel' }> => ({
        version: 1, kind: 'cancel', commandId: `cancel:${attempt.attemptId}`, ordinal: 9999, ref: attempt,
        issuedAt: new Date().toISOString(), deadline: new Date().toISOString(), reason: 'test cancellation',
      })
      await expect(gwA.dispatch(cancel(ref))).resolves.toMatchObject({ state: 'durably-accepted' })
      await expect(gwB.dispatch(cancel(otherRef))).resolves.toMatchObject({ state: 'durably-accepted' })

      const verifyIsolation = async () => {
        await expect(gwA.inspect(ref)).resolves.toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped' })
        await expect(gwA.getCommand(cancel(ref).commandId)).resolves.toMatchObject({ receipt: { ref } })
        await expect(gwB.getCommand(cancel(ref).commandId)).resolves.toBeUndefined()
        await expect(gwB.inspect(ref)).rejects.toMatchObject({ executionError: { code: 'UNAUTHORIZED' } })
        const masqueradingRef = { ...ref, scope: { ...ref.scope, controllerId: 'owner-b' } }
        await expect(gwB.readEvents(masqueradingRef, 0, 10)).rejects.toMatchObject({ executionError: { code: 'UNAUTHORIZED' } })
        await expect(gwB.readTranscript(masqueradingRef)).rejects.toMatchObject({ executionError: { code: 'UNAUTHORIZED' } })
        await expect(gwB.dispatch(cancel(masqueradingRef))).resolves.toMatchObject({ state: 'rejected', error: { code: 'UNAUTHORIZED' } })
      }
      await verifyIsolation()
      const incarnation = runningHost.nodeIncarnation
      await runningHost.stop()
      runningHost = await startRemoteAgentHost(hostConfig)
      await vi.waitFor(() => {
        expect(registryA.getNode('remote-ws-node')).toMatchObject({ status: 'online', nodeIncarnation: runningHost!.nodeIncarnation })
        expect(registryB.getNode('remote-ws-node')).toMatchObject({ status: 'online', nodeIncarnation: runningHost!.nodeIncarnation })
      }, { timeout: 5000 })
      expect(runningHost.nodeIncarnation).not.toBe(incarnation)
      await verifyIsolation()
    } finally {
      await runningHost?.stop()
      await wsServerA.stop()
      await wsServerB.stop()
    }
  })

  it('supports reverse direct connection when AgentHost listens and SuperAgent connects as the client', async () => {
    noLocalCli()
    const stateDir = mkdtempSync(join(tmpdir(), 'agent-host-listener-'))
    dirs.push(stateDir)
    const registry = new RemoteNodeRegistry({ owner: { controllerId: 'controller-direct', profileId: 'profile-direct' } })
    const host = await startRemoteAgentHost({
      nodeId: 'direct-listener-node',
      stateDir,
      servers: [],
      listen: { host: '127.0.0.1', port: 0, token: 'direct-listener-secret' },
    })
    const address = host.listening
    expect(address).toBeDefined()
    if (!address) {
      await host.stop()
      registry.closeAll()
      return
    }
    try {
      const transport = await connectWebSocketTransport(`ws://${address.host}:${address.port}/ws/nodes`, 'direct-listener-secret')
      registry.bindTransport(transport)
      await vi.waitFor(() => {
        expect(registry.getNode('direct-listener-node')).toMatchObject({
          status: 'online',
          nodeId: 'direct-listener-node',
        })
      }, { timeout: 5000 })

      const gateway = new RemoteExecutionGateway(registry, 'direct-listener-node')
      const ref: AttemptRef = {
        runId: 'direct-listener-run',
        attemptId: 'direct-listener-attempt',
        attemptNumber: 1,
        fence: 1,
        scope: {
          controllerId: 'controller-direct',
          profileId: 'profile-direct',
          nodeId: 'direct-listener-node',
          ticketId: 'direct-listener-ticket',
          assignmentId: 'direct-listener-assignment',
        },
      }
      const receipt = await gateway.dispatch({
        version: 1,
        commandId: 'direct-listener-cancel',
        ordinal: 1,
        ref,
        issuedAt: new Date().toISOString(),
        deadline: new Date(Date.now() + 5000).toISOString(),
        kind: 'cancel',
        reason: 'topology integration test',
      })
      expect(receipt).toMatchObject({ state: 'durably-accepted', ref })
      await expect(gateway.inspect(ref)).resolves.toMatchObject({
        state: 'terminal',
        ownedWork: 'confirmed-stopped',
      })
      transport.close()
    } finally {
      registry.closeAll()
      await host.stop()
    }
  })

  it('routes remote nodeId targets through DefaultTargetResolver and RoutedExecutionGateway while keeping local runs local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-routed-gw-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'routed.db'))
    stores.push(store)

    const resolver = new DefaultTargetResolver()
    const settings = SettingsSchema.parse({ executor: { routing: hostedRouting('codex', 'gpu-box-01') } })
    const resolved = resolver.resolve({
      settings,
      ticket: { id: 't-route' } as never,
      promptRevision: '1',
      promptDigest: 'p1',
      skillsDigest: 's1',
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.plan.target).toMatchObject({ placement: 'remote', nodeId: 'gpu-box-01', providerId: 'codex' })

    const localInspect = vi.fn(async (ref: AttemptRef) => ({
      ref,
      nodeIncarnation: 'local-1',
      state: 'idle' as const,
      lastEventSeq: 1,
      ownedWork: 'confirmed-stopped' as const,
    }))
    const localGateway = {
      dispatch: vi.fn(),
      inspect: localInspect,
      readEvents: vi.fn(),
      reconcile: vi.fn(),
      readTranscript: vi.fn(),
    }

    const remoteRegistry = new RemoteNodeRegistry()
    const [ctrlT, hostT] = createLoopbackTransportPair()
    remoteRegistry.bindTransport(ctrlT)
    const hostGateway = {
      dispatch: vi.fn(async cmd => ({ commandId: cmd.commandId, ref: cmd.ref, requestDigest: 'd', state: 'durably-accepted' as const, recordedAt: new Date().toISOString() })),
      inspect: vi.fn(async (ref: AttemptRef) => ({ ref, nodeIncarnation: 'rem-1', state: 'running' as const, lastEventSeq: 3, ownedWork: 'active' as const })),
      readEvents: vi.fn(),
      reconcile: vi.fn(),
      readTranscript: vi.fn(),
    }
    const bridge = new RemoteHostBridge(hostT, {
      nodeId: 'gpu-box-01',
      nodeIncarnation: 'rem-1',
      hostname: 'gpu-box-01',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.2.0',
      gateway: hostGateway,
      probeRuntime: () => [],
    })
    await bridge.connectHandshake()

    const routed = new RoutedExecutionGateway(localGateway, remoteRegistry, store.execution)
    const remoteRef: AttemptRef = {
      scope: { profileId: 'default', ticketId: 't-rem-1', assignmentId: 'a-rem-1' },
      runId: 'r-rem-1',
      attemptId: 'att-rem-1',
      attemptNumber: 1,
      fence: 1,
    }
    store.execution.saveRun({
      runId: 'r-rem-1',
      scope: remoteRef.scope,
      target: resolved.plan.target,
      createdAt: new Date().toISOString(),
      configDigest: 'cfg',
    })
    const localRef: AttemptRef = {
      scope: { profileId: 'default', ticketId: 't-loc-1', assignmentId: 'a-loc-1' },
      runId: 'r-loc-1',
      attemptId: 'att-loc-1',
      attemptNumber: 1,
      fence: 1,
    }

    const obsRemote = await routed.inspect(remoteRef)
    expect(obsRemote.nodeIncarnation).toBe('rem-1')
    expect(hostGateway.inspect).toHaveBeenCalledTimes(1)
    expect(localInspect).not.toHaveBeenCalled()

    const obsLocal = await routed.inspect(localRef)
    expect(obsLocal.nodeIncarnation).toBe('local-1')
    expect(localInspect).toHaveBeenCalledTimes(1)
    bridge.close()
  })

  it('initializes remote workspace from shared bare mirror fetched and branched from baseBranch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-remote-wt-'))
    dirs.push(root)
    const remoteBare = join(root, 'remote.git')
    const seedDir = join(root, 'seed')
    const stateDir = join(root, 'agent-state')

    execFileSync('git', ['init', '--bare', remoteBare])
    execFileSync('git', ['clone', remoteBare, seedDir])
    execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Test'])
    execFileSync('git', ['-C', seedDir, 'checkout', '-b', 'master'])
    writeFileSync(join(seedDir, 'README.md'), 'master v1\n')
    execFileSync('git', ['-C', seedDir, 'add', 'README.md'])
    execFileSync('git', ['-C', seedDir, 'commit', '-m', 'init master'])
    execFileSync('git', ['-C', seedDir, 'push', '-u', 'origin', 'master'])

    execFileSync('git', ['-C', seedDir, 'checkout', '-b', 'dev'])
    writeFileSync(join(seedDir, 'README.md'), 'dev v1\n')
    execFileSync('git', ['-C', seedDir, 'add', 'README.md'])
    execFileSync('git', ['-C', seedDir, 'commit', '-m', 'init dev'])
    execFileSync('git', ['-C', seedDir, 'push', '-u', 'origin', 'dev'])
    execFileSync('git', ['-C', remoteBare, 'symbolic-ref', 'HEAD', 'refs/heads/master'])

    const ref1: AttemptRef = {
      scope: { controllerId: 'controller-a', profileId: 'default', ticketId: 'ticket-111111', assignmentId: 'asg-1' },
      runId: 'run-1',
      attemptId: 'att-1',
      attemptNumber: 1,
      fence: 1,
    }
    const wt1 = await ensureRemoteWorkspace(
      stateDir,
      ref1,
      '/control/work/feat-a-111111',
      { providerId: 'gitea', site: root, repository: 'remote.git' },
      'dev',
    )
    expect(readFileSync(join(wt1, 'README.md'), 'utf8').replace(/\r\n/g, '\n')).toBe('dev v1\n')
    expect(execFileSync('git', ['-C', wt1, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()).toMatch(/^ticket\/[a-f0-9]{16}\/feat-a-111111$/)
    await expect(ensureRemoteWorkspace(
      stateDir,
      ref1,
      '/control/work/feat-a-111111',
      { providerId: 'github', site: root, repository: 'remote.git' },
      'dev',
    )).rejects.toThrow('REMOTE_WORKSPACE_ORIGIN_MISMATCH')

    // Push a new commit to dev and verify a second ticket fetches it cleanly
    writeFileSync(join(seedDir, 'README.md'), 'dev v2\n')
    execFileSync('git', ['-C', seedDir, 'add', 'README.md'])
    execFileSync('git', ['-C', seedDir, 'commit', '-m', 'update dev'])
    execFileSync('git', ['-C', seedDir, 'push', 'origin', 'dev'])

    const ref2: AttemptRef = {
      scope: { controllerId: 'controller-a', profileId: 'default', ticketId: 'ticket-222222', assignmentId: 'asg-2' },
      runId: 'run-2',
      attemptId: 'att-2',
      attemptNumber: 1,
      fence: 1,
    }
    const wt2 = await ensureRemoteWorkspace(
      stateDir,
      ref2,
      '/control/work/feat-b-222222',
      { providerId: 'gitea', site: root, repository: 'remote.git' },
      'dev',
    )
    expect(readFileSync(join(wt2, 'README.md'), 'utf8').replace(/\r\n/g, '\n')).toBe('dev v2\n')
    expect(execFileSync('git', ['-C', wt2, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()).toMatch(/^ticket\/[a-f0-9]{16}\/feat-b-222222$/)
  }, 30_000)
})
