import type { AgentTool } from '@earendil-works/pi-agent-core'
import { posix } from 'node:path'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../../shared/assistant.js'
import type { ProfileSharedVar } from '../../../../shared/types.js'
import { listDir, management, readOverlay, readProfilePackage, readProject } from '../../../infra/dsh-client.js'
import { PATHS, PROFILES, RUNTIME, isPortListening, run } from '../../../infra/exec.js'
import { runChecks, runProfileChecks } from '../../checks.js'
import { checkRepositoryAccess } from '../../identity.js'
import { getAgentRuntimeRegistry } from '../../local-agents/index.js'
import { getProfileMcpsState } from '../../mcps/bindings.js'
import {
  applyWorkflowTemplateToProfile,
  detail,
  getProfileSharedEnvState,
  overview,
  readCreateJob,
  readModels,
  removeProfile,
  repositoryMigrationPreview,
  saveFeishuSyncChat,
  saveProfileAlias,
  saveProfileMcpsConfig,
  saveProfileModel,
  saveProfileProviders,
  saveProfileSharedEnv,
  saveProfileSkillsConfig,
  saveSourceAllowed,
  sourceConflicts,
  startCreateProfile,
} from '../../profile.js'
import { previewProfileAgentDefaults, syncProfileAgentDefaults } from '../../profile/agent-defaults.js'
import { saveProfileSource } from '../../profile/source-save.js'
import { getProfileReleaseWorkflow, saveProfileReleaseWorkflow } from '../../release/service.js'
import { detectRepositoryCapabilities } from '../../repositories/capabilities.js'
import { getProfileSkillsState } from '../../skills/bindings.js'
import { disableStudioSourceForProject, provisionStudioSourceForProject } from '../dispatches.js'
import {
  type StudioWriteOpDef,
  actorIdSchema,
  defineOp,
  newProfileNameSchema,
  pluginSpecSchema,
  postProjectApi,
  projectClient,
  projectIdSchema,
  providerNameSchema,
  resolveProjectLabel,
  resourceIdSchema,
  sanitizeSharedEnvPayload,
  sanitizeSourceValuePayload,
  sourceIdSchema,
  textResult,
} from './shared.js'

