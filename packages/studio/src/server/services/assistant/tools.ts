import type { AgentTool } from '@earendil-works/pi-agent-core'
import { posix } from 'node:path'
import { z } from 'zod'
import type {
  AssistantApproval,
  AssistantApprovalAction,
  AssistantToolTier,
  AssistantUiAction,
} from '../../../shared/assistant.js'
import { isProfileUp } from '../../../shared/types.js'
import { listDir } from '../../infra/dsh-client.js'
import { LOGS, RUNTIME } from '../../infra/exec.js'
import { rtReadText, rtStat } from '../../infra/runtime.js'
import { envHasKey, readProviders } from '../catalog.js'
import type { ExecutionHub } from '../execution-hub/hub.js'
import {
  detail,
  overview,
  platformInfo,
  readModels,
  readProfileLifecycleTrace,
  serviceAction,
  sourceConflicts,
  syncPlugins,
} from '../profile.js'
import { redactSecrets, truncateText } from './store.js'

const GLOBAL_PAGES = new Set([
  'overview',
  'todos',
  'projects',
  'project-monitor',
  'agents',
  'execution-hub',
  'superagent-clients',
  'models',
  'plugins',
  'skills',
  'mcps',
  'templates',
  'server-settings',
  'identity',
  'doctor',
  'bootstrap',
  'updates',
  'faq',
  'new',
])

const PROJECT_PAGES = new Set([
  'overview',
  'session',
  'workspaces',
  'panel',
  'monitor',
  'operations',
  'health',
  'logs',
  'sources',
  'threads',
  'evaluations',
  'tickets',
  'source-settings',
  'eval-settings',
  'execution-settings',
  'prompt-settings',
  'environment-settings',
  'deployment',
  'config',
])

const SERVER_TABS = new Set(['listener', 'forward', 'token'])
const PROFILE_CONFIG_TABS = new Set([
  'basic',
  'repository',
  'messages',
  'release',
  'execution',
  'environment',
  'models',
  'policy',
])

const HIGHLIGHT_ALLOWLIST = new Set([
  '[data-tour="section-rail"] > a',
  '[data-tour="rail-workspace"]',
  '[data-tour="rail-projects"]',
  '[data-tour="rail-resources"]',
  '[data-tour="rail-management"]',
  '[data-tour="project-scope"]',
  '[data-tour="guide-button"]',
  '[data-tour="help-button"]',
  '[data-tour="refresh-button"]',
  '#server-tab-listener',
  '#server-tab-forward',
  '#server-tab-token',
  '[data-tour="proj-overview"]',
  '[data-tour="proj-session"]',
  '[data-tour="proj-workspaces"]',
  '[data-tour="proj-panel"]',
  '[data-tour="proj-operations"]',
  '[data-tour="proj-health"]',
  '[data-tour="proj-logs"]',
  '[data-tour="proj-sources"]',
  '[data-tour="proj-threads"]',
  '[data-tour="proj-evaluations"]',
  '[data-tour="proj-tickets"]',
  '[data-tour="proj-source-settings"]',
  '[data-tour="proj-eval-settings"]',
  '[data-tour="proj-execution-settings"]',
  '[data-tour="proj-prompt-settings"]',
  '[data-tour="proj-environment-settings"]',
  '[data-tour="proj-config"]',
])

export interface ToolMeta {
  tier: AssistantToolTier
  label: string
  approvalAction?: AssistantApprovalAction
}

export const ASSISTANT_TOOL_META: Record<string, ToolMeta> = {
  list_projects: { tier: 'read', label: '读取项目列表' },
  get_project_diagnostics: { tier: 'read', label: '诊断项目状态' },
  get_project_logs: { tier: 'read', label: '读取日志摘要' },
  list_hub_nodes: { tier: 'read', label: '查询执行器节点' },
  get_system_summary: { tier: 'read', label: '读取系统概况' },
  ui_navigate: { tier: 'ui', label: '跳转页面' },
  ui_switch_tab: { tier: 'ui', label: '切换标签页' },
  ui_highlight: { tier: 'ui', label: '高亮界面区域' },
  ui_start_tour: { tier: 'ui', label: '启动功能引导' },
  ui_prefill_new_project: { tier: 'ui', label: '预填新建项目表单' },
  propose_project_service: { tier: 'write', label: '提议启停或重启项目' },
  propose_sync_plugins: { tier: 'write', label: '提议同步公共插件', approvalAction: 'project_sync_plugins' },
}

