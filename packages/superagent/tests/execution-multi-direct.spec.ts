import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import * as processes from '@superagent-studio/agent-host/process-tree'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import * as acp from '@superagent-studio/agent-host/providers/acp/discovery'
import * as claude from '@superagent-studio/agent-host/providers/claude/discovery'
import * as codex from '@superagent-studio/agent-host/providers/codex/discovery'
import { startRemoteAgentHost, type RunningRemoteAgentHost } from '@superagent-studio/agent-host/remote/cli'
import { RemoteExecutionGateway } from '@superagent-studio/agent-host/remote/gateway'
import { RemoteHostBridge } from '@superagent-studio/agent-host/remote/host-bridge'
import { RemoteNodeRegistry } from '@superagent-studio/agent-host/remote/node-registry'
import { RemoteWsServer } from '@superagent-studio/agent-host/remote/ws-transport'
import { startRuntime } from './fixtures/host.ts'
import { missingProviderRuntime } from './fixtures/provider-probe.ts'

const endpoint = ({ host, port }: { host: string; port: number }, token: string) => ({ url: `ws://${host}:${port}/ws/nodes`, token })

async function directFixture() {
  // Use real sockets, handshakes, ledgers and RPCs. Keep discovery local to this fixture.
  const checkedAt = new Date().toISOString()
  vi.spyOn(acp, 'discoverAcpRuntime').mockResolvedValue(missingProviderRuntime)
  vi.spyOn(claude, 'discoverClaudeRuntime').mockResolvedValue({ state: 'missing', source: 'none', authentication: 'unknown', checkedAt })
  vi.spyOn(codex, 'discoverCodexRuntime').mockImplementation(async ({ stateDir }) => ({
    state: 'available', source: 'system-path', binaryPath: join(stateDir, 'test-codex'), authentication: 'known-valid', checkedAt,
  }))
  vi.spyOn(processes, 'execCliCommand').mockResolvedValue({ stdout: 'test-codex 1', stderr: '' })

  const profileId = 'direct-project'
  const panel = await startRuntime(undefined, { profileId })
  const { runtime: { remoteRegistry: registry, store, masterId } } = panel
  const hosts: RunningRemoteAgentHost[] = []
  const expectClients = async (...clients: (string | undefined)[]) => {
    const body = clients.flatMap((nodeId, index) => nodeId ? [{ index, state: 'online', nodeId }] : [])
    await vi.waitFor(async () => {
      expect(await panel.api('GET', 'execution/direct-clients')).toEqual({ status: 200, body })
    }, { timeout: 5000 })
  }
  const save = async (clients: { url: string; token: string; enabled?: boolean }[]) => {
    const response = await panel.api('PUT', 'settings/executor', {
      revision: store.blockRevision('executor'),
      value: { ...store.settings().executor, remoteServer: { serverEnabled: false, clientEnabled: true, clients } },
    })
    expect(response).toMatchObject({ status: 200, body: { saved: true } })
  }
  return { panel, registry, masterId, profileId, hosts, save, expectClients }
}

