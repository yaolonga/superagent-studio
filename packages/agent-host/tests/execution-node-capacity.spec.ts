import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { targetRequirements } from '@superagent-studio/contracts/eligibility'
import { remoteNodeLoad } from '@superagent-studio/contracts/remote-protocol'
import type { AgentHostServices, AttemptObservation, ExecutionCommand, ExecutionTurn } from '@superagent-studio/contracts/hosted'
import { DefaultAgentRegistry } from '../src/agent-registry.ts'
import { AgentHost } from '../src/host.ts'
import { ExecutionLedgerStore } from '../src/ledger.ts'
import { ACP_CAPABILITIES } from '../src/providers/shared/cli-capabilities.ts'
import { createEndpointGateway, EndpointOwnership } from '../src/remote/endpoint-ownership.ts'
import { RemoteExecutionGateway } from '../src/remote/gateway.ts'
import { RemoteHostBridge } from '../src/remote/host-bridge.ts'
import { registerHubHost } from '../src/remote/hub-host.ts'
import { createLoopbackTransportPair, JsonRpcPeer } from '../src/remote/json-rpc-peer.ts'
import { activeAgentHostConfig } from '../src/remote/management/config.ts'
import { RemoteNodeRegistry } from '../src/remote/node-registry.ts'
import { recoverInterruptedAttempts } from '../src/remote/recover-interrupted.ts'
import { connectWebSocketTransport } from '../src/remote/ws-transport.ts'

vi.mock('../src/remote/ws-transport.ts', () => ({ connectWebSocketTransport: vi.fn() }))

const nodeId = 'shared-node'
const at = '2026-12-01T00:00:00.000Z'
const full = { state: 'rejected', error: { code: 'NODE_CAPACITY_EXHAUSTED', retryable: true } }
const owner = (profileId: string) => ({ controllerId: `controller-${profileId}`, profileId })
const turn = (id: string): ExecutionTurn => ({ id, mode: 'next-turn', inputs: [], providedThroughSeq: 0 })

function start(id: string): Extract<ExecutionCommand, { kind: 'start' }> {
  const scope = { ...owner(id), nodeId, ticketId: 'same-ticket', assignmentId: 'same-assignment' }
  return {
    version: 1, kind: 'start', commandId: `start-${id}`, ordinal: 1, issuedAt: at, initialTurn: turn('first'),
    ref: { scope, runId: `run-${id}`, attemptId: id, attemptNumber: 1, fence: 1 },
    spec: {
      target: { id: 'remote', placement: 'remote', nodeId, providerId: 'fixture', runtimeId: 'local', configRevision: 'v1' },
      effectiveConfigDigest: 'digest', workspace: { nodeId, directory: '/work', workspaceId: id, verifiedAt: at, repository: null },
      requirements: targetRequirements(ACP_CAPABILITIES, { executor: {} }), negotiated: ACP_CAPABILITIES,
      tools: { bindingId: id, toolNames: [], schemaRevision: '1' }, budget: { maxTurnMs: 0 },
      continuity: { kind: 'new', conversationKey: id },
      brief: { title: id, assignment: id, acceptanceCriteria: [], skills: [],
        mandate: { digest: 'digest', policyVersion: '1', strength: 'explicit', scope: id },
        prompt: { digest: 'digest', revision: '1', content: [] } },
    },
  }
}

function cancel({ ref }: ExecutionCommand): ExecutionCommand {
  return { version: 1, kind: 'cancel', ref, commandId: `stop-${ref.attemptId}`, ordinal: 3, issuedAt: at, reason: 'stop', deadline: at }
}

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