export const projectIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(
  (value) => !value.includes('..'),
  '项目 ID 非法',
)

const schemas = {
  list_projects: z.object({}).strict(),
  get_project_diagnostics: z.object({ projectId: projectIdSchema }).strict(),
  get_project_logs: z.object({
    projectId: projectIdSchema,
    lines: z.number().int().min(20).max(120).optional(),
    keyword: z.string().trim().max(80).optional(),
  }).strict(),
  list_hub_nodes: z.object({}).strict(),
  get_system_summary: z.object({}).strict(),
  ui_navigate: z.object({
    scope: z.enum(['global', 'project']),
    page: z.string().trim().min(1).max(60),
    projectId: projectIdSchema.optional(),
    label: z.string().trim().max(60).optional(),
  }).strict(),
  ui_switch_tab: z.object({
    target: z.enum(['server-settings', 'profile-config']),
    tab: z.string().trim().min(1).max(40),
    projectId: projectIdSchema.optional(),
  }).strict(),
  ui_highlight: z.object({
    selector: z.string().trim().min(1).max(120),
    label: z.string().trim().max(60).optional(),
    description: z.string().trim().max(160).optional(),
  }).strict(),
  ui_start_tour: z.object({
    mode: z.enum(['studio', 'superagent']),
  }).strict(),
  ui_prefill_new_project: z.object({
    name: z.string().trim().max(64).optional(),
    alias: z.string().trim().max(64).optional(),
    repo: z.string().trim().max(160).optional(),
    branch: z.string().trim().max(80).optional(),
    allow: z.string().trim().max(120).optional(),
  }).strict(),
  propose_project_service: z.object({
    projectId: projectIdSchema,
    action: z.enum(['start', 'stop', 'restart']),
    reason: z.string().trim().min(1).max(240),
  }).strict(),
  propose_sync_plugins: z.object({
    projectId: projectIdSchema,
    reason: z.string().trim().min(1).max(240),
  }).strict(),
}

export function validateToolArgs<K extends keyof typeof schemas>(name: K, raw: unknown): z.infer<(typeof schemas)[K]> {
  return schemas[name].parse(raw ?? {}) as z.infer<(typeof schemas)[K]>
}

export function validateAssistantUiNavigate(args: z.infer<typeof schemas.ui_navigate>): string {
  if (args.scope === 'global') {
    if (!GLOBAL_PAGES.has(args.page)) throw new Error(`不支持的全局页面：${args.page}`)
    return `#/g/${args.page}`
  }
  if (!args.projectId) throw new Error('跳转项目页面时必须提供 projectId')
  if (!PROJECT_PAGES.has(args.page)) throw new Error(`不支持的项目页面：${args.page}`)
  return `#/p/${encodeURIComponent(args.projectId)}/${args.page}`
}

export function validateAssistantSwitchTab(args: z.infer<typeof schemas.ui_switch_tab>): AssistantUiAction {
  if (args.target === 'server-settings') {
    if (!SERVER_TABS.has(args.tab)) throw new Error(`不支持的服务器配置标签：${args.tab}`)
    return { type: 'switch_tab', target: 'server-settings', tab: args.tab }
  }
  if (!args.projectId) throw new Error('切换项目配置标签时必须提供 projectId')
  if (!PROFILE_CONFIG_TABS.has(args.tab)) throw new Error(`不支持的项目配置标签：${args.tab}`)
  return { type: 'switch_tab', target: 'profile-config', tab: args.tab, projectName: args.projectId }
}

export function validateAssistantHighlight(selector: string): string {
  if (!HIGHLIGHT_ALLOWLIST.has(selector)) {
    throw new Error(`不允许高亮未登记的选择器：${selector}`)
  }
  return selector
}

export interface AssistantToolDeps {
  hub: ExecutionHub | null
  emitUiAction(action: AssistantUiAction): void
}

function textResult(value: unknown, details?: unknown) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const sanitized = truncateText(redactSecrets(raw), 4000)
  return {
    content: [{ type: 'text' as const, text: sanitized }],
    details: details ?? value,
  }
}

