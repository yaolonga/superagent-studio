import { randomInt, randomUUID } from 'node:crypto'
import type {
  AssistantApproval,
  AssistantConversation,
  AssistantDispatchRecord,
  AssistantImConfig,
  AssistantImKind,
  AssistantSseEvent,
} from '../../../../shared/assistant.js'
import type { ExecutionHub } from '../../execution-hub/hub.js'
import { decideAssistantApproval, runAssistantChat } from '../runner.js'
import { type AssistantStore, redactSecrets, truncateText } from '../store.js'
import type { AssistantImConfigStore } from './config.js'
import type { GlobalImChannel, NormalizedImMessage } from './types.js'

const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MAX_SEEN_MESSAGES = 500
const HIGH_RISK_OPS = new Set([
  'studio_update_start',
  'studio_update_restart',
  'project_remove',
  'archive_prune',
  'proxy_save',
  'server_settings_save',
  'hub_client_revoke',
  'hub_node_self_update',
])

export type ImShortCodeCommand =
  | { decision: 'approve'; code: string }
  | { decision: 'reject'; code: string }

export function parseImShortCodeCommand(rawText: string): ImShortCodeCommand | null {
  const cleaned = rawText
    .replace(/@\S+\s*/g, '')
    .trim()
  const approveMatch = /^(?:确认|批准|通过|同意|approve)\s+([A-Za-z0-9]{4,8})$/i.exec(cleaned)
  if (approveMatch) {
    return { decision: 'approve', code: approveMatch[1]!.toUpperCase() }
  }
  const rejectMatch = /^(?:取消|拒绝|放弃|cancel|reject)\s+([A-Za-z0-9]{4,8})$/i.exec(cleaned)
  if (rejectMatch) {
    return { decision: 'reject', code: rejectMatch[1]!.toUpperCase() }
  }
  return null
}

export function isImApprovalAllowed(approval: AssistantApproval): { allowed: boolean; reason?: string } {
  if (approval.operation?.destructive) {
    return {
      allowed: false,
      reason: `「${approval.operation.label}」属于高危操作，请前往 Studio 网页端确认审批（审批单 ${approval.id}）。`,
    }
  }
  if (approval.operation?.op && HIGH_RISK_OPS.has(approval.operation.op)) {
    return {
      allowed: false,
      reason: `「${approval.operation.label}」涉及系统关键变更，请前往 Studio 网页端确认审批（审批单 ${approval.id}）。`,
    }
  }
  return { allowed: true }
}

function generateShortCode(existing: Set<string>): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = ''
    for (let i = 0; i < 4; i++) {
      code += SHORT_CODE_ALPHABET[randomInt(SHORT_CODE_ALPHABET.length)]
    }
    if (!existing.has(code)) return code
  }
  return randomUUID().slice(0, 4).toUpperCase()
}

function formatApprovalPrompt(approval: AssistantApproval): string {
  const target = approval.projectName || approval.projectId
  const label = approval.operation?.label
    || (approval.action === 'task_dispatch'
      ? '交接任务到项目'
      : approval.action === 'project_start'
        ? '启动项目'
        : approval.action === 'project_stop'
          ? '停止项目'
          : approval.action === 'project_restart'
            ? '重启项目'
            : approval.action === 'project_sync_plugins'
              ? '同步公共插件'
              : 'Studio 管理操作')
  const check = isImApprovalAllowed(approval)
  const lines = [
    `【待确认操作】${label} · ${target}`,
    `原因：${approval.reason}`,
  ]
  if (approval.dispatchPayload?.title) {
    lines.push(`任务标题：${approval.dispatchPayload.title}`)
  }
  if (approval.operation?.summary?.length) {
    for (const item of approval.operation.summary.slice(0, 5)) {
      lines.push(`${item.key}：${item.value}`)
    }
  }
  if (!check.allowed) {
    lines.push(`⚠️ ${check.reason}`)
  } else if (approval.shortCode) {
    lines.push(`回复「确认 ${approval.shortCode}」执行，或回复「取消 ${approval.shortCode}」放弃（30 分钟内有效）。`)
  }
  return lines.join('\n')
}

export interface GlobalImRouterDeps {
  assistantStore: AssistantStore
  configStore: AssistantImConfigStore
  getHub(): ExecutionHub | null
  getChannel(kind: AssistantImKind): GlobalImChannel | undefined
  runChat?: typeof runAssistantChat
  decideApproval?: typeof decideAssistantApproval
}

export class GlobalImRouter {
  private readonly seenMessageIds = new Set<string>()
  private readonly seenQueue: string[] = []
  private readonly warnedChats = new Set<string>()
  private readonly chains = new Map<string, Promise<void>>()

