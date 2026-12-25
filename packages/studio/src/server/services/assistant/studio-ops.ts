import type { AgentTool } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import type { AssistantOperationSpec, AssistantToolTier } from '../../../shared/assistant.js'
import { keyFromEnv } from '../../infra/dsh-client.js'
import { RUNTIME } from '../../infra/exec.js'
import type { ExecutionHub } from '../execution-hub/hub.js'
import {
  defaultApiKeyEnv,
  envHasKey,
  listDownloaded,
  readProviders,
  removeProvider,
  saveProvider,
  setProviderKey,
} from '../catalog.js'
import { syncLocalAgentsFromProviders } from '../local-agents/index.js'
import { listMcps } from '../mcps/definitions.js'
import { deleteMcp, saveMcp } from '../mcps/mutations.js'
import { testMcpConnection } from '../mcps/probe.js'
import {
  listAffectedRunningProfiles,
  overview,
  readModels,
  refreshProfileProviders,
  saveProfileAlias,
  saveProfileModel,
  writeDefaultModel,
} from '../profile.js'
import { testProviderModel } from '../provider-model-test.js'
import {
  createSkillScaffold,
  createSkillWithFiles,
  getSkillDetail,
  listSkills,
  readSkillFile,
  saveSkillFile,
} from '../skills/catalog.js'
import { deleteSkill } from '../skills/mutations.js'
import { deleteTemplate, listTemplates, saveTemplate } from '../templates.js'
import { disableStudioSourceForProject, provisionStudioSourceForProject } from './dispatches.js'
import { redactSecrets, truncateText } from './store.js'
import { STUDIO_EXT_READ_TOOL_META, STUDIO_EXT_WRITE_OPS, buildStudioExtReadTools } from './studio-ops-ext.js'
import {
  STUDIO_ADMIN_READ_TOOL_META,
  STUDIO_ADMIN_WRITE_OPS,
  buildStudioAdminReadTools,
  redactProxyUrl,
} from './studio-ops-admin.js'
import {
  STUDIO_HUB_READ_TOOL_META,
  STUDIO_HUB_WRITE_OPS,
  buildStudioHubReadTools,
} from './studio-ops-hub.js'
import {
  STUDIO_ADVANCED_READ_TOOL_META,
  STUDIO_ADVANCED_WRITE_OPS,
  buildStudioAdvancedReadTools,
  sanitizeSharedEnvPayload,
  sanitizeSourceValuePayload,
} from './studio-ops-advanced.js'

const projectIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(
  (value) => !value.includes('..'),
  '项目 ID 非法',
)

const providerNameSchema = z.string().trim().regex(/^[a-z0-9-]+$/, '提供商标识仅支持小写字母、数字和横线')
const resourceIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'ID 仅支持小写字母、数字、- 和 _')

const envFieldSchema = z.object({
  key: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  label: z.string().trim().min(1).max(80),
  type: z.enum(['text', 'secret', 'url', 'number', 'boolean', 'select']).default('text'),
  required: z.boolean().optional(),
  default: z.string().optional(),
  description: z.string().max(240).optional(),
}).strict()

function textResult(value: unknown, details?: unknown) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const sanitized = truncateText(redactSecrets(raw), 4000)
  return {
    content: [{ type: 'text' as const, text: sanitized }],
    details: details ?? value,
  }
}

function summarizeRecord(value: Record<string, string> | undefined): string {
  if (!value) return '无'
  const keys = Object.keys(value)
  return keys.length ? `${keys.length} 项（${keys.join(', ')}）` : '无'
}

function sanitizeMcpForRead(mcp: ReturnType<typeof listMcps>[number]) {
  return {
    id: mcp.id,
    name: mcp.name,
    serverName: mcp.serverName,
    description: mcp.description,
    transport: mcp.transport,
    command: mcp.command ?? null,
    args: mcp.args ?? [],
    url: mcp.url ?? null,
    envKeys: (mcp.env ?? []).map((f) => ({ key: f.key, label: f.label, type: f.type, required: Boolean(f.required) })),
    headerKeys: Object.keys(mcp.headersTemplate ?? {}),
    usedBy: mcp.usedBy ?? [],
  }
}