async function assertExistingProject(projectId: string) {
  const ov = await overview()
  const found = ov.profiles.find((profile) => profile.name === projectId && !profile.orphan)
  if (!found) throw new Error(`项目不存在或记录不完整：${projectId}`)
  return found
}

export async function resolveApprovalSpec(
  toolName: string,
  rawArgs: unknown,
): Promise<{ action: AssistantApprovalAction; projectId: string; expectedState: string; reason: string } | null> {
  if (toolName === 'propose_project_service') {
    const args = validateToolArgs('propose_project_service', rawArgs)
    const profile = await assertExistingProject(args.projectId)
    const actionMap: Record<typeof args.action, AssistantApprovalAction> = {
      start: 'project_start',
      stop: 'project_stop',
      restart: 'project_restart',
    }
    return {
      action: actionMap[args.action],
      projectId: args.projectId,
      expectedState: profile.health.state,
      reason: args.reason,
    }
  }
  if (toolName === 'propose_sync_plugins') {
    const args = validateToolArgs('propose_sync_plugins', rawArgs)
    const profile = await assertExistingProject(args.projectId)
    return {
      action: 'project_sync_plugins',
      projectId: args.projectId,
      expectedState: profile.health.state,
      reason: args.reason,
    }
  }
  return null
}

export async function executeApprovedOperation(approval: AssistantApproval): Promise<{ ok: boolean; message: string }> {
  await assertExistingProject(approval.projectId)
  if (approval.action === 'project_sync_plugins') {
    const result = await syncPlugins(approval.projectId)
    return {
      ok: Boolean(result.ok),
      message: result.ok
        ? `已同步 ${result.specs?.length ?? 0} 个公共插件到 ${approval.projectId}，请按需重启项目生效。`
        : `同步插件到 ${approval.projectId} 失败。`,
    }
  }
  const map: Record<Exclude<AssistantApprovalAction, 'project_sync_plugins'>, 'start' | 'stop' | 'restart'> = {
    project_start: 'start',
    project_stop: 'stop',
    project_restart: 'restart',
  }
  const action = map[approval.action]
  const label = action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'
  const result = await serviceAction(approval.projectId, action, { origin: 'user' })
  if (result.ok && !result.skipped) {
    return {
      ok: true,
      message: `已${label}项目 ${approval.projectId}${result.verified === false ? '（待进一步确认就绪状态）' : ''}。`,
    }
  }
  if (result.skipped) {
    return { ok: false, message: `已跳过${label}项目 ${approval.projectId}，请检查当前服务状态。` }
  }
  const detailText = redactSecrets(truncateText(String(result.error || result.output || '未知错误'), 400))
  return { ok: false, message: `${label}项目 ${approval.projectId} 失败：${detailText}` }
}

