import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'

const agentHostPackage = resolve(
  process.env.SUPERAGENT_AGENT_HOST_SOURCE ??
    process.env.DSH_SUPERAGENT_SOURCE ??
    resolve(dirname(fileURLToPath(import.meta.url)), '../../agent-host'),
)
const source = resolve(agentHostPackage, 'src')
if (!existsSync(join(source, 'remote/hub-host.ts'))) {
  throw new Error(`AgentHost source not found under ${source}; set SUPERAGENT_AGENT_HOST_SOURCE to packages/agent-host`)
}
const available = !!process.getBuiltinModule?.('node:sqlite')
const checkIdleConnection = process.env.DSH_HUB_TEST_IDLE === '1'
const load = (module: string) => import(pathToFileURL(join(source, `${module}.ts`)).href)

it.runIf(available)('shares an AgentHost between Profiles and recovers each channel independently across reconnects', async () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')!
  const [{ registerHubHost }, { HubDiscoveryClient }, { RemoteNodeRegistry }, { RemoteExecutionGateway },
    { ExecutionLedgerStore }, { EndpointOwnership }, capabilities] = await Promise.all([
    load('remote/hub-host'), load('remote/hub-client'), load('remote/node-registry'), load('remote/gateway'),
    load('ledger'), load('remote/endpoint-ownership'), load('providers/shared/cli-capabilities'),
  ])
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-e2e-'))
  vi.stubEnv('SUPERAGENT_MANAGER_HUB_STATE_FILE', join(dir, 'hub.json'))
  const { createHubClient } = await import('../src/server/services/execution-hub/store.js')
  const { ExecutionHub, routeExecutionHub } = await import('../src/server/services/execution-hub/hub.js')
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    if (!routeExecutionHub(request, response, url, hub, {
      readBody: async () => ({}),
      json: (res, status, body) => res.writeHead(status).end(JSON.stringify(body)),
    })) response.writeHead(404).end()
  })
  const hub = new ExecutionHub(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Hub listener did not start')
  const endpointUrl = `ws://127.0.0.1:${address.port}`
  const executor = createHubClient({ name: 'executor', type: 'executor' })
  const controller = createHubClient({ name: 'superagent', type: 'superagent' })
  const nodeId = 'worker-a'
  const database = new DatabaseSync(':memory:')
  const ledger = new ExecutionLedgerStore(database)
  const ownership = new EndpointOwnership(database)
  const bridges = new Map()
  const owner = (profileId: string) => ({ profileId, controllerId: 'control-plane' })
  const ref = (profileId: string, fence: number) => ({
    scope: { ...owner(profileId), nodeId, ticketId: 'same-ticket', assignmentId: 'same-assignment' },
    runId: `run-${profileId}`, attemptId: `attempt-${profileId}`, attemptNumber: fence, fence,
  })
  const cancel = (attempt: ReturnType<typeof ref>) => ({
    version: 1, kind: 'cancel', commandId: `cancel:${attempt.attemptId}`, ordinal: 99, ref: attempt,
    issuedAt: new Date().toISOString(), deadline: new Date().toISOString(), reason: 'integration',
  })
  const configured = { codex: capabilities.CODEX_CAPABILITIES, 'claude-code': capabilities.CLAUDE_CAPABILITIES, gemini: capabilities.ACP_CAPABILITIES }
  const providers = Object.entries(configured).map(([providerId, capabilities]) => ({
    providerId, adapterVersion: '1.0.0',
    probe: { runtimeId: `${providerId}-default`, state: 'available', authentication: 'unknown', checkedAt: new Date().toISOString(),
      adapterVersion: '1.0.0', configDigest: 'remote-default', capabilities },
  }))
  const startHost = (nodeIncarnation: string) => registerHubHost({
    hub: { endpointUrl, token: executor.token }, bridges, ledger, ownership, delays: [100],
    host: { nodeId, nodeIncarnation, hostname: 'test', platform: process.platform, arch: process.arch,
      agentHostVersion: 'test', probeRuntime: () => providers },
    lifecycle: async (action: string) => ({ accepted: action === 'start', action, state: 'running' }),
    local: { inspect: async (attempt: ReturnType<typeof ref>) => ledger.getAttempt(attempt.attemptId)?.observation },
    accept: (command: ReturnType<typeof cancel>) => ledger.recordCommand(command, command.commandId).receipt,
  })
  const cleanups: Array<() => void> = []
  function connect(profileId: string, token = controller.token) {
    const registry = new RemoteNodeRegistry({ owner: owner(profileId),
      onControlCall: async () => ({ state: 'ok', output: profileId }) })
    const client = new HubDiscoveryClient({ endpointUrl, token, registry, pollIntervalMs: 50 })
    const gateway = new RemoteExecutionGateway(registry, nodeId, 1500)
    client.start()
    const stop = () => { client.stop(); registry.closeAll() }
    cleanups.push(stop)
    const ready = (nodeIncarnation: string) => vi.waitFor(() => {
      expect(client.listInventory()).toMatchObject([{ status: 'connected-here', node: { providers } }])
      expect(registry.getNode(nodeId)).toMatchObject({ status: 'online', nodeIncarnation })
    }, { timeout: 5000 })
    return { client, gateway, registry, stop, ready }
  }
  const callback = (attempt: ReturnType<typeof ref>) => bridges.get(ownership.endpointFor(attempt)).controlCall({ ref: attempt }, 1500)
  const first = ref('alpha', 9)
  const second = ref('beta', 1)
  expect(ownership.pin(`${endpointUrl}/ws/execution-hub/node`, owner('alpha'))).toBe(true)
  let stopHost = startHost('inc-1')
  try {
    await vi.waitFor(() => expect(hub.listNodes()).toMatchObject([{ nodeConnected: true, controllerConnected: false }]))
    if (checkIdleConnection) {
      const registration = hub.listNodes()[0]
      await new Promise(resolve => setTimeout(resolve, 32_000))
      const current = hub.listNodes()[0]
      expect(current.createdAt).toBe(registration.createdAt)
      expect(current.nodeSeenAt).not.toBe(registration.nodeSeenAt)
    }
    await expect(hub.lifecycleNode(nodeId, 'start')).resolves.toMatchObject({ accepted: true })
    await expect(hub.lifecycleNode(nodeId, 'stop')).rejects.toThrow('未接受操作')
    await expect(hub.lifecycleNode('offline', 'restart')).rejects.toThrow('未连接')
    let alpha = connect('alpha')
    const beta = connect('beta')
    await Promise.all([alpha.ready('inc-1'), beta.ready('inc-1')])
    expect(bridges.size).toBe(2)
    expect(alpha.registry.getNode(nodeId)?.nodeOptionOverridesVersion).toBeUndefined()
    await expect(alpha.gateway.dispatch(cancel(first))).resolves.toMatchObject({ state: 'durably-accepted' })
    await expect(beta.gateway.dispatch(cancel(second))).resolves.toMatchObject({ state: 'durably-accepted' })
    await expect(beta.gateway.inspect(first)).rejects.toMatchObject({ executionError: { code: 'UNAUTHORIZED' } })
    await expect(beta.gateway.getCommand(cancel(first).commandId)).resolves.toBeUndefined()
    await expect(callback(first)).resolves.toMatchObject({ output: 'alpha' })
    await expect(callback(second)).resolves.toMatchObject({ output: 'beta' })
    const peer = beta.registry.getPeer(nodeId)
    alpha.stop()
    await vi.waitFor(() => expect(bridges.size).toBe(1))
    expect(hub.listNodes()[0].nodeConnected).toBe(true)
    alpha = connect('alpha')
    await alpha.ready('inc-1')
    expect(beta.registry.getPeer(nodeId)).toBe(peer)
    await expect(callback(first)).resolves.toMatchObject({ output: 'alpha' })
    await expect(alpha.gateway.inspect(first)).resolves.toMatchObject({ state: 'terminal' })
    const other = createHubClient({ name: 'other', type: 'superagent' })
    const conflict = connect('alpha', other.token)
    await vi.waitFor(() => expect(conflict.client.listInventory()[0]?.error).toContain('归属不匹配'))
    expect(conflict.registry.getPeer(nodeId)).toBeUndefined()
    conflict.stop()
    await expect(callback(first)).resolves.toMatchObject({ output: 'alpha' })
    stopHost()
    await vi.waitFor(() => expect(hub.listNodes()).toEqual([]))
    stopHost = startHost('inc-2')
    await Promise.all([alpha.ready('inc-2'), beta.ready('inc-2')])
    await expect(callback(second)).resolves.toMatchObject({ output: 'beta' })
    await expect(alpha.gateway.dispatch(cancel(first))).resolves.toMatchObject({ state: 'durably-accepted' })
    expect(hub.revokeClient(controller.id)).toBe(true)
    await vi.waitFor(() => expect(bridges.size).toBe(0))
    expect(hub.listNodes()).toMatchObject([{ nodeConnected: true, controllerConnected: false }])
  } finally {
    for (const cleanup of cleanups) cleanup()
    stopHost()
    hub.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    database.close()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
}, checkIdleConnection ? 50_000 : 15_000)

