import { z } from 'zod'

export const AGENT_MODEL_TEST_VERSION = 1
export const AGENT_MODEL_TEST_TIMEOUT_MS = 90_000
export const AGENT_MODEL_TEST_OUTPUT_LIMIT = 2048

const providerId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
const model = z.string().trim().regex(/^[a-z0-9][a-z0-9._:/@+~-]{0,199}$/i)
  .refine(value => !/^(?:[a-z]:\/)|:\/\//i.test(value))

export const agentModelTestInput = z.strictObject({
  providerId,
  model: model.optional(),
  sample: z.enum(['reply', 'reasoning']).default('reply'),
})

export type AgentModelTestInput = z.output<typeof agentModelTestInput>
export type AgentModelTestProvider = { providerId: string; modelOverride: boolean }
export interface AgentModelTestCapability {
  version: typeof AGENT_MODEL_TEST_VERSION
  providers: AgentModelTestProvider[]
}

export interface AgentModelTestResult {
  providerId: string
  model?: string
  modelSource: 'override' | 'execution-default' | 'cli-default'
  durationMs: number
  output?: string
  status: 'passed' | 'unexpectedReply' | 'failed' | 'timedOut'
  error?: { code: AgentModelTestErrorCode; message: string }
}

const errorMessages = {
  invalidRequest: '模型测试请求格式无效。',
  unsupportedProvider: '该智能体未提供模型测试能力。',
  notInstalled: '找不到该智能体的可执行文件，请检查安装。',
  modelOverrideUnsupported: '该智能体不支持临时指定模型，请使用已保存的模型。',
  invalidConfiguration: '无法使用本次模型或执行配置，请检查智能体的默认值与节点策略。',
  authenticationRequired: '智能体的认证失败，请检查登录状态或 Provider 凭据。',
  modelUnavailable: '智能体无法使用所选模型，请检查模型 ID 和访问权限。',
  rateLimited: '模型请求受到限流或额度限制，请检查服务额度。',
  networkError: '智能体未能连接模型服务，请检查执行机网络和代理。',
  noReply: '智能体结束了本轮执行，但没有返回最终回复。',
  incompleteTurn: '智能体进程已退出，但未确认模型调用完成。',
  agentFailed: '智能体未能完成模型调用，请在执行机检查智能体的运行状态。',
  stopUnconfirmed: '未能确认测试进程已退出，请在执行机检查运行状态。',
  timedOut: '智能体未在测试时限内完成，请检查模型响应和执行机网络。',
  cancelled: '模型测试已取消。',
  busy: '该执行机正在测试模型，请等本次测试结束后再试。',
  forbidden: '该 AgentHost 未授权当前 Hub 发起模型测试。',
} as const

export type AgentModelTestErrorCode = keyof typeof errorMessages

export function modelTestFailure(providerId: string, code: AgentModelTestErrorCode, durationMs = 0): AgentModelTestResult {
  return { providerId, modelSource: 'cli-default', durationMs, status: code === 'timedOut' ? 'timedOut' : 'failed',
    error: { code, message: errorMessages[code] } }
}
