import { choices, modelField } from '../../shared/execution-defaults.js'
import type { LocalAgentRuntimeDeps, LocalAgentStrategy } from '../../types.js'

export function createDoubaoAgentAdapter(
  deps: LocalAgentRuntimeDeps,
  base: LocalAgentStrategy,
): LocalAgentStrategy {
  const capabilities = {
    ...base.capabilities,
    authentication: {
      managerTerminal: true,
      withProviderModel: 'unknown' as const,
      note: 'Doubao CLI 使用豆包账号扫码登录；SuperAgent Studio 可直接启动交互式登录终端。',
    },
  }

  return {
    ...base,
    capabilities,
    description: '使用豆包账号登录。支持设置默认模型、推理强度和权限模式；留空时沿用执行端 CLI 默认配置。',
    probe: async (options) => ({ ...(await base.probe(options)), capabilities }),
    authenticationAdapter: {
      createTerminalSession: async (agent) => {
        if (!agent.available || !agent.binPath) return null
        return {
          command: agent.binPath,
          args: ['login'],
          cwd: deps.runtimeHome,
          env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
          instructions:
            'Doubao CLI 登录终端已启动，请使用豆包 App 扫描终端中的二维码完成登录。如需切换账号，可先执行 doubao logout。登录凭据保存在 SuperAgent Studio 的运行用户目录中。',
        }
      },
    },
    configAdapter: {
      executionDefaults: {
        version: 1,
        fields: [
          { ...modelField, hint: '填写 Doubao CLI 支持的模型 ID 或名称。留空时沿用执行端 CLI 默认模型。' },
          choices(
            'effort',
            '推理强度',
            [
              { value: 'none', label: '关闭' },
              { value: 'minimal', label: '极低' },
              { value: 'low', label: '低' },
              { value: 'medium', label: '中' },
              { value: 'high', label: '高' },
              { value: 'xhigh', label: '极高' },
              { value: 'max', label: '最高' },
            ],
            { hint: '实际可选推理强度以所选模型支持为准。' },
          ),
          choices(
            'permissionMode',
            '权限模式',
            [
              { value: 'default', label: '按需审批' },
              { value: 'auto', label: '风险确认' },
              { value: 'plan', label: '计划模式' },
              { value: 'bypass_permissions', label: '跳过确认' },
            ],
            { control: 'segmented' },
          ),
        ],
      },
    },
  }
}