function fixture(options: {
  limit?: number
  prepare?: (command: ExecutionCommand) => Promise<ExecutionCommand>
  stop?: () => Promise<AttemptObservation['ownedWork']>
  opening?: Promise<void>
  resolving?: () => Promise<void>
} = {}) {
  const db = new DatabaseSync(':memory:')
  cleanup.push(() => db.close())
  const maxConcurrentAttempts = options.limit ?? 1
  const ledger = new ExecutionLedgerStore(db, maxConcurrentAttempts)
  const ownership = new EndpointOwnership(db)
  const registry = new DefaultAgentRegistry()
  const sessions = new Map<string, AgentHostServices>()
  const submitted: string[] = []
  registry.register({
    describe: () => ({ id: 'fixture', title: 'Fixture', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: ['acp'] }),
    probe: vi.fn(),
    async open({ ref }, services) {
      sessions.set(ref.attemptId, services)
      await options.opening
      const observation = (): AttemptObservation => ({ ref, nodeIncarnation: 'old', state: 'running', ownedWork: 'active', lastEventSeq: 0 })
      return {
        async submit(input) {
          submitted.push(`${ref.attemptId}/${input.id}`)
          return { turnId: input.id, inputIds: [], evidence: 'process-started', at }
        },
        async inspect() { return observation() },
        async cancel() { return { ...observation(), state: 'terminal', ownedWork: await options.stop?.() ?? 'confirmed-stopped' } },
        async close() {},
      }
    },
  })
  const host = new AgentHost({ nodeId, nodeIncarnation: 'old', ledger, registry,
    toolService: { revokeAttempt: vi.fn(), invoke: vi.fn() }, prepareCommand: options.prepare,
    resolveBinding: () => undefined,
    async resolveRuntime(id) {
      await options.resolving?.()
      return { id, providerId: 'fixture', nodeId, connection: 'acp', installationRef: 'fake', configRevision: 'v1', options: {} }
    },
  })
  async function connect(profileId: string, route: 'client' | 'server' | 'hub') {
    const [control, node] = createLoopbackTransportPair()
    const project = owner(profileId)
    const nodes = new RemoteNodeRegistry({ owner: project, heartbeatIntervalMs: 10 })
    cleanup.push(() => nodes.closeAll())
    const hub = route === 'hub'
    nodes.bindTransport(control, hub ? nodeId : undefined, hub ? vi.fn() : undefined, route === 'server' ? { directClientId: 'direct' } : {})
    const endpoint = hub ? ownership.pinHub('wss://hub.example.test', 'channel', project)! : route
    if (!hub) expect(ownership.pin(endpoint, project)).toBe(true)
    const gateway = createEndpointGateway({ endpoint, nodeId, ownership, ledger, local: host,
      ready: () => true, accept: command => host.accept(command) })
    const bridge = new RemoteHostBridge(node, { nodeId, nodeIncarnation: 'old', platform: 'linux', arch: 'x64', hostname: 'fixture',
      agentHostVersion: '1', probeRuntime: () => [], gateway, runningCount: () => host.runningCount(), maxConcurrentAttempts,
      directBindingVersion: hub ? undefined : 1 })
    const handshake = await bridge.connectHandshake()
    if (!handshake.accepted) throw new Error(handshake.error.message)
    bridge.confirmBinding(handshake.controlPlaneIncarnation)
    return { remote: new RemoteExecutionGateway(nodes, nodeId), close: () => bridge.close(), status: () => nodes.getNode(nodeId) }
  }
  return { db, ledger, sessions, submitted, host, ownership, connect }
}

it('Hub 注册和每次心跳都可见同一节点的最新占用', async () => {
  const { host, ledger, ownership } = fixture()
  const [server, node] = createLoopbackTransportPair()
  vi.mocked(connectWebSocketTransport).mockResolvedValueOnce(node)
  const hub = new JsonRpcPeer(server)
  const ready = Promise.withResolvers<void>()
  const registration = vi.fn(() => ({ version: 2 }))
  const ping = vi.fn(() => ({ version: 2 }))
  hub.onRequest('hub.register', registration)
  hub.onRequest('hub.ping', ping)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const close = registerHubHost({
    hub: { endpointUrl: 'wss://hub.example.test', token: 'fixture' }, delays: [1], bridges: new Map(),
    host: { nodeId, nodeIncarnation: 'old', platform: 'linux', arch: 'x64', hostname: 'fixture',
      agentHostVersion: '1', probeRuntime: () => [], runningCount: () => host.runningCount(), maxConcurrentAttempts: 1 },
    ownership, ledger, local: host, accept: command => host.accept(command), lifecycle: vi.fn(),
    onStatus: status => { if (status.state === 'connected') ready.resolve() },
  })
  try {
    await ready.promise
    expect(registration.mock.calls[0]).toContainEqual(expect.objectContaining({ runningCount: 0, maxConcurrentAttempts: 1 }))
    await host.dispatch(start('a'))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ping.mock.calls[0]).toContainEqual({ runningCount: 1, maxConcurrentAttempts: 1 })
  } finally {
    await close()
    vi.useRealTimers()
  }
})

