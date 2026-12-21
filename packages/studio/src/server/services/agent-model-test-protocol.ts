import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AgentModelTestCapability, AgentModelTestRequest, AgentModelTestResult } from '../../shared/agent-model-test.js'

export const MODEL_TEST_AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
export const MODEL_TEST_WAIT_MS = 105_000

function record(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input)
}

function validModel(input: unknown): input is string {
  return typeof input === 'string' && /^[a-z0-9][a-z0-9._:/@+~-]{0,199}$/i.test(input) && !/^(?:[a-z]:\/)|:\/\//i.test(input)
}

export class AgentModelTestHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

const invalidRequest = () => new AgentModelTestHttpError(400, 'invalidRequest', '模型测试请求格式无效。')
const invalidReply = () => new AgentModelTestHttpError(502, 'invalidReply', '执行器返回了无效的模型测试结果。')

function readRequest(input: unknown): AgentModelTestRequest {
  if (!record(input) || Object.keys(input).some(key => key !== 'model' && key !== 'sample')) throw invalidRequest()
  const model = typeof input.model === 'string' ? input.model.trim() : input.model
  const sample = input.sample === undefined ? 'reply' : input.sample
  if ((model !== undefined && !validModel(model)) || (sample !== 'reply' && sample !== 'reasoning')) throw invalidRequest()
  return { ...(model ? { model } : {}), sample }
}

export function readModelTestCapability(input: unknown, registered?: ReadonlySet<string>): AgentModelTestCapability | undefined {
  if (!record(input) || input.version !== 1 || !Array.isArray(input.providers) || input.providers.length > 64) return undefined
  const providers: AgentModelTestCapability['providers'] = []
  const seen = new Set<string>()
  for (const item of input.providers) {
    if (!record(item) || typeof item.providerId !== 'string' || !MODEL_TEST_AGENT_ID.test(item.providerId)
      || (registered && !registered.has(item.providerId)) || seen.has(item.providerId) || typeof item.modelOverride !== 'boolean') return undefined
    seen.add(item.providerId)
    providers.push({ providerId: item.providerId, modelOverride: item.modelOverride })
  }
  return providers.length ? { version: 1, providers } : undefined
}

const safeErrors = new Map(Object.entries({
  invalidRequest: '模型测试请求格式无效。',
  unsupportedProvider: '该智能体未提供模型测试能力。',
  notInstalled: '找不到该智能体的可执行文件，请检查安装。',
  modelOverrideUnsupported: '该智能体不支持临时指定模型，请使用已保存的模型。',
  invalidConfiguration: '无法使用本次模型或执行配置，请检查智能体的默认值与节点策略。',
  authenticationRequired: '智能体认证未通过。请先确认 CLI 已完成账号登录；若使用 Provider 模型，再检查对应 Provider 密钥。',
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
}))

export function readModelTestResult(input: unknown, providerId: string): AgentModelTestResult {
  if (!record(input) || input.providerId !== providerId || typeof input.durationMs !== 'number'
    || !Number.isSafeInteger(input.durationMs) || input.durationMs < 0 || input.durationMs > 600_000) throw invalidReply()
  const { status, modelSource, model, output, durationMs } = input
  if ((modelSource !== 'override' && modelSource !== 'execution-default' && modelSource !== 'cli-default')
    || (model !== undefined && !validModel(model))) throw invalidReply()
  const base: Pick<AgentModelTestResult, 'providerId' | 'durationMs' | 'modelSource' | 'model'> = {
    providerId, durationMs, modelSource, ...(typeof model === 'string' ? { model } : {}),
  }
  if (status === 'passed' || status === 'unexpectedReply') {
    if (typeof output !== 'string' || !output.trim() || output.length > 2048) throw invalidReply()
    return { ...base, status, output }
  }
  if (status !== 'failed' && status !== 'timedOut') throw invalidReply()
  const code = record(input.error) ? input.error.code : undefined
  const message = typeof code === 'string' ? safeErrors.get(code) : undefined
  if (typeof code !== 'string' || !message) throw invalidReply()
  return { ...base, status, error: { code, message } }
}

interface ModelTestRouteContext {
  readBody(req: IncomingMessage, limit?: number): Promise<unknown>
  json(res: ServerResponse, status: number, body: unknown): void
}

export async function handleModelTest(req: IncomingMessage, res: ServerResponse, context: ModelTestRouteContext,
  run: (input: AgentModelTestRequest, signal: AbortSignal) => Promise<AgentModelTestResult>) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  res.once('close', cancel)
  res.setHeader('cache-control', 'no-store')
  try {
    if (res.destroyed) return true
    if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw invalidRequest()
    const request = readRequest(await context.readBody(req, 2048).catch(() => { throw invalidRequest() }))
    if (controller.signal.aborted) return true
    const result = await run(request, controller.signal)
    if (!controller.signal.aborted) context.json(res, 200, result)
  } catch (error) {
    if (!controller.signal.aborted) {
      const failure = error instanceof AgentModelTestHttpError ? error
        : new AgentModelTestHttpError(500, 'testFailed', '未能启动智能体模型测试，请检查执行机状态。')
      context.json(res, failure.status, { code: failure.code, error: failure.message })
    }
  } finally { res.off('close', cancel) }
  return true
}