export const PROJECTS_WRITE_OPS: readonly StudioWriteOpDef[] = [
  defineOp({
    toolName: 'propose_create_project',
    op: 'project_create',
    label: '创建新项目',
    description: '发起异步创建新 DSH 项目任务（返回任务 ID，可随后调用 read_create_project_job 查看进度）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '项目 ID（小写字母开头，仅含小写字母/数字/横线）' },
        alias: { type: 'string', description: '可选，显示名称' },
        port: { type: 'number', description: '监听端口（1024-65535）' },
        repo: { type: 'string', description: '代码仓库（owner/repo）' },
        branch: { type: 'string', description: '可选，基准分支' },
        allow: { type: 'string', description: '允许名单账号（必填，仅字母/数字/点/下划线/横线）' },
        repository: {
          type: 'object',
          description: '可选，仓库平台信息',
          properties: {
            provider: { type: 'string', enum: ['github', 'gitea'] },
            baseUrl: { type: 'string' },
            identityRef: { type: 'string' },
          },
        },
        provider: { type: 'string', description: '可选，单独指定的模型提供商' },
        model: { type: 'string', description: '可选，单独指定的模型 ID' },
        templateId: { type: 'string', description: '可选，工作流模板 ID' },
        executorType: { type: 'string', description: '可选，执行器类型（默认 dsh）' },
        skills: { type: 'array', items: { type: 'string' }, description: '可选，初始挂载技能 ID 列表' },
        mcps: { type: 'array', items: { type: 'string' }, description: '可选，初始挂载 MCP ID 列表' },
        plugins: { type: 'array', items: { type: 'string' }, description: '可选，附加插件规格列表' },
        reason: { type: 'string', description: '创建原因' },
      },
      required: ['name', 'port', 'repo', 'allow', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      name: newProfileNameSchema,
      alias: z.string().trim().max(60).optional(),
      port: z.number().int().min(1024).max(65535),
      repo: z.string().trim().min(3).max(160),
      branch: z.string().trim().max(120).refine(
        (v) => !v || (/^[A-Za-z0-9._/-]+$/.test(v) && !v.includes('..')),
        '基准分支格式不合法',
      ).optional(),
      allow: actorIdSchema,
      repository: z.object({
        provider: z.enum(['github', 'gitea']).optional(),
        baseUrl: z.string().trim().max(240).optional(),
        identityRef: z.string().trim().max(80).optional(),
      }).strict().optional(),
      provider: z.string().trim().max(80).optional(),
      model: z.string().trim().max(160).optional(),
      templateId: resourceIdSchema.optional(),
      executorType: z.string().trim().max(40).optional(),
      skills: z.array(resourceIdSchema).max(50).optional(),
      mcps: z.array(resourceIdSchema).max(50).optional(),
      plugins: z.array(pluginSpecSchema).max(20).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => ({
      projectId: args.name,
      projectName: args.alias?.trim() || args.name,
    }),
    summarize: (args) => [
      { key: '项目 ID / 名称', value: `${args.alias ? `${args.alias}（${args.name}）` : args.name}` },
      { key: '仓库 / 分支', value: `${args.repo}${args.branch ? ` @ ${args.branch}` : ''}` },
      { key: '端口 / 允许名单', value: `${args.port} · ${args.allow}` },
      ...(args.templateId ? [{ key: '工作流模板', value: args.templateId }] : []),
    ],
    toPayload: (args) => {
      const { reason: _reason, ...rest } = args
      return rest
    },
    execute: async (payload) => {
      const started = startCreateProfile(payload)
      return {
        ok: true,
        message: `已提交创建项目「${payload.name}」的异步任务（任务 ID：${started.id}），可调用 read_create_project_job 查询进度。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_remove_project',
    op: 'project_remove',
    label: '移除项目并归档',
    destructive: true,
    description: '停止目标项目并将其数据与配置目录移入归档目录（需 confirm 与 projectId 完全一致）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '要移除的项目 ID' },
        confirm: { type: 'string', description: '必须原样填写 projectId 以二次确认' },
        reason: { type: 'string', description: '移除原因' },
      },
      required: ['projectId', 'confirm', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      confirm: projectIdSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict().refine((value) => value.confirm === value.projectId, {
      message: 'confirm 必须与 projectId 完全一致',
      path: ['confirm'],
    }),
    buildTarget: async (args) => {
      const { overview } = await import('../../profile.js')
      const ov = await overview()
      const found = ov.profiles.find((profile) => profile.name === args.projectId)
      if (!found) throw new Error(`项目不存在：${args.projectId}`)
      return {
        projectId: found.name,
        projectName: found.alias || found.name,
        expectedState: found.health.state,
      }
    },
    summarize: (args) => [
      { key: '目标项目', value: args.projectId },
      { key: '处理方式', value: '停止服务并移入归档目录（可手动找回）' },
    ],
    toPayload: (args) => ({ projectId: args.projectId, confirm: args.confirm }),
    execute: async (payload) => {
      const res = await removeProfile(String(payload.projectId), String(payload.confirm))
      return {
        ok: true,
        message: `已移除项目「${payload.projectId}」并归档至 ${res.archived}。`,
      }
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

  defineOp({
    toolName: 'propose_save_source_allowed',
    op: 'source_allowed_save',
    label: '更新来源允许名单',
    description: '修改运行中项目指定消息来源（如 github、feishu、dingtalk、studio）的允许名单账号。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        sourceId: { type: 'string', description: '来源 ID，如 github、feishu、dingtalk、studio' },
        allowed: {
          type: 'array',
          description: '完整允许名单列表',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
        revision: { type: 'number', description: '可选，策略版本号（留空自动读取当前版本）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['projectId', 'sourceId', 'allowed', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      sourceId: sourceIdSchema,
      allowed: z.array(z.object({
        id: actorIdSchema,
        name: z.string().trim().max(80).optional(),
      }).strict()).max(100),
      revision: z.number().int().min(0).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: '消息来源', value: args.sourceId },
      {
        key: '新允许名单',
        value: args.allowed.length
          ? args.allowed.map((u) => (u.name ? `${u.name}(${u.id})` : u.id)).join(', ')
          : '（清空允许名单）',
      },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const projectId = String(payload.projectId)
      const overlay = readOverlay(projectId)
      if (!overlay.port || !isPortListening(overlay.port)) {
        return { ok: false, message: `项目「${projectId}」未运行，无法更新来源允许名单。` }
      }
      let revision = typeof payload.revision === 'number' ? payload.revision : undefined
      if (revision === undefined) {
        const client = await management(overlay.port)
        if (!client) return { ok: false, message: `无法连接项目「${projectId}」的管理接口。` }
        const view = await client.get('settings')
        if (typeof view?.blocks?.policy?.revision === 'number') {
          revision = view.blocks.policy.revision
        }
      }
      const allowed = Array.isArray(payload.allowed)
        ? (payload.allowed as Array<{ id: string; name?: string }>)
        : []
      const res = await saveSourceAllowed(projectId, overlay.port, String(payload.sourceId), allowed, revision)
      return {
        ok: Boolean(res.saved),
        message: `已更新项目「${projectId}」来源「${payload.sourceId}」的允许名单（共 ${res.allowed.length} 人）。`,
      }
    },
  }),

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
    toolName: 'propose_save_profile_skills',
    op: 'profile_skills_save',
    label: '更新项目技能挂载',
    description: '设置指定项目挂载的全局技能列表（保留现有未修改的环境变量）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        skills: { type: 'array', items: { type: 'string' }, description: '完整技能 ID 列表（留空表示清空挂载）' },
        restart: { type: 'boolean', description: '可选，是否重启项目生效（默认 false）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['projectId', 'skills', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      skills: z.array(resourceIdSchema).max(50),
      restart: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: '技能列表', value: args.skills.length ? args.skills.join(', ') : '（清空全部挂载）' },
      { key: '自动重启', value: args.restart ? '是' : '否（手动重启后生效）' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await saveProfileSkillsConfig(String(payload.projectId), {
        skills: Array.isArray(payload.skills) ? payload.skills.map(String) : [],
        restart: Boolean(payload.restart),
      })
      return {
        ok: true,
        message: `已更新项目「${payload.projectId}」技能挂载（共 ${res.skills.length} 个${res.restarted ? '，已重启' : '，按需重启生效'}）。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_save_profile_mcps',
    op: 'profile_mcps_save',
    label: '更新项目 MCP 挂载',
    description: '设置指定项目挂载的全局 MCP 服务列表。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        mcps: { type: 'array', items: { type: 'string' }, description: '完整 MCP ID 列表（留空表示清空挂载）' },
        restart: { type: 'boolean', description: '可选，是否重启项目生效（默认 false）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['projectId', 'mcps', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      mcps: z.array(resourceIdSchema).max(50),
      restart: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: 'MCP 列表', value: args.mcps.length ? args.mcps.join(', ') : '（清空全部挂载）' },
      { key: '自动重启', value: args.restart ? '是' : '否（手动重启后生效）' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await saveProfileMcpsConfig(String(payload.projectId), {
        mcps: Array.isArray(payload.mcps) ? payload.mcps.map(String) : [],
        restart: Boolean(payload.restart),
      })
      return {
        ok: true,
        message: `已更新项目「${payload.projectId}」MCP 挂载（共 ${res.mcps.length} 个${res.restarted ? '，已重启' : '，按需重启生效'}）。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_apply_template',
    op: 'profile_template_apply',
    label: '应用工作流模板',
    description: '将指定工作流模板的分支规则、审查闸门、交付提示词以及可选技能/MCP 一键应用到目标项目。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        templateId: { type: 'string', description: '工作流模板 ID' },
        baseBranch: { type: 'string', description: '可选，覆写基准分支' },
        branchPrefix: { type: 'string', description: '可选，覆写工作分支前缀' },
        applySkills: { type: 'boolean', description: '可选，同时挂载模板技能' },
        applyMcps: { type: 'boolean', description: '可选，同时挂载模板 MCP' },
        reason: { type: 'string', description: '应用原因' },
      },
      required: ['projectId', 'templateId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      templateId: resourceIdSchema,
      baseBranch: z.string().trim().max(120).optional(),
      branchPrefix: z.string().trim().max(60).optional(),
      applySkills: z.boolean().optional(),
      applyMcps: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: '模板 ID', value: args.templateId },
      { key: '同步技能/MCP', value: `技能：${args.applySkills ? '是' : '否'} · MCP：${args.applyMcps ? '是' : '否'}` },
      ...(args.baseBranch ? [{ key: '基准分支', value: args.baseBranch }] : []),
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const res = await applyWorkflowTemplateToProfile(String(payload.projectId), {
        templateId: String(payload.templateId),
        ...(typeof payload.baseBranch === 'string' && payload.baseBranch ? { baseBranch: payload.baseBranch } : {}),
        ...(typeof payload.branchPrefix === 'string' && payload.branchPrefix ? { branchPrefix: payload.branchPrefix } : {}),
        applySkills: Boolean(payload.applySkills),
        applyMcps: Boolean(payload.applyMcps),
      })
      return {
        ok: Boolean(res.ok),
        message: `已将模板「${payload.templateId}」应用到项目「${payload.projectId}」（基准分支 ${res.baseBranch || 'HEAD'}${res.needRestart ? '，请重启项目生效' : ''}）。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_ticket_action',
    op: 'ticket_action',
    label: '操作项目工单',
    description: '对运行中项目的指定工单发起重试（retry）或停止（stop）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID' },
        ticketId: { type: 'string', description: '工单 ID' },
        action: { type: 'string', enum: ['retry', 'stop'], description: 'retry 重试或 stop 停止' },
        reason: { type: 'string', description: '操作原因' },
      },
      required: ['projectId', 'ticketId', 'action', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      projectId: projectIdSchema,
      ticketId: z.string().trim().regex(/^[A-Za-z0-9._-]{1,120}$/),
      action: z.enum(['retry', 'stop']),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => {
      const p = await resolveProjectLabel(args.projectId)
      return { projectId: p.name, projectName: p.alias || p.name, expectedState: p.state }
    },
    summarize: (args) => [
      { key: '工单 ID', value: args.ticketId },
      { key: '操作', value: args.action === 'retry' ? '重试工单' : '停止工单' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const client = await projectClient(String(payload.projectId))
      const action = payload.action === 'stop' ? 'stop' : 'retry'
      await postProjectApi(client, `tickets/${encodeURIComponent(String(payload.ticketId))}/${action}`)
      return {
        ok: true,
        message: `已对项目「${payload.projectId}」工单 #${payload.ticketId} 执行${action === 'retry' ? '重试' : '停止'}。`,
      }
    },
  }),
]

export const PROJECTS_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  read_create_project_job: { tier: 'read', label: '查询创建项目进度' },
  list_source_conflicts: { tier: 'read', label: '检查配置作用域冲突' },
  get_profile_release_workflow: { tier: 'read', label: '读取项目发布流程' },
  preview_profile_agent_defaults: { tier: 'read', label: '预览项目智能体默认差异' },
  get_repository_capabilities: { tier: 'read', label: '检测仓库平台能力' },
  preview_repository_migration: { tier: 'read', label: '预览项目迁移复制项' },
  list_profile_executors: { tier: 'read', label: '读取可用初始执行器' },
  get_profile_skills: { tier: 'read', label: '读取项目技能挂载' },
  get_profile_mcps: { tier: 'read', label: '读取项目 MCP 挂载' },
  get_profile_shared_env: { tier: 'read', label: '读取项目共享变量' },
  get_project_tickets: { tier: 'read', label: '读取项目工单列表' },
  get_project_threads: { tier: 'read', label: '读取项目触发线程' },
  get_project_settings: { tier: 'read', label: '读取项目运行配置' },
  check_repository: { tier: 'read', label: '校验代码仓库连通性' },
  run_doctor: { tier: 'read', label: '执行环境体检诊断' },
}

export function buildProjectsReadTools(): AgentTool<any>[] {
  return [
    {
      name: 'read_create_project_job',
      label: '查询创建项目进度',
      description: '根据任务 ID 查询异步创建项目的执行步骤、状态与最近日志。',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: '创建任务 ID（12 位十六进制）' },
        },
        required: ['jobId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          jobId: z.string().trim().regex(/^[a-f0-9]{6,32}$/, '任务 ID 非法'),
        }).strict().parse(raw ?? {})
        return textResult(readCreateJob(args.jobId))
      },
    },
    {
      name: 'list_source_conflicts',
      label: '检查配置作用域冲突',
      description: '检查全部项目之间是否存在仓库、克隆目录、端口或消息来源群聊/私聊重复冲突。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult({ conflicts: await sourceConflicts() })
      },
    },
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
      name: 'get_profile_skills',
      label: '读取项目技能挂载',
      description: '读取指定项目当前挂载的技能清单与环境配置键名。',
      parameters: {
        type: 'object',
        properties: { projectId: { type: 'string', description: '项目 ID' } },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ projectId: projectIdSchema }).strict().parse(raw ?? {})
        await resolveProjectLabel(args.projectId)
        return textResult(getProfileSkillsState(args.projectId))
      },
    },
    {
      name: 'get_profile_mcps',
      label: '读取项目 MCP 挂载',
      description: '读取指定项目当前挂载的 MCP 服务清单。',
      parameters: {
        type: 'object',
        properties: { projectId: { type: 'string', description: '项目 ID' } },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ projectId: projectIdSchema }).strict().parse(raw ?? {})
        await resolveProjectLabel(args.projectId)
        return textResult(getProfileMcpsState(args.projectId))
      },
    },
    {
      name: 'get_profile_shared_env',
      label: '读取项目共享变量',
      description: '读取指定项目的共享环境变量（敏感值已脱敏）。',
      parameters: {
        type: 'object',
        properties: { projectId: { type: 'string', description: '项目 ID' } },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ projectId: projectIdSchema }).strict().parse(raw ?? {})
        await resolveProjectLabel(args.projectId)
        return textResult(getProfileSharedEnvState(args.projectId))
      },
    },
    {
      name: 'get_project_tickets',
      label: '读取项目工单列表',
      description: '查询指定运行中项目的工单列表（按 open/person/working/idle/ended 过滤）。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          state: { type: 'string', enum: ['open', 'person', 'working', 'idle', 'ended'], description: '过滤状态，默认 open' },
          limit: { type: 'number', description: '返回数量上限（1-50，默认 20）' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          state: z.enum(['open', 'person', 'working', 'idle', 'ended']).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }).strict().parse(raw ?? {})
        const client = await projectClient(args.projectId)
        const qs = new URLSearchParams({
          state: args.state ?? 'open',
          limit: String(args.limit ?? 20),
        })
        return textResult(await client.get(`tickets?${qs.toString()}`))
      },
    },
    {
      name: 'get_project_threads',
      label: '读取项目触发线程',
      description: '查询指定运行中项目的触发消息线程列表。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          filter: { type: 'string', enum: ['subscribed', 'evaluating', 'recent', 'all'], description: '默认 subscribed' },
          limit: { type: 'number', description: '返回数量上限（1-50，默认 20）' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          filter: z.enum(['subscribed', 'evaluating', 'recent', 'all']).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }).strict().parse(raw ?? {})
        const client = await projectClient(args.projectId)
        const qs = new URLSearchParams({
          filter: args.filter ?? 'subscribed',
          limit: String(args.limit ?? 20),
        })
        return textResult(await client.get(`threads?${qs.toString()}`))
      },
    },
    {
      name: 'get_project_settings',
      label: '读取项目运行配置',
      description: '读取指定运行中项目的插件运行时设置与来源状态（所有凭据字段均已脱敏）。',
      parameters: {
        type: 'object',
        properties: { projectId: { type: 'string', description: '项目 ID' } },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ projectId: projectIdSchema }).strict().parse(raw ?? {})
        const client = await projectClient(args.projectId)
        return textResult(await client.get('settings'))
      },
    },
    {
      name: 'check_repository',
      label: '校验代码仓库连通性',
      description: '使用已配置的 GitHub/Gitea 身份校验目标仓库连通性与推送权限（不接收明文 token）。',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', enum: ['github', 'gitea'] },
          repo: { type: 'string', description: '仓库名，格式 owner/repo' },
          baseUrl: { type: 'string', description: '可选，Gitea 站点地址' },
          identityRef: { type: 'string', description: '可选，机器人身份标识' },
        },
        required: ['provider', 'repo'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          provider: z.enum(['github', 'gitea']),
          repo: z.string().trim().min(3).max(160),
          baseUrl: z.string().trim().max(240).optional(),
          identityRef: z.string().trim().max(80).optional(),
        }).strict().parse(raw ?? {})
        return textResult(await checkRepositoryAccess(args))
      },
    },
    {
      name: 'run_doctor',
      label: '执行环境体检诊断',
      description: '运行 Studio 全局体检或指定项目体检，返回各项检查结果和修复提示。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '可选，传入则只体检该项目' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ projectId: projectIdSchema.optional() }).strict().parse(raw ?? {})
        if (args.projectId) {
          await resolveProjectLabel(args.projectId)
          return textResult(await runProfileChecks(RUNTIME, args.projectId))
        }
        return textResult(await runChecks(RUNTIME))
      },
    },
  ]
}