it('直连两种方向和 Hub 共抢最后一个名额，断线不释放，重放与取消不再排队', async () => {
  const preparing = Promise.withResolvers<void>()
  const stopping = Promise.withResolvers<'confirmed-stopped'>()
  const { host, ledger, submitted, connect } = fixture({
    prepare: async command => { await preparing.promise; return command }, stop: () => stopping.promise,
  })
  const client = await connect('a', 'client')
  const server = await connect('b', 'server')
  const hub = await connect('c', 'hub')
  const a = start('a'), b = start('b'), c = start('c')
  expect(hub.status()).toMatchObject({ runningCount: 0, maxConcurrentAttempts: 1 })
  const [winner, second, third] = await Promise.all([
    client.remote.dispatch(a), server.remote.dispatch(b), hub.remote.dispatch(c),
  ])
  expect(winner?.state).toBe('durably-accepted')
  expect(second).toMatchObject(full)
  expect(third).toMatchObject(full)
  expect(ledger.getCommandRecord(c.commandId)).toBeUndefined()
  expect(submitted).toEqual([])
  client.close()
  expect(host.runningCount()).toBe(1)
  await vi.waitFor(() => expect(hub.status()).toMatchObject({ runningCount: 1, maxConcurrentAttempts: 1 }))
  const again = await connect('a', 'client')
  expect(await again.remote.dispatch(a)).toEqual(winner)
  expect(await again.remote.dispatch({ ...a, ordinal: 2 })).toMatchObject({ error: { code: 'COMMAND_CONFLICT' } })
  preparing.resolve()
  await vi.waitFor(() => expect(ledger.getCommandRecord(a.commandId)?.status).toBe('settled'))
  expect(await again.remote.inspect(a.ref)).toMatchObject({ state: 'running' })
  expect((await again.remote.dispatch(cancel(a))).state).toBe('durably-accepted')
  expect(await hub.remote.dispatch(c)).toMatchObject(full)
  stopping.resolve('confirmed-stopped')
  await vi.waitFor(() => expect(host.runningCount()).toBe(0))
  expect((await hub.remote.dispatch(c)).state).toBe('durably-accepted')
  await vi.waitFor(() => expect(submitted).toEqual(['a/first', 'c/first']))
  expect(await server.remote.dispatch(b)).toMatchObject(full)
})

it('turn.ended 单独出现仍占用，确认空闲才释放，下一轮 submit 复用原命令重试', async () => {
  const { host, ledger, sessions, submitted } = fixture()
  const a = start('a'), b = start('b')
  await host.dispatch(a)
  const service = sessions.get('a')!
  await service.emit({ localEventId: 'end', payload: { kind: 'turn.ended', turnId: 'first', status: 'completed' } })
  expect(await host.dispatch(b)).toMatchObject(full)
  const idle: AttemptObservation = { ref: a.ref, nodeIncarnation: 'old', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }
  await service.emit({ localEventId: 'idle', payload: { kind: 'attempt.status', observation: idle } })
  expect((await host.dispatch(b)).state).toBe('durably-accepted')
  const next: ExecutionCommand = { version: 1, kind: 'submit', ref: a.ref, commandId: 'follow-up', ordinal: 2, issuedAt: at, turn: turn('next') }
  expect(await host.dispatch(next)).toMatchObject({ state: 'rejected', error: { ...full.error, phase: 'input' } })
  expect(ledger.getCommandRecord(next.commandId)).toBeUndefined()
  await host.dispatch(cancel(b))
  const accepted = await host.dispatch(next)
  expect(accepted.state).toBe('durably-accepted')
  expect(await host.dispatch(next)).toEqual(accepted)
  expect(submitted).toEqual(['a/first', 'b/first', 'a/next'])
  expect(host.runningCount()).toBe(1)
})