async function resolveProjectLabel(projectId: string): Promise<{ name: string; alias: string | null; state: string }> {
  const ov = await overview()
  const found = ov.profiles.find((profile) => profile.name === projectId && !profile.orphan)
  if (!found) throw new Error(`项目不存在或记录不完整：${projectId}`)
  return { name: found.name, alias: found.alias || null, state: found.health.state }
}

export interface StudioOpExecContext {
  hub?: ExecutionHub | null
}

export interface StudioWriteOpDef<T extends z.ZodTypeAny = z.ZodTypeAny> {
  toolName: string
  op: string
  label: string
  destructive?: boolean
  description: string
  parameters: Record<string, unknown>
  schema: T
  buildTarget(args: z.infer<T>): Promise<{ projectId: string; projectName: string; expectedState?: string }>
  summarize(args: z.infer<T>): Array<{ key: string; value: string }>
  /** 审批单落盘前的 payload 加工（用于剔除不需要展示或需特殊处理的字段） */
  toPayload(args: z.infer<T>): Record<string, unknown>
  execute(payload: Record<string, unknown>, ctx?: StudioOpExecContext): Promise<{ ok: boolean; message: string; resultState?: string }>
}

function defineOp<T extends z.ZodTypeAny>(def: StudioWriteOpDef<T>): StudioWriteOpDef {
  return def as unknown as StudioWriteOpDef
}

const globalTarget = async () => ({ projectId: 'global', projectName: 'Studio 全局' })

