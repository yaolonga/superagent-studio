import type { ThreadMessageLike } from '@assistant-ui/react'
import type {
  AssistantApproval,
  AssistantApprovalMode,
  AssistantAttachment,
  AssistantConversationSummary,
  AssistantMessage,
  AssistantThinkingLevel,
  AssistantToolCallRecord,
} from '@shared/assistant'

export type HistoryChannel = 'studio' | 'feishu' | 'dingtalk'

export const HISTORY_CHANNELS: HistoryChannel[] = ['studio', 'feishu', 'dingtalk']

export const HISTORY_CHANNEL_META: Record<HistoryChannel, { label: string; short: string }> = {
  studio: { label: 'Studio 控制台', short: 'Studio' },
  feishu: { label: '飞书', short: '飞书' },
  dingtalk: { label: '钉钉', short: '钉钉' },
}

export function conversationChannel(item: AssistantConversationSummary): HistoryChannel {
  return item.imBinding?.kind ?? 'studio'
}

export function conversationWho(item: AssistantConversationSummary): { text: string; title: string } {
  const binding = item.imBinding
  if (!binding) {
    return { text: 'Studio 控制台', title: '网页端 Studio 控制台对话' }
  }
  if (binding.direct) {
    const who = binding.displayName || binding.userId || '未知用户'
    return {
      text: `私聊 · ${who}`,
      title: `私聊用户：${who}${binding.displayName && binding.userId ? `（${binding.userId}）` : ''}`,
    }
  }
  const group = binding.chatName || binding.chatId.slice(-8)
  const speaker = binding.displayName || (binding.userId ? binding.userId.slice(0, 10) : '')
  return {
    text: `群聊 · ${group}${speaker ? ` · ${speaker}` : ''}`,
    title: `群聊：${binding.chatName || binding.chatId}${speaker ? ` / 最近发言：${speaker}` : ''}`,
  }
}

export function formatHistoryTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const diff = Date.now() - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 172_800_000) return '昨天'
  const d = new Date(ms)
  const now = new Date()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return d.getFullYear() === now.getFullYear() ? `${mm}-${dd}` : `${d.getFullYear()}-${mm}-${dd}`
}

export interface AssistantProjectRef {
  name: string
  alias?: string | null
  health: { state: string }
}

export const QUICK_PROMPTS = [
  '排查全部项目状态，看看有没有异常',
  '带我去配置访问密钥并高亮位置',
  '目前有哪些在线执行器节点？',
  '开启 SuperAgent 使用引导',
]

export const THINKING_OPTIONS: Array<{ value: AssistantThinkingLevel; label: string; desc: string }> = [
  { value: 'off', label: '关闭', desc: '不请求推理，兼容所有模型' },
  { value: 'low', label: '低', desc: '轻度思考，响应较快' },
  { value: 'medium', label: '中', desc: '均衡分析，适合多数排查' },
  { value: 'high', label: '高', desc: '深度推理，耗时较长' },
]

export const APPROVAL_MODE_OPTIONS: Array<{
  value: AssistantApprovalMode
  label: string
  chipLabel: string
  desc: string
  danger?: boolean
}> = [
  {
    value: 'ask',
    label: '请求批准',
    chipLabel: '请求批准',
    desc: '每次变更操作都先请求确认',
  },
  {
    value: 'smart',
    label: '帮我批准',
    chipLabel: '帮我批准',
    desc: '仅高危操作、停机和派单请求确认',
  },
  {
    value: 'full',
    label: '完全访问权限',
    chipLabel: '完全访问',
    desc: '自动执行已登记工具（保留安全红线）',
    danger: true,
  },
]

export const CONTEXT_WINDOWS = [32_000, 64_000, 128_000, 200_000]

export const MAX_ATTACHMENTS = 4

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024

export const MAX_TEXT_BYTES = 200 * 1024

