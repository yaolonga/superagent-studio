import { describe, expect, it } from 'vitest'
import { createGeminiAgentAdapter } from '../src/server/services/local-agents/adapters/gemini/adapter.js'
import type { LocalAgentRuntimeDeps, LocalAgentStrategy } from '../src/server/services/local-agents/types.js'
import type { LocalAgentProbeOutcome } from '../src/shared/types.js'

describe('Gemini CLI authentication adapter', () => {
  it('opens the native interactive Google sign-in flow in the Manager terminal', async () => {
    const outcome = {
      id: 'gemini',
      available: true,
      binPath: '/usr/bin/gemini',
    } as LocalAgentProbeOutcome
    const base = {
      id: 'gemini',
      name: 'Gemini CLI',
      capabilities: { supportedProviderApis: [], supportsDefaultModel: false },
      probe: async () => outcome,
    } as unknown as LocalAgentStrategy
    const adapter = createGeminiAgentAdapter({ runtimeHome: '/home/manager' } as LocalAgentRuntimeDeps, base)

    const agent = await adapter.probe()
    const session = await adapter.authenticationAdapter?.createTerminalSession(agent)

    expect(agent.capabilities.authentication).toMatchObject({
      managerTerminal: true,
      withProviderModel: 'unknown',
    })
    expect(session).toMatchObject({
      command: '/usr/bin/gemini',
      args: [],
      cwd: '/home/manager',
      env: {},
    })
    expect(session?.instructions).toContain('Google 登录')
    expect(session?.instructions).toContain('/auth signin')
  })
})
