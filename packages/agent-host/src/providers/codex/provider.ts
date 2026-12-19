import { registerCliProvider } from '../shared/registration.ts'
import { CodexAdapter } from './adapter.ts'
import { codexConfiguration } from './configuration.ts'
import { codexHomeOverride, discoverCodexRuntime, resolveCodexCandidates } from './discovery.ts'

export const codexProvider = registerCliProvider({
  id: codexConfiguration.providerId,
  modelTest: true,
  configuration: codexConfiguration,
  connection: 'exec-jsonl',
  authenticationTerminal: {
    credentialCompatibility: 'conflicts',
    createLaunch: () => ({
      args: ['login'],
      instructions: '按 Codex CLI 提示完成网页登录或 API Key 登录。Codex 登录写入 CLI 的 auth.json；如果该目录中通过 Provider API Key 配置认证，登录会替换该凭据。',
      configHome: { from: 'DSH_SUPERAGENT_CODEX_HOME', to: 'CODEX_HOME' },
    }),
  },
  createAdapter: host => new CodexAdapter({ ...host, codexHome: codexHomeOverride() }),
  credentialRef: codexHomeOverride,
  findBinary: stateDir => resolveCodexCandidates({ stateDir })[0]?.path,
  discovery: {
    title: 'Codex',
    warmOnStart: true,
    async probe(context) {
      const { codexHome, ...status } = await discoverCodexRuntime(context)
      return { ...status, homeDir: codexHome, configuration: codexConfiguration.cliConfiguration }
    },
  },
})
