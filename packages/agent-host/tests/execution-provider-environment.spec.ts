import { delimiter, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { agentVariables, remoteGitVariables, workerBin } from '@superagent-studio/contracts/env'
import { DEFAULT_NODE_GIT_POLICY } from '@superagent-studio/contracts/git-policy'
import { providerEnvironment } from '../src/providers/shared/provider-environment.ts'

const host = {
  stateDir: '/host/state',
  toolsForTicket: () => [],
  environmentForTicket: (ticketId: string) => ({ DSH_SUPERAGENT_TICKET: ticketId }),
}

describe('external provider Git environment boundary', () => {
  it('preserves local Profile worker shims and full isolated Git environment', () => {
    const path = ['/native/bin', '/tools/bin'].join(delimiter)
    const env = providerEnvironment({ PATH: path }, host, 'ticket', { CODEX_HOME: '/codex' })
    expect(env).toMatchObject(agentVariables(host.stateDir))
    expect(env.PATH).toBe([workerBin(host.stateDir), path].join(delimiter))
    expect(env.CODEX_HOME).toBe('/codex')
  })

  it('uses the exact host-native Git overrides and original PATH for multiple Profile adapters', () => {
    const parent = {
      PATH: ['/native/bin', '/tools/bin'].join(delimiter), GIT_ASKPASS: '/native/askpass',
      GIT_CONFIG_GLOBAL: '/native/gitconfig', GIT_CONFIG_NOSYSTEM: '1', GH_TOKEN: 'must-clear',
      GIT_DIR: '/wrong/repository', GIT_AUTHOR_NAME: 'operator',
    }
    for (const profile of ['profile-a', 'profile-b']) {
      const remote = { ...host, gitPolicy: DEFAULT_NODE_GIT_POLICY, stateDir: join('/remote', profile) }
      const env = providerEnvironment(parent, remote, profile)
      expect(env).toMatchObject(remoteGitVariables(DEFAULT_NODE_GIT_POLICY))
      expect(env.PATH).toBe(parent.PATH)
      expect(env.GIT_ASKPASS).toBe(parent.GIT_ASKPASS)
      expect(env.GIT_CONFIG_GLOBAL).toBe(parent.GIT_CONFIG_GLOBAL)
      expect(env.GIT_CONFIG_NOSYSTEM).toBeUndefined()
      expect(env.GH_TOKEN).toBeUndefined()
      expect(env.GIT_DIR).toBeUndefined()
      expect(env.GIT_AUTHOR_NAME).toBeUndefined()
      expect(env.DSH_SUPERAGENT_TICKET).toBe(profile)
    }
  })
})
