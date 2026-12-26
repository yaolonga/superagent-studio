import type { AgentTool } from '@earendil-works/pi-agent-core'
import { posix } from 'node:path'
import { z } from 'zod'
import type {
  AssistantApproval,
  AssistantApprovalAction,
  AssistantDispatchOrigin,
  AssistantDispatchPayload,
  AssistantOperationSpec,
  AssistantScreenshotMeta,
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
import { defaultDispatchStore, dispatchTaskToProject } from './dispatches.js'
import { captureStudioPageScreenshot, isVisionCapableModel } from './screenshot.js'
import { type AssistantStore, redactSecrets, truncateText } from './store.js'
import { approvedAttachments } from './runtime/messages.js'
import {
  STUDIO_READ_TOOL_META,
  STUDIO_WRITE_TOOL_META,
  buildStudioReadTools,
  buildStudioWriteTools,
  executeStudioOperation,
  resolveStudioOperationSpec,
} from './ops/registry.js'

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
  'scaffolds',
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

const SERVER_TABS = new Set(['listener', 'forward', 'token', 'mcp', 'assistant-im'])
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
  list_dispatches: { tier: 'read', label: '查询任务交接单' },
  ui_navigate: { tier: 'ui', label: '跳转页面' },
  ui_switch_tab: { tier: 'ui', label: '切换标签页' },
  ui_highlight: { tier: 'ui', label: '高亮界面区域' },
  ui_start_tour: { tier: 'ui', label: '启动功能引导' },
  ui_prefill_new_project: { tier: 'ui', label: '预填新建项目表单' },
  capture_studio_page: { tier: 'read', label: '无头截取 Studio 页面' },
  propose_project_service: { tier: 'write', label: '提议启停或重启项目' },
  propose_sync_plugins: { tier: 'write', label: '提议同步公共插件', approvalAction: 'project_sync_plugins' },
  propose_dispatch_task: { tier: 'write', label: '提议交接任务到项目', approvalAction: 'task_dispatch' },
  ...STUDIO_READ_TOOL_META,
  ...STUDIO_WRITE_TOOL_META,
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
  list_dispatches: z.object({
    projectId: projectIdSchema.optional(),
  }).strict(),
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
  capture_studio_page: z.object({
    route: z.string().trim().max(300).optional(),
    fullPage: z.boolean().optional(),
    width: z.number().int().min(800).max(1920).optional(),
    height: z.number().int().min(600).max(1200).optional(),
    waitMs: z.number().int().min(300).max(5000).optional(),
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
  propose_dispatch_task: z.object({
    projectId: projectIdSchema,
    title: z.string().trim().min(1).max(160),
    text: z.string().trim().min(1).max(8000),
    reason: z.string().trim().min(1).max(240),
    followupOf: z.string().trim().regex(/^[A-Za-z0-9_-]{6,80}$/).optional(),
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
  conversationId?: string
  fallbackRoute?: string
  modelId?: string
  emitUiAction(action: AssistantUiAction): void
  onScreenshot?: (meta: AssistantScreenshotMeta, file: { hostPath: string; runtimePath: string }, toolCallId: string) => void
  /**
   * 仅当审批模式允许直接执行且 `beforeToolCall` 已签发单次授权句柄时由 runner 注入。
   * 未注入时全部写工具仍无条件抛出安全拦截。
   */
  executeAuthorizedWrite?: (toolCallId: string, toolName: string, args: unknown) => Promise<{ ok: boolean; message: string }>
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
  defaultDispatchOrigin?: AssistantDispatchOrigin,
): Promise<{
  action: AssistantApprovalAction
  projectId: string
  projectName: string
  expectedState?: string
  reason: string
  dispatchPayload?: AssistantDispatchPayload
  operation?: AssistantOperationSpec
} | null> {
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
      projectName: profile.alias || profile.name,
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
      projectName: profile.alias || profile.name,
      expectedState: profile.health.state,
      reason: args.reason,
    }
  }
  if (toolName === 'propose_dispatch_task') {
    const args = validateToolArgs('propose_dispatch_task', rawArgs)
    const profile = await assertExistingProject(args.projectId)
    return {
      action: 'task_dispatch',
      projectId: args.projectId,
      projectName: profile.alias || profile.name,
      expectedState: profile.health.state,
      reason: args.reason,
      dispatchPayload: {
        title: args.title,
        text: args.text,
        ...(args.followupOf ? { followupOf: args.followupOf } : {}),
        ...(defaultDispatchOrigin ? { origin: defaultDispatchOrigin } : {}),
      },
    }
  }
  return resolveStudioOperationSpec(toolName, rawArgs)
}

type MutationGuardRunner = <T>(opName: string, fn: () => Promise<T>) => Promise<T>
let runGuardedMutation: MutationGuardRunner = async (_opName, fn) => fn()

/**
 * 统一托管所有变更执行入口（Web 审批、IM 审批、智能/完全访问自动执行）的升级互斥检查与 `activeMutations` 计数。
 */
export function configureAssistantMutationGuard(runner: MutationGuardRunner): void {
  runGuardedMutation = runner
}

export async function executeApprovedOperation(
  approval: AssistantApproval,
  hub?: ExecutionHub | null,
  store?: AssistantStore,
): Promise<{ ok: boolean; message: string; resultState?: string }> {
  const opName = approval.action === 'studio_operation'
    ? (approval.operation?.op ?? 'studio_operation')
    : approval.action
  return runGuardedMutation(opName, () => executeApprovedOperationInner(approval, hub, store))
}

async function executeApprovedOperationInner(
  approval: AssistantApproval,
  hub?: ExecutionHub | null,
  store?: AssistantStore,
): Promise<{ ok: boolean; message: string; resultState?: string }> {
  if (approval.action === 'studio_operation') {
    return executeStudioOperation(approval.operation, { hub })
  }
  const profile = await assertExistingProject(approval.projectId)
  const displayName = approval.projectName || profile.alias || approval.projectId
  if (approval.action === 'task_dispatch') {
    const payload = approval.dispatchPayload
    if (!payload?.title || !payload.text) {
      return { ok: false, message: `交接审批单 ${approval.id} 缺少任务标题或正文内容。` }
    }
    const attachments = payload.attachmentSource
      ? approvedAttachments(payload.attachmentSource, store?.getConversation(approval.conversationId, true)?.messages ?? [])
      : undefined
    const result = await dispatchTaskToProject({
      attachments,
      conversationId: approval.conversationId,
      projectId: approval.projectId,
      title: payload.title,
      text: payload.text,
      followupOf: payload.followupOf,
      origin: payload.origin,
    })
    return { ok: result.ok, message: result.message, resultState: profile.health.state }
  }
  if (approval.action === 'project_sync_plugins') {
    const result = await syncPlugins(approval.projectId)
    return {
      ok: Boolean(result.ok),
      message: result.ok
        ? `已同步 ${result.specs?.length ?? 0} 个公共插件到「${displayName}」，请按需重启项目生效。`
        : `同步插件到「${displayName}」失败。`,
      resultState: profile.health.state,
    }
  }
  const map: Record<Exclude<AssistantApprovalAction, 'project_sync_plugins' | 'task_dispatch' | 'studio_operation'>, 'start' | 'stop' | 'restart'> = {
    project_start: 'start',
    project_stop: 'stop',
    project_restart: 'restart',
  }
  const action = map[approval.action]
  const label = action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'
  // 执行前复核目标项目当前运行状态与审批创建时的预期状态，防止状态漂移后盲目执行旧审批。
  if (approval.expectedState) {
    const expectedUp = isProfileUp(approval.expectedState)
    const currentUp = isProfileUp(profile.health.state)
    if (action === 'start' && !expectedUp && currentUp) {
      return {
        ok: false,
        message: `项目「${displayName}」当前已在运行（审批创建时为 ${approval.expectedState}，现为 ${profile.health.state}），已取消旧的启动操作。`,
        resultState: profile.health.state,
      }
    }
    if ((action === 'stop' || action === 'restart') && expectedUp && !currentUp) {
      return {
        ok: false,
        message: `项目「${displayName}」当前已停止（审批创建时为 ${approval.expectedState}，现为 ${profile.health.state}），已取消旧的${label}操作。`,
        resultState: profile.health.state,
      }
    }
  }
  const result = await serviceAction(approval.projectId, action, { origin: 'user' })
  const afterState = await overview()
    .then((ov) => ov.profiles.find((item) => item.name === approval.projectId)?.health.state)
    .catch(() => undefined)
  if (result.ok && !result.skipped) {
    return {
      ok: true,
      message: `已${label}项目「${displayName}」${result.verified === false ? '（待进一步确认就绪状态）' : ''}。`,
      ...(afterState ? { resultState: afterState } : {}),
    }
  }
  if (result.skipped) {
    return {
      ok: false,
      message: `已跳过${label}项目「${displayName}」，请检查当前服务状态。`,
      ...(afterState ? { resultState: afterState } : {}),
    }
  }
  const detailText = redactSecrets(truncateText(String(result.error || result.output || '未知错误'), 400))
  return {
    ok: false,
    message: `${label}项目「${displayName}」失败：${detailText}`,
    ...(afterState ? { resultState: afterState } : {}),
  }
}

export function buildAssistantTools(deps: AssistantToolDeps): AgentTool<any>[] {
  const baseTools: AgentTool<any>[] = [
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
      name: 'list_dispatches',
      label: '查询任务交接单',
      description: '查询当前全局会话或指定项目已交接的 Studio 任务单及其状态和关联工单号。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '可选，按项目 ID 过滤' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = validateToolArgs('list_dispatches', raw)
        const dispatches = defaultDispatchStore.listDispatches({
          ...(deps.conversationId ? { conversationId: deps.conversationId } : {}),
          ...(args.projectId ? { projectId: args.projectId } : {}),
        })
        return textResult({ dispatches: dispatches.slice(0, 20) })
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
      name: 'capture_studio_page',
      label: '无头截取 Studio 页面',
      description: '使用服务端无头浏览器截取 Studio 内部页面的 PNG 截图（关闭浏览器或从飞书调用时同样可用）。仅允许 Studio 内部 hash 路由（例如 #/g/projects、#/g/server-settings、#/p/<项目ID>/config）。',
      parameters: {
        type: 'object',
        properties: {
          route: { type: 'string', description: 'Studio 内部 hash 路由，留空则截取当前路由或 #/g/projects' },
          fullPage: { type: 'boolean', description: '是否截取完整滚动页面，默认 false' },
          width: { type: 'integer', minimum: 800, maximum: 1920, description: '视口宽度，默认 1440' },
          height: { type: 'integer', minimum: 600, maximum: 1200, description: '视口高度，默认 900' },
          waitMs: { type: 'integer', minimum: 300, maximum: 5000, description: '页面加载后额外等待渲染毫秒数，默认 1200' },
        },
        additionalProperties: false,
      },
      execute: async (toolCallId, raw) => {
        const args = validateToolArgs('capture_studio_page', raw)
        const result = await captureStudioPageScreenshot({
          route: args.route,
          fallbackRoute: deps.fallbackRoute,
          fullPage: args.fullPage,
          width: args.width,
          height: args.height,
          waitMs: args.waitMs,
        })
        deps.onScreenshot?.(
          result.meta,
          { hostPath: result.hostPath, runtimePath: result.runtimePath },
          toolCallId,
        )
        const vision = Boolean(deps.modelId && isVisionCapableModel(deps.modelId))
        const summary = JSON.stringify({
          ok: true,
          id: result.meta.id,
          route: result.meta.route,
          url: result.meta.url,
          width: result.meta.width,
          height: result.meta.height,
          fullPage: result.meta.fullPage,
          sizeBytes: result.meta.size,
          deliveredToClient: true,
          visionAttached: vision,
        }, null, 2)
        return {
          content: vision
            ? [
                { type: 'text' as const, text: summary },
                { type: 'image' as const, data: result.base64, mimeType: 'image/png' },
              ]
            : [{ type: 'text' as const, text: summary }],
          details: result.meta,
        }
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
    {
      name: 'propose_dispatch_task',
      label: '提议交接任务到项目',
      description: '将用户需求及本条消息的所有附件交接到目标项目。仅在用户希望该项目接收这些材料时使用。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '目标项目 ID' },
          title: { type: 'string', description: '简短任务标题' },
          text: { type: 'string', description: '完整的任务说明、上下文与验收期待' },
          reason: { type: 'string', description: '推荐交接到该项目的原因（展示在审批卡）' },
          followupOf: { type: 'string', description: '可选，追问既有交接单的 dispatchId' },
        },
        required: ['projectId', 'title', 'text', 'reason'],
        additionalProperties: false,
      },
      execute: async () => {
        throw new Error('安全拦截：跨项目任务交接必须经过人工审批确认')
      },
    },
    ...buildStudioReadTools(deps.hub),
    ...buildStudioWriteTools(),
  ]
  if (!deps.executeAuthorizedWrite) return baseTools
  const runWrite = deps.executeAuthorizedWrite
  return baseTools.map((tool) => {
    if (ASSISTANT_TOOL_META[tool.name]?.tier !== 'write') return tool
    return {
      ...tool,
      execute: async (toolCallId, rawArgs) => {
        const outcome = await runWrite(toolCallId, tool.name, rawArgs)
        if (!outcome.ok) throw new Error(outcome.message)
        return textResult({ ok: true, message: outcome.message })
      },
    }
  })
}

export { HIGHLIGHT_ALLOWLIST }
