import type { AgentTool } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../../shared/assistant.js'
import { keyFromEnv } from '../../../infra/dsh-client.js'
import { RUNTIME } from '../../../infra/exec.js'
import {
  defaultApiKeyEnv,
  envHasKey,
  readProviders,
  removeProvider,
  saveProvider,
  setProviderKey,
} from '../../catalog.js'
import { syncLocalAgentsFromProviders } from '../../local-agents/index.js'
import { fetchProviderModels, listAffectedRunningProfiles, readModels, refreshProfileProviders, writeDefaultModel } from '../../profile.js'
import { testProviderModel } from '../../provider-model-test.js'
import {
  type StudioWriteOpDef,
  defineOp,
  globalTarget,
  providerNameSchema,
  textResult,
} from './shared.js'

export const MODELS_WRITE_OPS: readonly StudioWriteOpDef[] = [
  defineOp({
    toolName: 'propose_save_provider',
    op: 'provider_save',
    label: '保存模型提供商',
    description: '新增或更新全局模型提供商及其模型清单（可选填写 API Key，会自动脱敏写入 env.local）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '提供商唯一标识，小写字母/数字/横线，如 openai、deepseek、my-proxy' },
        displayName: { type: 'string', description: '显示名称' },
        baseURL: { type: 'string', description: '接口 Base URL，如 https://api.openai.com/v1' },
        api: { type: 'string', enum: ['openai-completions', 'openai-responses', 'anthropic-messages'] },
        models: { type: 'array', items: { type: 'string' }, description: '支持的模型 ID 列表' },
        apiKeyEnv: { type: 'string', description: '可选，保存密钥的环境变量名' },
        apiKey: { type: 'string', description: '可选，新 API Key（审批卡与日志中严格脱敏，执行后立即擦除）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['name', 'baseURL', 'models', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      name: providerNameSchema,
      displayName: z.string().trim().max(80).optional(),
      baseURL: z.string().trim().url('baseURL 必须是合法 URL'),
      api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']).default('openai-completions'),
      models: z.array(z.string().trim().min(1).max(160)).min(1, '至少提供一个模型 ID').max(100),
      apiKeyEnv: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
      apiKey: z.string().trim().min(1).max(512).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '提供商', value: `${args.displayName || args.name}（${args.name}）` },
      { key: '协议 / 地址', value: `${args.api} · ${args.baseURL}` },
      { key: '模型列表', value: args.models.slice(0, 8).join(', ') + (args.models.length > 8 ? ` 等 ${args.models.length} 个` : '') },
      { key: 'API Key', value: args.apiKey ? '已提供（将脱敏写入 env.local，执行后立即擦除）' : (args.apiKeyEnv ? `沿用环境变量 ${args.apiKeyEnv}` : '沿用现有配置或默认变量') },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const existing = readProviders(RUNTIME).providers.find((item) => item.name === payload.name)
      const resolvedEnv = String(payload.apiKeyEnv ?? '').trim() || existing?.apiKeyEnv || defaultApiKeyEnv(String(payload.name))
      if (typeof payload.apiKey === 'string' && payload.apiKey.trim()) {
        setProviderKey(RUNTIME, resolvedEnv, payload.apiKey.trim())
      }
      saveProvider(RUNTIME, {
        name: String(payload.name),
        displayName: String(payload.displayName || payload.name),
        baseURL: String(payload.baseURL),
        api: String(payload.api || 'openai-completions'),
        apiKeyEnv: resolvedEnv,
        models: Array.isArray(payload.models) ? payload.models.map(String) : [],
      })
      refreshProfileProviders()
      const agentSync = await syncLocalAgentsFromProviders().catch(() => ({ changed: false }))
      const pending = listAffectedRunningProfiles({
        affected: [String(payload.name)],
        includeAllRunning: agentSync.changed,
      })
      const tip = pending.length ? `（运行中项目需按需重启生效：${pending.join('、')}）` : ''
      return { ok: true, message: `已保存模型提供商「${payload.displayName || payload.name}」（共 ${(payload.models as string[]).length} 个模型）${tip}。` }
    },
  }),

  defineOp({
    toolName: 'propose_remove_provider',
    op: 'provider_remove',
    label: '删除模型提供商',
    destructive: true,
    description: '删除指定的全局模型提供商（当前默认提供商不可删除）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '提供商唯一标识' },
        reason: { type: 'string', description: '删除原因' },
      },
      required: ['name', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      name: providerNameSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '提供商', value: args.name }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      removeProvider(RUNTIME, String(payload.name))
      refreshProfileProviders()
      await syncLocalAgentsFromProviders().catch(() => {})
      return { ok: true, message: `已删除模型提供商「${payload.name}」。` }
    },
  }),

  defineOp({
    toolName: 'propose_set_default_model',
    op: 'default_model_set',
    label: '设置全局默认模型',
    description: '修改 Studio 全局默认模型（未单独覆写模型的项目会继承该配置）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: '提供商标识' },
        model: { type: 'string', description: '模型 ID' },
        reason: { type: 'string', description: '修改原因' },
      },
      required: ['provider', 'model', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      provider: providerNameSchema,
      model: z.string().trim().min(1).max(160),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '新默认模型', value: `${args.provider} / ${args.model}` }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const provider = String(payload.provider)
      const model = String(payload.model)
      const state = readProviders(RUNTIME)
      const found = state.providers.find((item) => item.name === provider)
      if (!found) return { ok: false, message: `提供商「${provider}」不存在。` }
      writeDefaultModel(provider, model)
      refreshProfileProviders()
      return { ok: true, message: `已将全局默认模型设为「${provider} / ${model}」。` }
    },
  }),
]