export function buildAssistantTools(deps: AssistantToolDeps): AgentTool<any>[] {
  return [
    {
      name: 'list_projects',
      label: '读取项目列表',
      description: '列出 Studio 管理的全部项目及其在线状态、端口、仓库、分支、运行中任务数和健康摘要。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const ov = await overview()
        return textResult({
          panelProxyEnabled: ov.panelProxyEnabled,
          projects: ov.profiles.map((p) => ({
            id: p.name,
            alias: p.alias || null,
            orphan: Boolean(p.orphan),
            state: p.health.state,
            online: isProfileUp(p.health.state),
            detail: p.health.detail || null,
            desired: p.desired ?? null,
            runningTasks: p.health.running ?? 0,
            port: p.port ?? null,
            repository: p.repository?.repo ?? null,
            branch: p.repository?.branch ?? p.branch ?? null,
            enabledSources: p.enabledSources ?? {},
          })),
        })
      },
    },
    {
      name: 'get_project_diagnostics',
      label: '诊断项目状态',
      description: '读取指定项目的实时详情、动态消息来源状态、守护巡检结果与运行负载证据。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID（如 jubenrensheng-workbench）' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = validateToolArgs('get_project_diagnostics', raw)
        const profile = await assertExistingProject(args.projectId)
        const info = await detail(args.projectId).catch(() => null)
        const lifecycle = readProfileLifecycleTrace(args.projectId)
        return textResult({
          checkedAt: new Date().toISOString(),
          projectId: profile.name,
          alias: profile.alias || null,
          serviceState: profile.health.state,
          serviceDetail: profile.health.detail || null,
          port: profile.port ?? null,
          repository: profile.repository ?? null,
          watchdog: profile.watchdog ?? null,
          sources: info?.sources ?? null,
          setupProblem: info?.state?.setup?.problem ?? null,
          load: info?.state?.load ?? null,
          lastLifecycle: lifecycle
            ? {
                action: lifecycle.action,
                status: lifecycle.status,
                currentStep: lifecycle.currentStep,
                startedAt: lifecycle.startedAt,
                endedAt: lifecycle.endedAt,
              }
            : null,
        })
      },
    },
    {
      name: 'get_project_logs',
      label: '读取日志摘要',
      description: '读取指定项目最新服务日志的末尾片段（最多 120 行，自动脱敏），支持关键词过滤。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          lines: { type: 'number', description: '读取行数（20-120，默认 60）' },
          keyword: { type: 'string', description: '可选关键词过滤' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = validateToolArgs('get_project_logs', raw)
        await assertExistingProject(args.projectId)
        const files = listDir(LOGS)
          .filter((e) => e.isFile() && e.name.includes(`-${args.projectId}-`))
          .map((e) => ({ name: e.name, at: rtStat(posix.join(LOGS, e.name)).mtimeMs }))
          .sort((a, b) => b.at - a.at)
        const chosen = files[0]
        if (!chosen) return textResult({ projectId: args.projectId, file: null, lines: [] })
        const maxLines = args.lines ?? 60
        let contentLines = rtReadText(posix.join(LOGS, chosen.name)).split('\n')
        if (args.keyword) {
          const needle = args.keyword.toLowerCase()
          contentLines = contentLines.filter((line) => line.toLowerCase().includes(needle))
        }
        const tail = redactSecrets(contentLines.slice(-maxLines).join('\n'))
        return textResult({
          projectId: args.projectId,
          file: chosen.name,
          keyword: args.keyword ?? null,
          tail: truncateText(tail, 3500),
        })
      },
    },
    {
      name: 'list_hub_nodes',
      label: '查询执行器节点',
      description: '查询 Execution Hub 当前在线的远程执行节点及其可用智能体提供商。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        if (!deps.hub) return textResult({ nodes: [], note: 'Execution Hub 未初始化' })
        const nodes = deps.hub.listNodes().map((entry) => ({
          id: entry.nodeId,
          hostname: entry.node.hostname,
          connected: entry.nodeConnected,
          platform: entry.node.platform,
          providers: (entry.node.providers ?? []).map((p) => ({
            id: p.providerId,
            state: p.probe?.state ?? 'unknown',
            modelsCount: Array.isArray(p.models) ? p.models.length : 0,
          })),
        }))
        return textResult({ nodes })
      },
    },
    {
      name: 'get_system_summary',
      label: '读取系统概况',
      description: '读取来源冲突、当前平台信息以及全局已配置的模型提供商列表（不包含任何密钥）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const [conflicts, platform] = await Promise.all([
          sourceConflicts().catch(() => []),
          platformInfo().catch(() => null),
        ])
        const providers = readProviders(RUNTIME)
        const defaults = readModels()
        return textResult({
          platform: platform ? { os: platform.platform, inWsl: platform.inWsl, distro: platform.distro } : null,
          conflictsCount: conflicts.length,
          conflicts: conflicts.slice(0, 10),
          defaultModel: defaults.provider ? { provider: defaults.provider, model: defaults.model } : null,
          providers: providers.providers.map((p) => ({
            name: p.name,
            displayName: p.displayName || p.name,
            api: p.api || 'openai-completions',
            hasKey: envHasKey(RUNTIME, p.apiKeyEnv),
            models: p.models.slice(0, 20),
          })),
        })
      },
    },
    {
      name: 'ui_navigate',
      label: '跳转页面',
      description: '把用户当前浏览器跳转到指定的 Studio 全局页面或项目页面。仅改变视图，不会修改任何数据。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['global', 'project'] },
          page: { type: 'string', description: '目标页面 ID，如 overview、projects、models、identity、server-settings、health、logs、config、workspaces' },
          projectId: { type: 'string', description: 'scope 为 project 时必填' },
          label: { type: 'string', description: '可选页面中文名' },
        },
        required: ['scope', 'page'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = validateToolArgs('ui_navigate', raw)
        if (args.scope === 'project' && args.projectId) {
          await assertExistingProject(args.projectId)
        }
        const route = validateAssistantUiNavigate(args)
        deps.emitUiAction({ type: 'navigate', route, ...(args.label ? { label: args.label } : {}) })
        return textResult({ ok: true, navigatedTo: route })
      },
    },
    {
      name: 'ui_switch_tab',
      label: '切换标签页',
      description: '跳转并切换「服务器配置」或「项目配置」的指定标签页。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['server-settings', 'profile-config'] },
          tab: { type: 'string', description: 'server-settings: listener/forward/token; profile-config: basic/repository/messages/release/execution/environment/models/policy' },
          projectId: { type: 'string', description: 'target 为 profile-config 时必填' },
        },
        required: ['target', 'tab'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = validateToolArgs('ui_switch_tab', raw)
        if (args.target === 'profile-config' && args.projectId) {
          await assertExistingProject(args.projectId)
        }
        const action = validateAssistantSwitchTab(args)
        deps.emitUiAction(action)
        return textResult({ ok: true, action })
      },
    },
    {
      name: 'ui_highlight',
      label: '高亮界面区域',
      description: '在用户当前界面上短暂高亮一个已登记的导航或设置元素（仅使用 data-tour 白名单锚点）。',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: `白名单选择器之一，例如 ${[...HIGHLIGHT_ALLOWLIST].slice(0, 6).join(', ')} 或 #server-tab-token` },
          label: { type: 'string', description: '可选提示标题' },
          description: { type: 'string', description: '可选简短说明' },
        },
        required: ['selector'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = validateToolArgs('ui_highlight', raw)
        const selector = validateAssistantHighlight(args.selector)
        deps.emitUiAction({
          type: 'highlight',
          selector,
          ...(args.label ? { label: args.label } : {}),
          ...(args.description ? { description: args.description } : {}),
        })
        return textResult({ ok: true, highlighted: selector })
      },
    },
    {
      name: 'ui_start_tour',
      label: '启动功能引导',
      description: '为用户启动交互式分步功能引导（studio 导览或 superagent 项目使用引导）。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['studio', 'superagent'] },
        },
        required: ['mode'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = validateToolArgs('ui_start_tour', raw)
        deps.emitUiAction({ type: 'start_tour', mode: args.mode })
        return textResult({ ok: true, startedTour: args.mode })
      },
    },
    {
      name: 'ui_prefill_new_project',
      label: '预填新建项目表单',
      description: '打开「新建项目」向导并预填草稿信息；不会自动提交创建，由用户核对后自行点击创建。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          alias: { type: 'string' },
          repo: { type: 'string', description: '格式 owner/repo' },
          branch: { type: 'string' },
          allow: { type: 'string' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = validateToolArgs('ui_prefill_new_project', raw)
        deps.emitUiAction({ type: 'prefill_new_project', draft: args })
        return textResult({ ok: true, prefilled: args, note: '已预填草稿，需用户确认后手动提交创建' })
      },
    },
    {
      name: 'propose_project_service',
      label: '提议启停或重启项目',
      description: '提出启动、停止或重启某个项目的申请。该操作必须经用户在界面点击确认后才会执行。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '目标项目 ID' },
          action: { type: 'string', enum: ['start', 'stop', 'restart'] },
          reason: { type: 'string', description: '操作原因（展示在审批卡片上）' },
        },
        required: ['projectId', 'action', 'reason'],
        additionalProperties: false,
      },
      execute: async () => {
        throw new Error('安全拦截：项目启停操作必须经过人工审批确认')
      },
    },
    {
      name: 'propose_sync_plugins',
      label: '提议同步公共插件',
      description: '提出将公共插件库中已下载插件同步到指定项目的申请。必须经用户确认后执行。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '目标项目 ID' },
          reason: { type: 'string', description: '同步原因' },
        },
        required: ['projectId', 'reason'],
        additionalProperties: false,
      },
      execute: async () => {
        throw new Error('安全拦截：同步插件操作必须经过人工审批确认')
      },
    },
  ]
}

export { HIGHLIGHT_ALLOWLIST }
