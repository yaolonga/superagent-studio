import { describe, expect, it } from 'vitest'
import { ExecutorConfigSchema } from '../src/policy.ts'
import { remoteConnectionFlags } from '../src/execution/remote/connection-config.ts'

describe('remote connection configuration', () => {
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
