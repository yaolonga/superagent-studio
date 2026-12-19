import { describe, expect, it } from 'vitest'
import { ExecutorConfigSchema, RemoteServerSchema } from '../src/policy.ts'
import { remoteClientEndpoints, remoteConnectionFlags } from '@superagent-studio/contracts/connection-config'

describe('remote connection configuration', () => {
  it('keeps a legacy endpoint until a list is explicitly saved, including an empty one', () => {
    const legacy = { endpointUrl: 'ws://a/ws/nodes', clientToken: 'token-a' }
    expect(remoteClientEndpoints(RemoteServerSchema.parse(legacy))).toEqual([{ url: legacy.endpointUrl, token: 'token-a', enabled: true }])
    expect(remoteClientEndpoints(RemoteServerSchema.parse({ ...legacy, clients: [] }))).toEqual([])
    expect(remoteClientEndpoints(RemoteServerSchema.parse({ ...legacy, clients: [
      { url: ' wss://b/ws/nodes ' }, { url: legacy.endpointUrl, enabled: false, token: 'changed' },
    ] }))).toEqual([
      { url: 'wss://b/ws/nodes', enabled: true, token: '' }, { url: legacy.endpointUrl, enabled: false, token: 'changed' },
    ])
  })

  it.each(['', 'http://node', 'ws://node:0', 'ws://user:pass@node/', 'ws://node/#fragment', 'ws:///node',
    'ws://node:99999', 'ws://a b', 'ws://a\\b', 'wss://NODE:443/ws/nodes'])('rejects invalid or duplicate direct address %j', url => {
    const result = RemoteServerSchema.safeParse({ clients: [{ url: 'wss://node/ws/nodes' }, { url }] })
    expect(result.error?.issues[0]?.path).toEqual(['clients', 1, 'url'])
  })

  it.each([
    [undefined, { server: false, client: false, hub: false }],
    [{ enabled: false, hub: { enabled: true } }, { server: false, client: false, hub: false }],
    [{ enabled: true, mode: 'server' as const }, { server: true, client: false, hub: false }],
    [{ enabled: true, mode: 'client' as const }, { server: false, client: true, hub: false }],
    [{ enabled: true, mode: 'server' as const, hub: { enabled: true } }, { server: false, client: false, hub: true }],
  ])('preserves legacy activation for %j', (config, expected) => {
    const parsed = ExecutorConfigSchema.parse(config ? { remoteServer: config } : {}).remoteServer
    expect(remoteConnectionFlags(parsed)).toEqual(expected)
  })

  for (const server of [false, true]) for (const client of [false, true]) for (const hub of [false, true]) {
    it(`independently enables server=${server}, client=${client}, hub=${hub}`, () => {
      const config = ExecutorConfigSchema.parse({ remoteServer: {
        enabled: false, mode: 'client', serverEnabled: server, clientEnabled: client, hub: { enabled: hub },
      } }).remoteServer
      expect(remoteConnectionFlags(config)).toEqual({ server, client, hub })
    })
  }
})