  constructor(private readonly deps: GlobalImRouterDeps) {}

  private rememberMessage(key: string): boolean {
    if (this.seenMessageIds.has(key)) return false
    this.seenMessageIds.add(key)
    this.seenQueue.push(key)
    while (this.seenQueue.length > MAX_SEEN_MESSAGES) {
      const oldest = this.seenQueue.shift()!
      this.seenMessageIds.delete(oldest)
    }
    return true
  }

  private getChannelConfig(config: AssistantImConfig, kind: AssistantImKind) {
    if (kind === 'feishu') return config.feishu
    return null
  }

  private ensureConversation(msg: NormalizedImMessage): AssistantConversation {
    const existingBinding = this.deps.configStore.getBinding(msg.kind, msg.chatId)
    let conv = existingBinding ? this.deps.assistantStore.getConversation(existingBinding.conversationId) : null
    const cfg = this.getChannelConfig(this.deps.configStore.readConfig(), msg.kind)
    if (!conv) {
      const prefix = msg.kind === 'feishu' ? '飞书' : '钉钉'
      const title = `${prefix} · ${msg.direct ? (msg.senderName || msg.senderId.slice(0, 10)) : msg.chatId.slice(-8)}`
      conv = this.deps.assistantStore.createConversation(title, cfg?.modelKey)
    }
    conv.imBinding = {
      kind: msg.kind,
      chatId: msg.chatId,
      userId: msg.senderId,
      ...(msg.senderName ? { displayName: msg.senderName } : {}),
      lastMessageId: msg.messageId,
      direct: msg.direct,
    }
    // IM 会话始终锁定请求批准模式，绝不继承网页端完全访问权限。
    conv.approvalMode = 'ask'
    this.deps.assistantStore.saveConversation(conv)
    this.deps.configStore.saveBinding({
      kind: msg.kind,
      chatId: msg.chatId,
      conversationId: conv.id,
      lastMessageId: msg.messageId,
      lastUserId: msg.senderId,
      direct: msg.direct,
    })
    return conv
  }

  handleInbound(msg: NormalizedImMessage): Promise<void> {
    const key = `${msg.kind}:${msg.chatId}`
    const prev = this.chains.get(key) ?? Promise.resolve()
    const next = prev
      .then(() => this.processInbound(msg))
      .catch((error) => {
        console.error(`[assistant-im:${msg.kind}] 处理消息失败：`, error instanceof Error ? error.message : error)
      })
    this.chains.set(key, next)
    return next
  }

