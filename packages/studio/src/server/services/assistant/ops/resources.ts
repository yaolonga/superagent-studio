import type { AgentTool } from '@earendil-works/pi-agent-core'
import { posix } from 'node:path'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../../shared/assistant.js'
import { listDir, readOverlay, readProfilePackage } from '../../../infra/dsh-client.js'
import { PATHS, PROFILES, RUNTIME, isPortListening, proxyEnv, run } from '../../../infra/exec.js'
import {
  checkPluginUpdate,
  downloadPlugins,
  listDownloaded,
  removeDownloaded,
  searchMarket,
  setMarketIndexes,
  validateSpec,
} from '../../catalog.js'
import { getMcp, listMcps } from '../../mcps/definitions.js'
import { batchDeleteMcps, deleteMcp, importMcpsJson, saveMcp } from '../../mcps/mutations.js'
import { testMcpConnection } from '../../mcps/probe.js'
import { listAffectedRunningProfiles } from '../../profile.js'
import { checkSkillConflicts } from '../../skills/bindings.js'
import {
  createSkillDir,
  createSkillScaffold,
  createSkillWithFiles,
  deleteSkillEntry,
  getSkillDetail,
  listSkills,
  readSkillFile,
  saveSkillFile,
} from '../../skills/catalog.js'
import { batchDeleteSkills, deleteSkill } from '../../skills/mutations.js'
import { batchDeleteTemplates, deleteTemplate, listTemplates, saveTemplate } from '../../templates.js'
import { truncateText } from '../store.js'
import {
  type StudioWriteOpDef,
  defineOp,
  envFieldSchema,
  globalTarget,
  pluginNameSchema,
  pluginSpecSchema,
  projectIdSchema,
  relPathSchema,
  resourceIdSchema,
  sanitizeMcpDetail,
  sanitizeMcpForRead,
  summarizeRecord,
  textResult,
} from './shared.js'

export const RESOURCES_WRITE_OPS: readonly StudioWriteOpDef[] = [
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
    toolName: 'propose_download_plugin',
    op: 'plugin_download',
    label: '下载公共插件',
    description: '将指定 npm 插件规格下载到 Studio 公共插件库。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        specs: { type: 'array', items: { type: 'string' }, description: '插件规格列表，如 @scope/plugin@latest' },
        reason: { type: 'string', description: '下载原因' },
      },
      required: ['specs', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      specs: z.array(pluginSpecSchema).min(1).max(10),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '插件规格', value: args.specs.join(', ') }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const specs = (payload.specs as string[]).map(String)
      const res = await downloadPlugins(RUNTIME, specs, 'assistant')
      if (!res.ok) {
        const detail = res.rejected?.map((r) => `${r.spec}: ${r.error ?? '失败'}`).join('；') || '下载失败'
        return { ok: false, message: `下载公共插件失败：${detail}` }
      }
      return { ok: true, message: `已下载 ${specs.length} 个公共插件：${specs.join('、')}。` }
    },
  }),

  defineOp({
    toolName: 'propose_update_plugin',
    op: 'plugin_update',
    label: '更新公共插件',
    description: '更新公共插件库中已安装的指定插件，并同步更新已使用它的项目依赖（运行中项目需按需重启）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '插件包名' },
        version: { type: 'string', description: '可选，目标版本号（默认最新版本）' },
        reason: { type: 'string', description: '更新原因' },
      },
      required: ['name', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      name: pluginNameSchema,
      version: z.string().trim().max(64).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '插件名', value: args.name },
      { key: '目标版本', value: args.version || '最新版本' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const name = String(payload.name)
      const check = await checkPluginUpdate(RUNTIME, name)
      const targetVersion = String(payload.version ?? check.latest ?? '').trim()
      if (!targetVersion) return { ok: false, message: check.error || `无法获取 ${name} 的最新版本` }
      const existing = listDownloaded(RUNTIME).find((item) => item.name === name)
      const dl = await downloadPlugins(RUNTIME, [`${name}@${targetVersion}`], existing?.source || 'assistant')
      if (!dl.ok) return { ok: false, message: dl.rejected?.[0]?.error || `更新 ${name} 失败` }

      const runningProfiles: string[] = []
      const profileNames = listDir(PROFILES)
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
      for (const pName of profileNames) {
        const pkg = readProfilePackage(pName)
        if (!pkg.dependencies[name]) continue
        await run(
          posix.join(PATHS.dsh, 'bin', 'dsh'),
          ['plugin', '--profile', pName, 'add', `${name}@${targetVersion}`],
          10 * 60_000,
          proxyEnv(),
        )
        const overlay = readOverlay(pName)
        if (overlay.port && isPortListening(overlay.port)) runningProfiles.push(pName)
      }
      const note = runningProfiles.length ? `（运行中项目需按需重启生效：${runningProfiles.join('、')}）` : ''
      return { ok: true, message: `已将插件「${name}」更新到 ${targetVersion}${note}。` }
    },
  }),

  defineOp({
    toolName: 'propose_remove_plugin',
    op: 'plugin_remove',
    label: '移除公共插件',
    destructive: true,
    description: '从公共插件库移除指定的非核心插件。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '插件包名' },
        reason: { type: 'string', description: '移除原因' },
      },
      required: ['name', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      name: pluginNameSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '插件名', value: args.name }],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      await removeDownloaded(RUNTIME, String(payload.name))
      return { ok: true, message: `已从公共插件库移除「${payload.name}」。` }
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

export const RESOURCES_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  list_skills: { tier: 'read', label: '读取全局技能库' },
  get_skill: { tier: 'read', label: '查看技能详情' },
  check_skill_conflicts: { tier: 'read', label: '检查技能挂载冲突' },
  list_mcps: { tier: 'read', label: '读取全局 MCP 库' },
  get_mcp: { tier: 'read', label: '查看单个 MCP 详情' },
  test_mcp: { tier: 'read', label: '测试 MCP 连接' },
  list_templates: { tier: 'read', label: '读取工作流模板' },
  list_plugins: { tier: 'read', label: '读取已下载插件' },
  validate_plugin_specs: { tier: 'read', label: '校验插件安装规格' },
  search_market_plugins: { tier: 'read', label: '搜索插件市场' },
  check_plugin_update: { tier: 'read', label: '检查插件更新' },
}

export function buildResourcesReadTools(): AgentTool<any>[] {
  return [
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
      name: 'list_mcps',
      label: '读取全局 MCP 库',
      description: '列出全局 MCP 服务库中的全部服务定义（自动脱敏密钥和请求头值）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult({ mcps: listMcps().map(sanitizeMcpForRead) })
      },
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
    {
      name: 'search_market_plugins',
      label: '搜索插件市场',
      description: '按关键词搜索 DSH 插件市场索引。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          limit: { type: 'number', description: '上限（1-40，默认 20）' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          query: z.string().trim().max(80).optional(),
          limit: z.number().int().min(1).max(40).optional(),
        }).strict().parse(raw ?? {})
        return textResult(await searchMarket(RUNTIME, args.query ?? '', args.limit ?? 20))
      },
    },
    {
      name: 'check_plugin_update',
      label: '检查插件更新',
      description: '检查已下载的指定公共插件是否有新版本可用。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '插件包名' } },
        required: ['name'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ name: pluginNameSchema }).strict().parse(raw ?? {})
        return textResult(await checkPluginUpdate(RUNTIME, args.name))
      },
    },
  ]
}
