export type AssistantToolTier = 'read' | 'ui' | 'write'

export type AssistantThinkingLevel = 'off' | 'low' | 'medium' | 'high'

export type AssistantApprovalMode = 'ask' | 'smart' | 'full'

export type AssistantImKind = 'feishu' | 'dingtalk'

export interface AssistantImBinding {
  kind: AssistantImKind
  chatId: string
  chatName?: string
  userId?: string
  displayName?: string
  lastMessageId?: string
  direct: boolean
}

export interface AssistantImCallbackEvents {
  completed: boolean
  failed: boolean
  waiting: boolean
}

export interface AssistantImAgentDefaults {
  modelKey?: string
  thinkingLevel: AssistantThinkingLevel
  contextWindow: number
  autoCompact: boolean
  maxReplyChars: number
  systemPromptAddon?: string
  slashCommandsEnabled: boolean
  allowRemoteApproval: boolean
  approvalTtlMinutes: number
  processingHintSeconds: number
  rateLimitPerMinute: number
  callbackEvents: AssistantImCallbackEvents
}

export interface AssistantImFeishuConfig {
  enabled: boolean
  identityRef: string
  allowUsers: string[]
  allowChats: string[]
  directMessages: boolean
  requireMention?: boolean
  modelKey?: string
  thinkingLevel?: AssistantThinkingLevel
  contextWindow?: number
  autoCompact?: boolean
  systemPromptAddon?: string
}

export interface AssistantAlertSubscriptions {
  /** 接收所有项目系统级告警（如主会话停止/卡死）的群聊或已授权私聊会话 ID。 */
  globalChats: string[]
  /** 仅接收指定项目告警的会话 ID 映射。 */
  projectChats: Record<string, string[]>
}

export interface AssistantImConfig {
  defaults: AssistantImAgentDefaults
  feishu: AssistantImFeishuConfig
  alertSubscriptions?: AssistantAlertSubscriptions
}

export interface AssistantImChannelStatus {
  kind: AssistantImKind
  enabled: boolean
  state: 'disabled' | 'starting' | 'ready' | 'error'
  detail: string
  identityRef: string
  appId?: string | null
  lastEventAt?: string | null
  boundChats: number
}

export interface AssistantAttachment {
  id: string
  name: string
  mimeType: string
  kind: 'image' | 'text'
  size: number
  /** 图片为纯 base64（不含 data: 前缀），文本文件为已脱敏的 UTF-8 内容。 */
  data: string
}

export interface AssistantUsage {
  input: number
  output: number
  totalTokens: number
  contextWindow: number
}

export type AssistantUiAction =
  | { type: 'navigate'; route: string; label?: string }
  | { type: 'switch_tab'; target: 'server-settings' | 'profile-config'; tab: string; projectName?: string }
  | { type: 'highlight'; selector: string; label?: string; description?: string }
  | { type: 'start_tour'; mode: 'studio' | 'superagent' }
  | {
      type: 'prefill_new_project'
      draft: {
        name?: string
        alias?: string
        repo?: string
        branch?: string
        allow?: string
      }
    }

export interface AssistantScreenshotMeta {
  id: string
  url: string
  route: string
  width: number
  height: number
  fullPage: boolean
  size: number
  createdAt: string
}

export interface AssistantToolCallRecord {
  id: string
  name: string
  tier: AssistantToolTier
  args: Record<string, unknown>
  summary?: string
  status: 'running' | 'ok' | 'blocked' | 'pending_approval' | 'error'
  resultPreview?: string
  durationMs?: number
  screenshot?: AssistantScreenshotMeta
}

export type AssistantApprovalAction =
  | 'project_start'
  | 'project_stop'
  | 'project_restart'
  | 'project_sync_plugins'
  | 'task_dispatch'
  | 'studio_operation'

export type AssistantApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'executed'
  | 'failed'
  | 'expired'

export interface AssistantDispatchOrigin {
  kind: string
  ref: string
  userId?: string
  displayName?: string
  replyMessageId?: string
}

export interface AssistantDispatchPayload {
  attachmentSource?: { messageId: string; names: string[]; digest: string }
  title: string
  text: string
  followupOf?: string
  origin?: AssistantDispatchOrigin
}

