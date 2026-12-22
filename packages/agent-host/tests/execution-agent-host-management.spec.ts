import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as acp from '../src/providers/acp/discovery.ts'
import * as claude from '../src/providers/claude/discovery.ts'
import * as codex from '../src/providers/codex/discovery.ts'
import { activeAgentHostConfig, readAgentHostConfig, readAgentHostStartupConfig, secureManagementEndpoint, writeAgentHostConfig } from '../src/remote/management/config.ts'
import { parseLegacyAgentHostArgs } from '../src/remote/management/legacy-config.ts'
import { startAgentHostWeb } from '../src/remote/management/web.ts'
import { agentHostStatus, prepareAgentHostRestart, registerAgentHostProcess, stopAgentHost } from '../src/remote/management/process.ts'
import { runAgentHostCommand } from '../src/remote/management/commands.ts'
import { startRemoteAgentHost } from '../src/remote/cli.ts'
import { RemoteHostBridge } from '../src/remote/host-bridge.ts'
import { JsonRpcPeer } from '../src/remote/json-rpc-peer.ts'
import { RemoteNodeRegistry } from '../src/remote/node-registry.ts'
import { connectWebSocketTransport, RemoteWsServer } from '../src/remote/ws-transport.ts'
import { installedProviderRuntime, missingProviderRuntime } from './fixtures/provider-probe.ts'