export const MODELS_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  list_providers: { tier: 'read', label: '读取模型提供商' },
  test_provider_model: { tier: 'read', label: '测试模型可用性' },
  fetch_provider_models: { tier: 'read', label: '拉取提供商模型列表' },
}

export function buildModelsReadTools(): AgentTool<any>[] {
  return [
    {
      name: 'list_providers',
      label: '读取模型提供商',
      description: '列出全局已配置的模型提供商、协议类型、模型清单和默认模型（不含 API Key 明文）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const state = readProviders(RUNTIME)
        const defaults = readModels()
        return textResult({
          defaultModel: defaults.provider ? { provider: defaults.provider, model: defaults.model } : null,
          providers: state.providers.map((p) => ({
            name: p.name,
            displayName: p.displayName || p.name,
            baseURL: p.baseURL,
            api: p.api || 'openai-completions',
            apiKeyEnv: p.apiKeyEnv,
            hasKey: envHasKey(RUNTIME, p.apiKeyEnv),
            models: p.models,
          })),
        })
      },
    },
    {
      name: 'test_provider_model',
      label: '测试模型可用性',
      description: '对指定的模型提供商与模型发起一次轻量化连通性探测。',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: '提供商标识' },
          model: { type: 'string', description: '模型 ID' },
        },
        required: ['provider', 'model'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ provider: providerNameSchema, model: z.string().trim().min(1) }).strict().parse(raw ?? {})
        const provider = readProviders(RUNTIME).providers.find((item) => item.name === args.provider)
        if (!provider) return textResult({ ok: false, error: `找不到模型提供商：${args.provider}` })
        const res = await testProviderModel(provider, args.model, keyFromEnv)
        return textResult(res)
      },
    },
    {
      name: 'fetch_provider_models',
      label: '拉取提供商模型列表',
      description: '从已配置的模型提供商接口拉取远端可用模型清单（不会返回或泄露 API Key）。',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: '已配置的提供商标识' },
        },
        required: ['provider'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ provider: providerNameSchema }).strict().parse(raw ?? {})
        const found = readProviders(RUNTIME).providers.find((item) => item.name === args.provider)
        if (!found?.baseURL) return textResult({ ok: false, error: `找不到提供商或缺少 baseURL：${args.provider}` })
        const res = await fetchProviderModels(found.baseURL, found.apiKeyEnv ?? '', '', found.api || 'openai-completions')
        return textResult(res)
      },
    },
  ]
}