export const STUDIO_WRITE_OPS: readonly StudioWriteOpDef[] = [
  ...STUDIO_EXT_WRITE_OPS,
  ...STUDIO_ADMIN_WRITE_OPS,
  ...STUDIO_HUB_WRITE_OPS,
  ...STUDIO_ADVANCED_WRITE_OPS,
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

  defineOp({
    toolName: 'propose_create_skill',
    op: 'skill_create',
    label: '创建全局技能',
    description: '在全局技能库中创建新技能（支持快捷脚手架或自定义多文件列表）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '技能 ID（小写字母、数字、-、_）' },
        name: { type: 'string', description: '显示名称' },
        description: { type: 'string', description: '技能用途与触发说明' },
        skillMdBody: { type: 'string', description: '可选，SKILL.md 正文 Markdown' },
        withSampleScript: { type: 'boolean', description: '可选，是否附带示例脚本目录' },
        env: { type: 'array', items: { type: 'object' }, description: '可选，环境变量声明列表' },
        files: {
          type: 'array',
          description: '可选，完整文件列表（传入后使用多文件模式，必须含 SKILL.md）',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['path', 'content'],
          },
        },
        reason: { type: 'string', description: '创建原因' },
      },
      required: ['id', 'description', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: resourceIdSchema,
      name: z.string().trim().max(80).optional(),
      description: z.string().trim().min(1).max(400),
      skillMdBody: z.string().max(16_000).optional(),
      withSampleScript: z.boolean().optional(),
      env: z.array(envFieldSchema).max(20).optional(),
      files: z.array(z.object({ path: z.string().trim().min(1).max(160), content: z.string().max(24_000) }).strict()).max(16).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '技能', value: `${args.name || args.id}（${args.id}）` },
      { key: '说明', value: truncateText(args.description, 160) },
      { key: '文件', value: args.files?.length ? `${args.files.length} 个自定义文件` : (args.withSampleScript ? '脚手架 + 示例脚本' : '标准脚手架') },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const detail = Array.isArray(payload.files) && payload.files.length
        ? createSkillWithFiles({ id: String(payload.id), files: payload.files as { path: string; content: string }[] })
        : createSkillScaffold({
            id: String(payload.id),
            name: typeof payload.name === 'string' ? payload.name : undefined,
            description: String(payload.description),
            skillMdBody: typeof payload.skillMdBody === 'string' ? payload.skillMdBody : undefined,
            withSampleScript: Boolean(payload.withSampleScript),
            env: Array.isArray(payload.env) ? (payload.env as any) : undefined,
          })
      return { ok: true, message: `已创建全局技能「${detail.name}」（${detail.id}，共 ${detail.files.length} 个文件）。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_skill_file',
    op: 'skill_save_file',
    label: '更新技能文件',
    description: '写入或覆盖全局技能中的指定文本文件（如 SKILL.md、scripts/run.sh）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: '技能 ID' },
        path: { type: 'string', description: '技能内相对路径' },
        content: { type: 'string', description: '文件内容' },
        reason: { type: 'string', description: '修改原因' },
      },
      required: ['skillId', 'path', 'content', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      skillId: resourceIdSchema,
      path: z.string().trim().min(1).max(160),
      content: z.string().max(24_000),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '目标文件', value: `${args.skillId}/${args.path}` },
      { key: '大小', value: `${args.content.length} 字符` },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      saveSkillFile(String(payload.skillId), String(payload.path), String(payload.content))
      return { ok: true, message: `已更新技能文件「${payload.skillId}/${payload.path}」。` }
    },
  }),

  defineOp({
    toolName: 'propose_delete_skill',
    op: 'skill_delete',
    label: '删除全局技能',
    destructive: true,
    description: '删除全局技能库中的技能，并自动解除引用该技能的项目绑定。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: '技能 ID' },
        reason: { type: 'string', description: '删除原因' },
      },
      required: ['skillId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      skillId: resourceIdSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '技能 ID', value: args.skillId }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await deleteSkill(String(payload.skillId))
      const note = res.unlinkedProfiles.length ? `，已从项目解绑：${res.unlinkedProfiles.join('、')}` : ''
      return { ok: true, message: `已删除全局技能「${res.deleted}」${note}。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_mcp',
    op: 'mcp_save',
    label: '保存全局 MCP 服务',
    description: '新增或更新全局 MCP 服务定义（支持 stdio、streamable-http、sse），并同步已绑定的项目。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'MCP ID（小写字母、数字、-、_）' },
        name: { type: 'string', description: '显示名称' },
        serverName: { type: 'string', description: '可选，注入配置文件中的 server 键名' },
        description: { type: 'string', description: '用途说明' },
        transport: { type: 'string', enum: ['stdio', 'streamable-http', 'sse'] },
        command: { type: 'string', description: 'stdio 模式命令' },
        args: { type: 'array', items: { type: 'string' }, description: 'stdio 模式参数' },
        cwd: { type: 'string', description: '可选，工作目录' },
        url: { type: 'string', description: 'HTTP / SSE 模式地址' },
        envTemplate: { type: 'object', description: '可选，环境变量模板' },
        headersTemplate: { type: 'object', description: '可选，请求头模板（审批卡脱敏展示键名）' },
        env: { type: 'array', items: { type: 'object' }, description: '可选，变量声明列表' },
        reason: { type: 'string', description: '保存原因' },
      },
      required: ['id', 'transport', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: resourceIdSchema,
      name: z.string().trim().max(80).optional(),
      serverName: z.string().trim().max(80).optional(),
      description: z.string().trim().max(400).optional(),
      transport: z.enum(['stdio', 'streamable-http', 'sse']),
      command: z.string().trim().max(240).optional(),
      args: z.array(z.string().max(400)).max(32).optional(),
      cwd: z.string().trim().max(260).optional(),
      url: z.string().trim().max(400).optional(),
      envTemplate: z.record(z.string(), z.string()).optional(),
      headersTemplate: z.record(z.string(), z.string()).optional(),
      env: z.array(envFieldSchema).max(20).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: 'MCP', value: `${args.name || args.id}（${args.id}）` },
      { key: '传输方式', value: args.transport },
      {
        key: '连接目标',
        value: args.transport === 'stdio'
          ? `${args.command ?? ''} ${(args.args ?? []).join(' ')}`.trim() || '未填写'
          : (args.url ?? '未填写'),
      },
      { key: '变量 / 请求头', value: `env: ${summarizeRecord(args.envTemplate)} · headers: ${summarizeRecord(args.headersTemplate)}` },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await saveMcp({
        id: String(payload.id),
        ...(payload.name ? { name: String(payload.name) } : {}),
        ...(payload.serverName ? { serverName: String(payload.serverName) } : {}),
        ...(payload.description ? { description: String(payload.description) } : {}),
        transport: payload.transport as any,
        ...(payload.command ? { command: String(payload.command) } : {}),
        ...(Array.isArray(payload.args) ? { args: payload.args.map(String) } : {}),
        ...(payload.cwd ? { cwd: String(payload.cwd) } : {}),
        ...(payload.url ? { url: String(payload.url) } : {}),
        ...(payload.envTemplate ? { envTemplate: payload.envTemplate as Record<string, string> } : {}),
        ...(payload.headersTemplate ? { headersTemplate: payload.headersTemplate as Record<string, string> } : {}),
        ...(Array.isArray(payload.env) ? { env: payload.env as any } : {}),
      })
      const note = res.syncedProfiles.length ? `，已同步项目：${res.syncedProfiles.join('、')}` : ''
      return { ok: true, message: `已保存全局 MCP 服务「${res.mcp.name}」（${res.mcp.id}）${note}。` }
    },
  }),

  defineOp({
    toolName: 'propose_delete_mcp',
    op: 'mcp_delete',
    label: '删除全局 MCP 服务',
    destructive: true,
    description: '删除全局 MCP 服务定义，并自动解除引用该 MCP 的项目绑定。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        mcpId: { type: 'string', description: 'MCP ID' },
        reason: { type: 'string', description: '删除原因' },
      },
      required: ['mcpId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      mcpId: resourceIdSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: 'MCP ID', value: args.mcpId }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await deleteMcp(String(payload.mcpId))
      const note = res.unlinkedProfiles.length ? `，已从项目解绑：${res.unlinkedProfiles.join('、')}` : ''
      return { ok: true, message: `已删除全局 MCP 服务「${res.deleted}」${note}。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_template',
    op: 'template_save',
    label: '保存工作流模板',
    description: '新增或更新自定义工作流模板（自动校验引用的技能与 MCP 是否存在；内置预置模板不可覆盖）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '模板 ID（小写字母、数字、-、_）' },
        name: { type: 'string', description: '模板显示名称' },
        description: { type: 'string', description: '模板说明' },
        baseBranch: { type: 'string', description: '可选，基准分支，默认 HEAD' },
        branchPrefix: { type: 'string', description: '可选，工作分支前缀，默认 agent' },
        linkNodeModules: { type: 'boolean', description: '可选，是否软链 node_modules' },
        reviewGate: { type: 'boolean', description: '可选，是否启用审查闸门' },
        deliveryPrompt: { type: 'string', description: '可选，交付提示词模板' },
        skills: { type: 'array', items: { type: 'string' }, description: '可选，关联技能 ID 列表' },
        mcps: { type: 'array', items: { type: 'string' }, description: '可选，关联 MCP ID 列表' },
        reason: { type: 'string', description: '保存原因' },
      },
      required: ['id', 'name', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: resourceIdSchema,
      name: z.string().trim().min(1).max(80),
      description: z.string().trim().max(400).optional(),
      baseBranch: z.string().trim().max(120).optional(),
      branchPrefix: z.string().trim().max(60).optional(),
      linkNodeModules: z.boolean().optional(),
      reviewGate: z.boolean().optional(),
      deliveryPrompt: z.string().max(8000).optional(),
      skills: z.array(resourceIdSchema).max(30).optional(),
      mcps: z.array(resourceIdSchema).max(30).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '模板', value: `${args.name}（${args.id}）` },
      { key: '分支规则', value: `${args.baseBranch || 'HEAD'} ← ${args.branchPrefix || 'agent'}/*` },
      { key: '关联资源', value: `技能 ${args.skills?.length ?? 0} 个 · MCP ${args.mcps?.length ?? 0} 个 · 审查闸门 ${args.reviewGate ? '开启' : '关闭'}` },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const saved = saveTemplate(
        {
          id: String(payload.id),
          name: String(payload.name),
          description: String(payload.description ?? ''),
          workflow: {
            baseBranch: String(payload.baseBranch ?? 'HEAD'),
            branchPrefix: String(payload.branchPrefix ?? 'agent'),
            linkNodeModules: Boolean(payload.linkNodeModules),
          },
          executorDefaults: {
            reviewGate: Boolean(payload.reviewGate),
          },
          promptOverrides: payload.deliveryPrompt ? { delivery: String(payload.deliveryPrompt) } : {},
          skills: Array.isArray(payload.skills) ? payload.skills.map(String) : [],
          mcps: Array.isArray(payload.mcps) ? payload.mcps.map(String) : [],
        },
        {
          knownSkillIds: listSkills().map((s) => s.id),
          knownMcpIds: listMcps().map((m) => m.id),
        },
      )
      return { ok: true, message: `已保存工作流模板「${saved.name}」（${saved.id}）。` }
    },
  }),

  defineOp({
    toolName: 'propose_delete_template',
    op: 'template_delete',
    label: '删除工作流模板',
    destructive: true,
    description: '删除自定义工作流模板（内置预置模板不可删除）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        templateId: { type: 'string', description: '模板 ID' },
        reason: { type: 'string', description: '删除原因' },
      },
      required: ['templateId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      templateId: resourceIdSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '模板 ID', value: args.templateId }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = deleteTemplate(String(payload.templateId))
      return { ok: true, message: `已删除工作流模板「${res.deleted}」。` }
    },
  }),

  defineOp({
    toolName: 'propose_set_studio_source',
    op: 'project_studio_source',
    label: '配置 Studio 助手来源',
    description: '启用或停用指定项目的「Studio 助手」来源插件及双向独立密钥。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        enabled: { type: 'boolean', description: 'true 启用并同步密钥，false 停用' },
        reason: { type: 'string', description: '原因' },
      },
      required: ['projectId', 'enabled', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      enabled: z.boolean(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [{ key: '目标动作', value: args.enabled ? '启用并同步签名密钥（SSE 事件流）' : '停用 Studio 助手来源' }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = payload.enabled
        ? await provisionStudioSourceForProject(String(payload.projectId))
        : await disableStudioSourceForProject(String(payload.projectId))
      return { ok: res.ok, message: res.message }
    },
  }),

  defineOp({
    toolName: 'propose_set_project_model',
    op: 'project_model_set',
    label: '设置项目模型',
    description: '修改指定项目的独立模型覆写；provider 和 model 均留空则恢复继承全局默认模型。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        provider: { type: 'string', description: '提供商标识（留空恢复继承全局默认）' },
        model: { type: 'string', description: '模型 ID（留空恢复继承全局默认）' },
        reason: { type: 'string', description: '原因' },
      },
      required: ['projectId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      provider: z.string().trim().max(80).optional(),
      model: z.string().trim().max(160).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [{
      key: '模型设置',
      value: args.provider && args.model ? `${args.provider} / ${args.model}` : '恢复继承全局默认模型',
    }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = saveProfileModel(
        String(payload.projectId),
        typeof payload.provider === 'string' ? payload.provider : '',
        typeof payload.model === 'string' ? payload.model : '',
      )
      return {
        ok: true,
        message: res.model
          ? `已将项目「${payload.projectId}」的模型设为「${res.model.provider} / ${res.model.model}」（重启项目后生效）。`
          : `已将项目「${payload.projectId}」恢复继承全局默认模型（重启项目后生效）。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_set_project_alias',
    op: 'project_alias_set',
    label: '修改项目显示名称',
    description: '修改指定项目的显示别名（留空则恢复显示项目 ID）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        alias: { type: 'string', description: '新显示名称' },
        reason: { type: 'string', description: '原因' },
      },
      required: ['projectId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      alias: z.string().trim().max(60).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [{ key: '新名称', value: args.alias?.trim() || '（清除别名，恢复显示 ID）' }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = saveProfileAlias(String(payload.projectId), typeof payload.alias === 'string' ? payload.alias : '')
      return {
        ok: true,
        message: res.alias
          ? `已将项目「${res.name}」的显示名称修改为「${res.alias}」。`
          : `已清除项目「${res.name}」的别名。`,
      }
    },
  }),
]

const WRITE_OP_MAP = new Map(STUDIO_WRITE_OPS.map((item) => [item.toolName, item]))
const WRITE_OP_BY_KEY = new Map(STUDIO_WRITE_OPS.map((item) => [item.op, item]))

export const STUDIO_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  ...STUDIO_EXT_READ_TOOL_META,
  ...STUDIO_ADMIN_READ_TOOL_META,
  ...STUDIO_HUB_READ_TOOL_META,
  ...STUDIO_ADVANCED_READ_TOOL_META,
  list_providers: { tier: 'read', label: '读取模型提供商' },
  test_provider_model: { tier: 'read', label: '测试模型可用性' },
  list_skills: { tier: 'read', label: '读取全局技能库' },
  get_skill: { tier: 'read', label: '查看技能详情' },
  list_mcps: { tier: 'read', label: '读取全局 MCP 库' },
  test_mcp: { tier: 'read', label: '测试 MCP 连接' },
  list_templates: { tier: 'read', label: '读取工作流模板' },
  list_plugins: { tier: 'read', label: '读取已下载插件' },
}

export const STUDIO_WRITE_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = Object.fromEntries(
  STUDIO_WRITE_OPS.map((item) => [item.toolName, { tier: 'write' as const, label: item.label }]),
)

export async function resolveStudioOperationSpec(
  toolName: string,
  rawArgs: unknown,
): Promise<{
  action: 'studio_operation'
  projectId: string
  projectName: string
  expectedState?: string
  reason: string
  operation: AssistantOperationSpec
} | null> {
  const def = WRITE_OP_MAP.get(toolName)
  if (!def) return null
  const parsed = def.schema.parse(rawArgs ?? {}) as Record<string, unknown>
  const target = await def.buildTarget(parsed)
  return {
    action: 'studio_operation',
    projectId: target.projectId,
    projectName: target.projectName,
    ...(target.expectedState ? { expectedState: target.expectedState } : {}),
    reason: String(parsed.reason ?? def.label),
    operation: {
      op: def.op,
      label: def.label,
      ...(def.destructive ? { destructive: true } : {}),
      summary: def.summarize(parsed),
      payload: def.toPayload(parsed),
    },
  }
}

export function scrubOperationSecrets(operation: AssistantOperationSpec | undefined): AssistantOperationSpec | undefined {
  if (!operation) return undefined
  const hasApiKey = 'apiKey' in operation.payload
  const hasHeaders = 'headersTemplate' in operation.payload
  const hasProxyUrl = operation.op === 'proxy_save' && typeof operation.payload.url === 'string' && operation.payload.url.length > 0
  const hasSharedEnv = operation.op === 'profile_shared_env_save' && Array.isArray(operation.payload.sharedEnv)
  const hasSourceValue = operation.op === 'profile_source_save' && operation.payload.value !== undefined
  const hasMcpRaw = operation.op === 'mcp_import_json' && 'raw' in operation.payload
  if (!hasApiKey && !hasHeaders && !hasProxyUrl && !hasSharedEnv && !hasSourceValue && !hasMcpRaw) return operation
  const nextPayload = { ...operation.payload }
  if (hasApiKey) delete nextPayload.apiKey
  if (hasProxyUrl) nextPayload.url = redactProxyUrl(String(nextPayload.url))
  if (hasSharedEnv) nextPayload.sharedEnv = sanitizeSharedEnvPayload(nextPayload.sharedEnv)
  if (hasSourceValue) nextPayload.value = sanitizeSourceValuePayload(nextPayload.value)
  if (hasMcpRaw) nextPayload.raw = '[REDACTED_AFTER_EXECUTION]'
  if (nextPayload.headersTemplate && typeof nextPayload.headersTemplate === 'object') {
    nextPayload.headersTemplate = Object.fromEntries(
      Object.keys(nextPayload.headersTemplate as Record<string, unknown>).map((k) => [k, '[REDACTED]']),
    )
  }
  return { ...operation, payload: nextPayload }
}

export async function executeStudioOperation(
  operation: AssistantOperationSpec | undefined,
  ctx?: StudioOpExecContext,
): Promise<{ ok: boolean; message: string; resultState?: string }> {
  if (!operation) return { ok: false, message: '审批单缺少 Studio 操作详情。' }
  const def = WRITE_OP_BY_KEY.get(operation.op)
  if (!def) return { ok: false, message: `不支持的 Studio 操作：${operation.op}` }
  return def.execute(operation.payload, ctx)
}

export function buildStudioReadTools(hub?: ExecutionHub | null): AgentTool<any>[] {
  return [
    ...buildStudioExtReadTools(),
    ...buildStudioAdminReadTools(),
    ...buildStudioHubReadTools(hub),
    ...buildStudioAdvancedReadTools(),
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
      name: 'list_skills',
      label: '读取全局技能库',
      description: '列出全局技能库中的全部技能及其说明、环境变量与使用项目。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const skills = listSkills().map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          envKeys: (s.env ?? []).map((e) => e.key),
          usedBy: s.usedBy ?? [],
        }))
        return textResult({ skills })
      },
    },
    {
      name: 'get_skill',
      label: '查看技能详情',
      description: '读取指定全局技能的文件树，或读取其中某个文本文件内容。',
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'string', description: '技能 ID' },
          path: { type: 'string', description: '可选，要读取的相对文件路径（如 SKILL.md）' },
        },
        required: ['skillId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ skillId: resourceIdSchema, path: z.string().trim().max(160).optional() }).strict().parse(raw ?? {})
        if (args.path) {
          return textResult(readSkillFile(args.skillId, args.path))
        }
        const detail = getSkillDetail(args.skillId)
        return textResult({
          id: detail.id,
          name: detail.name,
          description: detail.description,
          files: detail.files.map((f) => ({ path: f.path, size: f.size })),
          usedBy: detail.usedBy ?? [],
        })
      },
    },
    {
      name: 'list_mcps',
      label: '读取全局 MCP 库',
      description: '列出全局 MCP 服务库中的全部服务定义（自动脱敏密钥和请求头值）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult({ mcps: listMcps().map(sanitizeMcpForRead) })
      },
    },
    {
      name: 'test_mcp',
      label: '测试 MCP 连接',
      description: '探测指定全局 MCP 服务的连通性与可用工具列表。',
      parameters: {
        type: 'object',
        properties: {
          mcpId: { type: 'string', description: 'MCP ID' },
        },
        required: ['mcpId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ mcpId: resourceIdSchema }).strict().parse(raw ?? {})
        const res = await testMcpConnection({ mcpId: args.mcpId })
        return textResult(res)
      },
    },
    {
      name: 'list_templates',
      label: '读取工作流模板',
      description: '列出全部工作流模板（包含内置预置与自定义模板）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult({ templates: listTemplates() })
      },
    },
    {
      name: 'list_plugins',
      label: '读取已下载插件',
      description: '列出公共插件库中已下载的 DSH 插件。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult({ plugins: listDownloaded(RUNTIME) })
      },
    },
  ]
}

export function buildStudioWriteTools(): AgentTool<any>[] {
  return STUDIO_WRITE_OPS.map((def) => ({
    name: def.toolName,
    label: def.label,
    description: def.description,
    parameters: def.parameters,
    execute: async () => {
      throw new Error(`安全拦截：${def.label}必须经过人工审批确认`)
    },
  }))
}
