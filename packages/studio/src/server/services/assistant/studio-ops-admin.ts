import type { AgentTool } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../shared/assistant.js'
import type { LocalAgentProbeOutcome } from '../../../shared/types.js'
import { management, readOverlay } from '../../infra/dsh-client.js'
import {
  HOST,
  PATHS,
  PORT,
  getPanelProxyEnabled,
  getProxyConfig,
  isPortListening,
  saveProxyConfig,
  setPanelProxyEnabled,
  testProxyConnection,
} from '../../infra/exec.js'
import {
  listLocalAgents,
  previewLocalAgentConfig,
  runLocalAgentAction,
} from '../local-agents/index.js'
import {
  platformInfo,
  pruneArchive,
  readCreateJob,
  removeProfile,
  saveSourceAllowed,
  serviceAction,
  sourceConflicts,
  startCreateProfile,
} from '../profile.js'
import { describeServerSettings, readServerSettings, saveServerSettings } from '../server-settings.js'
import { checkUpdates, saveUpdateConfig } from '../updates.js'
import { readStudioUpdateStatus, requestStudioRestart, retryStudioRestore, startStudioUpdate } from '../updates/studio/service.js'
import { redactSecrets, truncateText } from './store.js'
import type { StudioWriteOpDef } from './studio-ops.js'

const projectIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(
  (value) => !value.includes('..'),
  '项目 ID 非法',
)
const newProfileNameSchema = z.string().trim().regex(
  /^[a-z][a-z0-9-]{0,127}$/,
  '项目 ID 只能是小写字母开头，含小写字母、数字和横线，最多 128 字符',
)
const agentIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, '智能体标识非法')
const resourceIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'ID 仅支持小写字母、数字、- 和 _')
const actorIdSchema = z.string().trim().regex(/^[A-Za-z0-9._-]+$/, '账号仅支持字母、数字、点、下划线和横线')
const sourceIdSchema = z.string().trim().regex(/^[a-z][a-z0-9-]{0,31}$/, '来源 ID 非法')
const pluginSpecSchema = z.string().trim().min(1).max(200).refine(
  (value) => !/[\s;&|`$<>]/.test(value),
  '插件规格含非法字符',
)
const proxyUrlSchema = z.string().trim().max(260).refine(
  (value) => !value || /^(https?|socks5h?):\/\/[^\s]+$/i.test(value),
  '代理地址格式不合法，应以 http://、https:// 或 socks5:// 开头',
)

let runWithoutSelfMutation: <T>(fn: () => T) => T = (fn) => fn()

/**
 * 审批接口本身属于写请求，会让 `activeMutations` 至少为 1；
 * 在同步调用 `startStudioUpdate` 时临时扣除自身计数，仍保留对其他并发变更的拦截。
 */
export function configureApprovalSelfMutationBypass(wrapper: <T>(fn: () => T) => T): void {
  runWithoutSelfMutation = wrapper
}

export function redactProxyUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : ''
      parsed.password = parsed.password ? '***' : ''
    }
    return parsed.toString()
  } catch {
    return trimmed.replace(/(\/\/)[^/@\s]+@/, '$1***@')
  }
}

function textResult(value: unknown, details?: unknown) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const sanitized = truncateText(redactSecrets(raw), 4000)
  return {
    content: [{ type: 'text' as const, text: sanitized }],
    details: details ?? value,
  }
}

async function resolveProjectLabel(projectId: string): Promise<{ name: string; alias: string | null; state: string }> {
  const { overview } = await import('../profile.js')
  const ov = await overview()
  const found = ov.profiles.find((profile) => profile.name === projectId && !profile.orphan)
  if (!found) throw new Error(`项目不存在或记录不完整：${projectId}`)
  return { name: found.name, alias: found.alias || null, state: found.health.state }
}

function sanitizeLocalAgentForRead(agent: LocalAgentProbeOutcome) {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    npmPackage: agent.npmPackage,
    available: agent.available,
    source: agent.source,
    binPath: agent.binPath,
    version: agent.version,
    managedInstalled: agent.managedInstalled,
    managedVersion: agent.managedVersion,
    latestVersion: agent.latestVersion,
    hasUpdate: agent.hasUpdate,
    updateError: agent.updateError,
    auth: agent.auth,
    modelConfig: agent.modelConfig,
    capabilities: agent.capabilities,
    supportsExecutionDefaults: Boolean(agent.supportsExecutionDefaults),
    compatibilityWarning: agent.compatibilityWarning ?? null,
    error: agent.error,
    checkedAt: agent.checkedAt,
  }
}

function buildRestartDeps(restartIdle?: boolean) {
  if (restartIdle === false) return undefined
  return {
    restartProfile: (name: string) => serviceAction(name, 'restart', { origin: 'maintenance' }),
  }
}

function defineOp<T extends z.ZodTypeAny>(def: StudioWriteOpDef<T>): StudioWriteOpDef {
  return def as unknown as StudioWriteOpDef
}

const globalTarget = async () => ({ projectId: 'global', projectName: 'Studio 全局' })

export const STUDIO_ADMIN_WRITE_OPS: readonly StudioWriteOpDef[] = [
  defineOp({
    toolName: 'propose_local_agent_install_or_upgrade',
    op: 'local_agent_install_or_upgrade',
    label: '安装或升级本机智能体 CLI',
    description: '托管安装（install）或升级（upgrade）指定的本机智能体 CLI。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '智能体标识，如 codex、claude-code、gemini 等' },
        action: { type: 'string', enum: ['install', 'upgrade'], description: 'install 安装或 upgrade 升级' },
        restartIdle: { type: 'boolean', description: '可选，是否自动重启空闲中的受影响项目（默认 true）' },
        reason: { type: 'string', description: '操作原因' },
      },
      required: ['id', 'action', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: agentIdSchema,
      action: z.enum(['install', 'upgrade']),
      restartIdle: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '智能体 CLI', value: args.id },
      { key: '动作', value: args.action === 'install' ? '托管安装' : '升级到最新版' },
      { key: '重启空闲项目', value: args.restartIdle === false ? '否' : '是（默认）' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const action = payload.action === 'upgrade' ? 'upgrade' : 'install'
      const restartIdle = payload.restartIdle !== false
      const res = await runLocalAgentAction(action, String(payload.id), {
        checkUpdate: true,
        restartIdle,
        restartDeps: buildRestartDeps(restartIdle),
      })
      return { ok: Boolean(res.ok), message: res.message }
    },
  }),

  defineOp({
    toolName: 'propose_configure_local_agent',
    op: 'local_agent_configure',
    label: '配置本机智能体模型来源',
    description: '修改指定本机智能体 CLI 的模型来源（跟随 CLI 登录态或绑定全局模型提供商）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '智能体标识' },
        modelSource: { type: 'string', enum: ['cli', 'provider'], description: 'cli 沿用原生登录，provider 使用全局提供商' },
        providerName: { type: 'string', description: '可选，modelSource 为 provider 时的提供商标识' },
        model: { type: 'string', description: '可选，默认模型 ID' },
        catalogModels: { type: 'array', items: { type: 'string' }, description: '可选，模型目录列表' },
        restartIdle: { type: 'boolean', description: '可选，是否自动重启空闲中的受影响项目（默认 true）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['id', 'modelSource', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: agentIdSchema,
      modelSource: z.enum(['cli', 'provider']),
      providerName: z.string().trim().max(80).nullable().optional(),
      model: z.string().trim().max(160).nullable().optional(),
      catalogModels: z.array(z.string().trim().min(1).max(160)).max(50).nullable().optional(),
      restartIdle: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '智能体 CLI', value: args.id },
      {
        key: '模型来源',
        value: args.modelSource === 'provider'
          ? `全局提供商：${args.providerName || '未指定'}${args.model ? ` / ${args.model}` : ''}`
          : '沿用 CLI 原生登录态',
      },
      { key: '重启空闲项目', value: args.restartIdle === false ? '否' : '是（默认）' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const restartIdle = payload.restartIdle !== false
      const res = await runLocalAgentAction('configure', String(payload.id), {
        restartIdle,
        restartDeps: buildRestartDeps(restartIdle),
        configInput: {
          modelSource: payload.modelSource === 'provider' ? 'provider' : 'cli',
          providerName: typeof payload.providerName === 'string' ? payload.providerName : null,
          model: typeof payload.model === 'string' ? payload.model : null,
          catalogModels: Array.isArray(payload.catalogModels) ? payload.catalogModels.map(String) : null,
          restartIdle,
        },
      })
      return { ok: Boolean(res.ok), message: res.message }
    },
  }),

  defineOp({
    toolName: 'propose_uninstall_local_agent',
    op: 'local_agent_uninstall',
    label: '卸载本机智能体 CLI',
    destructive: true,
    description: '卸载 Studio 托管安装的指定本机智能体 CLI（不影响系统自行安装的全局 CLI）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '智能体标识' },
        restartIdle: { type: 'boolean', description: '可选，是否自动重启空闲中的受影响项目（默认 true）' },
        reason: { type: 'string', description: '卸载原因' },
      },
      required: ['id', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: agentIdSchema,
      restartIdle: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '智能体 CLI', value: args.id },
      { key: '影响范围', value: '仅卸载 Studio 托管安装版本' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const restartIdle = payload.restartIdle !== false
      const res = await runLocalAgentAction('uninstall', String(payload.id), {
        restartIdle,
        restartDeps: buildRestartDeps(restartIdle),
      })
      return { ok: Boolean(res.ok), message: res.message }
    },
  }),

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
    toolName: 'propose_save_proxy_settings',
    op: 'proxy_save',
    label: '保存全局代理设置',
    description: '设置或清空 Studio 出站 HTTP/HTTPS/SOCKS5 代理及 NO_PROXY（代理 URL 中若含账密会自动脱敏展示并在执行后擦除）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '代理地址（留空表示禁用代理），如 http://127.0.0.1:7890' },
        noProxy: { type: 'string', description: '可选，绕过代理的地址列表，默认 127.0.0.1,localhost' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      url: proxyUrlSchema.optional(),
      noProxy: z.string().trim().max(400).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '代理地址', value: args.url ? redactProxyUrl(args.url) : '（禁用代理）' },
      { key: '绕过列表', value: args.noProxy || '127.0.0.1,localhost' },
    ],
    toPayload: (args) => ({ url: args.url ?? '', noProxy: args.noProxy ?? '' }),
    execute: async (payload) => {
      const saved = saveProxyConfig({
        url: typeof payload.url === 'string' ? payload.url : '',
        noProxy: typeof payload.noProxy === 'string' ? payload.noProxy : '',
      })
      return {
        ok: true,
        message: saved.effective
          ? `已保存全局代理设置：${redactProxyUrl(saved.effective)}。`
          : '已清空全局代理设置（当前为直连）。',
      }
    },
  }),

  defineOp({
    toolName: 'propose_set_panel_proxy',
    op: 'panel_proxy_set',
    label: '切换面板反向代理',
    description: '开启或关闭 Studio 内置的 `/panel/<project>/` 项目面板反向代理开关。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true 开启，false 关闭' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['enabled', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      enabled: z.boolean(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '面板反向代理', value: args.enabled ? '开启' : '关闭' }],
    toPayload: (args) => ({ enabled: args.enabled }),
    execute: async (payload) => {
      const enabled = setPanelProxyEnabled(Boolean(payload.enabled))
      return { ok: true, message: `已${enabled ? '开启' : '关闭'}面板反向代理。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_server_settings',
    op: 'server_settings_save',
    label: '保存管理台监听配置',
    description: '修改 Studio 管理台的监听地址与端口（保存后需手动重启 Studio 服务端生效）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '监听 IP 或主机名，如 127.0.0.1 或 0.0.0.0' },
        port: { type: 'number', description: '监听端口（1024-65535）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['host', 'port', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      host: z.string().trim().min(1).max(253),
      port: z.number().int().min(1024).max(65535),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '监听地址', value: `${args.host}:${args.port}` },
      { key: '生效方式', value: '保存后需重启 Studio 服务端' },
    ],
    toPayload: (args) => ({ host: args.host, port: args.port }),
    execute: async (payload) => {
      const res = saveServerSettings(PATHS.configDir, {
        host: String(payload.host),
        port: Number(payload.port),
      })
      return {
        ok: true,
        message: `已保存管理台监听配置（${res.saved?.host}:${res.saved?.port}），请重启 Studio 服务端后生效。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_prune_archive',
    op: 'archive_prune',
    label: '清理过期归档',
    destructive: true,
    description: '永久删除归档目录中超过指定天数的已移除项目快照（最小 1 天）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '保留最近多少天的归档（1-365，默认 7）' },
        reason: { type: 'string', description: '清理原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      days: z.number().int().min(1).max(365).default(7),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '清理规则', value: `永久删除 ${args.days} 天前的归档快照` }],
    toPayload: (args) => ({ days: args.days }),
    execute: async (payload) => {
      const res = await pruneArchive(Number(payload.days ?? 7))
      return { ok: true, message: `已清理 ${res.removed} 个超过 ${res.days} 天的归档目录，保留 ${res.kept} 个。` }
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
      const { overview } = await import('../profile.js')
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
    toolName: 'propose_start_studio_update',
    op: 'studio_update_start',
    label: '启动 Studio 版本升级',
    destructive: true,
    description: '触发 Studio 正式 Release 升级（可选升级前自动暂停运行中项目并在重启后自动恢复）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: '可选，目标 Release 标签（留空使用最新检查到的版本）' },
        stopAndRestore: { type: 'boolean', description: '可选，是否暂停运行中项目并在升级后自动恢复（默认 true）' },
        reason: { type: 'string', description: '升级原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      tag: z.string().trim().max(80).optional(),
      stopAndRestore: z.boolean().default(true),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => {
      const status = readStudioUpdateStatus()
      return [
        { key: '版本变更', value: `${status.currentVersion} → ${args.tag || '最新正式版'}` },
        { key: '项目恢复', value: args.stopAndRestore ? '自动暂停并在升级后恢复' : '不自动暂停/恢复项目' },
      ]
    },
    toPayload: (args) => ({
      ...(args.tag ? { tag: args.tag } : {}),
      stopAndRestore: args.stopAndRestore,
    }),
    execute: async (payload) => {
      const job = runWithoutSelfMutation(() => startStudioUpdate(
        typeof payload.tag === 'string' && payload.tag ? payload.tag : undefined,
        { stopAndRestore: payload.stopAndRestore !== false },
      ))
      return {
        ok: true,
        message: `已启动 Studio 升级任务（${job.from} → ${job.to}，任务 ID：${job.id}），可调用 get_studio_update_status 查询进度。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_save_update_config',
    op: 'studio_update_config_save',
    label: '修改 Studio 更新源仓库',
    description: '修改检查 Studio 正式 Release 的 GitHub 仓库地址（owner/repo），留空恢复默认。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        studioRepo: { type: 'string', description: 'GitHub 仓库（owner/repo），留空或传空字符串恢复默认' },
        reason: { type: 'string', description: '修改原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      studioRepo: z.string().trim().max(160).nullable().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '更新源仓库', value: args.studioRepo || '（恢复默认仓库）' }],
    toPayload: (args) => ({ studioRepo: args.studioRepo || null }),
    execute: async (payload) => {
      const saved = saveUpdateConfig({
        studioRepo: typeof payload.studioRepo === 'string' && payload.studioRepo ? payload.studioRepo : null,
      })
      return {
        ok: true,
        message: saved.studioRepo
          ? `已将 Studio 更新源仓库设为「${saved.studioRepo}」。`
          : '已恢复 Studio 默认更新源仓库。',
      }
    },
  }),

  defineOp({
    toolName: 'propose_apply_studio_update_restart',
    op: 'studio_update_restart',
    label: '重启应用就绪的 Studio 更新',
    destructive: true,
    description: '当更新任务已进入 ready 状态且由 supervisor 托管启动时，触发切换并重启 Studio HTTP 子进程（会短暂断开网页与助手连接，随后自动恢复）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '处于 ready 状态的更新任务 ID' },
        reason: { type: 'string', description: '重启原因' },
      },
      required: ['jobId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      jobId: z.string().trim().regex(/^[A-Za-z0-9-]{8,64}$/, '更新任务 ID 非法'),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '更新任务 ID', value: args.jobId },
      { key: '影响说明', value: '短暂重启管理台 HTTP 进程，期间当前会话连接会断开' },
    ],
    toPayload: (args) => ({ jobId: args.jobId }),
    execute: async (payload) => {
      const jobId = String(payload.jobId)
      runWithoutSelfMutation(() => requestStudioRestart(jobId))
      return {
        ok: true,
        message: `已向启动器提交重启切换请求（任务 ID：${jobId}），页面将在几秒内短暂断开并自动重连。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_retry_studio_restore',
    op: 'studio_restore_retry',
    label: '重试恢复升级前项目',
    description: '对 Studio 升级后未能自动启动的项目重试恢复。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '重试原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: () => [{ key: '动作', value: '重试恢复上次 Studio 升级中断的项目' }],
    toPayload: () => ({}),
    execute: async () => {
      const job = retryStudioRestore()
      return {
        ok: true,
        message: `已触发项目恢复重试（任务 ID：${job.id}，状态：${job.restoreState ?? 'restoring'}）。`,
      }
    },
  }),
]

export const STUDIO_ADMIN_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  list_local_agents: { tier: 'read', label: '读取本机智能体 CLI' },
  preview_local_agent_config: { tier: 'read', label: '预览智能体配置变更' },
  read_create_project_job: { tier: 'read', label: '查询创建项目进度' },
  list_platform_info: { tier: 'read', label: '读取运行平台信息' },
  list_source_conflicts: { tier: 'read', label: '检查配置作用域冲突' },
  get_proxy_settings: { tier: 'read', label: '读取全局代理设置' },
  test_proxy_connection: { tier: 'read', label: '测试当前代理连通性' },
  get_server_settings: { tier: 'read', label: '读取管理台监听配置' },
  get_studio_update_status: { tier: 'read', label: '读取 Studio 升级状态' },
  get_updates_overview: { tier: 'read', label: '读取更新与内置运行时信息' },
}

export function buildStudioAdminReadTools(): AgentTool<any>[] {
  return [
    {
      name: 'list_local_agents',
      label: '读取本机智能体 CLI',
      description: '列出本机已支持的智能体 CLI 安装状态、版本、更新与登录/模型配置摘要（不包含环境变量密钥值）。',
      parameters: {
        type: 'object',
        properties: {
          checkUpdates: { type: 'boolean', description: '可选，是否联网检查 npm 最新版本（默认 false）' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ checkUpdates: z.boolean().optional() }).strict().parse(raw ?? {})
        const res = await listLocalAgents({ checkUpdates: Boolean(args.checkUpdates) })
        return textResult({
          runtime: res.runtime ?? null,
          checkedAt: res.checkedAt,
          availableProviders: res.availableProviders.map((p) => p.name),
          agents: res.agents.map(sanitizeLocalAgentForRead),
        })
      },
    },
    {
      name: 'preview_local_agent_config',
      label: '预览智能体配置变更',
      description: '预览修改本机智能体 CLI 模型来源后的预期配置变化（不写入磁盘）。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '智能体标识' },
          modelSource: { type: 'string', enum: ['cli', 'provider'] },
          providerName: { type: 'string', description: '可选，提供商标识' },
          model: { type: 'string', description: '可选，模型 ID' },
          catalogModels: { type: 'array', items: { type: 'string' }, description: '可选，模型列表' },
        },
        required: ['id', 'modelSource'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          id: agentIdSchema,
          modelSource: z.enum(['cli', 'provider']),
          providerName: z.string().trim().max(80).nullable().optional(),
          model: z.string().trim().max(160).nullable().optional(),
          catalogModels: z.array(z.string().trim().min(1).max(160)).max(50).nullable().optional(),
        }).strict().parse(raw ?? {})
        const res = await previewLocalAgentConfig(args.id, {
          modelSource: args.modelSource,
          providerName: args.providerName ?? null,
          model: args.model ?? null,
          catalogModels: args.catalogModels ?? null,
        })
        return textResult(res)
      },
    },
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
      name: 'list_platform_info',
      label: '读取运行平台信息',
      description: '查看当前宿主机平台、WSL 桥接状态以及内置 node / dsh / pnpm / gh / lark-cli 是否就绪。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult(await platformInfo())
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
      name: 'get_proxy_settings',
      label: '读取全局代理设置',
      description: '读取 Studio 当前保存的出站代理和面板反向代理开关状态（代理账密自动脱敏）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const proxy = getProxyConfig()
        return textResult({
          url: proxy.url ? redactProxyUrl(proxy.url) : '',
          effective: proxy.effective ? redactProxyUrl(proxy.effective) : null,
          noProxy: proxy.noProxy,
          source: proxy.source,
          panelProxyEnabled: getPanelProxyEnabled(),
        })
      },
    },
    {
      name: 'test_proxy_connection',
      label: '测试当前代理连通性',
      description: '使用当前已保存的代理配置探测 GitHub 连通性与延迟（不接受自定义探测地址）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const res = await testProxyConnection()
        return textResult({
          ...res,
          proxy: res.proxy ? redactProxyUrl(res.proxy) : null,
        })
      },
    },
    {
      name: 'get_server_settings',
      label: '读取管理台监听配置',
      description: '读取 Studio 管理台当前生效的监听地址/端口以及已保存但待重启生效的配置。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const settings = readServerSettings(PATHS.configDir)
        return textResult(describeServerSettings(
          { host: HOST, port: PORT },
          settings,
          '',
          process.env.SUPERAGENT_MANAGER_LISTEN_OVERRIDES,
        ))
      },
    },
    {
      name: 'get_studio_update_status',
      label: '读取 Studio 升级状态',
      description: '读取 Studio 当前版本、安装方式以及是否存在进行中或待恢复的升级任务。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult(readStudioUpdateStatus())
      },
    },
    {
      name: 'get_updates_overview',
      label: '读取更新与内置运行时信息',
      description: '同时读取 Studio 正式 Release 更新信息以及随包 dsh-superagent 运行时清单、commit、DSH 版本兼容性。',
      parameters: {
        type: 'object',
        properties: {
          fresh: { type: 'boolean', description: '可选，是否跳过缓存重新检查' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ fresh: z.boolean().optional() }).strict().parse(raw ?? {})
        return textResult(await checkUpdates(Boolean(args.fresh)))
      },
    },
  ]
}
