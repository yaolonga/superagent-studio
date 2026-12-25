import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model, SimpleStreamOptions, Usage } from '@earendil-works/pi-ai'
import { streamSimple as streamAnthropicMessages } from '@earendil-works/pi-ai/api/anthropic-messages'
import { streamSimple as streamOpenAICompletions } from '@earendil-works/pi-ai/api/openai-completions'
import { streamSimple as streamOpenAIResponses } from '@earendil-works/pi-ai/api/openai-responses'
import type {
  AssistantModelOption,
  AssistantModelsResponse,
  AssistantThinkingLevel,
} from '../../../../shared/assistant.js'
import type { ProviderConfig } from '../../../../shared/types.js'
import { RUNTIME, proxyEnv } from '../../../infra/exec.js'
import { envHasKey, readProviders } from '../../catalog.js'
import { readModels } from '../../profile.js'

export const DEFAULT_CONTEXT_WINDOW = 128_000
export const MIN_CONTEXT_WINDOW = 8_192
export const MAX_CONTEXT_WINDOW = 1_000_000
export const SUPPORTED_APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages'])
export const THINKING_LEVELS = new Set<AssistantThinkingLevel>(['off', 'low', 'medium', 'high'])

export const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

export function normalizeContextWindow(raw: unknown): number {
  const value = Number(raw)
  if (!Number.isFinite(value)) return DEFAULT_CONTEXT_WINDOW
  return Math.min(MAX_CONTEXT_WINDOW, Math.max(MIN_CONTEXT_WINDOW, Math.round(value)))
}

export function normalizeThinkingLevel(raw: unknown): AssistantThinkingLevel {
  return typeof raw === 'string' && THINKING_LEVELS.has(raw as AssistantThinkingLevel)
    ? (raw as AssistantThinkingLevel)
    : 'off'
}

export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 3)
}

export function listAssistantModels(): AssistantModelsResponse {
  const state = readProviders(RUNTIME)
  const shared = readModels()
  const models: AssistantModelOption[] = []
  let defaultModelKey: string | null = null

  for (const provider of state.providers) {
    const api = provider.api || 'openai-completions'
    if (!SUPPORTED_APIS.has(api)) continue
    const hasKey = envHasKey(RUNTIME, provider.apiKeyEnv)
    for (const model of provider.models) {
      const isDefault = Boolean(shared.provider === provider.name && shared.model === model)
      const key = `${provider.name}::${model}`
      if (isDefault) defaultModelKey = key
      models.push({
        provider: provider.name,
        displayName: provider.displayName || provider.name,
        model,
        api,
        hasKey,
        isDefault,
      })
    }
  }

  if (!defaultModelKey && models.length) {
    const firstWithKey = models.find((item) => item.hasKey) ?? models[0]!
    defaultModelKey = `${firstWithKey.provider}::${firstWithKey.model}`
  }

  return {
    models,
    defaultModelKey,
    ...(models.length
      ? {}
      : { warning: '尚未在「资源 → 模型」中配置可用的模型提供商和模型，请先完成配置后再使用全局助手。' }),
  }
}

export function resolveSelectedModel(requestedKey?: string): { provider: ProviderConfig; modelId: string; key: string } {
  const catalog = listAssistantModels()
  const key = requestedKey?.trim() || catalog.defaultModelKey || ''
  if (!key) {
    throw new Error('尚未配置可用模型提供商，请先前往「资源 → 模型」添加并配置 API Key')
  }
  const sep = key.indexOf('::')
  if (sep <= 0) throw new Error(`无效的模型标识：${key}`)
  const providerName = key.slice(0, sep)
  const modelId = key.slice(sep + 2)
  const state = readProviders(RUNTIME)
  const provider = state.providers.find((item) => item.name === providerName)
  if (!provider) throw new Error(`模型提供商不存在：${providerName}`)
  const api = provider.api || 'openai-completions'
  if (!SUPPORTED_APIS.has(api)) throw new Error(`暂不支持该模型 API 类型：${api}`)
  return { provider, modelId, key: `${provider.name}::${modelId}` }
}

export function buildPiModel(
  provider: ProviderConfig,
  modelId: string,
  options: { reasoning: boolean; contextWindow: number; hasImages: boolean },
): Model<Api> {
  const api = (provider.api || 'openai-completions') as Api
  const baseUrl = String(provider.baseURL ?? '').trim().replace(/\/+$/, '')
  return {
    id: modelId,
    name: modelId,
    api,
    provider: provider.name,
    baseUrl,
    input: options.hasImages ? ['text', 'image'] : ['text'],
    reasoning: options.reasoning,
    contextWindow: options.contextWindow,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

export function createPiStreamFn(): StreamFn {
  return (model, context, options) => {
    const mergedOptions: SimpleStreamOptions = {
      ...options,
      env: { ...proxyEnv(), ...(options?.env ?? {}) },
      maxRetries: 1,
    }
    if (model.api === 'openai-responses') {
      return streamOpenAIResponses(model as Model<'openai-responses'>, context, mergedOptions)
    }
    if (model.api === 'anthropic-messages') {
      return streamAnthropicMessages(model as Model<'anthropic-messages'>, context, mergedOptions)
    }
    return streamOpenAICompletions(model as Model<'openai-completions'>, context, mergedOptions)
  }
}
