import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentHost, LocalExecutionGateway } from '../src/execution/agent-host/host.ts'
import { DefaultAgentRegistry } from '../src/execution/agent-host/agent-registry.ts'
import type {
  AgentAdapter,
  AgentOpenSpec,
  AgentRuntime,
  AgentSession,
  AttemptRef,
  ControlRequest,
  ControlResponse,
  ExecutionCapabilities,
  ExecutionTurn,
  ToolBinding,
} from '../src/execution/contracts/hosted.ts'
import { REMOTE_PROTOCOL_VERSION, type EventsBatchNotification, type NodeHelloParams } from '../src/execution/contracts/remote-protocol.ts'
import { RemoteExecutionGateway } from '../src/execution/remote/gateway.ts'
import { RemoteHostBridge } from '../src/execution/remote/host-bridge.ts'
import { createLoopbackTransportPair, JsonRpcPeer, JsonRpcRemoteError } from '../src/execution/remote/json-rpc-peer.ts'
import { DefaultTargetResolver } from '../src/execution/application/target-resolver.ts'
import { RemoteNodeRegistry } from '../src/execution/remote/node-registry.ts'
import { RoutedExecutionGateway } from '../src/execution/remote/routed-gateway.ts'
import { ensureRemoteWorkspace, startRemoteAgentHost } from '../src/execution/remote/cli.ts'
import { connectWebSocketTransport, RemoteWsServer } from '../src/execution/remote/ws-transport.ts'
import { SettingsSchema } from '../src/policy.ts'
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
  const dirs: string[] = []
  const stores: Store[] = []
  afterEach(() => {
    for (const s of stores.splice(0)) s.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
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

    const controlRegistry = new RemoteNodeRegistry({
      onControlCall: async (nodeId, req): Promise<ControlResponse> => {
        receivedControlCalls.push({ nodeId, req })
        return { callId: req.callId, state: 'ok', result: { accepted: true, by: 'control-plane' } }
      },
      onEventsBatch: (nodeId, batch) => pushedBatches.push({ nodeId, batch }),
    })

    let bridgeRef!: RemoteHostBridge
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
    })

    const [ctrlT, hostT] = createLoopbackTransportPair()
    controlRegistry.bindTransport(ctrlT)
    bridgeRef = new RemoteHostBridge(hostT, {
      nodeId: 'gpu-box-01',
      nodeIncarnation: 'inc-remote-1',
      hostname: 'gpu-box-01',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.1.0',
      gateway: new LocalExecutionGateway(agentHost),
      probeRuntime: async () => [{
        providerId: 'codex',
        adapterVersion: '1.0.0',
        probe: await mockAdapter.probe(runtime, new AbortController().signal),
      }],
    })
    await bridgeRef.connectHandshake()

    const remoteGateway = new RemoteExecutionGateway(controlRegistry, 'gpu-box-01')
    const probes = await remoteGateway.probeRuntime({ refresh: true })
    expect(probes).toHaveLength(1)
    expect(probes[0]?.providerId).toBe('codex')

    const ref: AttemptRef = {
      scope: { profileId: 'default', ticketId: 't-rem', assignmentId: 'a-rem' },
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
        workspace: { nodeId: 'gpu-box-01', workspaceId: '/w/t-rem', directory: '/w/t-rem', repository: null, verifiedAt: new Date().toISOString() },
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

  it('accepts authenticated real WebSocket dsh-agent-host clients over /ws/nodes, supports multi-server, and rejects bad tokens', async () => {
    const registryA = new RemoteNodeRegistry()
    const registryB = new RemoteNodeRegistry()
    const wsServerA = new RemoteWsServer({ port: 0, authTokens: ['secret-a'], registry: registryA })
    const wsServerB = new RemoteWsServer({ port: 0, authTokens: ['secret-b'], registry: registryB })
    const addrA = await wsServerA.start()
    const addrB = await wsServerB.start()
    const urlA = `ws://${addrA.host}:${addrA.port}/ws/nodes`
    const urlB = `ws://${addrB.host}:${addrB.port}/ws/nodes`

    const stateDir = mkdtempSync(join(tmpdir(), 'dsh-agent-host-ws-'))
    dirs.push(stateDir)
    let runningHost: Awaited<ReturnType<typeof startRemoteAgentHost>> | undefined
    try {
      await expect(connectWebSocketTransport(urlA, 'wrong-token')).rejects.toThrow()

      runningHost = await startRemoteAgentHost({
        nodeId: 'remote-ws-node',
        stateDir,
        servers: [
          { url: urlA, token: 'secret-a' },
          { url: urlB, token: 'secret-b' },
        ],
        reconnectDelaysMs: [50, 100],
      })

      await vi.waitFor(() => {
        expect(registryA.getNode('remote-ws-node')?.status).toBe('online')
        expect(registryB.getNode('remote-ws-node')?.status).toBe('online')
      }, { timeout: 5000 })

      const gwA = new RemoteExecutionGateway(registryA, 'remote-ws-node')
      const probes = await gwA.probeRuntime({ refresh: false })
      expect(Array.isArray(probes)).toBe(true)
    } finally {
      await runningHost?.stop()
      await wsServerA.stop()
      await wsServerB.stop()
    }
  })

  it('routes remote nodeId targets through DefaultTargetResolver and RoutedExecutionGateway while keeping local runs local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-routed-gw-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'routed.db'))
    stores.push(store)

    const resolver = new DefaultTargetResolver()
    const settings = SettingsSchema.parse({ executor: { driver: 'codex', nodeId: 'gpu-box-01' } })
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
      scope: { profileId: 'default', ticketId: 'ticket-111111', assignmentId: 'asg-1' },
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
    expect(readFileSync(join(wt1, 'README.md'), 'utf8')).toBe('dev v1\n')
    expect(execFileSync('git', ['-C', wt1, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()).toBe('ticket/feat-a-111111')

    // Push a new commit to dev and verify a second ticket fetches it cleanly
    writeFileSync(join(seedDir, 'README.md'), 'dev v2\n')
    execFileSync('git', ['-C', seedDir, 'add', 'README.md'])
    execFileSync('git', ['-C', seedDir, 'commit', '-m', 'update dev'])
    execFileSync('git', ['-C', seedDir, 'push', 'origin', 'dev'])

    const ref2: AttemptRef = {
      scope: { profileId: 'default', ticketId: 'ticket-222222', assignmentId: 'asg-2' },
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
    expect(readFileSync(join(wt2, 'README.md'), 'utf8')).toBe('dev v2\n')
    expect(execFileSync('git', ['-C', wt2, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()).toBe('ticket/feat-b-222222')
  })
})
