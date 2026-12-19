import { registerCliProvider } from '../shared/registration.ts'
import { ClaudeAdapter } from './adapter.ts'
import { claudeConfiguration } from './configuration.ts'
import { claudeHomeOverride, discoverClaudeRuntime, resolveClaudeCandidates } from './discovery.ts'

export const claudeProvider = registerCliProvider({
  id: claudeConfiguration.providerId,
  modelTest: true,
  configuration: claudeConfiguration,
  connection: 'exec-jsonl',
  authenticationTerminal: {
    credentialCompatibility: 'unknown',
    createLaunch: () => ({
      args: ['auth', 'login'],
      instructions: '按 Claude Code CLI 提示完成网页登录。认证信息由 Claude Code 写入 AgentHost 运行用户的配置目录。',
      configHome: { from: 'DSH_SUPERAGENT_CLAUDE_HOME', to: 'CLAUDE_CONFIG_DIR' },
    }),
  },
  createAdapter: host => new ClaudeAdapter({ ...host, claudeHome: claudeHomeOverride() }),
  credentialRef: claudeHomeOverride,
  findBinary: stateDir => resolveClaudeCandidates({ stateDir })[0]?.path,
  discovery: {
    title: 'Claude Code',
    warmOnStart: true,
    advertisedRuntimeId: 'claude-default',
    async probe(context) {
      const { claudeHome, ...status } = await discoverClaudeRuntime(context)
      return { ...status, homeDir: claudeHome, configuration: claudeConfiguration.cliConfiguration }
    },
  },
})