export const APPROVAL_ACTION_LABEL: Record<AssistantApproval['action'], string> = {
  project_start: '启动项目',
  project_stop: '停止项目',
  project_restart: '重启项目',
  project_sync_plugins: '同步公共插件',
  task_dispatch: '交接任务到项目',
  studio_operation: 'Studio 管理操作',
}

export const CALLBACK_KIND_LABEL: Record<string, string> = {
  acknowledgement: '已接收',
  reply: '回复',
  artifact: '产物',
  attention: '待确认',
  blocker: '阻塞',
  result: '结果',
}

export const APPROVAL_STATUS_META: Record<AssistantApproval['status'], { label: string; tone: string }> = {
  pending: { label: '待确认', tone: 'attention' },
  approved: { label: '执行中', tone: 'attention' },
  executed: { label: '已执行', tone: 'good' },
  rejected: { label: '已拒绝', tone: 'quiet' },
  failed: { label: '执行失败', tone: 'bad' },
  expired: { label: '已过期', tone: 'quiet' },
}

export const TOOL_STATUS_META: Record<AssistantToolCallRecord['status'], { label: string; tone: string }> = {
  running: { label: '执行中', tone: 'running' },
  ok: { label: '已完成', tone: 'ok' },
  blocked: { label: '已拦截', tone: 'warn' },
  pending_approval: { label: '待审批', tone: 'warn' },
  error: { label: '失败', tone: 'bad' },
}