  private async processInbound(msg: NormalizedImMessage): Promise<void> {
    const dedupKey = `${msg.kind}:${msg.messageId}`
    if (!this.rememberMessage(dedupKey)) return

    const config = this.deps.configStore.readConfig()
    const cfg = this.getChannelConfig(config, msg.kind)
    if (!cfg?.enabled) return

    const channel = this.deps.getChannel(msg.kind)
    if (!channel) return

    if (msg.direct && !cfg.directMessages) return
    if (!msg.direct && (!msg.mentioned || !cfg.allowChats.includes(msg.chatId))) return

    if (!cfg.allowUsers.length) {
      const warnKey = `${msg.kind}:empty:${msg.chatId}`
      if (!this.warnedChats.has(warnKey)) {
        this.warnedChats.add(warnKey)
        await channel.sendText(
          { chatId: msg.chatId, replyMessageId: msg.messageId },
          '全局助手 IM 接入尚未配置允许用户白名单，请在 Studio「服务器配置 → 助手 IM 接入」添加允许用户 ID 后再试。',
          `im-empty-${msg.messageId}`,
        )
      }
      return
    }
    if (!cfg.allowUsers.includes(msg.senderId)) {
      this.deps.assistantStore.appendAudit({
        conversationId: 'im-blocked',
        kind: 'tool_blocked',
        name: `im:${msg.kind}`,
        summary: `拒绝未授权用户 ${msg.senderId} 在 ${msg.chatId} 调用全局助手`,
      })
      return
    }

    const cleanText = msg.text.replace(/@\S+\s*/g, '').trim()
    if (!cleanText) return

    const conv = this.ensureConversation(msg)
    const cmd = parseImShortCodeCommand(cleanText)
    if (cmd) {
      await this.handleShortCodeCommand(channel, conv, msg, cmd)
      return
    }

    const newPendingApprovals: AssistantApproval[] = []
    let finalError: string | null = null
    const runChat = this.deps.runChat ?? runAssistantChat

    try {
      const updated = await runChat({
        conversationId: conv.id,
        userText: cleanText,
        modelKey: cfg.modelKey || conv.modelKey,
        thinkingLevel: cfg.thinkingLevel ?? conv.thinkingLevel ?? 'off',
        approvalMode: 'ask',
        forceApprovalMode: 'ask',
        store: this.deps.assistantStore,
        hub: this.deps.getHub(),
        emit: (event: AssistantSseEvent) => {
          if (event.type === 'approval' && event.approval.status === 'pending') {
            newPendingApprovals.push(event.approval)
          } else if (event.type === 'error') {
            finalError = event.message
          }
        },
      })

      const lastAssistant = [...updated.messages].reverse().find((m) => m.role === 'assistant')
      const replyParts: string[] = []
      if (lastAssistant?.text?.trim()) {
        replyParts.push(lastAssistant.text.trim())
      } else if (finalError) {
        replyParts.push(`处理失败：${finalError}`)
      } else {
        replyParts.push('已完成处理。')
      }

      if (newPendingApprovals.length > 0) {
        const existingCodes = new Set(
          updated.approvals.map((a) => a.shortCode).filter((c): c is string => Boolean(c)),
        )
        for (const pending of newPendingApprovals) {
          const code = generateShortCode(existingCodes)
          existingCodes.add(code)
          const saved = this.deps.assistantStore.updateApproval(updated.id, pending.id, { shortCode: code })
          replyParts.push(`\n${formatApprovalPrompt(saved)}`)
        }
      }

      const body = truncateText(redactSecrets(replyParts.join('\n')), 3800)
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        body,
        `im-reply-${msg.messageId}`,
      )
    } catch (error) {
      const errText = redactSecrets(error instanceof Error ? error.message : String(error))
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        `处理消息时出错：${truncateText(errText, 500)}`,
        `im-err-${msg.messageId}`,
      )
    }
  }

  private async handleShortCodeCommand(
    channel: GlobalImChannel,
    conv: AssistantConversation,
    msg: NormalizedImMessage,
    cmd: ImShortCodeCommand,
  ): Promise<void> {
    const latest = this.deps.assistantStore.getConversation(conv.id)
    const approval = latest?.approvals.find(
      (item) => item.status === 'pending' && item.shortCode?.toUpperCase() === cmd.code,
    )
    if (!approval) {
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        `未找到待确认的审批短码「${cmd.code}」（可能已处理或已过期）。`,
        `im-code-miss-${msg.messageId}`,
      )
      return
    }
    if (Date.parse(approval.expiresAt) <= Date.now()) {
      this.deps.assistantStore.updateApproval(conv.id, approval.id, { status: 'expired' })
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        `审批短码「${cmd.code}」已过期，请重新发起请求。`,
        `im-code-exp-${msg.messageId}`,
      )
      return
    }
    if (cmd.decision === 'approve') {
      const gate = isImApprovalAllowed(approval)
      if (!gate.allowed) {
        await channel.sendText(
          { chatId: msg.chatId, replyMessageId: msg.messageId },
          gate.reason ?? '该操作属于高危操作，请前往 Studio 网页端审批。',
          `im-code-deny-${msg.messageId}`,
        )
        return
      }
    }

    const decide = this.deps.decideApproval ?? decideAssistantApproval
    const res = await decide(this.deps.assistantStore, approval.id, cmd.decision, this.deps.getHub())
    const reply = res.approval.resultMessage || (cmd.decision === 'approve' ? '操作已执行。' : '已取消该操作。')
    await channel.sendText(
      { chatId: msg.chatId, replyMessageId: msg.messageId },
      truncateText(redactSecrets(reply), 2000),
      `im-code-res-${msg.messageId}`,
    )
  }

  async forwardCallback(
    dispatch: AssistantDispatchRecord,
    info: { projectId: string; ticketId?: string; kind: string; text: string; messageId: string },
  ): Promise<void> {
    const originKind = dispatch.origin?.kind
    if (originKind !== 'feishu' && originKind !== 'dingtalk') return
    const chatId = dispatch.origin?.ref
    if (!chatId) return
    const channel = this.deps.getChannel(originKind)
    if (!channel) return
    const binding = this.deps.configStore.getBinding(originKind, chatId)
    const replyMessageId = dispatch.origin?.replyMessageId || binding?.lastMessageId
    const header = `【项目回推 · ${info.projectId}${info.ticketId ? ` · #${info.ticketId}` : ''}】`
    const body = truncateText(redactSecrets(`${header}\n${info.text}`), 3800)
    await channel.sendText(
      { chatId, replyMessageId },
      body,
      `im-cb-${info.messageId}`,
    )
  }
}