it('connects a Profile to two listening AgentHosts while one serves another Profile as a client', async () => {
  const { panel, registry, masterId, profileId, hosts, save, expectClients } = await directFixture()
  const other = new RemoteNodeRegistry({ owner: { controllerId: masterId, profileId: 'other-project' } })
  const listener = new RemoteWsServer({ registry: other, port: 0, nodeCredentials: [{ nodeId: 'host-a', token: 'other-token' }] })
  try {
    const control = await listener.start()
    for (const nodeId of ['host-a', 'host-b']) {
      hosts.push(await startRemoteAgentHost({
        nodeId, stateDir: join(panel.directory, nodeId),
        servers: nodeId === 'host-a' ? [endpoint(control, 'other-token')] : [],
        listen: { host: '127.0.0.1', port: 0, token: `${nodeId}-token`, managementAccess: nodeId === 'host-a' ? 'agents' : 'read' },
      }))
    }
    const a = endpoint(hosts[0]!.listening!, 'host-a-token')
    const b = endpoint(hosts[1]!.listening!, 'host-b-token')
    await save([a, b])
    await expectClients('host-a', 'host-b')
    await vi.waitFor(() => {
      for (const { nodeId, nodeIncarnation } of hosts) expect(registry.getNode(nodeId)).toMatchObject({ status: 'online', nodeIncarnation })
      expect(other.getNode('host-a')).toMatchObject({ status: 'online', nodeIncarnation: hosts[0]!.nodeIncarnation })
    }, { timeout: 5000 })
    const nodes = await panel.api('GET', 'execution/remote-nodes?refresh=1')
    expect(nodes.body).toEqual(expect.arrayContaining(hosts.map(({ nodeId }) => expect.objectContaining({
      nodeId, status: 'online', providers: [expect.objectContaining({ providerId: 'codex', binaryPath: join(panel.directory, nodeId, 'test-codex') })],
    }))))

    const preview = async (url: string, headers = {}, command?: object) => {
      let status = 0, body = ''
      const req = Object.assign(Readable.from(command ? [JSON.stringify(command)] : []), {
        method: command ? 'POST' : 'GET', url, socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:3082', ...(command ? { 'content-type': 'application/json' } : {}), ...headers },
      })
      await panel.http(req,
        Object.assign(new EventEmitter(), { writeHead: (code: number) => { status = code }, end: (value: string) => { body = value } }))
      return { status, body }
    }
    const page = '/orchestrator/preview?nodeId=host-a&connection=' + registry.getNode('host-a')!.previewConnectionId
    const statusUrl = page + '&resource=status'
    const marker = { 'x-orchestrator-request': '1' }
    expect((await preview(page)).body).toContain('只读预览')
    expect((await preview(page, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await preview(statusUrl)).status).toBe(403)
    expect((await preview(statusUrl, { ...marker, origin: 'https://another.example.test' })).status).toBe(403)
    expect(JSON.parse((await preview(statusUrl, marker)).body)).toMatchObject({ nodeId: 'host-a', scope: 'project', access: 'agents', secure: true })
    const getConfig = { action: 'config.get', providerId: 'codex' }
    const form = JSON.parse((await preview(page, marker, getConfig)).body)
    expect(form).toMatchObject({ ok: true, result: { snapshot: { providerId: 'codex' } } })
    expect((await preview(page, marker, { ...getConfig, action: 'cli.uninstall' })).status).toBe(403)
    expect((await preview(page, { ...marker, 'x-studio-insecure-panel': '1' }, { ...getConfig, action: 'modelProvider.get' })).status).toBe(403)
    const readonly = '/orchestrator/preview?nodeId=host-b&connection=' + registry.getNode('host-b')!.previewConnectionId
    expect((await preview(readonly, marker, getConfig)).status).toBe(403)
    await expect(other.actOnManagement({ nodeId: 'host-a', connection: other.getNode('host-a')!.previewConnectionId!,
      command: { action: 'providers.refresh' } }, AbortSignal.timeout(3000))).resolves.toMatchObject({ ok: false, code: 'denied' })

    const directA = new RemoteExecutionGateway(registry, 'host-a')
    const directB = new RemoteExecutionGateway(registry, 'host-b')
    const outboundA = new RemoteExecutionGateway(other, 'host-a')
    const ref: AttemptRef = {
      runId: 'run', attemptId: 'attempt', attemptNumber: 1, fence: 1,
      scope: { controllerId: masterId, profileId, nodeId: 'host-a', ticketId: 'ticket', assignmentId: 'assignment' },
    }
    // A cancel for a fresh attempt creates a durable receipt without launching a model.
    await expect(directA.dispatch({
      version: 1, commandId: 'cancel-a', ordinal: 1, ref, kind: 'cancel', reason: 'test',
      issuedAt: new Date().toISOString(), deadline: new Date(Date.now() + 5000).toISOString(),
    })).resolves.toMatchObject({ state: 'durably-accepted', ref })
    await expect(directB.inspect(ref)).rejects.toMatchObject({ executionError: { code: 'UNAUTHORIZED' } })
    await expect(outboundA.inspect(ref)).rejects.toMatchObject({ executionError: { code: 'UNAUTHORIZED' } })
    await expect(outboundA.getCommand('cancel-a')).resolves.toBeUndefined()

    const stableB = registry.getPeer('host-b')
    const stableOutbound = other.getPeer('host-a')
    const originalA = registry.getPeer('host-a')!
    originalA.close(4008, 'Simulated connection loss')
    await vi.waitFor(() => {
      expect(registry.getPeer('host-a')).toBeDefined()
      expect(registry.getPeer('host-a')).not.toBe(originalA)
    }, { timeout: 5000 })
    await expect(directA.getCommand('cancel-a')).resolves.toMatchObject({ receipt: { ref } })
    expect((await preview(statusUrl, marker)).status).toBe(409)
    expect((await preview(page, marker, getConfig)).status).toBe(409)
    await save([{ ...a, enabled: false }, b])
    await expectClients(undefined, 'host-b')
    expect(registry.getPeer('host-a')).toBeUndefined()
    await save([b, a])
    await expectClients('host-b', 'host-a')
    await expect(directA.inspect(ref)).resolves.toMatchObject({ state: 'terminal', ref })
    await save([b, { ...a, token: 'mistyped' }])
    await vi.waitFor(async () => {
      expect((await panel.api('GET', 'execution/direct-clients')).body).toMatchObject([
        { index: 0, state: 'online', nodeId: 'host-b' }, { index: 1, state: 'retrying' },
      ])
    }, { timeout: 5000 })
    await save([b])
    await expectClients('host-b')
    expect(registry.getPeer('host-a')).toBeUndefined()
    expect(registry.getPeer('host-b')).toBe(stableB)
    expect(other.getPeer('host-a')).toBe(stableOutbound)
    await expect(directB.probeRuntime()).resolves.toMatchObject([{ binaryPath: join(panel.directory, 'host-b', 'test-codex') }])
    await expect(outboundA.probeRuntime()).resolves.toMatchObject([{ binaryPath: join(panel.directory, 'host-a', 'test-codex') }])
  } finally {
    await panel.runtime.stop()
    await Promise.all(hosts.map(host => host.stop()))
    await listener.stop()
    other.closeAll()
    await panel.stop()
  }
}, 20_000)

it('keeps a node ID on its original address through disconnect and token changes until that address is removed', async () => {
  const { panel, registry, hosts, save, expectClients } = await directFixture()
  const nodeId = 'shared-node'
  try {
    for (const name of ['primary', 'secondary']) {
      hosts.push(await startRemoteAgentHost({
        nodeId, stateDir: join(panel.directory, name), servers: [],
        listen: { host: '127.0.0.1', port: 0, token: `${name}-token` },
      }))
    }
    const primary = endpoint(hosts[0]!.listening!, 'primary-token')
    const secondary = endpoint(hosts[1]!.listening!, 'secondary-token')
    await save([primary])
    await expectClients(nodeId)
    const original = registry.getPeer(nodeId)!
    const gateway = new RemoteExecutionGateway(registry, nodeId)
    const expectPrimaryOnline = () => vi.waitFor(async () => {
      expect(await panel.api('GET', 'execution/direct-clients')).toEqual({ status: 200, body: [
        { index: 0, state: 'online', nodeId }, { index: 1, state: 'conflict', nodeId },
      ] })
    }, { timeout: 5000 })
    await save([primary, secondary])
    await expectPrimaryOnline()
    expect(registry.getPeer(nodeId)).toBe(original)
    expect(registry.getNode(nodeId)?.nodeIncarnation).toBe(hosts[0]!.nodeIncarnation)
    await expect(gateway.probeRuntime()).resolves.toMatchObject([{ binaryPath: join(panel.directory, 'primary', 'test-codex') }])

    original.close(4008, 'Simulated connection loss')
    await save([{ ...primary, token: 'mistyped' }, secondary])
    // Only secondary can pass WebSocket authentication. Wait for its actual retry, not the previous conflict status.
    const retry = vi.spyOn(RemoteHostBridge.prototype, 'connectHandshake')
    await vi.waitFor(() => expect(retry).toHaveBeenCalled(), { timeout: 5000 })
    await expect(retry.mock.results[0]!.value).resolves.toMatchObject({ accepted: false, error: { code: 'NODE_IDENTITY_CONFLICT' } })
    expect(registry.getPeer(nodeId)).toBeUndefined()
    expect(registry.getNode(nodeId)).toMatchObject({ status: 'offline', nodeIncarnation: hosts[0]!.nodeIncarnation })
    expect(() => gateway.probeRuntime()).toThrow(expect.objectContaining({ executionError: expect.objectContaining({ code: 'NODE_UNAVAILABLE' }) }))

    await save([primary, secondary])
    await expectPrimaryOnline()
    expect(registry.getPeer(nodeId)).not.toBe(original)
    await expect(gateway.probeRuntime()).resolves.toMatchObject([{ binaryPath: join(panel.directory, 'primary', 'test-codex') }])

    await save([secondary])
    await expectClients(nodeId)
    expect(registry.getPeer(nodeId)).not.toBe(original)
    expect(registry.getNode(nodeId)?.nodeIncarnation).toBe(hosts[1]!.nodeIncarnation)
    await expect(gateway.probeRuntime()).resolves.toMatchObject([{ binaryPath: join(panel.directory, 'secondary', 'test-codex') }])
  } finally {
    await panel.runtime.stop()
    await Promise.all(hosts.map(host => host.stop()))
    await panel.stop()
  }
}, 20_000)