it('有空余名额时也不能在一个会话交错启动两个 next-turn', async () => {
  const { host, submitted, ledger, sessions } = fixture({ limit: 2 })
  const a = start('a')
  await host.dispatch(a)
  const next: ExecutionCommand = { version: 1, kind: 'submit', ref: a.ref, commandId: 'follow-up', ordinal: 2, issuedAt: at, turn: turn('next') }
  expect(await host.dispatch(next)).toMatchObject({ state: 'rejected', error: { code: 'ATTEMPT_BUSY', phase: 'input', retryable: true } })
  expect(ledger.getCommandRecord(next.commandId)).toBeUndefined()
  expect((await host.dispatch(start('b'))).state).toBe('durably-accepted')
  expect(submitted).toEqual(['a/first', 'b/first'])
  expect(host.runningCount()).toBe(2)
  await sessions.get('a')!.emit({ localEventId: 'idle', payload: { kind: 'attempt.status', observation: {
    ref: a.ref, nodeIncarnation: 'old', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0,
  } } })
  expect((await host.dispatch(next)).state).toBe('durably-accepted')
  expect(submitted).toEqual(['a/first', 'b/first', 'a/next'])
  expect(host.runningCount()).toBe(2)
})

it('准备失败释放名额，重启后未核验的遗留进程仍占用，核验后原命令可入场', async () => {
  const { host, db, ledger } = fixture({ prepare: async command => {
    if (command.ref.attemptId === 'bad') throw new Error('workspace failed')
    return command
  } })
  await expect(host.dispatch(start('bad'))).rejects.toThrow('workspace failed')
  expect(host.runningCount()).toBe(0)
  const a = start('a'), b = start('b')
  await host.dispatch(a)
  const restarted = new ExecutionLedgerStore(db, 1)
  recoverInterruptedAttempts(db, restarted, nodeId, 'new')
  expect(restarted.getAttempt('a')?.observation).toMatchObject({ state: 'terminal', ownedWork: 'unknown' })
  expect(restarted.recordCommand(b, 'digest').receipt).toMatchObject(full)
  expect(ledger.getAcceptedAttemptRef('b')).toBeUndefined()
  restarted.resolveUnknownAttemptStopped(a.ref, { operator: 'tester', evidence: 'verified', at })
  expect(restarted.recordCommand(b, 'digest').receipt.state).toBe('durably-accepted')
})

it('打开会话期间取消，驱动无法确认停止时继续占用名额', async () => {
  const opening = Promise.withResolvers<void>()
  const { host, sessions, ledger } = fixture({ opening: opening.promise, stop: async () => { throw new Error('stop unknown') } })
  const a = start('a')
  const started = host.dispatch(a)
  await vi.waitFor(() => expect(sessions.has('a')).toBe(true))
  await host.dispatch(cancel(a))
  opening.resolve()
  await started
  expect(ledger.getAttempt('a')?.observation.ownedWork).toBe('unknown')
  expect(await host.dispatch(start('b'))).toMatchObject(full)
})

it('解析运行配置期间关闭节点，留下可对账的停止记录并释放名额', async () => {
  const entered = Promise.withResolvers<void>()
  const resolved = Promise.withResolvers<void>()
  const { host, sessions, ledger } = fixture({ resolving: () => {
    entered.resolve()
    return resolved.promise
  } })
  const a = start('a')
  expect(host.accept(a).state).toBe('durably-accepted')
  await entered.promise
  const stopped = host.shutdown()
  resolved.resolve()
  await stopped
  expect(sessions.size).toBe(0)
  expect(ledger.getCommandRecord(a.commandId)?.status).toBe('failed')
  expect(ledger.getAttempt('a')?.observation).toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped' })
  expect(host.runningCount()).toBe(0)
})

it('旧配置默认四个名额，显式配置只允许正安全整数', () => {
  const config = { nodeId, stateDir: '/fixture', servers: [] }
  expect(activeAgentHostConfig(config).maxConcurrentAttempts).toBe(4)
  expect(activeAgentHostConfig({ ...config, maxConcurrentAttempts: 2 }).maxConcurrentAttempts).toBe(2)
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => activeAgentHostConfig({ ...config, maxConcurrentAttempts: value })).toThrow('maxConcurrentAttempts')
  }
})

it('旧节点和异常报文不虚报可用名额，合法的零负载可保留', () => {
  expect(remoteNodeLoad({ runningCount: 0 })).toEqual({ runningCount: 0 })
  expect(remoteNodeLoad({ runningCount: -1, maxConcurrentAttempts: 0 })).toEqual({})
  expect(remoteNodeLoad({ runningCount: 1.5, maxConcurrentAttempts: '2' })).toEqual({})
  expect(remoteNodeLoad({ runningCount: 3, maxConcurrentAttempts: 2 })).toEqual({ runningCount: 3, maxConcurrentAttempts: 2 })
})