export interface AssistantDispatchRecord {
  dispatchId: string
  conversationId: string
  projectId: string
  messageId: string
  /** 追问沿用交接单，仅带有本次请求标识的回告可以更新进度。 */
  followUp?: boolean
  title: string
  triggerId?: string
  threadKey?: string
  ticketId?: string
  /** delivered 表示 Studio 已收齐结果；对 IM 的转发由通知队列独立确认。 */
  status: 'queued' | 'filtered' | 'ticket_linked' | 'delivered' | 'failed' | 'gone'
  receiptIds: string[]
  result?: {
    ticketId: string
    reportVersion: string
    messageId: string
    expectedArtifactIds: string[]
    receivedArtifactIds: string[]
  }
  origin?: AssistantDispatchOrigin
  error?: string
  lastEventAt?: string
  createdAt: string
  updatedAt: string
}

export interface AssistantCallbackMeta {
  dispatchId: string
  requestTriggerId?: string
  projectId: string
  ticketId?: string
  kind: string
  reportVersion?: string
  parentMessageId?: string
  studioReceipt?: { received: number; expected: number }
  artifact?: {
    id: string
    fileName: string
    size: number
    url: string
  }
}

export interface AssistantOperationSpec {
  op: string
  label: string
  destructive?: boolean
  summary: Array<{ key: string; value: string }>
  payload: Record<string, unknown>
}

export interface AssistantApproval {
  id: string
  conversationId: string
  action: AssistantApprovalAction
  projectId: string
  projectName?: string
  expectedState?: string
  resultState?: string
  reason: string
  dispatchPayload?: AssistantDispatchPayload
  operation?: AssistantOperationSpec
  status: AssistantApprovalStatus
  shortCode?: string
  createdAt: string
  expiresAt: string
  decidedAt?: string
  resultMessage?: string
}

export interface AssistantMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: string
  thinking?: string
  thinkingDurationMs?: number
  attachments?: AssistantAttachment[]
  usage?: AssistantUsage
  toolCalls?: AssistantToolCallRecord[]
  uiActions?: AssistantUiAction[]
  approvalIds?: string[]
  callback?: AssistantCallbackMeta
  screenshots?: AssistantScreenshotMeta[]
  error?: string
}

export interface AssistantConversationSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  messageCount: number
  pendingApprovals: number
  modelKey?: string
  thinkingLevel?: AssistantThinkingLevel
  approvalMode?: AssistantApprovalMode
  imBinding?: AssistantImBinding
  contextWindow?: number
  autoCompact?: boolean
  contextSummary?: string
  compactedCount?: number
  lastUsage?: AssistantUsage
  activeRun?: { assistantMessageId: string; startedAt: string }
}

export interface AssistantConversation extends AssistantConversationSummary {
  messages: AssistantMessage[]
  approvals: AssistantApproval[]
}

export interface AssistantModelOption {
  provider: string
  displayName: string
  model: string
  api: string
  hasKey: boolean
  isDefault: boolean
}

export interface AssistantModelsResponse {
  models: AssistantModelOption[]
  defaultModelKey: string | null
  warning?: string
}

export interface AssistantAuditEntry {
  at: string
  conversationId: string
  approvalId?: string
  eventId?: string
  kind:
    | 'tool_read'
    | 'tool_ui'
    | 'approval_created'
    | 'approval_approved'
    | 'approval_rejected'
    | 'approval_executed'
    | 'approval_failed'
    | 'tool_blocked'
    | 'context_compacted'
    | 'dispatch_callback'
    | 'system_alert'
  name: string
  projectId?: string
  summary: string
}

export type AssistantSseEvent =
  | { type: 'meta'; conversationId: string; userMessageId: string; assistantMessageId: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; call: AssistantToolCallRecord }
  | { type: 'tool_end'; call: AssistantToolCallRecord }
  | { type: 'ui_action'; action: AssistantUiAction }
  | { type: 'screenshot'; screenshot: AssistantScreenshotMeta }
  | { type: 'approval'; approval: AssistantApproval }
  | { type: 'usage'; usage: AssistantUsage }
  | { type: 'done'; conversation: AssistantConversation }
  | { type: 'error'; message: string }

export const ASSISTANT_NEW_PROJECT_DRAFT_KEY = 'studio-assistant-new-project-draft-v1'
