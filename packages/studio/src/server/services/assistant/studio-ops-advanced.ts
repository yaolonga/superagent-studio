import type { AgentTool } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../shared/assistant.js'
import type { ProfileSharedVar } from '../../../shared/types.js'
import { readOverlay, readProject } from '../../infra/dsh-client.js'
import { RUNTIME, isPortListening } from '../../infra/exec.js'
import { setMarketIndexes, validateSpec } from '../catalog.js'
import { getAgentRuntimeRegistry } from '../local-agents/index.js'
import { getMcp } from '../mcps/definitions.js'
import { batchDeleteMcps, importMcpsJson } from '../mcps/mutations.js'
import {
  detail,
  overview,
  repositoryMigrationPreview,
  saveFeishuSyncChat,
  saveProfileProviders,
  saveProfileSharedEnv,
} from '../profile.js'
import { previewProfileAgentDefaults, syncProfileAgentDefaults } from '../profile/agent-defaults.js'
import { saveProfileSource } from '../profile/source-save.js'
import { getProfileReleaseWorkflow, saveProfileReleaseWorkflow } from '../release/service.js'
import { detectRepositoryCapabilities } from '../repositories/capabilities.js'
import { checkSkillConflicts } from '../skills/bindings.js'
import { createSkillDir, deleteSkillEntry } from '../skills/catalog.js'
import { batchDeleteSkills } from '../skills/mutations.js'
import { batchDeleteTemplates } from '../templates.js'
import { redactSecrets, truncateText } from './store.js'
import type { StudioWriteOpDef } from './studio-ops.js'

const projectIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(
  (value) => !value.includes('..'),
  '项目 ID 非法',
)
const resourceIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'ID 仅支持小写字母、数字、- 和 _')
const providerNameSchema = z.string().trim().regex(/^[a-z0-9-]+$/, '提供商标识仅支持小写字母、数字和横线')
const sourceIdSchema = z.string().trim().regex(/^[a-z][a-z0-9-]{0,31}$/, '来源 ID 非法')
const relPathSchema = z.string().trim().min(1).max(160).refine(
  (p) => !p.startsWith('/') && !p.includes('..') && !p.includes('\0'),
  '相对路径非法',
)
const pluginSpecSchema = z.string().trim().min(1).max(200).refine(
  (s) => !/[\s;&|`$<>]/.test(s),
  '插件规格含非法字符',
)
const SENSITIVE_KEY_RE = /(?:key|token|secret|password|passwd|auth)/i

function textResult(value: unknown, details?: unknown) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const sanitized = truncateText(redactSecrets(raw), 4000)
  return {
    content: [{ type: 'text' as const, text: sanitized }],
    details: details ?? value,
  }
}

async function resolveProjectLabel(projectId: string): Promise<{ name: string; alias: string | null; state: string }> {
  const ov = await overview()
  const found = ov.profiles.find((profile) => profile.name === projectId && !profile.orphan)
  if (!found) throw new Error(`项目不存在或记录不完整：${projectId}`)
  return { name: found.name, alias: found.alias || null, state: found.health.state }
}

export function sanitizeSharedEnvPayload(items: unknown): unknown {
  if (!Array.isArray(items)) return items
  return items.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry
    const rec = { ...(entry as Record<string, unknown>) }
    const isSecret = rec.type === 'secret' || (typeof rec.key === 'string' && SENSITIVE_KEY_RE.test(rec.key))
    if (isSecret && typeof rec.value === 'string' && rec.value) {
      rec.value = '[REDACTED]'
    }
    return rec
  })
}

export function sanitizeSourceValuePayload(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const rec = { ...(value as Record<string, unknown>) }
  if (rec.config && typeof rec.config === 'object' && !Array.isArray(rec.config)) {
    const cfg = { ...(rec.config as Record<string, unknown>) }
    for (const key of ['token', 'clientSecret', 'appSecret', 'password']) {
      if (key in cfg && cfg[key]) cfg[key] = '[REDACTED]'
    }
    rec.config = cfg
  }
  return rec
}

function sanitizeMcpDetail(mcp: ReturnType<typeof getMcp>) {
  return {
    id: mcp.id,
    name: mcp.name,
    serverName: mcp.serverName,
    description: mcp.description,
    transport: mcp.transport,
    command: mcp.command ?? null,
    args: mcp.args ?? [],
    cwd: mcp.cwd ?? null,
    url: mcp.url ?? null,
    envKeys: (mcp.env ?? []).map((f) => ({ key: f.key, label: f.label, type: f.type, required: Boolean(f.required) })),
    headerKeys: Object.keys(mcp.headersTemplate ?? {}),
    usedBy: mcp.usedBy ?? [],
  }
}

function defineOp<T extends z.ZodTypeAny>(def: StudioWriteOpDef<T>): StudioWriteOpDef {
  return def as unknown as StudioWriteOpDef
}

const globalTarget = async () => ({ projectId: 'global', projectName: 'Studio 全局' })

export const STUDIO_ADVANCED_WRITE_OPS: readonly StudioWriteOpDef[] = [
  defineOp({
    toolName: 'propose_save_profile_shared_env',
    op: 'profile_shared_env_save',
    label: '更新项目共享变量',
    description: '更新指定项目的共享环境变量列表（secret 类型值在摘要与日志中自动脱敏，执行后擦除）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        sharedEnv: {
          type: 'array',
          description: '完整共享变量列表',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              label: { type: 'string' },
              type: { type: 'string', enum: ['text', 'secret', 'url', 'number', 'boolean', 'select'] },
              value: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['key'],
          },
        },
        restart: { type: 'boolean', description: '可选，是否重启项目生效（默认 false）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['projectId', 'sharedEnv', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      sharedEnv: z.array(z.object({
        key: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        label: z.string().trim().max(80).optional(),
        type: z.enum(['text', 'secret', 'url', 'number', 'boolean', 'select']).optional(),
        value: z.string().max(4000).optional(),
        description: z.string().max(240).optional(),
      }).strict()).max(100),
      restart: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: '变量键名', value: args.sharedEnv.map((v) => `${v.key}${v.type === 'secret' ? '(密钥)' : ''}`).join(', ') || '（清空）' },
      { key: '自动重启', value: args.restart ? '是' : '否（按需重启）' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await saveProfileSharedEnv(String(payload.projectId), {
        sharedEnv: Array.isArray(payload.sharedEnv) ? (payload.sharedEnv as ProfileSharedVar[]) : [],
        restart: Boolean(payload.restart),
      })
      return {
        ok: true,
        message: `已更新项目「${payload.projectId}」共享变量（共 ${res.sharedEnv?.length ?? 0} 项${res.restarted ? '，已重启' : '，按需重启生效'}）。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_save_profile_providers',
    op: 'profile_providers_save',
    label: '设置项目同步模型提供商',
    description: '设置指定项目从全局同步哪些模型提供商（传 null 表示同步全部提供商）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        providers: {
          description: '提供商标识数组，或传 null 表示同步全部',
          oneOf: [
            { type: 'array', items: { type: 'string' } },
            { type: 'null' },
          ],
        },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['projectId', 'providers', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      providers: z.array(providerNameSchema).max(50).nullable(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [{
      key: '同步提供商',
      value: args.providers === null ? '全部全局提供商' : (args.providers.join(', ') || '（仅保留必需默认提供商）'),
    }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = saveProfileProviders(String(payload.projectId), payload.providers)
      const label = res.providers === null ? '全部' : (res.providers.join('、') || '默认必需')
      return { ok: true, message: `已更新项目「${payload.projectId}」的模型提供商同步范围：${label}（重启项目生效）。` }
    },
  }),

  defineOp({
    toolName: 'propose_sync_profile_agent_defaults',
    op: 'profile_agent_defaults_sync',
    label: '同步智能体默认参数到项目',
    description: '将本机智能体 CLI 默认执行参数同步进运行中项目（请先调用 preview_profile_agent_defaults 获取 confirmation）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        confirmation: { type: 'string', description: 'preview_profile_agent_defaults 返回的 confirmation 哈希' },
        reason: { type: 'string', description: '同步原因' },
      },
      required: ['projectId', 'confirmation', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      confirmation: z.string().trim().regex(/^[a-f0-9]{64}$/, 'confirmation 必须是 64 位哈希'),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: '目标项目', value: args.projectId },
      { key: '确认摘要', value: `${args.confirmation.slice(0, 12)}…` },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await syncProfileAgentDefaults(String(payload.projectId), String(payload.confirmation))
      const note = res.unsupported.length ? `（跳过不支持的智能体：${res.unsupported.join('、')}）` : ''
      return {
        ok: true,
        message: res.updated
          ? `已将智能体默认执行参数同步到项目「${payload.projectId}」${note}。`
          : `项目「${payload.projectId}」已与本机默认参数一致，无需更新${note}。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_save_feishu_sync_chat',
    op: 'feishu_sync_chat_save',
    label: '更新飞书同步群',
    description: '修改运行中项目的飞书状态同步群 chatId。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        syncChat: { type: 'string', description: '飞书群 chatId（留空表示取消同步群）' },
        revision: { type: 'number', description: '可选，策略版本号' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['projectId', 'syncChat', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      syncChat: z.string().trim().max(120),
      revision: z.number().int().min(0).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [{ key: '同步群 ID', value: args.syncChat || '（取消同步群）' }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const projectId = String(payload.projectId)
      const overlay = readOverlay(projectId)
      if (!overlay.port || !isPortListening(overlay.port)) {
        return { ok: false, message: `项目「${projectId}」未启动，无法更新飞书同步群。` }
      }
      const res = await saveFeishuSyncChat(
        projectId,
        overlay.port,
        String(payload.syncChat ?? ''),
        typeof payload.revision === 'number' ? payload.revision : undefined,
      )
      return { ok: true, message: res.syncChat ? `已将项目「${projectId}」飞书同步群设为 ${res.syncChat}。` : `已取消项目「${projectId}」飞书同步群。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_profile_release_workflow',
    op: 'profile_release_workflow_save',
    label: '更新项目发布流程',
    description: '修改运行中项目的发布流程配置并同步到交付提示词（请先调用 get_profile_release_workflow 获取 baseRevision）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        baseRevision: { type: 'string', description: 'get_profile_release_workflow 返回的 revision' },
        override: { description: '发布流程覆盖配置对象，或 null 表示继承工作流模板' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['projectId', 'baseRevision', 'override', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      baseRevision: z.string().trim().min(8).max(128),
      override: z.record(z.string(), z.unknown()).nullable(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: '配置方式', value: args.override === null ? '恢复继承工作流模板' : '保存项目独立发布流程' },
      { key: '基准版本', value: `${args.baseRevision.slice(0, 12)}…` },
    ],
    toPayload: (args) => ({ projectId: args.projectId, baseRevision: args.baseRevision, override: args.override }),
    execute: async (payload) => {
      await saveProfileReleaseWorkflow(String(payload.projectId), {
        baseRevision: payload.baseRevision,
        override: payload.override,
      })
      return { ok: true, message: `已更新项目「${payload.projectId}」发布流程并同步到运行时交付提示词。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_profile_source',
    op: 'profile_source_save',
    label: '保存项目消息来源配置',
    description: '启停或更新指定项目的消息来源配置（密钥字段会自动脱敏并在执行后擦除）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        id: { type: 'string', description: '来源 ID，如 github、feishu、dingtalk' },
        enabledRow: { type: 'boolean', description: '可选，是否在 machine.patch.yml 启用/停用该来源行' },
        revision: { type: 'number', description: '可选，当前来源配置 revision' },
        value: { type: 'object', description: '来源配置值对象（含 enabled 与 config）' },
        syncChat: { type: 'string', description: '可选，飞书同步群 chatId' },
        policyRevision: { type: 'number', description: '可选，飞书策略 revision' },
        restart: { type: 'boolean', description: '可选，保存后是否重启生效（默认 true）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['projectId', 'id', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      id: sourceIdSchema,
      enabledRow: z.boolean().optional(),
      revision: z.number().int().min(0).optional(),
      value: z.record(z.string(), z.unknown()).optional(),
      syncChat: z.string().trim().max(120).optional(),
      policyRevision: z.number().int().min(0).optional(),
      restart: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: '消息来源', value: args.id },
      ...(typeof args.enabledRow === 'boolean' ? [{ key: '插件行开关', value: args.enabledRow ? '启用' : '停用' }] : []),
      { key: '保存后重启', value: args.restart === false ? '暂缓重启' : '按需自动重启' },
    ],
    toPayload: (args) => {
      const { reason: _reason, ...rest } = args
      return rest
    },
    execute: async (payload) => {
      const projectId = String(payload.projectId)
      const { projectId: _pid, ...input } = payload
      const res = await saveProfileSource(projectId, input)
      const tip = res.pendingRestart ? `（待重启生效${res.warning ? `：${res.warning}` : ''}）` : (res.restarted ? '（已重启生效）' : '')
      return { ok: Boolean(res.saved), message: `已保存项目「${projectId}」来源「${input.id}」配置${tip}。` }
    },
  }),

  defineOp({
    toolName: 'propose_skill_mkdir',
    op: 'skill_mkdir',
    label: '在技能中新建子目录',
    description: '在指定全局技能目录内创建子目录。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: '技能 ID' },
        path: { type: 'string', description: '子目录相对路径' },
        reason: { type: 'string', description: '创建原因' },
      },
      required: ['skillId', 'path', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      skillId: resourceIdSchema,
      path: relPathSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '目标目录', value: `${args.skillId}/${args.path}` }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = createSkillDir(String(payload.skillId), String(payload.path))
      return { ok: true, message: `已在技能「${payload.skillId}」中创建目录「${res.created}」。` }
    },
  }),

  defineOp({
    toolName: 'propose_delete_skill_entry',
    op: 'skill_delete_entry',
    label: '删除技能内文件或目录',
    destructive: true,
    description: '删除指定全局技能内部的单个文件或子目录。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        skillId: { type: 'string', description: '技能 ID' },
        path: { type: 'string', description: '要删除的相对路径' },
        reason: { type: 'string', description: '删除原因' },
      },
      required: ['skillId', 'path', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      skillId: resourceIdSchema,
      path: relPathSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '目标路径', value: `${args.skillId}/${args.path}` }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await deleteSkillEntry(String(payload.skillId), String(payload.path))
      return { ok: true, message: `已从技能「${payload.skillId}」删除「${res.deleted}」。` }
    },
  }),

  defineOp({
    toolName: 'propose_import_mcps_json',
    op: 'mcp_import_json',
    label: '批量导入 MCP 服务',
    description: '通过 JSON 文本或对象批量导入 MCP 服务定义（摘要不回显密钥，执行后擦除原始内容）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        raw: { description: 'JSON 字符串或 MCP 配置对象' },
        reason: { type: 'string', description: '导入原因' },
      },
      required: ['raw', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      raw: z.union([z.string().min(2).max(60_000), z.record(z.string(), z.unknown())]),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{
      key: '导入内容',
      value: typeof args.raw === 'string'
        ? `JSON 文本（${args.raw.length} 字符，执行后擦除原文）`
        : `配置对象（${Object.keys(args.raw).join(', ') || '空'}，执行后擦除原文）`,
    }],
    toPayload: (args) => ({ raw: args.raw }),
    execute: async (payload) => {
      const res = await importMcpsJson(payload.raw)
      return {
        ok: true,
        message: `已导入 ${res.imported.length} 个 MCP 服务：${res.imported.map((m) => m.id).join('、')}。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_batch_delete_skills',
    op: 'skills_batch_delete',
    label: '批量删除全局技能',
    destructive: true,
    description: '批量删除多个全局技能并自动解除项目绑定。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '技能 ID 列表' },
        reason: { type: 'string', description: '删除原因' },
      },
      required: ['ids', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      ids: z.array(resourceIdSchema).min(1).max(50),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '技能列表', value: `${args.ids.length} 个：${args.ids.join(', ')}` }],
    toPayload: (args) => ({ ids: args.ids }),
    execute: async (payload) => {
      const res = await batchDeleteSkills((payload.ids as string[]).map(String))
      return { ok: true, message: `已批量删除 ${res.deleted.length} 个全局技能${res.unlinkedProfiles.length ? `，解绑项目：${res.unlinkedProfiles.join('、')}` : ''}。` }
    },
  }),

  defineOp({
    toolName: 'propose_batch_delete_mcps',
    op: 'mcps_batch_delete',
    label: '批量删除全局 MCP',
    destructive: true,
    description: '批量删除多个全局 MCP 服务并自动解除项目绑定。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'MCP ID 列表' },
        reason: { type: 'string', description: '删除原因' },
      },
      required: ['ids', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      ids: z.array(resourceIdSchema).min(1).max(50),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: 'MCP 列表', value: `${args.ids.length} 个：${args.ids.join(', ')}` }],
    toPayload: (args) => ({ ids: args.ids }),
    execute: async (payload) => {
      const res = await batchDeleteMcps((payload.ids as string[]).map(String))
      return { ok: true, message: `已批量删除 ${res.deleted.length} 个全局 MCP${res.unlinkedProfiles.length ? `，解绑项目：${res.unlinkedProfiles.join('、')}` : ''}。` }
    },
  }),

  defineOp({
    toolName: 'propose_batch_delete_templates',
    op: 'templates_batch_delete',
    label: '批量删除工作流模板',
    destructive: true,
    description: '批量删除自定义工作流模板（自动跳过内置预置模板）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '模板 ID 列表' },
        reason: { type: 'string', description: '删除原因' },
      },
      required: ['ids', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      ids: z.array(resourceIdSchema).min(1).max(50),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '模板列表', value: `${args.ids.length} 个：${args.ids.join(', ')}` }],
    toPayload: (args) => ({ ids: args.ids }),
    execute: async (payload) => {
      const res = batchDeleteTemplates((payload.ids as string[]).map(String))
      const skipNote = res.skippedBuiltins.length ? `（已跳过内置模板：${res.skippedBuiltins.join('、')}）` : ''
      return { ok: true, message: `已批量删除 ${res.deleted.length} 个工作流模板${skipNote}。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_market_indexes',
    op: 'market_indexes_save',
    label: '修改插件市场索引源',
    description: '更新 Studio 搜索 DSH 插件时使用的市场索引 URL 列表（仅支持 http/https）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        indexes: { type: 'array', items: { type: 'string' }, description: '索引 JSON URL 列表' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['indexes', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      indexes: z.array(z.string().trim().url().refine((u) => /^https?:\/\//i.test(u), '索引地址仅支持 http/https')).max(20),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '索引源数量', value: `${args.indexes.length} 个` }],
    toPayload: (args) => ({ indexes: args.indexes }),
    execute: async (payload) => {
      const saved = setMarketIndexes(RUNTIME, (payload.indexes as string[]).map(String))
      return { ok: true, message: `已保存插件市场索引源（共 ${saved.length} 个）。` }
    },
  }),
]

export const STUDIO_ADVANCED_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  get_profile_release_workflow: { tier: 'read', label: '读取项目发布流程' },
  preview_profile_agent_defaults: { tier: 'read', label: '预览项目智能体默认差异' },
  get_repository_capabilities: { tier: 'read', label: '检测仓库平台能力' },
  preview_repository_migration: { tier: 'read', label: '预览项目迁移复制项' },
  list_profile_executors: { tier: 'read', label: '读取可用初始执行器' },
  get_mcp: { tier: 'read', label: '查看单个 MCP 详情' },
  check_skill_conflicts: { tier: 'read', label: '检查技能挂载冲突' },
  validate_plugin_specs: { tier: 'read', label: '校验插件安装规格' },
}

export function buildStudioAdvancedReadTools(): AgentTool<any>[] {
  return [
    {
      name: 'get_profile_release_workflow',
      label: '读取项目发布流程',
      description: '读取指定项目的发布流程配置、继承模板、baseRevision 以及与运行时交付提示词的同步状态。',
      parameters: {
        type: 'object',
        properties: { projectId: { type: 'string', description: '项目 ID' } },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ projectId: projectIdSchema }).strict().parse(raw ?? {})
        await resolveProjectLabel(args.projectId)
        return textResult(await getProfileReleaseWorkflow(args.projectId))
      },
    },
    {
      name: 'preview_profile_agent_defaults',
      label: '预览项目智能体默认差异',
      description: '对比本机智能体默认执行参数与指定运行中项目的差异，返回 confirmation 哈希用于后续同步。',
      parameters: {
        type: 'object',
        properties: { projectId: { type: 'string', description: '项目 ID' } },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ projectId: projectIdSchema }).strict().parse(raw ?? {})
        await resolveProjectLabel(args.projectId)
        return textResult(await previewProfileAgentDefaults(args.projectId))
      },
    },
    {
      name: 'get_repository_capabilities',
      label: '检测仓库平台能力',
      description: '检测指定项目所使用的 GitHub/Gitea 平台能力支持情况（如子路径支持）。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          provider: { type: 'string', enum: ['github', 'gitea'], description: '可选，默认读取项目当前配置' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          provider: z.enum(['github', 'gitea']).optional(),
        }).strict().parse(raw ?? {})
        await resolveProjectLabel(args.projectId)
        const provider = args.provider ?? readProject(args.projectId).repository?.provider
        if (provider !== 'github' && provider !== 'gitea') {
          return textResult({ ok: false, error: '项目未配置有效的代码库平台' })
        }
        const overlay = readOverlay(args.projectId)
        const settings = overlay.port
          ? await detail(args.projectId).then((r) => r.settings).catch(() => null)
          : null
        return textResult(detectRepositoryCapabilities(settings, provider))
      },
    },
    {
      name: 'preview_repository_migration',
      label: '预览项目迁移复制项',
      description: '预览从现有项目迁移创建新项目时可复制的配置项与提示。',
      parameters: {
        type: 'object',
        properties: {
          sourceProjectId: { type: 'string', description: '源项目 ID' },
          name: { type: 'string', description: '目标新项目 ID' },
          port: { type: 'number', description: '目标新项目端口（1024-65535）' },
          repo: { type: 'string', description: '目标仓库 owner/repo' },
          branch: { type: 'string', description: '可选，目标基准分支' },
          repository: {
            type: 'object',
            description: '目标仓库平台信息',
            properties: {
              provider: { type: 'string', enum: ['github', 'gitea'] },
              baseUrl: { type: 'string' },
              identityRef: { type: 'string' },
            },
            required: ['provider'],
            additionalProperties: false,
          },
          copyAlias: { type: 'boolean' },
          copyAllow: { type: 'boolean' },
          copyPlugins: { type: 'boolean' },
        },
        required: ['sourceProjectId', 'name', 'port', 'repo', 'repository'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          sourceProjectId: projectIdSchema,
          name: projectIdSchema,
          port: z.number().int().min(1024).max(65535),
          repo: z.string().trim().min(3).max(160),
          branch: z.string().trim().max(120).optional(),
          repository: z.object({
            provider: z.enum(['github', 'gitea']),
            baseUrl: z.string().trim().max(240).optional(),
            identityRef: z.string().trim().max(80).nullable().optional(),
          }).strict(),
          copyAlias: z.boolean().optional(),
          copyAllow: z.boolean().optional(),
          copyPlugins: z.boolean().optional(),
        }).strict().parse(raw ?? {})
        await resolveProjectLabel(args.sourceProjectId)
        const { sourceProjectId, ...migrationInput } = args
        return textResult(repositoryMigrationPreview(sourceProjectId, migrationInput))
      },
    },
    {
      name: 'list_profile_executors',
      label: '读取可用初始执行器',
      description: '列出新建项目时支持的初始执行器类型及挂载方式。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => textResult({ executors: getAgentRuntimeRegistry().profileExecutors() }),
    },
    {
      name: 'get_mcp',
      label: '查看单个 MCP 详情',
      description: '读取指定全局 MCP 服务的定义详情（请求头与变量值已脱敏）。',
      parameters: {
        type: 'object',
        properties: { mcpId: { type: 'string', description: 'MCP ID' } },
        required: ['mcpId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ mcpId: resourceIdSchema }).strict().parse(raw ?? {})
        return textResult({ mcp: sanitizeMcpDetail(getMcp(args.mcpId)) })
      },
    },
    {
      name: 'check_skill_conflicts',
      label: '检查技能挂载冲突',
      description: '检查指定技能列表挂载到某项目（或指定 clone 目录）是否存在冲突。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '可选，项目 ID' },
          skills: { type: 'array', items: { type: 'string' }, description: '技能 ID 列表' },
          cloneDir: { type: 'string', description: '可选，克隆目录' },
        },
        required: ['skills'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          projectId: projectIdSchema.optional(),
          skills: z.array(resourceIdSchema).max(50),
          cloneDir: z.string().trim().max(260).optional(),
        }).strict().parse(raw ?? {})
        return textResult({
          conflicts: checkSkillConflicts(args.projectId ?? null, args.skills, args.cloneDir ?? null),
        })
      },
    },
    {
      name: 'validate_plugin_specs',
      label: '校验插件安装规格',
      description: '校验一个或多个 npm 插件规格是否合法且可下载。',
      parameters: {
        type: 'object',
        properties: {
          specs: { type: 'array', items: { type: 'string' }, description: '插件规格列表' },
        },
        required: ['specs'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          specs: z.array(pluginSpecSchema).min(1).max(10),
        }).strict().parse(raw ?? {})
        const checks = await Promise.all(args.specs.map((spec) => validateSpec(RUNTIME, spec)))
        return textResult({ checks })
      },
    },
  ]
}