it.runIf(available)('节点注册连接只转发获授权的配置，双入口并发保护且掉回执后可以重查', async () => {
  vi.resetModules() // The Hub store loads its state path at module initialization.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')!
  const [{ registerHubHost }, { ExecutionLedgerStore }, { EndpointOwnership }, { CODEX_CAPABILITIES },
    { NodeAgentConfigStore }, { NodeAgentConfigService }, { defaultLocalProviderCatalog },
    { ExecutionHub, routeExecutionHub }, { createHubClient }] = await Promise.all([
    load('remote/hub-host'), load('ledger'), load('remote/endpoint-ownership'), load('providers/shared/cli-capabilities'),
    load('remote/management/agent-config-store'), load('remote/management/agent-config'), load('providers/registry'),
    import('../src/server/services/execution-hub/hub.js'), import('../src/server/services/execution-hub/store.js'),
  ])
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-config-'))
  const hubState = join(dir, 'hub.json')
  vi.stubEnv('SUPERAGENT_MANAGER_HUB_STATE_FILE', hubState)
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    if (!await routeExecutionHub(request, response, url, hub, {
      managerAuthorized: request.headers.authorization === 'Bearer manager-fixture',
      readBody: async req => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        return JSON.parse(Buffer.concat(chunks).toString())
      },
      json: (res, status, body) => res.writeHead(status).end(JSON.stringify(body)),
    })) response.writeHead(404).end()
  })
  const hub = new ExecutionHub(server)
  const database = new DatabaseSync(join(dir, 'agent-host.sqlite'))
  const ledger = new ExecutionLedgerStore(database)
  const ownership = new EndpointOwnership(database)
  const service = new NodeAgentConfigService(new NodeAgentConfigStore(database), defaultLocalProviderCatalog, {}, () => ({
    authentication: 'known-valid', defaultModel: 'model-a', models: [{ slug: 'model-a', supportedReasoningLevels: ['low'] }],
  }))
  const executor = createHubClient({ name: 'worker', type: 'executor' })
  const another = createHubClient({ name: 'another-worker', type: 'executor' })
  const superAgent = createHubClient({ name: 'controller', type: 'superagent' })
  const nodeId = 'config-worker'
  let stopHost: (() => void) | undefined
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Hub test listener did not start')
    const endpointUrl = `http://127.0.0.1:${address.port}`
    const filteredPath = `/api/execution-hub/nodes/${nodeId}/agents/codex/config`
    const api = async (input: { write?: unknown; role?: string; operation?: string; baseRevision?: string; executorId?: string } = {}) => {
      const url = new URL(filteredPath + (input.operation ? `/operations/${input.operation}` : ''), endpointUrl)
      url.searchParams.set('executorClientId', input.executorId ?? executor.id)
      if (input.baseRevision) url.searchParams.set('baseRevision', input.baseRevision)
      const response = await fetch(url, { method: input.write ? 'PUT' : 'GET',
        headers: { authorization: `Bearer ${input.role ?? 'manager-fixture'}`, 'content-type': 'application/json' },
        ...(input.write ? { body: JSON.stringify(input.write) } : {}),
      })
      return { status: response.status, body: await response.json() }
    }
    const start = async (nodeIncarnation: string, access?: 'read' | 'manage') => {
      stopHost?.()
      stopHost = registerHubHost({
        hub: { endpointUrl: endpointUrl.replace('http:', 'ws:'), token: executor.token, agentConfigAccess: access },
        nodeAgentConfig: service, bridges: new Map(), ledger, ownership, delays: [100],
        lifecycle: async () => ({ accepted: false }), local: {}, accept: vi.fn(),
        host: { nodeId, nodeIncarnation, hostname: 'config-fixture', platform: process.platform, arch: process.arch, agentHostVersion: 'fixture',
          probeRuntime: () => [{ providerId: 'codex', adapterVersion: '1.0.0',
            probe: { runtimeId: 'codex-default', state: 'available', authentication: 'known-valid', checkedAt: new Date().toISOString(),
              adapterVersion: '1.0.0', configDigest: 'remote-default', capabilities: CODEX_CAPABILITIES },
          }],
        },
      })
      await vi.waitFor(() => expect(hub.listNodes()).toMatchObject([{ nodeConnected: true, node: { nodeIncarnation } }]))
    }
    await start('legacy')
    expect(hub.discoverNodes(superAgent.token)).toHaveLength(1)
    expect(await api()).toMatchObject({ status: 404, body: { code: 'unsupportedProvider' } })

    await start('managed', 'manage')
    const read = await api()
    expect(read).toMatchObject({ status: 200, body: { authentication: 'known-valid', nativeDefaultModel: 'model-a',
      modelChoices: [{ model: 'model-a', fields: { reasoningEffort: ['low'] } }], snapshot: { values: {} },
    } })
    expect(hub.discoverNodes(superAgent.token)[0]?.node).not.toHaveProperty('agentConfig')
    const patch = (operationId: string, baseRevision: string, sandbox: string) => ({
      operationId, baseRevision, schemaVersion: 1, patch: { set: { sandbox }, unset: [] },
    })
    const managerWrite = patch('manager-write', read.body.snapshot.revision, 'read-only')
    expect(await api({ write: managerWrite, role: superAgent.token })).toMatchObject({ status: 401 })
    expect(await api({ executorId: another.id })).toMatchObject({ status: 409, body: { code: 'nodeChanged' } })
    const localWrite = patch('local-web-write', read.body.snapshot.revision, 'workspace-write')
    const localDb = new DatabaseSync(join(dir, 'agent-host.sqlite'))
    const local = new NodeAgentConfigService(new NodeAgentConfigStore(localDb), defaultLocalProviderCatalog)
    const [remoteResult, localResult] = await Promise.all([api({ write: managerWrite }), Promise.resolve().then(() => {
      try { return local.apply('local-web', { ...localWrite, providerId: 'codex' }) }
      finally { localDb.close() }
    })])
    const outcomes = [remoteResult.body, localResult]
    expect(outcomes.map(result => result.status).sort()).toEqual(['applied', 'rejected'])
    expect(outcomes.find(result => result.status === 'rejected')).toMatchObject({ error: { code: 'revisionConflict' } })
    const current = (await api()).body.snapshot
    expect(current.revision).toBe(outcomes.find(result => result.status === 'applied').revision)

    const lost = patch('missing-reply', current.revision, current.values.sandbox === 'read-only' ? 'workspace-write' : 'read-only')
    const apply = service.apply.bind(service)
    const drop = vi.spyOn(service, 'apply').mockImplementationOnce((...args: unknown[]) => {
      const result = apply(...args)
      stopHost?.()
      return result
    })
    expect(await api({ write: lost })).toMatchObject({ status: 503, body: { code: 'confirmationPending' } })
    drop.mockRestore()
    expect(hub.listManagementNodes()).toMatchObject([{ nodeConnected: false, executorClientId: executor.id }])
    await start('reconnected', 'manage')
    const receipt = await api({ operation: lost.operationId, baseRevision: lost.baseRevision })
    expect(receipt).toMatchObject({ status: 200, body: { status: 'applied', snapshot: { values: lost.patch.set } } })
    expect(await api({ write: lost })).toEqual(receipt)
    expect(await api({ write: patch(lost.operationId, lost.baseRevision, current.values.sandbox) })).toMatchObject({ status: 400, body: { code: 'operationConflict' } })
    expect((await api()).body.snapshot.revision).toBe(receipt.body.revision)
    await vi.waitFor(() => expect(hub.listManagementNodes()[0]?.node.agentConfigRevisions).toEqual({ codex: receipt.body.revision }))

    await start('read-only', 'read')
    expect(await api()).toMatchObject({ status: 200, body: { snapshot: receipt.body.snapshot } })
    expect(await api({ write: lost })).toMatchObject({ status: 403, body: { code: 'forbidden' } })
    expect(await api({ operation: lost.operationId, baseRevision: lost.baseRevision })).toMatchObject({ status: 403, body: { code: 'forbidden' } })
  } finally {
    stopHost?.()
    hub.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    database.close()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)