export const TOOL_LABEL: Record<string, string> = {
  list_projects: '读取项目列表',
  get_project_diagnostics: '诊断项目状态',
  get_project_logs: '读取日志摘要',
  list_hub_nodes: '查询执行器节点',
  get_system_summary: '读取系统概况',
  list_dispatches: '查询任务交接单',
  ui_navigate: '跳转页面',
  ui_switch_tab: '切换标签页',
  ui_highlight: '高亮界面区域',
  ui_start_tour: '启动功能引导',
  ui_prefill_new_project: '预填新建项目表单',
  capture_studio_page: '无头截取 Studio 页面',
  propose_project_service: '提议启停项目',
  propose_sync_plugins: '提议同步插件',
  propose_dispatch_task: '提议交接任务到项目',
  list_providers: '读取模型提供商',
  test_provider_model: '测试模型可用性',
  list_skills: '读取全局技能库',
  get_skill: '查看技能详情',
  list_mcps: '读取全局 MCP 库',
  test_mcp: '测试 MCP 连接',
  list_templates: '读取工作流模板',
  list_plugins: '读取已下载插件',
  propose_save_provider: '提议保存模型提供商',
  propose_remove_provider: '提议删除模型提供商',
  propose_set_default_model: '提议设置默认模型',
  propose_create_skill: '提议创建全局技能',
  propose_save_skill_file: '提议更新技能文件',
  propose_delete_skill: '提议删除全局技能',
  propose_save_mcp: '提议保存 MCP 服务',
  propose_delete_mcp: '提议删除 MCP 服务',
  propose_save_template: '提议保存工作流模板',
  propose_delete_template: '提议删除工作流模板',
  propose_set_studio_source: '提议配置助手来源',
  propose_set_project_model: '提议设置项目模型',
  propose_set_project_alias: '提议修改项目名称',
  fetch_provider_models: '拉取提供商模型列表',
  get_profile_skills: '读取项目技能挂载',
  get_profile_mcps: '读取项目 MCP 挂载',
  get_profile_shared_env: '读取项目共享变量',
  get_project_tickets: '读取项目工单列表',
  get_project_threads: '读取项目触发线程',
  get_project_settings: '读取项目运行配置',
  run_doctor: '执行环境体检诊断',
  search_market_plugins: '搜索插件市场',
  check_plugin_update: '检查插件更新',
  list_identities_summary: '读取机器人身份摘要',
  check_repository: '校验代码仓库连通性',
  get_port_forward_settings: '读取端口转发配置',
  check_studio_updates: '检查 Studio 版本更新',
  propose_save_profile_skills: '提议更新项目技能挂载',
  propose_save_profile_mcps: '提议更新项目 MCP 挂载',
  propose_apply_template: '提议应用工作流模板',
  propose_ticket_action: '提议操作项目工单',
  propose_download_plugin: '提议下载公共插件',
  propose_update_plugin: '提议更新公共插件',
  propose_remove_plugin: '提议移除公共插件',
  propose_set_port_forward: '提议保存端口转发配置',
  list_local_agents: '读取本机智能体 CLI',
  preview_local_agent_config: '预览智能体配置变更',
  read_create_project_job: '查询创建项目进度',
  list_platform_info: '读取运行平台信息',
  list_source_conflicts: '检查配置作用域冲突',
  get_proxy_settings: '读取全局代理设置',
  test_proxy_connection: '测试当前代理连通性',
  get_server_settings: '读取管理台监听配置',
  get_studio_update_status: '读取 Studio 升级状态',
  get_updates_overview: '读取更新与内置运行时信息',
  propose_local_agent_install_or_upgrade: '提议安装或升级智能体 CLI',
  propose_configure_local_agent: '提议配置智能体模型来源',
  propose_uninstall_local_agent: '提议卸载智能体 CLI',
  propose_create_project: '提议创建新项目',
  propose_save_source_allowed: '提议更新来源允许名单',
  propose_save_proxy_settings: '提议保存全局代理设置',
  propose_set_panel_proxy: '提议切换面板反向代理',
  propose_save_server_settings: '提议保存管理台监听配置',
  propose_prune_archive: '提议清理过期归档',
  propose_remove_project: '提议移除项目并归档',
  propose_start_studio_update: '提议启动 Studio 版本升级',
  propose_save_update_config: '提议修改更新源仓库',
  propose_apply_studio_update_restart: '提议重启应用 Studio 更新',
  propose_retry_studio_restore: '提议重试恢复升级前项目',
  list_hub_clients: '读取 Hub 客户端与接入地址',
  check_hub_node_update: '检查远程节点更新',
  get_local_agent_execution_defaults: '读取智能体默认执行参数',
  probe_feishu: '探测飞书机器人连接',
  probe_dingtalk: '探测钉钉机器人连接',
  list_feishu_chats: '读取飞书群列表',
  list_dingtalk_chats: '读取钉钉群列表',
  list_dingtalk_users: '读取钉钉成员列表',
  get_bootstrap_status: '读取运行时初始化状态',
  propose_hub_node_lifecycle: '提议控制远程执行器节点',
  propose_hub_node_self_update: '提议远程节点自更新',
  propose_revoke_hub_client: '提议吊销 Hub 客户端凭据',
  propose_save_local_agent_execution_defaults: '提议保存智能体默认执行参数',
  propose_restore_local_agent: '提议还原智能体 CLI 配置备份',
  propose_start_bootstrap: '提议启动运行时初始化任务',
  get_profile_release_workflow: '读取项目发布流程',
  preview_profile_agent_defaults: '预览项目智能体默认差异',
  get_repository_capabilities: '检测仓库平台能力',
  preview_repository_migration: '预览项目迁移复制项',
  list_profile_executors: '读取可用初始执行器',
  get_mcp: '查看单个 MCP 详情',
  check_skill_conflicts: '检查技能挂载冲突',
  validate_plugin_specs: '校验插件安装规格',
  propose_save_profile_shared_env: '提议更新项目共享变量',
  propose_save_profile_providers: '提议设置项目同步模型提供商',
  propose_sync_profile_agent_defaults: '提议同步智能体默认参数到项目',
  propose_save_feishu_sync_chat: '提议更新飞书同步群',
  propose_save_profile_release_workflow: '提议更新项目发布流程',
  propose_save_profile_source: '提议保存项目消息来源配置',
  propose_skill_mkdir: '提议在技能中新建子目录',
  propose_delete_skill_entry: '提议删除技能内文件或目录',
  propose_import_mcps_json: '提议批量导入 MCP 服务',
  propose_batch_delete_skills: '提议批量删除全局技能',
  propose_batch_delete_mcps: '提议批量删除全局 MCP',
  propose_batch_delete_templates: '提议批量删除工作流模板',
  propose_save_market_indexes: '提议修改插件市场索引源',
}

