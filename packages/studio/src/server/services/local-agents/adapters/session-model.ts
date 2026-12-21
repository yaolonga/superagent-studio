import { modelField } from '../shared/execution-defaults.js'
import type { LocalAgentRuntimeDeps, LocalAgentStrategy } from '../types.js'

/** Manager stores portable defaults. The execution host chooses and verifies the session model. */
export function sessionModel(login?: { args: string[]; instructions: string }) {
  return (deps: LocalAgentRuntimeDeps, base: LocalAgentStrategy): LocalAgentStrategy => {
    const capabilities = {
      ...base.capabilities,
      ...(login ? { authentication: { managerTerminal: true, withProviderModel: 'unknown' as const, note: login.instructions } } : {}),
    }
    return {
      ...base,
      capabilities,
      description: '可设置默认执行模型。留空沿用 CLI 默认值，指定的模型须由执行端在会话中确认。',
      configAdapter: { executionDefaults: { version: 1, fields: [modelField] } },
      ...(login ? { authenticationAdapter: {
        createTerminalSession: async agent => agent.available && agent.binPath ? {
          command: agent.binPath, args: [...login.args], cwd: deps.runtimeHome, env: {}, instructions: login.instructions,
        } : null,
      } } : {}),
    }
  }
}
