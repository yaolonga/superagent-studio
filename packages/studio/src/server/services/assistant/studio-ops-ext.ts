import type { AgentTool } from '@earendil-works/pi-agent-core'
import { posix } from 'node:path'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../shared/assistant.js'
import { listDir, management, readOverlay, readProfilePackage } from '../../infra/dsh-client.js'
import { PATHS, PROFILES, RUNTIME, isPortListening, proxyEnv, run } from '../../infra/exec.js'
import {
  checkPluginUpdate,
  downloadPlugins,
  listDownloaded,
  readProviders,
  removeDownloaded,
  searchMarket,
} from '../catalog.js'
import { runChecks, runProfileChecks } from '../checks.js'
import { checkRepositoryAccess, identitySummary } from '../identity.js'
import { getProfileMcpsState } from '../mcps/bindings.js'
import { describeForwardSettings, readForwardSettings, saveForwardSettings } from '../port-forward-settings.js'
import {
  applyWorkflowTemplateToProfile,
  fetchProviderModels,
  getProfileSharedEnvState,
  overview,
  saveProfileMcpsConfig,
  saveProfileSkillsConfig,
} from '../profile.js'
import { getProfileSkillsState } from '../skills/bindings.js'
import { checkStudioUpdates } from '../updates.js'
import { redactSecrets, truncateText } from './store.js'
import type { StudioWriteOpDef } from './studio-ops.js'

const projectIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(
  (value) => !value.includes('..'),
  '项目 ID 非法',
)
const resourceIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'ID 仅支持小写字母、数字、- 和 _')
const providerNameSchema = z.string().trim().regex(/^[a-z0-9-]+$/, '提供商标识仅支持小写字母、数字和横线')
const pluginNameSchema = z.string().trim().regex(/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i, '插件名非法')
const pluginSpecSchema = z.string().trim().min(1).max(200).refine(
  (s) => !/[\s;&|`$<>]/.test(s),
  '插件规格含非法字符',
)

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

async function projectClient(projectId: string) {
  const overlay = readOverlay(projectId)
  if (!overlay.port || !isPortListening(overlay.port)) {
    throw new Error(`项目 ${projectId} 当前未启动，无法查询运行时数据`)
  }
  const client = await management(overlay.port)
  if (!client) throw new Error(`暂时无法连接项目 ${projectId} 的管理接口`)
  return client
}

async function postProjectApi(client: { base: string; cookie: string }, path: string, body: unknown = {}) {
  const response = await fetch(`${client.base}/orchestrator/api/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-orchestrator-request': '1',
      origin: client.base,
      cookie: client.cookie,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(`${path}: HTTP ${response.status}${(data as any)?.error ? ` ${(data as any).error}` : ''}`)
  }
  return data
}

function defineOp<T extends z.ZodTypeAny>(def: StudioWriteOpDef<T>): StudioWriteOpDef {
  return def as unknown as StudioWriteOpDef
}

const globalTarget = async () => ({ projectId: 'global', projectName: 'Studio 全局' })

export const STUDIO_EXT_WRITE_OPS: readonly StudioWriteOpDef[] = [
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
    toolName: 'propose_set_port_forward',
    op: 'port_forward_set',
    label: '保存端口转发配置',
    description: '更新 Studio 的 WSL 端口转发配置（保存后需重启 Studio 生效）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: '是否启用' },
        listenHost: { type: 'string', description: '监听网卡 IP（关闭时可为空）' },
        targetHost: { type: 'string', description: '目标 IP，通常为 127.0.0.1' },
        startPort: { type: 'number', description: '起始端口' },
        endPort: { type: 'number', description: '结束端口' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['enabled', 'listenHost', 'targetHost', 'startPort', 'endPort', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      enabled: z.boolean(),
      listenHost: z.string().trim().max(80),
      targetHost: z.string().trim().min(1).max(80),
      startPort: z.number().int().min(1).max(65535),
      endPort: z.number().int().min(1).max(65535),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '状态', value: args.enabled ? '启用' : '关闭' },
      { key: '转发规则', value: `${args.listenHost || '(未选)'}:${args.startPort}-${args.endPort} → ${args.targetHost}` },
    ],
    toPayload: (args) => ({
      enabled: args.enabled,
      listenHost: args.listenHost,
      targetHost: args.targetHost,
      startPort: args.startPort,
      endPort: args.endPort,
    }),
    execute: async (payload) => {
      saveForwardSettings(PATHS.configDir, {
        enabled: Boolean(payload.enabled),
        listenHost: String(payload.listenHost ?? ''),
        targetHost: String(payload.targetHost ?? '127.0.0.1'),
        startPort: Number(payload.startPort),
        endPort: Number(payload.endPort),
      })
      return {
        ok: true,
        message: '已保存端口转发配置（重启 Studio 服务端后生效）。',
      }
    },
  }),
]

export const STUDIO_EXT_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  fetch_provider_models: { tier: 'read', label: '拉取提供商模型列表' },
  get_profile_skills: { tier: 'read', label: '读取项目技能挂载' },
  get_profile_mcps: { tier: 'read', label: '读取项目 MCP 挂载' },
  get_profile_shared_env: { tier: 'read', label: '读取项目共享变量' },
  get_project_tickets: { tier: 'read', label: '读取项目工单列表' },
  get_project_threads: { tier: 'read', label: '读取项目触发线程' },
  get_project_settings: { tier: 'read', label: '读取项目运行配置' },
  run_doctor: { tier: 'read', label: '执行环境体检诊断' },
  search_market_plugins: { tier: 'read', label: '搜索插件市场' },
  check_plugin_update: { tier: 'read', label: '检查插件更新' },
  list_identities_summary: { tier: 'read', label: '读取机器人身份摘要' },
  check_repository: { tier: 'read', label: '校验代码仓库连通性' },
  get_port_forward_settings: { tier: 'read', label: '读取端口转发配置' },
  check_studio_updates: { tier: 'read', label: '检查 Studio 版本更新' },
}

export function buildStudioExtReadTools(): AgentTool<any>[] {
  return [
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
    {
      name: 'list_identities_summary',
      label: '读取机器人身份摘要',
      description: '读取 GitHub / Gitea / 飞书 / 钉钉机器人身份的配置与登录状态摘要（不含任何 token 或 secret）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult(identitySummary())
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
      name: 'get_port_forward_settings',
      label: '读取端口转发配置',
      description: '读取 Studio 的 WSL 端口转发配置及生效状态。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const saved = readForwardSettings(PATHS.configDir)
        return textResult(describeForwardSettings(saved, null))
      },
    },
    {
      name: 'check_studio_updates',
      label: '检查 Studio 版本更新',
      description: '检查 SuperAgent Studio 是否有新的正式 Release 及更新日志。',
      parameters: {
        type: 'object',
        properties: {
          fresh: { type: 'boolean', description: '可选，是否跳过缓存重新检查' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ fresh: z.boolean().optional() }).strict().parse(raw ?? {})
        return textResult(await checkStudioUpdates(Boolean(args.fresh)))
      },
    },
  ]
}