export const PROJECT_STATE_LABEL: Record<string, string> = {
  ready: '运行中',
  running: '运行中',
  starting: '启动中',
  stopped: '未启动',
  down: '已停止',
  error: '运行异常',
  unknown: '状态未知',
}

export function formatProjectStateLabel(state?: string): string {
  if (!state) return '待检查'
  return PROJECT_STATE_LABEL[state] ?? state
}

export function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(n)
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return ''
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  return `${ms}ms`
}

export function safeLinkUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  if (raw.startsWith('#/') || raw.startsWith('/')) return raw
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return raw
  } catch {
    return undefined
  }
  return undefined
}

export async function fileToAttachment(file: File): Promise<AssistantAttachment> {
  if (file.type.startsWith('image/')) {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      throw new Error(`暂不支持图片格式：${file.type}`)
    }
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error(`图片「${file.name}」超过 2MB 上限`)
    }
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const result = String(reader.result ?? '')
        const comma = result.indexOf(',')
        resolve(comma >= 0 ? result.slice(comma + 1) : result)
      }
      reader.onerror = () => reject(new Error(`读取图片「${file.name}」失败`))
      reader.readAsDataURL(file)
    })
    return {
      id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: file.name || 'image.png',
      mimeType: file.type,
      kind: 'image',
      size: file.size,
      data: base64,
    }
  }

  if (file.size > MAX_TEXT_BYTES) {
    throw new Error(`文本文件「${file.name}」超过 200KB 上限`)
  }
  const text = await file.text()
  return {
    id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: file.name || 'file.txt',
    mimeType: file.type || 'text/plain',
    kind: 'text',
    size: file.size,
    data: text,
  }
}

export function formatArgsPreview(args: Record<string, unknown> | undefined): string {
  if (!args) return ''
  if (typeof args.projectId === 'string') {
    return typeof args.action === 'string' ? `${args.action} · ${args.projectId}` : args.projectId
  }
  if (typeof args.page === 'string') return args.page
  if (typeof args.tab === 'string') return args.tab
  if (typeof args.selector === 'string') return args.selector
  if (typeof args.mode === 'string') return args.mode
  if (typeof args.repo === 'string') return args.repo
  return ''
}

export const STREAM_USER_ID = '__stream_user__'

export const STREAM_ASSISTANT_ID = '__stream_assistant__'

export function toThreadMessageLike(msg: AssistantMessage, streamingId?: string): ThreadMessageLike {
  if (msg.role === 'user') {
    return {
      id: msg.id,
      role: 'user',
      content: [{ type: 'text', text: msg.text }],
      createdAt: new Date(msg.createdAt),
    }
  }
  const parts: Array<
    | { type: 'text'; text: string }
    | {
        type: 'tool-call'
        toolCallId: string
        toolName: string
        args: Record<string, unknown>
        result?: string
        isError?: boolean
      }
  > = []
  for (const call of msg.toolCalls ?? []) {
    parts.push({
      type: 'tool-call',
      toolCallId: call.id,
      toolName: call.name,
      args: (call.args ?? {}) as Record<string, any>,
      ...(call.status !== 'running' ? { result: call.resultPreview ?? call.summary ?? call.status } : {}),
      ...(call.status === 'error' || call.status === 'blocked' ? { isError: true } : {}),
    })
  }
  if (msg.text) {
    parts.push({ type: 'text', text: msg.text })
  }
  return {
    id: msg.id,
    role: 'assistant',
    content: parts as ThreadMessageLike['content'],
    createdAt: new Date(msg.createdAt),
    status:
      streamingId === msg.id
        ? { type: 'running' }
        : msg.error
          ? { type: 'incomplete', reason: 'error', error: msg.error }
          : { type: 'complete', reason: 'stop' },
  }
}