const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('AgentHost 本机管理配置', () => {
  it('帮助与执行器探测均无需启动服务、创建节点身份或输出本机凭据目录', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host inventory '))
    directories.push(directory)
    const configPath = join(directory, '未初始化', 'agent-host.json')
    const start = vi.fn(), legacy = vi.fn(), out = vi.spyOn(console, 'log').mockImplementation(() => {})
    const primary = vi.spyOn(codex, 'discoverCodexRuntime').mockResolvedValue({
      state: 'missing', source: 'none', checkedAt: '', authentication: 'unknown', codexHome: 'private-home', models: [],
    })
    vi.spyOn(claude, 'discoverClaudeRuntime').mockRejectedValue(new Error('private-error'))
    vi.spyOn(acp, 'discoverAcpRuntime').mockImplementation(async ({ id }) => id === 'kimi'
      ? installedProviderRuntime('/node/kimi') : missingProviderRuntime)
    await runAgentHostCommand(['--help'], 'agent-host.js', start, legacy)
    await runAgentHostCommand(['restart', '--help', '-d'], 'agent-host.js', start, legacy)
    expect(out).toHaveBeenCalledWith(expect.stringContaining('providers'))
    expect(primary).not.toHaveBeenCalled()
    await runAgentHostCommand(['providers', '--config', configPath], 'agent-host.js', start, legacy)
    const text = out.mock.calls.at(-1)![0]
    expect(JSON.parse(text).providers).toContainEqual(expect.objectContaining({ id: 'kimi', available: true }))
    expect(text).not.toMatch(/private-home|private-error/)
    expect(primary).toHaveBeenCalledExactlyOnceWith({ stateDir: join(directory, '未初始化') })
    expect(start).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
    expect(existsSync(join(directory, '未初始化'))).toBe(false)
  })

  it('同目录的不同配置各自注册和停止，拒绝同一配置重复启动', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host process-'))
    directories.push(directory)
    const a = join(directory, 'a.json'), b = join(directory, 'b.json')
    const first = await registerAgentHostProcess(a)
    const second = await registerAgentHostProcess(b)
    const stopped: string[] = []
    try {
      expect(await agentHostStatus(a)).toMatchObject({ running: false, state: 'starting' })
      await expect(stopAgentHost(a)).rejects.toThrow(/无法完成停止/)
      first.ready(async () => { stopped.push('a') })
      second.ready(async () => { stopped.push('b') })
      await expect(registerAgentHostProcess(a)).rejects.toThrow(/已有运行中的/)
      expect(await agentHostStatus(a)).toMatchObject({ running: true, pid: process.pid })
      expect(await stopAgentHost(a)).toBe(true)
      expect(await stopAgentHost(a)).toBe(false)
      expect(stopped).toEqual(['a'])
      expect(existsSync(`${a}.pid`)).toBe(false)
      expect(await agentHostStatus(b)).toMatchObject({ running: true, pid: process.pid })
      expect(await stopAgentHost(b)).toBe(true)
      expect(stopped).toEqual(['a', 'b'])
    } finally { first.release(); second.release() }
  })

  it('残留记录即使指向存活的 PID，也绝不向它发信号', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host-stale-'))
    directories.push(directory)
    const config = join(directory, 'node.json')
    const signal = vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('unexpected OS signal') })
    try {
      writeFileSync(join(directory, 'agent-host.pid'), String(process.pid))
      for (const stale of ['truncated {', String(process.pid), JSON.stringify({ pid: process.pid, instance: 'long-gone' })]) {
        writeFileSync(`${config}.pid`, stale)
        expect(await agentHostStatus(config)).toMatchObject({ running: false, pid: null })
        expect(await stopAgentHost(config)).toBe(false)
      }
      expect(signal).not.toHaveBeenCalled()
    } finally { signal.mockRestore() }
  })

  it('PID 相同但实例标识不符，拒绝停止并保留其他实例的记录', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host-mismatch-'))
    directories.push(directory)
    const config = join(directory, 'worker.json')
    const running = await registerAgentHostProcess(config)
    const stop = vi.fn(async () => {})
    running.ready(stop)
    try {
      writeFileSync(`${config}.pid`, JSON.stringify({ pid: process.pid, instance: 'other-instance' }))
      await expect(stopAgentHost(config)).rejects.toThrow(/不匹配/)
      expect(stop).not.toHaveBeenCalled()
    } finally { running.release() }
    expect(existsSync(`${config}.pid`)).toBe(true)
  })

  it('关闭失败时不删除运行记录，后续仍能查询', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host-failure-'))
    directories.push(directory)
    const config = join(directory, 'worker.json')
    const running = await registerAgentHostProcess(config)
    running.ready(async () => { throw new Error('shutdown failed') })
    try {
      await expect(stopAgentHost(config)).rejects.toThrow(/无法完成停止/)
      expect(await agentHostStatus(config)).toMatchObject({ running: true, pid: process.pid })
    } finally { running.release() }
  })

  it('缺失 --config 的值时拒绝回落到默认节点', async () => {
    for (const args of [['stop', '--config'], ['restart', '--config', '-d']]) {
      await expect(runAgentHostCommand(args, 'agent-host.js', vi.fn(), vi.fn())).rejects.toThrow(/--config/)
    }
  })
  it('保存与启动拒绝保留名和非规范节点 ID，同时允许在管理页修正旧配置', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-identity-'))
    directories.push(directory)
    const path = join(directory, 'test.json')
    const base = { servers: [{ url: 'ws://example.test/ws/nodes' }] }
    for (const nodeId of ['self', ' foo', 'foo\t', '   ', 17]) {
      expect(() => writeAgentHostConfig({ ...base, nodeId }, path)).toThrow(/节点 ID/)
      writeFileSync(path, JSON.stringify({ ...base, nodeId }))
      expect(readAgentHostConfig(path).nodeId).toEqual(nodeId)
      expect(() => readAgentHostStartupConfig(path)).toThrow(/节点 ID/)
    }
    expect(writeAgentHostConfig({ ...base, nodeId: '' }, path).nodeId).toBeTruthy()
    expect(writeAgentHostConfig({ ...base, nodeId: 'worker-1' }, path).nodeId).toBe('worker-1')
  })

  it('保存并读取多 server、Hub、直连监听和 stateDir 配置', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-config-'))
    directories.push(directory)
    const configPath = join(directory, 'agent-host.config.json')
    const config = writeAgentHostConfig({
      nodeId: 'worker-test',
      stateDir: join(directory, 'state'),
      servers: [{ url: 'ws://superagent.test/ws/nodes', token: 'server-token' }],
      hub: { endpointUrl: 'ws://manager.test/ws/execution-hub/node', token: 'hub-token' },
      listen: { host: '127.0.0.1', port: 19830, token: 'listen-token' },
    }, configPath)

    expect(readAgentHostConfig(configPath)).toEqual(config)
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({ nodeId: 'worker-test', servers: [{ token: 'server-token' }] })
  })

  it('禁用连接只关闭运行路径而保留配置，重启前先校验新配置', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-disabled-'))
    directories.push(directory)
    const configPath = join(directory, 'worker.json')
    const persisted = writeAgentHostConfig({ nodeId: 'worker', stateDir: directory, serversEnabled: false,
      servers: [{ url: 'ws://superagent.test/ws/nodes', token: 'server-token' }],
      listen: { enabled: false, host: '127.0.0.1', port: 19840, token: 'listen-token' },
      hub: { enabled: false, endpointUrl: 'ws://manager.test/ws/execution-hub/node', token: 'hub-token' },
    }, configPath)
    expect(readAgentHostConfig(configPath)).toEqual(persisted)
    expect(activeAgentHostConfig(persisted)).toMatchObject({ servers: [], listen: undefined, hub: undefined })
    expect(() => readAgentHostStartupConfig(configPath)).toThrow(/请先启用至少一种连接/)

    const running = await registerAgentHostProcess(configPath)
    running.ready(async () => {})
    try {
      await expect(prepareAgentHostRestart(configPath, {})).rejects.toThrow(/请先启用/)
      expect(await agentHostStatus(configPath)).toMatchObject({ running: true, pid: process.pid })
    } finally { running.release() }

    writeAgentHostConfig({ ...persisted, serversEnabled: false,
      servers: [{ url: 'http://should-not-validate.test' }] }, configPath)
    expect(activeAgentHostConfig(readAgentHostConfig(configPath)).servers).toEqual([])
    expect(() => writeAgentHostConfig({ ...readAgentHostConfig(configPath), serversEnabled: true }, configPath))
      .toThrow(/server 地址必须使用/)
  })

  it('拒绝无效或重复的 WebSocket server 地址', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-config-'))
    directories.push(directory)
    const path = join(directory, 'config.json')
    for (const url of ['https://superagent.test', 'ws://example:0/', 'ws://example/#fragment', 'ws://user:pass@example/']) {
      expect(() => writeAgentHostConfig({ servers: [{ url }] }, path)).toThrow('server 地址必须使用 ws:// 或 wss://')
    }
    expect(() => writeAgentHostConfig({ servers: [{ url: 'ws://EXAMPLE:80' }, { url: 'ws://example/' }] }, path))
      .toThrow(/不能重复连接/)
  })

  it('拒绝已禁用连接中的无效管理等级，只把 WSS 或回环 WS 视为受保护通道', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-grants-'))
    directories.push(directory)
    const path = join(directory, 'config.json')
    for (const config of [
      { listen: { enabled: false, managementAccess: 'admin' } },
      { serversEnabled: false, servers: [{ managementAccess: true }] },
      { hub: { enabled: false, managementAccess: null } },
      { hub: { enabled: false, projectManagementAccess: 'owner' } },
    ]) expect(() => writeAgentHostConfig({ nodeId: 'node', ...config }, path)).toThrow(/远程管理权限/)
    expect(existsSync(path)).toBe(false)
    for (const url of ['ws://127.0.0.1:4000', 'ws://[::1]', 'ws://localhost', 'wss://studio.test']) {
      expect(secureManagementEndpoint(url)).toBe(true)
    }
    for (const url of ['ws://127.0.0.1.example.test', 'ws://192.168.1.1', 'ws://0.0.0.0']) {
      expect(secureManagementEndpoint(url)).toBe(false)
    }
  })

  it('旧式 CLI 参数可配置 AgentHost 作为直连服务端', () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-host-listener-'))
    directories.push(directory)
    const configPath = join(directory, 'agent-host.config.json')
    const parsed = parseLegacyAgentHostArgs([
      '--listen-host', '127.0.0.1', '--listen-port', '19840', '--listen-token', 'direct-token',
    ])

    expect(parsed.listen).toEqual({ host: '127.0.0.1', port: 19840, token: 'direct-token' })
    writeAgentHostConfig(parsed, configPath)
    expect(readAgentHostConfig(configPath).listen).toEqual(parsed.listen)
  })

  it('旧式 CLI 支持配置多个 SuperAgent、各自 Token，并同时开启监听', () => {
    const config = parseLegacyAgentHostArgs([
      '--server', 'ws://superagent-a.test/ws/nodes', '--token', 'token-a',
      '--server', 'wss://superagent-b.test/ws/nodes', '--token', 'token-b',
      '--listen-host', '0.0.0.0', '--listen-port', '19840', '--listen-token', 'listen-token',
    ])
    expect(config.servers).toEqual([
      { url: 'ws://superagent-a.test/ws/nodes', token: 'token-a' },
      { url: 'wss://superagent-b.test/ws/nodes', token: 'token-b' },
    ])
    expect(config.listen).toEqual({ host: '0.0.0.0', port: 19840, token: 'listen-token' })
    expect(parseLegacyAgentHostArgs([
      '--token', 'token-a', '--server', 'ws://superagent-a.test/ws/nodes',
      '--token', 'token-b', '--server', 'wss://superagent-b.test/ws/nodes',
    ]).servers).toEqual(config.servers)
  })

  it('AgentHost 同时监听 SuperAgent、连接两个 SuperAgent，并连接 Studio Hub', async () => {
    const missing = { state: 'missing', source: 'none', authentication: 'unknown', checkedAt: new Date().toISOString() } as const
    const acpProbe = vi.spyOn(acp, 'discoverAcpRuntime').mockImplementation(async ({ id }) => id === 'gemini'
      ? installedProviderRuntime('/node/gemini', '0.73') : missing)
    const geminiProbes = () => acpProbe.mock.calls.filter(([provider]) => provider.id === 'gemini').length
    const firstProbe = Promise.withResolvers<typeof missing>()
    vi.spyOn(claude, 'discoverClaudeRuntime').mockResolvedValue(missing)
    const probe = vi.spyOn(codex, 'discoverCodexRuntime').mockResolvedValue(missing).mockReturnValueOnce(firstProbe.promise)
    const handshakes = vi.spyOn(RemoteHostBridge.prototype, 'connectHandshake')
    const stateDir = mkdtempSync(join(tmpdir(), 'agent-host-three-paths-'))
    directories.push(stateDir)
    const registries = ['controller-out-a', 'controller-in', 'controller-out-b'].map(controllerId =>
      new RemoteNodeRegistry({ owner: { controllerId, profileId: 'profile-a' } }))
    const servers: RemoteWsServer[] = []
    const onHubRegistered = vi.fn(() => ({ version: 2 }))
    const endpoint = async (registry: RemoteNodeRegistry, path = '/ws/nodes') => {
      const server = new RemoteWsServer({ host: '127.0.0.1', port: 0, path, authTokens: ['token'], registry })
      servers.push(server)
      const address = await server.start()
      return `ws://${address.host}:${address.port}${path}`
    }
    const serverA = await endpoint(registries[0]!)
    const serverB = await endpoint(registries[2]!)
    const hubUrl = await (async () => {
      const server = new RemoteWsServer({ host: '127.0.0.1', port: 0, path: '/ws/execution-hub/node', authTokens: ['hub-token'],
        onTransport: transport => {
          new JsonRpcPeer(transport).onRequest('hub.register', onHubRegistered)
        } })
      servers.push(server)
      const address = await server.start()
      return `ws://${address.host}:${address.port}`
    })()
    const host = await startRemoteAgentHost({
      nodeId: 'bidirectional-worker', stateDir,
      servers: [{ url: serverA, token: 'token' }, { url: serverB, token: 'token' }],
      listen: { host: '127.0.0.1', port: 0, token: 'listen-token' },
      hub: { endpointUrl: hubUrl, token: 'hub-token' }, reconnectDelaysMs: [50, 100],
    })
    let inbound: Awaited<ReturnType<typeof connectWebSocketTransport>> | undefined
    try {
      expect(host.listening?.port).toBeGreaterThan(0)
      expect(host.connectionsStatus?.().listen).toMatchObject({ state: 'listening', port: host.listening!.port })
      inbound = await connectWebSocketTransport(`ws://${host.listening!.host}:${host.listening!.port}/ws/nodes`, 'listen-token')
      registries[1]!.bindTransport(inbound)
      await vi.waitFor(() => expect(handshakes).toHaveBeenCalledTimes(3), { timeout: 3000 })
      expect(probe).toHaveBeenCalledTimes(1)
      expect(geminiProbes()).toBe(1)
      firstProbe.resolve(missing)
      const providers = [{ providerId: 'gemini', binaryPath: '/node/gemini',
        probe: { state: 'available', binaryVersion: '0.73', authentication: 'unknown', capabilities: { inputModes: ['next-turn'] } } }]
      await vi.waitFor(() => {
        for (const registry of registries) {
          expect(registry.getNode(host.nodeId)).toMatchObject({ status: 'online', nodeIncarnation: host.nodeIncarnation, providers })
        }
        expect(onHubRegistered).toHaveBeenCalledTimes(1)
        expect(onHubRegistered).toHaveBeenCalledWith(expect.objectContaining({ providers: expect.arrayContaining([
          expect.objectContaining({ providerId: 'gemini' }),
        ]) }), expect.anything())
        expect(host.connectionsStatus?.()).toMatchObject({
          listen: { state: 'connected', port: host.listening!.port },
          servers: [
            { url: serverA, state: 'connected' },
            { url: serverB, state: 'connected' },
          ],
          hub: { state: 'connected' },
        })
      }, { timeout: 3000 })
      // Both directions use the bound WS, without a local management HTTP server or fresh CLI probes.
      const connections = registries.map(registry => registry.getNode(host.nodeId)!.previewConnectionId!)
      expect(new Set(connections).size).toBe(3)
      const signal = AbortSignal.timeout(3000)
      for (const [index, registry] of registries.entries()) {
        const query = { nodeId: host.nodeId, connection: connections[index]! }
        await expect(registry.readManagementPreview({ ...query, resource: 'status' }, signal))
          .resolves.toMatchObject({ nodeId: host.nodeId, scope: 'project', runningCount: 0 })
        const preview = await registry.readManagementPreview({ ...query, resource: 'providers' }, signal)
        expect(preview).toMatchObject({ providers: expect.arrayContaining([expect.objectContaining({ id: 'gemini', available: true,
          capabilities: expect.objectContaining({ inputModes: ['next-turn'] }) })]) })
        expect(JSON.stringify(preview)).not.toContain('/node/gemini')
        await expect(registry.getPeer(host.nodeId)!.request('node.management.read', { resource: 'status', path: '/api/config' }))
          .rejects.toThrow('Invalid preview request')
      }
      await expect(registries[1]!.readManagementPreview({ nodeId: host.nodeId, resource: 'status', connection: connections[0]! }, signal))
        .rejects.toMatchObject({ name: 'PreviewConnectionChanged' })
      expect(geminiProbes()).toBe(1)
      acpProbe.mockResolvedValue(missing)
      await registries[0]!.refreshAllNodes()
      expect(probe).toHaveBeenCalledTimes(2)
      expect(geminiProbes()).toBe(2)
      expect(registries[0]!.getNode(host.nodeId)?.providers).toEqual([])

      // Hot-disable serverB only: serverA, listen, and Hub must stay online without re-handshaking.
      const handshakesBefore = handshakes.mock.calls.length
      await host.reconfigureConnections!({
        listen: { enabled: true, host: '127.0.0.1', port: 0, token: 'listen-token' },
        serversEnabled: true,
        servers: [
          { url: serverA, token: 'token' },
          { url: serverB, token: 'token', enabled: false },
        ],
        hub: { enabled: true, endpointUrl: hubUrl, token: 'hub-token' },
      })
      await vi.waitFor(() => {
        expect(registries[2]!.getNode(host.nodeId)?.status).toBe('offline')
        expect(registries[2]!.getNode(host.nodeId)?.previewConnectionId).toBeUndefined()
      }, { timeout: 3000 })
      expect(registries[0]!.getNode(host.nodeId)?.status).toBe('online')
      expect(registries[1]!.getNode(host.nodeId)?.status).toBe('online')
      expect(host.connectionsStatus?.()).toMatchObject({
        listen: { state: 'connected' },
        servers: [{ url: serverA, state: 'connected' }],
        hub: { state: 'connected' },
      })
      expect(handshakes).toHaveBeenCalledTimes(handshakesBefore)

      // Hot-disable Hub only: serverA and listen stay online.
      await host.reconfigureConnections!({
        listen: { enabled: true, host: '127.0.0.1', port: 0, token: 'listen-token' },
        serversEnabled: true,
        servers: [
          { url: serverA, token: 'token' },
          { url: serverB, token: 'token', enabled: false },
        ],
        hub: { enabled: false, endpointUrl: hubUrl, token: 'hub-token' },
      })
      expect(host.connectionsStatus?.().hub).toBeUndefined()
      expect(registries[0]!.getNode(host.nodeId)?.status).toBe('online')
      expect(registries[1]!.getNode(host.nodeId)?.status).toBe('online')

      // Hot re-enable serverB and manually reconnect serverA.
      await host.reconfigureConnections!({
        listen: { enabled: true, host: '127.0.0.1', port: 0, token: 'listen-token' },
        serversEnabled: true,
        servers: [
          { url: serverA, token: 'token' },
          { url: serverB, token: 'token', enabled: true },
        ],
        hub: { enabled: false, endpointUrl: hubUrl, token: 'hub-token' },
      })
      await vi.waitFor(() => {
        expect(registries[2]!.getNode(host.nodeId)?.status).toBe('online')
        expect(host.connectionsStatus?.().servers).toMatchObject([
          { url: serverA, state: 'connected' },
          { url: serverB, state: 'connected' },
        ])
      }, { timeout: 3000 })
      expect(await host.reconnectServer!(serverA)).toBe(true)
      await vi.waitFor(() => {
        expect(registries[0]!.getNode(host.nodeId)?.status).toBe('online')
        expect(host.connectionsStatus?.().servers[0]).toMatchObject({ url: serverA, state: 'connected' })
      }, { timeout: 3000 })
    } finally {
      firstProbe.resolve(missing)
      inbound?.close(1000, 'test complete')
      await host.stop()
      for (const server of servers) await server.stop()
      for (const registry of registries) registry.closeAll()
    }
  }, 10000)

  it('直连双向与 Hub 分别授权，热更新只撤销变更连接的管理能力', async () => {
    vi.spyOn(claude, 'discoverClaudeRuntime').mockResolvedValue(missingProviderRuntime)
    vi.spyOn(codex, 'discoverCodexRuntime').mockResolvedValue(missingProviderRuntime)
    vi.spyOn(acp, 'discoverAcpRuntime').mockResolvedValue(missingProviderRuntime)
    const stateDir = mkdtempSync(join(tmpdir(), 'agent-host-management-'))
    directories.push(stateDir)
    const outbound = new RemoteNodeRegistry({ owner: { controllerId: 'out', profileId: 'test' } })
    const inbound = new RemoteNodeRegistry({ owner: { controllerId: 'in', profileId: 'test' } })
    const bind = { host: '127.0.0.1', port: 0, authTokens: ['token'] }
    const server = new RemoteWsServer({ ...bind, path: '/ws/nodes', registry: outbound })
    const registrations: { peer: JsonRpcPeer; info: unknown }[] = []
    const relay = new RemoteWsServer({ ...bind, path: '/ws/execution-hub/node', onTransport: transport => {
      const peer = new JsonRpcPeer(transport)
      peer.onRequest('hub.register', info => {
        registrations.push({ peer, info })
        return { version: 2, managementPreviewVersion: 1 }
      })
    } })
    const servers = [{ url: 'ws://127.0.0.1:' + (await server.start()).port + '/ws/nodes', token: 'token' }]
    const listen = { host: '127.0.0.1', port: 0, token: 'token', managementAccess: 'agents' } as const
    const hub = { endpointUrl: 'ws://127.0.0.1:' + (await relay.start()).port, token: 'token',
      managementAccess: 'full', agentConfigAccess: 'read', agentModelTestEnabled: false } as const
    const nodeId = 'test-node'
    const host = await startRemoteAgentHost({ nodeId, stateDir, servers, listen, hub })
    const connectInbound = async () => inbound.bindTransport(await connectWebSocketTransport(
      'ws://127.0.0.1:' + host.listening!.port + '/ws/nodes', 'token'))
    const status = (registry: RemoteNodeRegistry, connection: string) => registry.readManagementPreview(
      { nodeId, connection, resource: 'status' }, AbortSignal.timeout(3000))
    const waitHub = async (count: number) => vi.waitFor(() => {
      expect(registrations).toHaveLength(count)
      expect(host.connectionsStatus?.().hub?.state).toBe('connected')
    }, { timeout: 3000 })
    try {
      await connectInbound()
      await waitHub(1)
      await vi.waitFor(() => {
        expect(outbound.getNode(nodeId)?.previewConnectionId).toBeTruthy()
        expect(inbound.getNode(nodeId)?.previewConnectionId).toBeTruthy()
      }, { timeout: 3000 })
      const oldOut = outbound.getNode(nodeId)!.previewConnectionId!
      const oldIn = inbound.getNode(nodeId)!.previewConnectionId!
      await expect(status(outbound, oldOut)).resolves.toMatchObject({ access: 'read' })
      await expect(status(inbound, oldIn)).resolves.toMatchObject({ access: 'agents', secure: true })
      const configGet = { action: 'config.get', providerId: 'codex' }
      await expect(outbound.getPeer(nodeId)!.request('node.management.act', configGet)).rejects.toThrow('Method not found')
      await expect(inbound.getPeer(nodeId)!.request('node.management.act', configGet)).resolves.toMatchObject({ ok: true })
      const first = registrations[0]!.peer
      await expect(first.request('node.management.read', { resource: 'status' })).resolves.toMatchObject({
        items: [{ scope: 'hub', access: 'full', secure: true, defaults: false, modelTest: false }],
      })
      for (const command of [configGet, { action: 'modelTest.run', providerId: 'codex', body: { sample: 'reply' } }]) {
        await expect(first.request('node.management.act', command)).resolves.toMatchObject({ ok: false, code: 'denied' })
      }

      const disabledServers = [{ ...servers[0]!, managementAccess: 'none' as const }]
      await host.reconfigureConnections!({ servers: disabledServers, listen, hub })
      await vi.waitFor(() => {
        expect(outbound.getNode(nodeId)?.status).toBe('online')
        expect(outbound.getNode(nodeId)?.previewConnectionId).toBeUndefined()
      }, { timeout: 3000 })
      await expect(status(outbound, oldOut)).rejects.toMatchObject({ name: 'PreviewConnectionChanged' })
      await expect(outbound.getPeer(nodeId)!.request('node.management.read', { resource: 'status' })).rejects.toThrow('Method not found')
      await expect(status(inbound, oldIn)).resolves.toMatchObject({ access: 'agents' })

      const disabled = { servers: disabledServers, listen: { ...listen, managementAccess: 'none' as const } }
      await host.reconfigureConnections!({ ...disabled, hub })
      await vi.waitFor(() => expect(inbound.getNode(nodeId)?.status).toBe('offline'))
      await connectInbound()
      await vi.waitFor(() => expect(inbound.getNode(nodeId)?.status).toBe('online'))
      expect(inbound.getNode(nodeId)?.previewConnectionId).toBeUndefined()
      await expect(status(inbound, oldIn)).rejects.toMatchObject({ name: 'PreviewConnectionChanged' })
      expect(registrations).toHaveLength(1)

      const scopedHub = { ...hub, projectManagementAccess: 'none' as const }
      await host.reconfigureConnections!({ ...disabled, hub: scopedHub })
      await waitHub(2)
      expect(registrations[1]!.info).toHaveProperty('managementPreviewVersion', 1)
      await host.reconfigureConnections!({ ...disabled, hub: { ...scopedHub, managementAccess: 'none' } })
      await waitHub(3)
      expect(registrations[2]!.info).not.toHaveProperty('managementPreviewVersion')
    } finally {
      await host.stop()
      await server.stop()
      await relay.stop()
      outbound.closeAll()
      inbound.closeAll()
    }
  }, 10000)

  it('管理界面支持绑定 0.0.0.0 并拒绝无效地址', () => {
    const server = startAgentHostWeb(undefined, { host: '0.0.0.0', port: 0 })
    server.close()
    expect(() => startAgentHostWeb(undefined, { host: 'invalid-host', port: 19831 }))
      .toThrow(/ui\.host/)
  })
})
