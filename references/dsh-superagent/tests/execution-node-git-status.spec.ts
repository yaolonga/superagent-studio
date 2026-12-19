import { describe, expect, it, vi } from 'vitest'
import { remoteGitVariables } from '../src/infra/environment.ts'
import { resolveNodeGitPolicy } from '../src/infra/git-policy.ts'
import type { ExecutionGateway } from '../src/execution/contracts/hosted.ts'
import type { NodeGitStatus } from '../src/execution/contracts/remote-protocol.ts'
import { RemoteHostBridge } from '../src/execution/remote/host-bridge.ts'
import { createLoopbackTransportPair } from '../src/execution/remote/json-rpc-peer.ts'
import { probeNodeGitStatus } from '../src/execution/remote/management/git-status.ts'
import { RemoteNodeRegistry } from '../src/execution/remote/node-registry.ts'

describe('read-only node Git preflight', () => {
  it('uses the same host-native environment and publishes only versions, mode and allow-list count', async () => {
    const policy = resolveNodeGitPolicy({ allowedOrigins: ['https://private.example/team/repository.git'], lfs: 'required' })
    const run = vi.fn(async (args: readonly string[], env: NodeJS.ProcessEnv) => {
      expect(env).toMatchObject(remoteGitVariables(policy))
      return args[0] === '--version' ? 'git version 2.51.1.windows.1\n' : 'git-lfs/3.7.0 (GitHub; windows amd64; go 1.24.4)\n'
    })
    const status = await probeNodeGitStatus(policy, run)
    expect(run.mock.calls.map(([args]) => args)).toEqual([['--version'], ['lfs', 'version']])
    expect(status).toMatchObject({
      git: { available: true, version: '2.51.1.windows.1' },
      lfs: { available: true, version: '3.7.0' },
      mode: 'host-native', lfsPolicy: 'required', allowedOriginsCount: 1,
    })
    expect(JSON.stringify(status)).not.toMatch(/private\.example|repository|token|stderr|GitHub/)
  })

  it('does not leak private command errors and remains informative for unavailable nodes', async () => {
    const status = await probeNodeGitStatus(resolveNodeGitPolicy({ mode: 'unavailable' }), async () => {
      throw new Error('private-account path C:/private credentials 401')
    })
    expect(status).toMatchObject({ git: { available: false }, lfs: { available: false }, mode: 'unavailable', allowedOriginsCount: null })
    expect(JSON.stringify(status)).not.toMatch(/private|credentials|401/)
  })

  it('detects actual Git without contacting any repository or CLI agent', async () => {
    const status = await probeNodeGitStatus()
    expect(status.git.available).toBe(true)
    expect(status.git.version).toMatch(/^\d/)
  })

  it('preserves optional Git status across direct and Hub handshakes and refreshes', async () => {
    const initial: NodeGitStatus = {
      git: { available: true, version: '2.51.1' }, lfs: { available: false },
      mode: 'host-native', lfsPolicy: 'optional', allowedOriginsCount: null, checkedAt: new Date().toISOString(),
    }
    for (const viaHub of [false, true]) {
      const registry = new RemoteNodeRegistry({ owner: { controllerId: 'controller', profileId: viaHub ? 'hub' : 'direct' } })
      const [controllerTransport, nodeTransport] = createLoopbackTransportPair()
      const probeGit = vi.fn(async () => initial)
      const ready = vi.fn()
      registry.bindTransport(controllerTransport, undefined, viaHub ? ready : undefined)
      const bridge = new RemoteHostBridge(nodeTransport, {
        nodeId: 'node', nodeIncarnation: 'inc', hostname: 'host', platform: 'windows', arch: 'x64',
        agentHostVersion: '0.2.0', gateway: {} as ExecutionGateway, probeRuntime: async () => [], probeGit,
      })
      try {
        const ack = await bridge.connectHandshake()
        expect(ack.accepted).toBe(true)
        if (!ack.accepted) throw new Error('Unexpected rejected handshake')
        if (viaHub) {
          bridge.confirmBinding(ack.controlPlaneIncarnation)
          await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce())
        }
        expect(registry.getNode('node')?.gitStatus).toEqual(initial)
        const refreshed = { ...initial, lfs: { available: true, version: '3.7.0' } }
        probeGit.mockResolvedValue(refreshed)
        await registry.refreshAllNodes()
        expect(registry.getNode('node')?.gitStatus).toEqual(refreshed)
        expect(probeGit).toHaveBeenLastCalledWith(true)
      } finally { bridge.close(); registry.closeAll() }
    }
  })
})
