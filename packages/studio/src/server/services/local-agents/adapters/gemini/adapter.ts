import { choices, modelField } from '../../shared/execution-defaults.js'
import type { LocalAgentRuntimeDeps, LocalAgentStrategy } from '../../types.js'

export function createGeminiAgentAdapter(
  _deps: LocalAgentRuntimeDeps,
  base: LocalAgentStrategy,
): LocalAgentStrategy {
  const capabilities = {
    ...base.capabilities,
    authentication: {
      managerTerminal: true,
      withProviderModel: 'unknown' as const,
      note: 'Gemini CLI 的登录方式由执行端配置决定；SuperAgent Studio 可启动交互式 Google 登录。',
    },
  }

  return {
    ...base,
    capabilities,
    probe: async (options) => ({ ...(await base.probe(options)), capabilities }),
    authenticationAdapter: {
      createTerminalSession: async (agent) => {
        if (!agent.available || !agent.binPath) return null
        return {
          command: agent.binPath,
          args: [],
          cwd: _deps.runtimeHome,
          env: {},
          instructions:
            'Gemini CLI 已在 SuperAgent Studio 登录终端启动。首次启动时选择 Google 登录；如需重新登录，可输入 /auth signin 打开认证流程。登录凭据由 Gemini CLI 保存在 SuperAgent Studio 的运行用户目录中。',
        }
      },
    },
    configAdapter: {
      executionDefaults: {
        version: 1,
        fields: [
          modelField,
          choices(
            'sandbox',
            '沙箱',
            [
              { value: 'cli-default', label: 'CLI 默认' },
              { value: 'enabled', label: '开启' },
              { value: 'disabled', label: '关闭' },
            ],
            { control: 'segmented' },
          ),
          choices('approvalMode', '审批模式', ['cli-default', 'default', 'auto_edit', 'yolo', 'plan']),
        ],
      },
    },
  }
}
