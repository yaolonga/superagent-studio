import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  type ThreadMessageLike,
  useAuiState,
  useExternalStoreRuntime,
} from '@assistant-ui/react'
import { type CodeHeaderProps, MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import type {
  AssistantApproval,
  AssistantApprovalMode,
  AssistantAttachment,
  AssistantConversation,
  AssistantConversationSummary,
  AssistantDispatchRecord,
  AssistantMessage,
  AssistantModelOption,
  AssistantScreenshotMeta,
  AssistantThinkingLevel,
  AssistantToolCallRecord,
  AssistantUiAction,
  AssistantUsage,
} from '@shared/assistant'
import {
  type ClipboardEvent,
  createContext,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import remarkGfm from 'remark-gfm'
import { client, copyToClipboard } from '../../api/client'
import type { TourMode } from '../FeatureTour'
import { Icon } from '../Icons'
import { SourceIcon } from '../SourceIcon'
import { ModelTreePicker } from './ModelTreePicker'
import { describeUiAction, executeAssistantUiAction } from './ui-actions'

type HistoryChannel = 'studio' | 'feishu' | 'dingtalk'

const HISTORY_CHANNELS: HistoryChannel[] = ['studio', 'feishu', 'dingtalk']
const HISTORY_CHANNEL_META: Record<HistoryChannel, { label: string; short: string }> = {
  studio: { label: 'Studio 控制台', short: 'Studio' },
  feishu: { label: '飞书', short: '飞书' },
  dingtalk: { label: '钉钉', short: '钉钉' },
}

function conversationChannel(item: AssistantConversationSummary): HistoryChannel {
  return item.imBinding?.kind ?? 'studio'
}

function conversationWho(item: AssistantConversationSummary): { text: string; title: string } {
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

function formatHistoryTime(iso: string): string {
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

interface AssistantProjectRef {
  name: string
  alias?: string | null
  health: { state: string }
}

interface AssistantDrawerProps {
  open: boolean
  width: number
  currentRoute: string
  projects?: AssistantProjectRef[]
  onResize(width: number, commit?: boolean): void
  onResizingChange(resizing: boolean): void
  onClose(): void
  onNavigate(hash: string): void
  onStartTour(mode: TourMode): void
  onReloadOverview(): void
  onToast(message: string, err?: boolean): void
}

const QUICK_PROMPTS = [
  '排查全部项目状态，看看有没有异常',
  '带我去配置访问密钥并高亮位置',
  '目前有哪些在线执行器节点？',
  '开启 SuperAgent 使用引导',
]

const THINKING_OPTIONS: Array<{ value: AssistantThinkingLevel; label: string; desc: string }> = [
  { value: 'off', label: '关闭', desc: '不请求推理，兼容所有模型' },
  { value: 'low', label: '低', desc: '轻度思考，响应较快' },
  { value: 'medium', label: '中', desc: '均衡分析，适合多数排查' },
  { value: 'high', label: '高', desc: '深度推理，耗时较长' },
]

const APPROVAL_MODE_OPTIONS: Array<{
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

const CONTEXT_WINDOWS = [32_000, 64_000, 128_000, 200_000]
const MAX_ATTACHMENTS = 4
const MAX_IMAGE_BYTES = 2 * 1024 * 1024
const MAX_TEXT_BYTES = 200 * 1024

const APPROVAL_ACTION_LABEL: Record<AssistantApproval['action'], string> = {
  project_start: '启动项目',
  project_stop: '停止项目',
  project_restart: '重启项目',
  project_sync_plugins: '同步公共插件',
  task_dispatch: '交接任务到项目',
  studio_operation: 'Studio 管理操作',
}

const CALLBACK_KIND_LABEL: Record<string, string> = {
  acknowledgement: '已接收',
  reply: '回复',
  artifact: '产物',
  attention: '待确认',
  blocker: '阻塞',
  result: '结果',
}

const APPROVAL_STATUS_META: Record<AssistantApproval['status'], { label: string; tone: string }> = {
  pending: { label: '待确认', tone: 'attention' },
  approved: { label: '执行中', tone: 'attention' },
  executed: { label: '已执行', tone: 'good' },
  rejected: { label: '已拒绝', tone: 'quiet' },
  failed: { label: '执行失败', tone: 'bad' },
  expired: { label: '已过期', tone: 'quiet' },
}

const TOOL_STATUS_META: Record<AssistantToolCallRecord['status'], { label: string; tone: string }> = {
  running: { label: '执行中', tone: 'running' },
  ok: { label: '已完成', tone: 'ok' },
  blocked: { label: '已拦截', tone: 'warn' },
  pending_approval: { label: '待审批', tone: 'warn' },
  error: { label: '失败', tone: 'bad' },
}

const TOOL_LABEL: Record<string, string> = {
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

const PROJECT_STATE_LABEL: Record<string, string> = {
  ready: '运行中',
  running: '运行中',
  starting: '启动中',
  stopped: '未启动',
  down: '已停止',
  error: '运行异常',
  unknown: '状态未知',
}

function formatProjectStateLabel(state?: string): string {
  if (!state) return '待检查'
  return PROJECT_STATE_LABEL[state] ?? state
}

interface AssistantViewContextValue {
  messagesById: Map<string, AssistantMessage>
  approvalsById: Map<string, AssistantApproval>
  toolRecordsById: Map<string, AssistantToolCallRecord>
  projectsById: Map<string, AssistantProjectRef>
  decidingId: string | null
  enablingProjectId: string | null
  streaming: boolean
  streamingAssistantId?: string
  onDecideApproval(id: string, decision: 'approve' | 'reject'): void
  onEnableStudioSource(projectId: string): void
  onOpenProjectTickets(projectId: string): void
  onResendUser(message: AssistantMessage): void
  onRegenerateAssistant(assistantMessageId: string): void
  onCopyText(text: string): void
}

const AssistantViewContext = createContext<AssistantViewContextValue>({
  messagesById: new Map(),
  approvalsById: new Map(),
  toolRecordsById: new Map(),
  projectsById: new Map(),
  decidingId: null,
  enablingProjectId: null,
  streaming: false,
  onDecideApproval: () => {},
  onEnableStudioSource: () => {},
  onOpenProjectTickets: () => {},
  onResendUser: () => {},
  onRegenerateAssistant: () => {},
  onCopyText: () => {},
})

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(n)
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

function formatDuration(ms?: number): string {
  if (ms === undefined) return ''
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  return `${ms}ms`
}

function safeLinkUrl(raw: string | undefined): string | undefined {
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

async function fileToAttachment(file: File): Promise<AssistantAttachment> {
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

function MarkdownCodeHeader({ language, code }: CodeHeaderProps) {
  const [copied, setCopied] = useState(false)
  const handleCopy = () => {
    void copyToClipboard(code).then((ok) => {
      if (!ok) return
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }
  return (
    <div className="studio-aui-code-head">
      <span>{language || 'text'}</span>
      <button type="button" onClick={handleCopy} aria-label="复制代码">
        <Icon name={copied ? 'check' : 'copy'} size={12} />
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  )
}

const MARKDOWN_COMPONENTS = {
  CodeHeader: MarkdownCodeHeader,
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
    const safe = safeLinkUrl(href)
    if (!safe) return <span>{children}</span>
    const internal = safe.startsWith('#/')
    return (
      <a href={safe} target={internal ? undefined : '_blank'} rel={internal ? undefined : 'noreferrer noopener'}>
        {children}
      </a>
    )
  },
}

function AssistantMarkdownText() {
  return (
    <MarkdownTextPrimitive
      className="studio-aui-md"
      remarkPlugins={[remarkGfm]}
      components={MARKDOWN_COMPONENTS}
    />
  )
}

function formatArgsPreview(args: Record<string, unknown> | undefined): string {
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

function ThinkingBlock({
  text,
  durationMs,
  active,
}: {
  text: string
  durationMs?: number
  active: boolean
}) {
  const [expanded, setExpanded] = useState(active)
  useEffect(() => {
    if (active) setExpanded(true)
    else setExpanded(false)
  }, [active])

  return (
    <div className="studio-codex-tool-group is-single">
      <div className="studio-codex-tool-row" data-expanded={expanded}>
        <button
          type="button"
          className="studio-codex-tool-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="studio-codex-tool-glyph" aria-hidden="true">
            {active ? <span className="studio-aui-tool-spin" /> : <Icon name="brain" size={12} />}
          </span>
          <span className="studio-codex-tool-name">{active ? '正在思考…' : '思考过程'}</span>
          <span className="studio-aui-tool-spacer" />
          {!active && durationMs !== undefined ? (
            <span className="studio-codex-tool-time">{formatDuration(durationMs)}</span>
          ) : null}
          <span className="studio-codex-tool-caret" aria-hidden="true">
            <Icon name="caret" size={11} />
          </span>
        </button>
        {expanded ? <div className="studio-codex-think-body">{text}</div> : null}
      </div>
    </div>
  )
}

function ToolCallItemRow({ call }: { call: AssistantToolCallRecord }) {
  const [expanded, setExpanded] = useState(false)
  const status = call.status
  const meta = TOOL_STATUS_META[status]
  const label = call.summary || TOOL_LABEL[call.name] || call.name
  const preview = formatArgsPreview(call.args)
  const outputText = call.resultPreview ?? ''
  const hasDetail = Object.keys(call.args ?? {}).length > 0 || Boolean(outputText)

  return (
    <div className={`studio-codex-tool-row is-${meta.tone}`} data-expanded={expanded}>
      <button
        type="button"
        className="studio-codex-tool-btn"
        disabled={!hasDetail}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="studio-codex-tool-glyph" aria-hidden="true">
          {status === 'running' ? (
            <span className="studio-aui-tool-spin" />
          ) : status === 'ok' ? (
            <Icon name="check" size={12} />
          ) : status === 'pending_approval' ? (
            <Icon name="doctor" size={12} />
          ) : (
            <Icon name="close" size={12} />
          )}
        </span>
        <span className="studio-codex-tool-name">{label}</span>
        {preview ? <code className="studio-codex-tool-arg">{preview}</code> : null}
        <span className="studio-aui-tool-spacer" />
        {status === 'pending_approval' || status === 'blocked' || status === 'error' ? (
          <span className={`studio-codex-tool-flag is-${meta.tone}`}>{meta.label}</span>
        ) : null}
        {call.durationMs !== undefined ? (
          <span className="studio-codex-tool-time">{formatDuration(call.durationMs)}</span>
        ) : null}
        {hasDetail ? (
          <span className="studio-codex-tool-caret" aria-hidden="true">
            <Icon name="caret" size={11} />
          </span>
        ) : null}
      </button>

      {expanded && hasDetail ? (
        <div className="studio-codex-tool-detail">
          {Object.keys(call.args ?? {}).length > 0 ? (
            <div className="studio-aui-tool-section">
              <span className="studio-aui-tool-sec-label">参数</span>
              <pre>{JSON.stringify(call.args, null, 2)}</pre>
            </div>
          ) : null}
          {outputText ? (
            <div className="studio-aui-tool-section">
              <span className="studio-aui-tool-sec-label">
                {status === 'blocked' || status === 'pending_approval' ? '审批 / 拦截说明' : '返回结果'}
              </span>
              <pre>{outputText}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function ToolTraceGroup({ calls }: { calls: AssistantToolCallRecord[] }) {
  const runningCall = calls.find((call) => call.status === 'running')
  const [groupOpen, setGroupOpen] = useState(false)

  if (calls.length === 1) {
    return (
      <div className="studio-codex-tool-group is-single">
        <ToolCallItemRow call={calls[0]!} />
      </div>
    )
  }

  const totalMs = calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0)
  const pendingCount = calls.filter((call) => call.status === 'pending_approval').length
  const issueCount = calls.filter((call) => call.status === 'error' || call.status === 'blocked').length
  const summaryText = runningCall
    ? `正在执行 ${runningCall.summary || TOOL_LABEL[runningCall.name] || runningCall.name}（${calls.filter((c) => c.status !== 'running').length}/${calls.length}）`
    : `已执行 ${calls.length} 项操作${pendingCount ? ` · ${pendingCount} 项待审批` : ''}${issueCount ? ` · ${issueCount} 项异常` : ''}`

  return (
    <div className="studio-codex-tool-group" data-expanded={groupOpen}>
      <button
        type="button"
        className="studio-codex-tool-summary"
        aria-expanded={groupOpen}
        onClick={() => setGroupOpen((prev) => !prev)}
      >
        <span className="studio-codex-tool-glyph" aria-hidden="true">
          {runningCall ? (
            <span className="studio-aui-tool-spin" />
          ) : (
            <Icon name="terminal" size={12} />
          )}
        </span>
        <span className="studio-codex-tool-summary-text">{summaryText}</span>
        <span className="studio-aui-tool-spacer" />
        {!runningCall && totalMs > 0 ? (
          <span className="studio-codex-tool-time">{formatDuration(totalMs)}</span>
        ) : null}
        <span className="studio-codex-tool-caret" aria-hidden="true">
          <Icon name="caret" size={11} />
        </span>
      </button>
      {groupOpen ? (
        <div className="studio-codex-tool-list">
          {calls.map((call) => (
            <ToolCallItemRow key={call.id} call={call} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function UserMessageView() {
  const messageId = useAuiState((state) => state.message.id)
  const { messagesById, streaming, onResendUser, onCopyText } = useContext(AssistantViewContext)
  const original = messagesById.get(messageId)
  const attachments = original?.attachments ?? []

  return (
    <MessagePrimitive.Root className="studio-codex-msg is-user">
      {attachments.length ? (
        <div className="studio-codex-msg-atts">
          {attachments.map((att) =>
            att.kind === 'image' ? (
              <img
                key={att.id}
                src={`data:${att.mimeType};base64,${att.data}`}
                alt={att.name}
                title={att.name}
                className="studio-codex-att-img"
              />
            ) : (
              <span key={att.id} className="studio-codex-att-chip" title={att.name}>
                <Icon name="file" size={11} />
                <span>{att.name}</span>
              </span>
            ),
          )}
        </div>
      ) : null}
      <div className="studio-codex-user-bubble">
        <MessagePrimitive.Parts />
      </div>
      {original && messageId !== STREAM_USER_ID ? (
        <div className="studio-codex-msg-actions">
          <button
            type="button"
            title="复制"
            aria-label="复制消息"
            onClick={() => onCopyText(original.text)}
          >
            <Icon name="copy" size={12} />
          </button>
          <button
            type="button"
            title="重发这条消息"
            aria-label="重发消息"
            disabled={streaming}
            onClick={() => onResendUser(original)}
          >
            <Icon name="refresh" size={12} />
          </button>
        </div>
      ) : null}
    </MessagePrimitive.Root>
  )
}

function AssistantMessageView() {
  const messageId = useAuiState((state) => state.message.id)
  const isRunning = useAuiState((state) => state.message.status?.type === 'running')
  const hasContent = useAuiState((state) => state.message.content.length > 0)
  const {
    messagesById,
    approvalsById,
    projectsById,
    decidingId,
    enablingProjectId,
    streaming,
    streamingAssistantId,
    onDecideApproval,
    onEnableStudioSource,
    onOpenProjectTickets,
    onRegenerateAssistant,
    onCopyText,
  } = useContext(AssistantViewContext)

  const original = messagesById.get(messageId)
  const thinkingActive = Boolean(original?.thinking && streamingAssistantId === messageId && !original.text)
  const callback = original?.callback
  const artifactUrl = safeLinkUrl(callback?.artifact?.url)
  const [downloadingArtifact, setDownloadingArtifact] = useState(false)
  const [artifactError, setArtifactError] = useState('')
  const downloadArtifact = async () => {
    if (!artifactUrl || !callback?.artifact) return
    setArtifactError('')
    setDownloadingArtifact(true)
    try {
      const response = await fetch(artifactUrl, {
        headers: { 'x-orchestrator-request': '1' },
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({} as { error?: string }))
        throw new Error(body.error || `HTTP ${response.status}`)
      }
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = callback.artifact.fileName
      link.click()
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
    } catch (error) {
      setArtifactError(error instanceof Error ? error.message : String(error))
    } finally {
      setDownloadingArtifact(false)
    }
  }
  const resolveProjectLabel = (projectId: string, fallback?: string) => {
    const found = projectsById.get(projectId)
    return found?.alias || fallback || projectId
  }

  return (
    <MessagePrimitive.Root className="studio-codex-msg is-assistant">
      <div className="studio-codex-assistant-body">
        {callback ? (
          <div className="studio-assistant-callback">
            <div className="studio-assistant-callback-meta">
              <span className="studio-assistant-callback-tag">{CALLBACK_KIND_LABEL[callback.kind] ?? callback.kind}</span>
              <span title={callback.projectId}>{resolveProjectLabel(callback.projectId)}</span>
              {callback.ticketId ? <code className="is-mono">#{callback.ticketId}</code> : null}
              <span className="studio-aui-tool-spacer" />
              <button
                type="button"
                className="studio-assistant-callback-link"
                onClick={() => onOpenProjectTickets(callback.projectId)}
              >
                查看工单
              </button>
            </div>
            <MessagePrimitive.Parts
              components={{
                Text: AssistantMarkdownText,
                tools: {
                  Fallback: () => null,
                },
              }}
            />
            {callback.artifact && artifactUrl ? (
              <>
                <button
                  type="button"
                  className="studio-assistant-callback-artifact"
                  disabled={downloadingArtifact}
                  onClick={() => void downloadArtifact()}
                >
                  <Icon name="file" size={12} />
                  <span>{callback.artifact.fileName}</span>
                  <span className="studio-codex-tool-time">{formatBytes(callback.artifact.size)}</span>
                </button>
                {artifactError ? (
                  <p role="alert" className="studio-assistant-error">下载失败：{artifactError}</p>
                ) : null}
              </>
            ) : null}
          </div>
        ) : (
          <>
            {original?.thinking ? (
              <ThinkingBlock
                text={original.thinking}
                durationMs={original.thinkingDurationMs}
                active={thinkingActive}
              />
            ) : null}

            {original?.toolCalls?.length ? (
              <ToolTraceGroup calls={original.toolCalls} />
            ) : null}

            <MessagePrimitive.Parts
              components={{
                Text: AssistantMarkdownText,
                tools: {
                  Fallback: () => null,
                },
              }}
            />
          </>
        )}

        {isRunning && !hasContent && !original?.thinking ? (
          <div className="studio-codex-thinking-line">
            <span className="studio-aui-tool-spin" />
            <span>正在处理…</span>
          </div>
        ) : null}

        {original?.uiActions?.length ? (
          <div className="studio-assistant-ui-tags">
            {original.uiActions.map((action, idx) => (
              <span key={idx}>{describeUiAction(action)}</span>
            ))}
          </div>
        ) : null}

        {original?.screenshots?.length ? (
          <div className="studio-assistant-screenshots">
            {original.screenshots.map((shot) => (
              <a
                key={shot.id}
                href={shot.url}
                target="_blank"
                rel="noopener noreferrer"
                className="studio-assistant-shot-card"
                title={`在新标签查看原图（${shot.route} · ${shot.width}×${shot.height}）`}
              >
                <img src={shot.url} alt={`页面截图 ${shot.route}`} loading="lazy" />
                <div className="studio-assistant-shot-meta">
                  <span className="mono">{shot.route}</span>
                  <span>
                    {shot.width}×{shot.height} · {Math.max(1, Math.round(shot.size / 1024))} KB
                  </span>
                </div>
              </a>
            ))}
          </div>
        ) : null}

        {(original?.approvalIds ?? []).map((id) => {
          const approval = approvalsById.get(id)
          if (!approval) return null
          const meta = APPROVAL_STATUS_META[approval.status]
          const displayName = resolveProjectLabel(approval.projectId, approval.projectName)
          const liveState = projectsById.get(approval.projectId)?.health.state
          const beforeState = approval.expectedState
          const afterState = approval.status === 'pending' ? undefined : (liveState || approval.resultState)
          const isGlobalOp = approval.projectId === 'global'
          const title = approval.operation?.label || APPROVAL_ACTION_LABEL[approval.action]
          const isDestructive = Boolean(approval.operation?.destructive)
          return (
            <div key={approval.id} className="studio-assistant-approval">
              <div className="studio-assistant-approval-head">
                <strong>{title}</strong>
                <div className="row" style={{ gap: 6 }}>
                  {approval.shortCode && approval.status === 'pending' ? (
                    <span className="studio-res-pill mono" title="在 IM 中可回复：确认 短码">
                      {approval.shortCode}
                    </span>
                  ) : null}
                  <span className="studio-status" data-tone={meta.tone}>
                    {meta.label}
                  </span>
                </div>
              </div>
              <dl>
                <div>
                  <dt>{isGlobalOp ? '作用范围' : '项目'}</dt>
                  <dd title={isGlobalOp ? undefined : approval.projectId}>{displayName}</dd>
                </div>
                {!isGlobalOp && (beforeState || afterState) ? (
                  <div>
                    <dt>{approval.status === 'pending' ? '当前状态' : afterState ? '状态变化' : '执行前'}</dt>
                    <dd>
                      {approval.status === 'pending'
                        ? formatProjectStateLabel(liveState || beforeState)
                        : afterState && beforeState && afterState !== beforeState
                          ? `${formatProjectStateLabel(beforeState)} → ${formatProjectStateLabel(afterState)}`
                          : formatProjectStateLabel(afterState || beforeState)}
                    </dd>
                  </div>
                ) : null}
                {(approval.operation?.summary ?? []).map((row, idx) => (
                  <div key={`${row.key}-${idx}`}>
                    <dt>{row.key}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
                <div>
                  <dt>原因</dt>
                  <dd>{approval.reason}</dd>
                </div>
                {approval.dispatchPayload?.title ? (
                  <div>
                    <dt>任务标题</dt>
                    <dd>{approval.dispatchPayload.title}</dd>
                  </div>
                ) : null}
                {approval.dispatchPayload?.text ? (
                  <div>
                    <dt>交接内容</dt>
                    <dd className="studio-assistant-dispatch-preview">{approval.dispatchPayload.text}</dd>
                  </div>
                ) : null}
              </dl>
              {approval.resultMessage ? (
                <p className="studio-assistant-approval-result">{approval.resultMessage}</p>
              ) : null}
              {approval.status === 'failed'
                && approval.action === 'task_dispatch'
                && approval.resultMessage?.includes('Studio 助手') ? (
                <div className="studio-assistant-approval-actions">
                  <button
                    type="button"
                    className="sm"
                    disabled={enablingProjectId === approval.projectId}
                    onClick={() => onEnableStudioSource(approval.projectId)}
                  >
                    {enablingProjectId === approval.projectId ? '正在启用…' : '启用 Studio 助手来源'}
                  </button>
                </div>
              ) : null}
              {approval.status === 'pending' ? (
                <div className="studio-assistant-approval-actions">
                  <button
                    type="button"
                    className="sm"
                    disabled={decidingId === approval.id}
                    onClick={() => onDecideApproval(approval.id, 'reject')}
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    className={isDestructive ? 'sm danger' : 'sm primary'}
                    disabled={decidingId === approval.id}
                    onClick={() => onDecideApproval(approval.id, 'approve')}
                  >
                    {decidingId === approval.id ? '执行中…' : isDestructive ? '确认删除' : '确认执行'}
                  </button>
                </div>
              ) : null}
            </div>
          )
        })}

        {original && !isRunning && original.text ? (
          <div className="studio-codex-msg-actions">
            <button
              type="button"
              title="复制回答"
              aria-label="复制回答"
              onClick={() => onCopyText(original.text)}
            >
              <Icon name="copy" size={12} />
            </button>
            <button
              type="button"
              title="重新生成"
              aria-label="重新生成"
              disabled={streaming}
              onClick={() => onRegenerateAssistant(original.id)}
            >
              <Icon name="refresh" size={12} />
            </button>
            {original.usage ? (
              <span className="studio-codex-usage-mini">
                {formatTokens(original.usage.totalTokens)} tok
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </MessagePrimitive.Root>
  )
}

const STREAM_USER_ID = '__stream_user__'
const STREAM_ASSISTANT_ID = '__stream_assistant__'

function toThreadMessageLike(msg: AssistantMessage, streamingId?: string): ThreadMessageLike {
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

export function AssistantDrawer({
  open,
  width,
  currentRoute,
  projects = [],
  onResize,
  onResizingChange,
  onClose,
  onNavigate,
  onStartTour,
  onReloadOverview,
  onToast,
}: AssistantDrawerProps) {
  const [models, setModels] = useState<AssistantModelOption[]>([])
  const [modelWarning, setModelWarning] = useState('')
  const [modelKey, setModelKey] = useState('')
  const [thinkingLevel, setThinkingLevel] = useState<AssistantThinkingLevel>(() => {
    try {
      const saved = localStorage.getItem('studio-assistant-thinking')
      if (saved === 'off' || saved === 'low' || saved === 'medium' || saved === 'high') return saved
    } catch {
      /* ignore */
    }
    return 'off'
  })
  const [approvalMode, setApprovalMode] = useState<AssistantApprovalMode>(() => {
    try {
      const saved = localStorage.getItem('studio-assistant-approval-mode')
      if (saved === 'ask' || saved === 'smart' || saved === 'full') return saved
    } catch {
      /* ignore */
    }
    return 'ask'
  })
  const [approvalMenuOpen, setApprovalMenuOpen] = useState(false)
  const [contextWindow, setContextWindow] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('studio-assistant-ctx'))
      if (CONTEXT_WINDOWS.includes(saved)) return saved
    } catch {
      /* ignore */
    }
    return 128_000
  })
  const [autoCompact, setAutoCompact] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('studio-assistant-autocompact')
      return saved === null ? true : saved === '1'
    } catch {
      return true
    }
  })
  const [thinkMenuOpen, setThinkMenuOpen] = useState(false)
  const [conversations, setConversations] = useState<AssistantConversationSummary[]>([])
  const [active, setActive] = useState<AssistantConversation | null>(null)
  const [streaming, setStreaming] = useState(false)
  const [pendingUserText, setPendingUserText] = useState('')
  const [pendingUserAttachments, setPendingUserAttachments] = useState<AssistantAttachment[]>([])
  const [streamThinking, setStreamThinking] = useState('')
  const [streamText, setStreamText] = useState('')
  const [streamTools, setStreamTools] = useState<AssistantToolCallRecord[]>([])
  const [streamUiActions, setStreamUiActions] = useState<AssistantUiAction[]>([])
  const [streamScreenshots, setStreamScreenshots] = useState<AssistantScreenshotMeta[]>([])
  const [liveUsage, setLiveUsage] = useState<AssistantUsage | null>(null)
  const [draftAttachments, setDraftAttachments] = useState<AssistantAttachment[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [decidingId, setDecidingId] = useState<string | null>(null)
  const [enablingProjectId, setEnablingProjectId] = useState<string | null>(null)
  const [dispatches, setDispatches] = useState<AssistantDispatchRecord[]>([])
  const [compacting, setCompacting] = useState(false)
  const [ctxMenuOpen, setCtxMenuOpen] = useState(false)
  const [error, setError] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const [historyFilter, setHistoryFilter] = useState<'all' | HistoryChannel>('all')

  const historyCounts = useMemo(() => {
    const counts: Record<HistoryChannel, number> = { studio: 0, feishu: 0, dingtalk: 0 }
    for (const item of conversations) counts[conversationChannel(item)] += 1
    return counts
  }, [conversations])

  const historyFilterTabs = useMemo<Array<'all' | HistoryChannel>>(() => {
    const tabs: Array<'all' | HistoryChannel> = ['all', 'studio', 'feishu']
    if (historyCounts.dingtalk > 0 || historyFilter === 'dingtalk') tabs.push('dingtalk')
    return tabs
  }, [historyCounts.dingtalk, historyFilter])

  const historyGroups = useMemo(() => {
    const ordered = historyFilter === 'all' ? HISTORY_CHANNELS : [historyFilter]
    return ordered
      .map((kind) => ({
        kind,
        items: conversations.filter((item) => conversationChannel(item) === kind),
      }))
      .filter((group) => group.items.length > 0)
  }, [conversations, historyFilter])

  const fileInputRef = useRef<HTMLInputElement>(null)
  const approvalTriggerRef = useRef<HTMLButtonElement>(null)
  const approvalMenuRef = useRef<HTMLDivElement>(null)
  const thinkTriggerRef = useRef<HTMLButtonElement>(null)
  const thinkMenuRef = useRef<HTMLDivElement>(null)
  const ctxTriggerRef = useRef<HTMLButtonElement>(null)
  const ctxMenuRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const activeRef = useRef<AssistantConversation | null>(null)
  activeRef.current = active
  const initializedRef = useRef(false)

  const refreshLists = useCallback(async () => {
    const [modelsRes, convRes] = await Promise.all([
      client.assistantModels(),
      client.assistantConversations(),
    ])
    setModels(modelsRes.models)
    setModelWarning(modelsRes.warning ?? '')
    setModelKey((prev) => prev || modelsRes.defaultModelKey || '')
    setConversations(convRes.conversations)
    return convRes.conversations
  }, [])

  // 当面板打开且当前会话是 IM 会话或包含待审批项时，定期静默同步远端状态（飞书审批/过期/新消息）。
  const activeId = active?.id ?? null
  const activeShouldPoll = Boolean(
    open && active && !streaming && (active.imBinding || active.approvals.some((a) => a.status === 'pending')),
  )
  useEffect(() => {
    if (!activeId || !activeShouldPoll) return
    let alive = true
    const sync = async () => {
      if (!alive || document.visibilityState !== 'visible') return
      try {
        const fresh = await client.assistantConversation(activeId)
        if (!alive) return
        const prev = activeRef.current
        if (!prev || prev.id !== fresh.id) return
        const approvalSig = (c: AssistantConversation) => c.approvals.map((a) => `${a.id}:${a.status}`).join(',')
        if (
          fresh.updatedAt !== prev.updatedAt
          || fresh.messages.length !== prev.messages.length
          || approvalSig(fresh) !== approvalSig(prev)
        ) {
          setActive(fresh)
          void refreshLists().catch(() => {})
        }
      } catch {
        /* ignore transient poll error */
      }
    }
    const timer = window.setInterval(() => { void sync() }, 4_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [activeId, activeShouldPoll, refreshLists])

  useEffect(() => {
    if (initializedRef.current) return
    initializedRef.current = true
    let alive = true
    setError('')
    void refreshLists()
      .then(async (list) => {
        if (!alive) return
        if (list.length > 0) {
          const first = await client.assistantConversation(list[0]!.id)
          if (alive) {
            setActive(first)
            if (first.modelKey) setModelKey(first.modelKey)
            if (first.thinkingLevel) setThinkingLevel(first.thinkingLevel)
            if (first.approvalMode) setApprovalMode(first.approvalMode)
            if (first.contextWindow) setContextWindow(first.contextWindow)
          }
        }
      })
      .catch((reason) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => {
      alive = false
    }
  }, [refreshLists])

  // 如果刷新页面后发现服务端仍有后台 run 在跑，轮询直至完成拉取最终结果。
  const serverActiveRun = active?.activeRun && !streaming ? active.id : null
  useEffect(() => {
    if (!serverActiveRun) return
    const timer = window.setInterval(() => {
      void client
        .assistantConversation(serverActiveRun)
        .then((next) => {
          setActive(next)
          if (!next.activeRun) void refreshLists().catch(() => {})
        })
        .catch(() => {})
    }, 1500)
    return () => clearInterval(timer)
  }, [serverActiveRun, refreshLists])

  // 当会话存在进行中的跨项目交接单且面板打开时，轻量化轮询以接收异步回推。
  const activeConversationId = active?.id ?? null
  useEffect(() => {
    if (!open || !activeConversationId) return
    let cancelled = false
    void client
      .assistantDispatches(activeConversationId)
      .then((res) => {
        if (!cancelled) setDispatches(res.dispatches)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, activeConversationId, active?.messages.length])

  const hasActiveDispatch = dispatches.some(
    (item) => item.status === 'queued' || item.status === 'ticket_linked',
  )
  useEffect(() => {
    if (!open || !activeConversationId || !hasActiveDispatch || streaming) return
    const timer = window.setInterval(() => {
      void Promise.all([
        client.assistantConversation(activeConversationId),
        client.assistantDispatches(activeConversationId),
      ])
        .then(([conv, dispRes]) => {
          setActive((prev) => {
            if (!prev || prev.id !== conv.id) return prev
            return prev.updatedAt === conv.updatedAt && prev.messages.length === conv.messages.length
              ? prev
              : conv
          })
          setDispatches(dispRes.dispatches)
        })
        .catch(() => {})
    }, 5000)
    return () => clearInterval(timer)
  }, [open, activeConversationId, hasActiveDispatch, streaming])

  useEffect(() => {
    if (!ctxMenuOpen && !thinkMenuOpen && !approvalMenuOpen && !showHistory) return
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node
      if (ctxMenuOpen && !ctxTriggerRef.current?.contains(target) && !ctxMenuRef.current?.contains(target)) {
        setCtxMenuOpen(false)
      }
      if (thinkMenuOpen && !thinkTriggerRef.current?.contains(target) && !thinkMenuRef.current?.contains(target)) {
        setThinkMenuOpen(false)
      }
      if (approvalMenuOpen && !approvalTriggerRef.current?.contains(target) && !approvalMenuRef.current?.contains(target)) {
        setApprovalMenuOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (ctxMenuOpen || thinkMenuOpen || approvalMenuOpen) {
          setCtxMenuOpen(false)
          setThinkMenuOpen(false)
          setApprovalMenuOpen(false)
          return
        }
        setShowHistory(false)
      }
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [ctxMenuOpen, thinkMenuOpen, approvalMenuOpen, showHistory])

  const changeApprovalMode = (mode: AssistantApprovalMode) => {
    setApprovalMode(mode)
    setApprovalMenuOpen(false)
    try {
      localStorage.setItem('studio-assistant-approval-mode', mode)
    } catch {
      /* ignore */
    }
  }

  const changeThinkingLevel = (level: AssistantThinkingLevel) => {
    setThinkingLevel(level)
    setThinkMenuOpen(false)
    try {
      localStorage.setItem('studio-assistant-thinking', level)
    } catch {
      /* ignore */
    }
  }

  const toggleAutoCompact = () => {
    setAutoCompact((prev) => {
      const next = !prev
      try {
        localStorage.setItem('studio-assistant-autocompact', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  }

  const changeContextWindow = (size: number) => {
    setContextWindow(size)
    try {
      localStorage.setItem('studio-assistant-ctx', String(size))
    } catch {
      /* ignore */
    }
  }

  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      const incoming = Array.from(files)
      if (!incoming.length) return
      const remaining = MAX_ATTACHMENTS - draftAttachments.length
      if (remaining <= 0) {
        onToast(`单次最多添加 ${MAX_ATTACHMENTS} 个附件`, true)
        return
      }
      const next: AssistantAttachment[] = []
      for (const file of incoming.slice(0, remaining)) {
        try {
          next.push(await fileToAttachment(file))
        } catch (reason) {
          onToast(reason instanceof Error ? reason.message : String(reason), true)
        }
      }
      if (next.length) setDraftAttachments((prev) => [...prev, ...next])
    },
    [draftAttachments.length, onToast],
  )

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData?.files ?? [])
    if (!items.length) return
    event.preventDefault()
    void addFiles(items)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    if (event.dataTransfer?.files?.length) {
      void addFiles(event.dataTransfer.files)
    }
  }

  const openConversation = async (id: string) => {
    if (streaming) return
    setError('')
    setShowHistory(false)
    try {
      const conv = await client.assistantConversation(id)
      setActive(conv)
      if (conv.modelKey) setModelKey(conv.modelKey)
      if (conv.thinkingLevel) setThinkingLevel(conv.thinkingLevel)
      if (conv.approvalMode) setApprovalMode(conv.approvalMode)
      if (conv.contextWindow) setContextWindow(conv.contextWindow)
      setLiveUsage(conv.lastUsage ?? null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const createNewConversation = async () => {
    if (streaming) return
    setError('')
    setShowHistory(false)
    setLiveUsage(null)
    setDraftAttachments([])
    try {
      const conv = await client.createAssistantConversation('新对话', modelKey || undefined)
      setActive(conv)
      setConversations((prev) => [conv, ...prev])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const removeConversation = async (id: string) => {
    try {
      await client.deleteAssistantConversation(id)
      setConversations((prev) => prev.filter((item) => item.id !== id))
      if (active?.id === id) setActive(null)
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    }
  }

  const sendMessage = useCallback(
    async (
      rawText: string,
      opts?: { attachments?: AssistantAttachment[]; truncateFromMessageId?: string },
    ) => {
      const atts = opts?.attachments ?? draftAttachments
      const message = rawText.trim() || (atts.length ? '请分析上传的附件。' : '')
      if (!message || streaming) return
      if (!models.length) {
        setError('尚未配置可用模型提供商，请先前往「资源 → 模型」添加并配置 API Key。')
        return
      }
      setError('')
      setStreaming(true)
      setPendingUserText(message)
      setPendingUserAttachments(atts)
      if (!opts?.attachments) setDraftAttachments([])
      setStreamThinking('')
      setStreamText('')
      setStreamTools([])
      setStreamUiActions([])
      setStreamScreenshots([])

      let conversation = activeRef.current
      try {
        if (!conversation) {
          conversation = await client.createAssistantConversation('新对话', modelKey || undefined)
          setActive(conversation)
        }
        if (opts?.truncateFromMessageId) {
          const idx = conversation.messages.findIndex((m) => m.id === opts.truncateFromMessageId)
          if (idx >= 0) {
            setActive({
              ...conversation,
              messages: conversation.messages.slice(0, idx),
            })
          }
        }
        const controller = new AbortController()
        abortRef.current = controller

        await client.streamAssistantChat(
          conversation.id,
          {
            message,
            modelKey: modelKey || undefined,
            thinkingLevel,
            approvalMode,
            contextWindow,
            autoCompact,
            attachments: atts.length ? atts : undefined,
            truncateFromMessageId: opts?.truncateFromMessageId,
            currentRoute,
          },
          (event) => {
            switch (event.type) {
              case 'thinking_delta':
                setStreamThinking((prev) => prev + event.delta)
                break
              case 'text_delta':
                setStreamText((prev) => prev + event.delta)
                break
              case 'tool_start':
                setStreamTools((prev) => [...prev, event.call])
                break
              case 'tool_end':
                setStreamTools((prev) => {
                  const idx = prev.findIndex((item) => item.id === event.call.id)
                  if (idx === -1) return [...prev, event.call]
                  const next = [...prev]
                  next[idx] = event.call
                  return next
                })
                break
              case 'ui_action':
                setStreamUiActions((prev) => [...prev, event.action])
                executeAssistantUiAction(event.action, {
                  navigate: onNavigate,
                  startTour: onStartTour,
                  onToast,
                })
                break
              case 'screenshot':
                setStreamScreenshots((prev) => [...prev, event.screenshot])
                break
              case 'approval':
                setActive((prev) =>
                  prev
                    ? {
                        ...prev,
                        approvals: prev.approvals.some((a) => a.id === event.approval.id)
                          ? prev.approvals
                          : [...prev.approvals, event.approval],
                      }
                    : prev,
                )
                break
              case 'usage':
                setLiveUsage(event.usage)
                break
              case 'done':
                setActive(event.conversation)
                if (event.conversation.lastUsage) setLiveUsage(event.conversation.lastUsage)
                void refreshLists().catch(() => {})
                break
              case 'error':
                setError(event.message)
                break
            }
          },
          controller.signal,
        )
      } catch (reason) {
        if ((reason as Error)?.name !== 'AbortError') {
          setError(reason instanceof Error ? reason.message : String(reason))
        }
      } finally {
        abortRef.current = null
        setStreaming(false)
        setPendingUserText('')
        setPendingUserAttachments([])
        setStreamThinking('')
        setStreamText('')
        setStreamTools([])
        setStreamUiActions([])
        setStreamScreenshots([])
      }
    },
    [
      approvalMode,
      autoCompact,
      contextWindow,
      currentRoute,
      draftAttachments,
      modelKey,
      models.length,
      onNavigate,
      onStartTour,
      onToast,
      refreshLists,
      streaming,
      thinkingLevel,
    ],
  )

  const handleStop = useCallback(async () => {
    const convId = activeRef.current?.id
    if (convId) {
      await client.stopAssistantRun(convId).catch(() => {})
    }
    abortRef.current?.abort()
  }, [])

  const handleCompact = async () => {
    if (!active || compacting || streaming) return
    setCompacting(true)
    setError('')
    try {
      const updated = await client.compactAssistantConversation(active.id, modelKey || undefined)
      setActive(updated)
      setLiveUsage(updated.lastUsage ?? null)
      setCtxMenuOpen(false)
      onToast('已压缩历史上下文，后续对话将基于摘要继续')
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : String(reason), true)
    } finally {
      setCompacting(false)
    }
  }

  const handleResendUser = useCallback(
    (msg: AssistantMessage) => {
      if (streaming) return
      void sendMessage(msg.text, {
        attachments: msg.attachments ?? [],
        truncateFromMessageId: msg.id,
      })
    },
    [sendMessage, streaming],
  )

  const handleRegenerateAssistant = useCallback(
    (assistantMessageId: string) => {
      if (streaming || !active) return
      const idx = active.messages.findIndex((item) => item.id === assistantMessageId)
      if (idx <= 0) return
      const prevUser = [...active.messages.slice(0, idx)].reverse().find((item) => item.role === 'user')
      if (!prevUser) return
      void sendMessage(prevUser.text, {
        attachments: prevUser.attachments ?? [],
        truncateFromMessageId: prevUser.id,
      })
    },
    [active, sendMessage, streaming],
  )

  const handleCopyText = useCallback(
    (text: string) => {
      void copyToClipboard(text).then((ok) => onToast(ok ? '已复制' : '复制失败', !ok))
    },
    [onToast],
  )

  const handleDecideApproval = useCallback(
    async (approvalId: string, decision: 'approve' | 'reject') => {
      if (decidingId) return
      setDecidingId(approvalId)
      setError('')
      try {
        const result = await client.decideAssistantApproval(approvalId, decision)
        setActive(result.conversation)
        void refreshLists().catch(() => {})
        if (result.approval.action === 'task_dispatch' && result.conversation.id) {
          void client.assistantDispatches(result.conversation.id)
            .then((res) => setDispatches(res.dispatches))
            .catch(() => {})
        }
        if (decision === 'approve') onReloadOverview()
        onToast(
          result.approval.resultMessage || (decision === 'approve' ? '操作已执行' : '已拒绝该操作'),
          result.approval.status === 'failed',
        )
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setDecidingId(null)
      }
    },
    [decidingId, onReloadOverview, onToast, refreshLists],
  )

  const handleEnableStudioSource = useCallback(
    async (projectId: string) => {
      if (enablingProjectId) return
      setEnablingProjectId(projectId)
      try {
        const res = await client.enableStudioSource(projectId)
        onToast(res.message, false)
      } catch (reason) {
        onToast(reason instanceof Error ? reason.message : String(reason), true)
      } finally {
        setEnablingProjectId(null)
      }
    },
    [enablingProjectId, onToast],
  )

  const handleOpenProjectTickets = useCallback(
    (projectId: string) => {
      onNavigate(`#/p/${encodeURIComponent(projectId)}/tickets`)
    },
    [onNavigate],
  )

  const displayMessages = useMemo<AssistantMessage[]>(() => {
    const base = [...(active?.messages ?? [])]
    if (pendingUserText) {
      base.push({
        id: STREAM_USER_ID,
        role: 'user',
        text: pendingUserText,
        createdAt: new Date().toISOString(),
        ...(pendingUserAttachments.length ? { attachments: pendingUserAttachments } : {}),
      })
      base.push({
        id: STREAM_ASSISTANT_ID,
        role: 'assistant',
        text: streamText,
        createdAt: new Date().toISOString(),
        ...(streamThinking ? { thinking: streamThinking } : {}),
        ...(streamTools.length ? { toolCalls: streamTools } : {}),
        ...(streamUiActions.length ? { uiActions: streamUiActions } : {}),
        ...(streamScreenshots.length ? { screenshots: streamScreenshots } : {}),
      })
    }
    return base
  }, [
    active?.messages,
    pendingUserAttachments,
    pendingUserText,
    streamText,
    streamThinking,
    streamTools,
    streamUiActions,
    streamScreenshots,
  ])

  const viewContextValue = useMemo<AssistantViewContextValue>(() => {
    const messagesById = new Map<string, AssistantMessage>()
    const toolRecordsById = new Map<string, AssistantToolCallRecord>()
    for (const msg of displayMessages) {
      messagesById.set(msg.id, msg)
      for (const call of msg.toolCalls ?? []) toolRecordsById.set(call.id, call)
    }
    const approvalsById = new Map((active?.approvals ?? []).map((item) => [item.id, item]))
    const projectsById = new Map(projects.map((item) => [item.name, item]))
    return {
      messagesById,
      approvalsById,
      toolRecordsById,
      projectsById,
      decidingId,
      enablingProjectId,
      streaming: streaming || Boolean(active?.activeRun),
      streamingAssistantId: pendingUserText ? STREAM_ASSISTANT_ID : undefined,
      onDecideApproval: (id, decision) => {
        void handleDecideApproval(id, decision)
      },
      onEnableStudioSource: (projectId) => {
        void handleEnableStudioSource(projectId)
      },
      onOpenProjectTickets: handleOpenProjectTickets,
      onResendUser: handleResendUser,
      onRegenerateAssistant: handleRegenerateAssistant,
      onCopyText: handleCopyText,
    }
  }, [
    active?.activeRun,
    active?.approvals,
    decidingId,
    displayMessages,
    enablingProjectId,
    handleCopyText,
    handleDecideApproval,
    handleEnableStudioSource,
    handleOpenProjectTickets,
    handleRegenerateAssistant,
    handleResendUser,
    pendingUserText,
    projects,
    streaming,
  ])

  const convertMessage = useCallback(
    (msg: AssistantMessage) => toThreadMessageLike(msg, pendingUserText ? STREAM_ASSISTANT_ID : undefined),
    [pendingUserText],
  )

  const isBusy = streaming || Boolean(active?.activeRun)
  const runtime = useExternalStoreRuntime<AssistantMessage>({
    messages: displayMessages,
    isRunning: isBusy,
    isSendDisabled: !models.length,
    convertMessage,
    onNew: async (append) => {
      const text = append.content
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
      await sendMessage(text)
    },
    onCancel: async () => {
      await handleStop()
    },
  })

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    onResizingChange(true)
    const startX = event.clientX
    const startWidth = width
    const onMove = (moveEvent: PointerEvent) => {
      onResize(startWidth + (startX - moveEvent.clientX), false)
    }
    const onUp = (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      onResizingChange(false)
      onResize(startWidth + (startX - upEvent.clientX), true)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const usage = liveUsage ?? active?.lastUsage
  const usedTokens = usage?.totalTokens ?? 0
  const usagePct = Math.min(100, Math.round((usedTokens / Math.max(1, contextWindow)) * 100))
  const ctxRect = ctxTriggerRef.current?.getBoundingClientRect()
  const thinkRect = thinkTriggerRef.current?.getBoundingClientRect()
  const activeThinking = THINKING_OPTIONS.find((o) => o.value === thinkingLevel) ?? THINKING_OPTIONS[0]!
  const activeApprovalMode = APPROVAL_MODE_OPTIONS.find((o) => o.value === approvalMode) ?? APPROVAL_MODE_OPTIONS[0]!
  const approvalRect = approvalMenuOpen && approvalTriggerRef.current
    ? approvalTriggerRef.current.getBoundingClientRect()
    : null

  return (
    <aside className="studio-assistant-dock" hidden={!open} aria-label="Studio 全局助手">
      <div
        className="studio-assistant-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整助手面板宽度"
        tabIndex={0}
        onPointerDown={startResize}
        onDoubleClick={() => onResize(420, true)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') onResize(width + 24, true)
          if (event.key === 'ArrowRight') onResize(width - 24, true)
        }}
      />
      <div className="studio-assistant-panel">
        <header className="studio-assistant-head">
          <div className="studio-assistant-title">
            <span className="studio-assistant-title-icon">
              <SourceIcon id={active?.imBinding?.kind ?? 'studio'} size={15} />
            </span>
            <h2 title={active?.title || 'Studio 助手'}>
              {active?.title && active.title !== '新对话' ? active.title : 'Studio 助手'}
            </h2>
            {isBusy ? <span className="studio-codex-live-dot" title="后台运行中" /> : null}
          </div>
          <div className="studio-assistant-head-actions">
            <button
              type="button"
              className="studio-icon-action"
              title="历史会话"
              aria-label="历史会话"
              aria-pressed={showHistory}
              onClick={() => {
                setShowHistory((prev) => {
                  const next = !prev
                  if (next) void refreshLists().catch(() => {})
                  return next
                })
              }}
            >
              <Icon name="history" size={15} />
            </button>
            <button
              type="button"
              className="studio-icon-action"
              title="新建对话"
              aria-label="新建对话"
              disabled={isBusy}
              onClick={() => void createNewConversation()}
            >
              <Icon name="plus" size={15} />
            </button>
            <button
              type="button"
              className="studio-icon-action"
              title="收起面板（后台继续运行）"
              aria-label="收起助手"
              onClick={() => onClose()}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        </header>

        <div className="studio-assistant-body">
          {showHistory ? (
            <div className="studio-assistant-history" role="dialog" aria-label="历史会话">
              <div className="studio-assistant-history-head">
                <span className="studio-hist-head-label">
                  <Icon name="history" size={15} />
                  历史会话
                  <span className="studio-hist-count">{conversations.length}</span>
                </span>
                <button
                  type="button"
                  className="studio-hist-close"
                  title="关闭历史会话（返回对话）"
                  aria-label="关闭历史会话"
                  onClick={() => setShowHistory(false)}
                >
                  <Icon name="close" size={15} />
                </button>
              </div>
              {conversations.length ? (
                <>
                  <div className="studio-hist-filters" role="tablist" aria-label="按来源筛选会话">
                    {historyFilterTabs.map((tabKey) => {
                      const count = tabKey === 'all' ? conversations.length : historyCounts[tabKey]
                      const selected = historyFilter === tabKey
                      return (
                        <button
                          key={tabKey}
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          className={`studio-hist-filter${selected ? ' is-active' : ''}`}
                          onClick={() => setHistoryFilter(tabKey)}
                        >
                          {tabKey !== 'all' ? <SourceIcon id={tabKey} size={14} /> : null}
                          <span>{tabKey === 'all' ? '全部' : HISTORY_CHANNEL_META[tabKey].short}</span>
                          <span className="studio-hist-filter-count">{count}</span>
                        </button>
                      )
                    })}
                  </div>
                  <div className="studio-hist-scroll">
                    {historyGroups.length ? (
                      <div className="studio-hist-groups">
                        {historyGroups.map((group) => (
                          <section key={group.kind} className="studio-hist-group">
                            {historyFilter === 'all' ? (
                              <div className="studio-hist-group-head">
                                <SourceIcon id={group.kind} size={14} />
                                <span>{HISTORY_CHANNEL_META[group.kind].label}</span>
                                <span className="studio-hist-filter-count">{group.items.length}</span>
                              </div>
                            ) : null}
                            <ul>
                              {group.items.map((item) => {
                                const kind = conversationChannel(item)
                                const who = conversationWho(item)
                                const displayTitle = item.title?.trim() || '未命名会话'
                                const relTime = formatHistoryTime(item.updatedAt)
                                return (
                                  <li
                                    key={item.id}
                                    className={`studio-hist-row${active?.id === item.id ? ' is-active' : ''}`}
                                  >
                                    <button
                                      type="button"
                                      className="studio-assistant-history-item"
                                      onClick={() => void openConversation(item.id)}
                                    >
                                      <span className={`studio-hist-icon-box is-${kind}`} aria-hidden="true">
                                        <SourceIcon id={kind} size={16} />
                                      </span>
                                      <span className="studio-hist-body">
                                        <span className="studio-hist-title-row">
                                          <strong title={displayTitle}>{displayTitle}</strong>
                                          {relTime ? (
                                            <time dateTime={item.updatedAt}>{relTime}</time>
                                          ) : null}
                                        </span>
                                        <span className="studio-hist-who" title={who.title}>
                                          {who.text}
                                        </span>
                                        <span className="studio-hist-meta">
                                          <span>{item.messageCount} 条消息</span>
                                          {item.activeRun ? (
                                            <span className="studio-hist-badge is-live">
                                              <span className="studio-codex-live-dot" />
                                              生成中
                                            </span>
                                          ) : null}
                                          {item.pendingApprovals > 0 ? (
                                            <span className="studio-hist-badge is-warn">
                                              {item.pendingApprovals} 待确认
                                            </span>
                                          ) : null}
                                        </span>
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      className="studio-hist-delete"
                                      title="删除会话"
                                      aria-label={`删除会话 ${displayTitle}`}
                                      onClick={() => void removeConversation(item.id)}
                                    >
                                      <Icon name="trash" size={15} />
                                    </button>
                                  </li>
                                )
                              })}
                            </ul>
                          </section>
                        ))}
                      </div>
                    ) : (
                      <p className="studio-hist-empty">当前来源暂无历史会话</p>
                    )}
                  </div>
                </>
              ) : (
                <div className="studio-hist-scroll">
                  <p className="studio-hist-empty">暂无历史会话</p>
                </div>
              )}
            </div>
          ) : null}

        <AssistantViewContext.Provider value={viewContextValue}>
          <AssistantRuntimeProvider runtime={runtime}>
            <ThreadPrimitive.Root className="studio-aui-thread">
              <ThreadPrimitive.Viewport className="studio-aui-viewport">
                {modelWarning ? (
                  <div className="studio-assistant-notice">
                    <span>{modelWarning}</span>
                    <button type="button" className="sm" onClick={() => onNavigate('#/g/models')}>
                      前往模型配置
                    </button>
                  </div>
                ) : null}

                {active?.contextSummary ? (
                  <details className="studio-codex-summary">
                    <summary>已压缩 {active.compactedCount ?? 0} 条早期消息 · 查看摘要</summary>
                    <p>{active.contextSummary}</p>
                  </details>
                ) : null}

                <ThreadPrimitive.Empty>
                  <div className="studio-assistant-empty">
                    <span className="studio-empty-state-icon">
                      <Icon name="sparkles" size={19} />
                    </span>
                    <strong>跨项目诊断、操作与界面协同</strong>
                    <p>只读查询、页面跳转与高亮指引自动执行；启停或插件同步需点击确认卡执行。</p>
                    <div className="studio-assistant-chips">
                      {QUICK_PROMPTS.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          disabled={isBusy || !models.length}
                          onClick={() => void sendMessage(prompt)}
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                </ThreadPrimitive.Empty>

                <ThreadPrimitive.Messages
                  components={{
                    UserMessage: UserMessageView,
                    AssistantMessage: AssistantMessageView,
                  }}
                />

                {serverActiveRun ? (
                  <div className="studio-codex-thinking-line">
                    <span className="studio-aui-tool-spin" />
                    <span>后台仍在生成回复，完成后将自动同步…</span>
                  </div>
                ) : null}

                {error ? (
                  <p role="alert" className="studio-assistant-error">
                    {error}
                  </p>
                ) : null}
              </ThreadPrimitive.Viewport>

              <ThreadPrimitive.ScrollToBottom className="studio-aui-scroll-btn" aria-label="回到底部">
                <Icon name="caret" size={14} />
              </ThreadPrimitive.ScrollToBottom>

              <div
                className="studio-aui-composer-wrap"
                onDragOver={(event) => {
                  event.preventDefault()
                  setDragOver(true)
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  hidden
                  multiple
                  accept="image/png,image/jpeg,image/webp,image/gif,.txt,.md,.json,.yml,.yaml,.log,.ts,.tsx,.js,.jsx,.css,.sh,.ps1,.csv,.xml"
                  onChange={(event) => {
                    if (event.target.files) void addFiles(event.target.files)
                    event.target.value = ''
                  }}
                />

                <ComposerPrimitive.Root className={`studio-aui-composer${dragOver ? ' is-dragover' : ''}`}>
                  {draftAttachments.length ? (
                    <div className="studio-codex-draft-atts">
                      {draftAttachments.map((att) => (
                        <span key={att.id} className="studio-codex-att-chip">
                          {att.kind === 'image' ? (
                            <img src={`data:${att.mimeType};base64,${att.data}`} alt={att.name} />
                          ) : (
                            <Icon name="file" size={11} />
                          )}
                          <span className="studio-codex-att-name" title={`${att.name} (${formatBytes(att.size)})`}>
                            {att.name}
                          </span>
                          <button
                            type="button"
                            aria-label={`移除 ${att.name}`}
                            onClick={() =>
                              setDraftAttachments((prev) => prev.filter((item) => item.id !== att.id))
                            }
                          >
                            <Icon name="close" size={10} />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <ComposerPrimitive.Input
                    className="studio-aui-input"
                    rows={1}
                    maxRows={6}
                    placeholder="输入指令，支持拖拽或粘贴截图…"
                    onPaste={handlePaste}
                  />

                  <div className="studio-aui-composer-bar">
                    <div className="studio-codex-bar-left">
                      <ModelTreePicker
                        models={models}
                        value={modelKey}
                        disabled={isBusy}
                        onChange={setModelKey}
                      />
                      <button
                        ref={approvalTriggerRef}
                        type="button"
                        className={`studio-codex-chip studio-approval-trigger${approvalMode === 'smart' ? ' is-active' : approvalMode === 'full' ? ' is-full' : ''}`}
                        aria-haspopup="listbox"
                        aria-expanded={approvalMenuOpen}
                        title={`审批模式：${activeApprovalMode.label} — ${activeApprovalMode.desc}`}
                        disabled={isBusy}
                        onClick={() => {
                          setCtxMenuOpen(false)
                          setThinkMenuOpen(false)
                          setApprovalMenuOpen((prev) => !prev)
                        }}
                      >
                        <Icon name="doctor" size={12} />
                        <span>{activeApprovalMode.chipLabel}</span>
                        <Icon name="caret" size={10} />
                      </button>
                      <button
                        ref={thinkTriggerRef}
                        type="button"
                        className={`studio-codex-chip studio-think-trigger${thinkingLevel !== 'off' ? ' is-active' : ''}`}
                        aria-haspopup="listbox"
                        aria-expanded={thinkMenuOpen}
                        title="选择思考程度（需模型支持推理）"
                        disabled={isBusy}
                        onClick={() => {
                          setCtxMenuOpen(false)
                          setApprovalMenuOpen(false)
                          setThinkMenuOpen((prev) => !prev)
                        }}
                      >
                        <Icon name="brain" size={12} />
                        <span>{thinkingLevel === 'off' ? '思考' : activeThinking.label}</span>
                        <Icon name="caret" size={10} />
                      </button>
                      <button
                        type="button"
                        className={`studio-codex-chip${usagePct >= 75 ? ' is-warn' : ''}`}
                        ref={ctxTriggerRef}
                        title={`上下文：${formatTokens(usedTokens)} / ${formatTokens(contextWindow)}`}
                        onClick={() => {
                          setThinkMenuOpen(false)
                          setApprovalMenuOpen(false)
                          setCtxMenuOpen((prev) => !prev)
                        }}
                      >
                        <span>{usagePct}%</span>
                      </button>
                      <button
                        type="button"
                        className="studio-codex-icon-btn"
                        title="上传文件或图片（最多 4 个）"
                        aria-label="上传附件"
                        disabled={isBusy || draftAttachments.length >= MAX_ATTACHMENTS}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <Icon name="paperclip" size={14} />
                      </button>
                    </div>

                    {isBusy ? (
                      <button
                        type="button"
                        className="studio-aui-send-btn is-stop"
                        aria-label="停止生成"
                        title="停止生成"
                        onClick={() => void handleStop()}
                      >
                        <Icon name="stop" size={12} />
                      </button>
                    ) : (
                      <ComposerPrimitive.Send
                        className="studio-aui-send-btn"
                        aria-label="发送"
                        title="发送（Enter）"
                      >
                        <Icon name="arrowUp" size={14} />
                      </ComposerPrimitive.Send>
                    )}
                  </div>
                </ComposerPrimitive.Root>

                {ctxMenuOpen && ctxRect
                  ? createPortal(
                      <div
                        ref={ctxMenuRef}
                        className="studio-codex-ctx-pop"
                        style={{
                          left: Math.max(10, Math.min(ctxRect.left, window.innerWidth - 252)),
                          bottom: window.innerHeight - ctxRect.top + 8,
                        }}
                      >
                        <div className="studio-codex-ctx-head">
                          <strong>上下文窗口</strong>
                          <span>
                            {formatTokens(usedTokens)} / {formatTokens(contextWindow)}
                          </span>
                        </div>
                        <div className="studio-codex-ctx-meter">
                          <span style={{ width: `${usagePct}%` }} data-warn={usagePct >= 75} />
                        </div>
                        <div className="studio-codex-ctx-sizes">
                          {CONTEXT_WINDOWS.map((size) => (
                            <button
                              key={size}
                              type="button"
                              aria-pressed={contextWindow === size}
                              onClick={() => changeContextWindow(size)}
                            >
                              {formatTokens(size)}
                            </button>
                          ))}
                        </div>
                        <label className="studio-codex-ctx-toggle">
                          <span>自动压缩（≥ 80% 触发）</span>
                          <input
                            type="checkbox"
                            checked={autoCompact}
                            onChange={toggleAutoCompact}
                          />
                        </label>
                        <button
                          type="button"
                          className="sm studio-codex-ctx-compact"
                          disabled={
                            !active ||
                            compacting ||
                            isBusy ||
                            active.messages.length - (active.compactedCount ?? 0) <= 4
                          }
                          onClick={() => void handleCompact()}
                        >
                          <Icon name="compress" size={13} />
                          {compacting ? '压缩中…' : '立即压缩上下文'}
                        </button>
                      </div>,
                      document.body,
                    )
                  : null}
                {approvalMenuOpen && approvalRect
                  ? createPortal(
                      <div
                        ref={approvalMenuRef}
                        className="studio-codex-approval-pop"
                        role="listbox"
                        aria-label="选择审批模式"
                        style={{
                          left: Math.max(10, Math.min(approvalRect.left, window.innerWidth - 324)),
                          bottom: window.innerHeight - approvalRect.top + 8,
                        }}
                      >
                        <div className="studio-codex-approval-head">应如何批准助手操作？</div>
                        {APPROVAL_MODE_OPTIONS.map((opt) => {
                          const selected = opt.value === approvalMode
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={`studio-codex-think-opt${opt.danger ? ' is-danger' : ''}${selected ? ' is-selected' : ''}`}
                              onClick={() => changeApprovalMode(opt.value)}
                            >
                              <div>
                                <strong>{opt.label}</strong>
                                <small>{opt.desc}</small>
                              </div>
                              {selected ? <Icon name="check" size={13} /> : null}
                            </button>
                          )
                        })}
                      </div>,
                      document.body,
                    )
                  : null}
                {thinkMenuOpen && thinkRect
                  ? createPortal(
                      <div
                        ref={thinkMenuRef}
                        className="studio-codex-think-pop"
                        role="listbox"
                        aria-label="选择思考程度"
                        style={{
                          left: Math.max(10, Math.min(thinkRect.left, window.innerWidth - 220)),
                          bottom: window.innerHeight - thinkRect.top + 8,
                        }}
                      >
                        {THINKING_OPTIONS.map((opt) => {
                          const selected = opt.value === thinkingLevel
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={`studio-codex-think-opt${selected ? ' is-selected' : ''}`}
                              onClick={() => changeThinkingLevel(opt.value)}
                            >
                              <div>
                                <strong>{opt.label}</strong>
                                <small>{opt.desc}</small>
                              </div>
                              {selected ? <Icon name="check" size={13} /> : null}
                            </button>
                          )
                        })}
                      </div>,
                      document.body,
                    )
                  : null}
              </div>
            </ThreadPrimitive.Root>
          </AssistantRuntimeProvider>
        </AssistantViewContext.Provider>
        </div>
      </div>
    </aside>
  )
}
