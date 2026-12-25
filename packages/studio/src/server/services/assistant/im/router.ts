import { randomInt, randomUUID } from 'node:crypto'
import type {
  AssistantApproval,
  AssistantConversation,
  AssistantDispatchRecord,
  AssistantImAgentDefaults,
  AssistantImConfig,
  AssistantImFeishuConfig,
  AssistantImKind,
  AssistantSseEvent,
  AssistantThinkingLevel,
} from '../../../../shared/assistant.js'
import type { ExecutionHub } from '../../execution-hub/hub.js'
import {
  compactAssistantConversation,
  decideAssistantApproval,
  getActiveRun,
  runAssistantChat,
  stopAssistantRun,
} from '../runner.js'
import { type AssistantStore, redactSecrets, truncateText } from '../store.js'
import type { AssistantImConfigStore } from './config.js'
import type {
  ApprovalCardPayload,
  GlobalImChannel,
  NormalizedImCardAction,
  NormalizedImMessage,
} from './types.js'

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

export type ImSlashCommand = 'new' | 'compact' | 'status' | 'stop' | 'help'

export interface EffectiveImSettings {
  modelKey?: string
  thinkingLevel: AssistantThinkingLevel
  contextWindow: number
  autoCompact: boolean
  systemPromptAddon?: string
}

export function resolveEffectiveImSettings(
  defaults: AssistantImAgentDefaults,
  channel: Pick<AssistantImFeishuConfig, 'modelKey' | 'thinkingLevel' | 'contextWindow' | 'autoCompact' | 'systemPromptAddon'>,
): EffectiveImSettings {
  const modelKey = channel.modelKey?.trim() || defaults.modelKey?.trim() || undefined
  const systemPromptAddon = channel.systemPromptAddon?.trim() || defaults.systemPromptAddon?.trim() || undefined
  return {
    ...(modelKey ? { modelKey } : {}),
    thinkingLevel: channel.thinkingLevel ?? defaults.thinkingLevel,
    contextWindow: channel.contextWindow ?? defaults.contextWindow,
    autoCompact: channel.autoCompact ?? defaults.autoCompact,
    ...(systemPromptAddon ? { systemPromptAddon } : {}),
  }
}

export function stripBotMentions(rawText: string, botMentionTexts?: string[]): string {
  if (!botMentionTexts?.length) return rawText.trim()
  let out = rawText
  for (const token of botMentionTexts) {
    if (!token) continue
    out = out.replaceAll(token, '')
  }
  return out.replace(/\s{2,}/g, ' ').trim()
}

export function parseImSlashCommand(rawText: string, botMentionTexts?: string[]): ImSlashCommand | null {
  const base = botMentionTexts?.length
    ? stripBotMentions(rawText, botMentionTexts)
    : rawText.trim().replace(/^@[^\s/@]+\s+/, '')
  const cleaned = base.trim().toLowerCase()
  if (/^(?:\/new|新对话|开启新对话|重置对话)$/.test(cleaned)) return 'new'
  if (/^(?:\/compact|压缩上下文|压缩对话)$/.test(cleaned)) return 'compact'
  if (/^(?:\/status|状态|查看状态)$/.test(cleaned)) return 'status'
  if (/^(?:\/stop|停止|终止)$/.test(cleaned)) return 'stop'
  if (/^(?:\/help|帮助)$/.test(cleaned)) return 'help'
  return null
}

function shouldForwardCallbackKind(
  events: AssistantImAgentDefaults['callbackEvents'],
  kind: string,
): boolean {
  const normalized = kind.trim().toLowerCase()
  if (/fail|error|abort|gone|timeout/.test(normalized)) return events.failed
  if (/wait|approval|review|question|blocked/.test(normalized)) return events.waiting
  return events.completed
}

export function parseImShortCodeCommand(rawText: string, botMentionTexts?: string[]): ImShortCodeCommand | null {
  const cleaned = (botMentionTexts?.length
    ? stripBotMentions(rawText, botMentionTexts)
    : rawText.trim().replace(/^@[^\s/@]+\s+/, '')).trim()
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

function approvalActionLabel(approval: AssistantApproval): string {
  return approval.operation?.label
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
}

export function buildApprovalCardPayload(
  approval: AssistantApproval,
  options: {
    allowRemoteApproval: boolean
    ttlMinutes: number
    resolved?: { tone: 'approved' | 'rejected' | 'failed' | 'expired'; message: string }
  },
): ApprovalCardPayload {
  const target = approval.projectName || approval.projectId
  const label = approvalActionLabel(approval)
  const fields: Array<{ key: string; value: string }> = [
    { key: '操作', value: `${label} · ${target}` },
    { key: '原因', value: redactSecrets(truncateText(approval.reason, 240)) },
  ]
  if (approval.dispatchPayload?.title) {
    fields.push({ key: '任务标题', value: redactSecrets(truncateText(approval.dispatchPayload.title, 120)) })
  }
  if (approval.operation?.summary?.length) {
    for (const item of approval.operation.summary.slice(0, 5)) {
      fields.push({ key: item.key, value: redactSecrets(truncateText(item.value, 160)) })
    }
  }
  if (options.resolved) {
    const titleMap = {
      approved: `已执行 · ${label}`,
      rejected: `已取消 · ${label}`,
      failed: `执行失败 · ${label}`,
      expired: `已过期 · ${label}`,
    }
    return {
      title: titleMap[options.resolved.tone],
      subtitle: target,
      tone: options.resolved.tone,
      fields,
      note: truncateText(redactSecrets(options.resolved.message), 600),
    }
  }
  const check = isImApprovalAllowed(approval)
  if (!options.allowRemoteApproval) {
    return {
      title: `待网页端确认 · ${label}`,
      subtitle: target,
      tone: 'disabled',
      fields,
      note: `🔒 当前已关闭 IM 远程审批，请前往 Studio 网页端确认（审批单 \`${approval.id}\`）。`,
    }
  }
  if (!check.allowed) {
    return {
      title: `需网页端审批 · ${label}`,
      subtitle: target,
      tone: 'high_risk',
      fields,
      note: `⚠️ ${check.reason ?? '高危操作请前往 Studio 网页端审批。'}`,
    }
  }
  return {
    title: `待确认操作 · ${label}`,
    subtitle: `${target} · ${options.ttlMinutes} 分钟内有效`,
    tone: 'pending',
    fields,
    note: approval.shortCode
      ? `可直接点击下方按钮审批，或回复 \`确认 ${approval.shortCode}\` / \`取消 ${approval.shortCode}\`。`
      : '请点击下方按钮确认或取消。',
    buttons: [
      {
        label: '确认执行',
        type: 'primary',
        value: {
          approvalId: approval.id,
          conversationId: approval.conversationId,
          decision: 'approve',
          ...(approval.shortCode ? { code: approval.shortCode } : {}),
        },
      },
      {
        label: '取消',
        type: 'default',
        value: {
          approvalId: approval.id,
          conversationId: approval.conversationId,
          decision: 'reject',
          ...(approval.shortCode ? { code: approval.shortCode } : {}),
        },
      },
    ],
  }
}

function formatApprovalPrompt(
  approval: AssistantApproval,
  options: { allowRemoteApproval: boolean; ttlMinutes: number },
): string {
  const target = approval.projectName || approval.projectId
  const label = approvalActionLabel(approval)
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
  if (!options.allowRemoteApproval) {
    lines.push(`🔒 当前已关闭 IM 远程审批，请前往 Studio 网页端确认审批（审批单 ${approval.id}）。`)
  } else if (!check.allowed) {
    lines.push(`⚠️ ${check.reason}`)
  } else if (approval.shortCode) {
    lines.push(`回复「确认 ${approval.shortCode}」执行，或回复「取消 ${approval.shortCode}」放弃（${options.ttlMinutes} 分钟内有效）。`)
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
  compactConversation?: typeof compactAssistantConversation
}

export class GlobalImRouter {
  private readonly seenMessageIds = new Set<string>()
  private readonly seenQueue: string[] = []
  private readonly warnedChats = new Set<string>()
  private readonly chains = new Map<string, Promise<void>>()
  private readonly rateHits = new Map<string, number[]>()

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
    const prefix = msg.kind === 'feishu' ? '飞书' : '钉钉'
    const fallbackTitle = msg.direct
      ? `${prefix}私聊 · ${msg.senderName || msg.senderId.slice(0, 10)}`
      : `${prefix}群 · ${msg.chatName || msg.chatId.slice(-8)}`
    if (!conv) {
      conv = this.deps.assistantStore.createConversation(fallbackTitle, cfg?.modelKey)
    } else if (
      (msg.direct && msg.senderName && /^(?:飞书|钉钉)(?:私聊)?\s*·\s*ou_[A-Za-z0-9]+$/.test(conv.title))
      || (!msg.direct && msg.chatName && /^(?:飞书|钉钉)(?:群)?\s*·\s*[A-Za-z0-9_-]{6,12}$/.test(conv.title))
    ) {
      conv.title = fallbackTitle
    }
    const prevBinding = conv.imBinding
    const chatName = msg.chatName || prevBinding?.chatName
    const displayName = msg.senderName || (prevBinding?.userId === msg.senderId ? prevBinding.displayName : undefined)
    conv.imBinding = {
      kind: msg.kind,
      chatId: msg.chatId,
      ...(chatName ? { chatName } : {}),
      userId: msg.senderId,
      ...(displayName ? { displayName } : {}),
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

  private allowRate(userKey: string, limitPerMinute: number): boolean {
    if (limitPerMinute <= 0) return true
    const now = Date.now()
    const cutoff = now - 60_000
    const recent = (this.rateHits.get(userKey) ?? []).filter((ts) => ts > cutoff)
    if (recent.length >= limitPerMinute) {
      this.rateHits.set(userKey, recent)
      return false
    }
    recent.push(now)
    this.rateHits.set(userKey, recent)
    return true
  }

  private isEligibleMessage(
    config: AssistantImConfig,
    msg: NormalizedImMessage,
  ): { cfg: AssistantImFeishuConfig; channel: GlobalImChannel } | null {
    const cfg = this.getChannelConfig(config, msg.kind)
    if (!cfg?.enabled) return null
    const channel = this.deps.getChannel(msg.kind)
    if (!channel) return null
    if (msg.direct && !cfg.directMessages) return null
    if (!msg.direct) {
      if (!cfg.allowChats.includes(msg.chatId)) return null
      if (cfg.requireMention !== false && !msg.mentioned) return null
    }
    return { cfg, channel }
  }

  handleInbound(msg: NormalizedImMessage): Promise<void> {
    // /stop 跳过同会话串行队列，确保可以立即中断正在执行的轮次。
    const config = this.deps.configStore.readConfig()
    if (config.defaults.slashCommandsEnabled && parseImSlashCommand(msg.text) === 'stop') {
      const eligible = this.isEligibleMessage(config, msg)
      if (eligible && eligible.cfg.allowUsers.includes(msg.senderId)) {
        const dedupKey = `${msg.kind}:${msg.messageId}`
        if (!this.rememberMessage(dedupKey)) return Promise.resolve()
        const binding = this.deps.configStore.getBinding(msg.kind, msg.chatId)
        const stopped = binding ? stopAssistantRun(binding.conversationId) : false
        return eligible.channel
          .sendText(
            { chatId: msg.chatId, replyMessageId: msg.messageId },
            stopped ? '已请求终止当前正在处理的任务。' : '当前没有正在运行中的任务。',
            `im-stop-${msg.messageId}`,
          )
          .then(() => {})
          .catch(() => {})
      }
    }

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
    const defaults = config.defaults
    const eligible = this.isEligibleMessage(config, msg)
    if (!eligible) return
    const { cfg, channel } = eligible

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

    const cleanText = stripBotMentions(msg.text, msg.botMentionTexts)
    if (!cleanText) return

    const effective = resolveEffectiveImSettings(defaults, cfg)
    const slash = defaults.slashCommandsEnabled ? parseImSlashCommand(cleanText) : null
    if (slash) {
      await this.handleSlashCommand(channel, msg, slash, effective, defaults)
      return
    }

    const conv = this.ensureConversation(msg)
    const cmd = parseImShortCodeCommand(cleanText)
    if (cmd) {
      if (!defaults.allowRemoteApproval) {
        await channel.sendText(
          { chatId: msg.chatId, replyMessageId: msg.messageId },
          '当前已关闭 IM 远程短码审批，请前往 Studio 网页端确认或取消待审批操作。',
          `im-code-disabled-${msg.messageId}`,
        )
        return
      }
      await this.handleShortCodeCommand(channel, conv, msg, cmd)
      return
    }

    if (!this.allowRate(`${msg.kind}:${msg.senderId}`, defaults.rateLimitPerMinute)) {
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        `发送过于频繁（当前限额：每分钟 ${defaults.rateLimitPerMinute} 条），请稍后再试。`,
        `im-rate-${msg.messageId}`,
      )
      return
    }

    const newPendingApprovals: AssistantApproval[] = []
    const screenshotFiles: Array<{ id: string; runtimePath: string }> = []
    let finalError: string | null = null
    const runChat = this.deps.runChat ?? runAssistantChat
    let hintTimer: ReturnType<typeof setTimeout> | null = null
    if (defaults.processingHintSeconds > 0) {
      hintTimer = setTimeout(() => {
        void channel.sendText(
          { chatId: msg.chatId, replyMessageId: msg.messageId },
          '正在处理中，请稍候…',
          `im-hint-${msg.messageId}`,
        ).catch(() => {})
      }, defaults.processingHintSeconds * 1_000)
      hintTimer.unref?.()
    }

    try {
      const updated = await runChat({
        conversationId: conv.id,
        userText: cleanText,
        modelKey: effective.modelKey || conv.modelKey,
        thinkingLevel: effective.thinkingLevel,
        contextWindow: effective.contextWindow,
        autoCompact: effective.autoCompact,
        systemPromptAddon: effective.systemPromptAddon,
        approvalTtlMs: defaults.approvalTtlMinutes * 60_000,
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
        onScreenshotFile: (meta, file) => {
          screenshotFiles.push({ id: meta.id, runtimePath: file.runtimePath })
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

      const approvalsToCard: AssistantApproval[] = []
      if (newPendingApprovals.length > 0) {
        const existingCodes = new Set(
          updated.approvals.map((a) => a.shortCode).filter((c): c is string => Boolean(c)),
        )
        for (const pending of newPendingApprovals) {
          let saved = pending
          if (defaults.allowRemoteApproval && isImApprovalAllowed(pending).allowed) {
            const code = generateShortCode(existingCodes)
            existingCodes.add(code)
            saved = this.deps.assistantStore.updateApproval(updated.id, pending.id, { shortCode: code })
          }
          if (channel.sendApprovalCard) {
            approvalsToCard.push(saved)
          } else {
            replyParts.push(
              `\n${formatApprovalPrompt(saved, {
                allowRemoteApproval: defaults.allowRemoteApproval,
                ttlMinutes: defaults.approvalTtlMinutes,
              })}`,
            )
          }
        }
      }

      const body = truncateText(redactSecrets(replyParts.join('\n')), defaults.maxReplyChars)
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        body,
        `im-reply-${msg.messageId}`,
      )
      for (const approval of approvalsToCard) {
        const card = buildApprovalCardPayload(approval, {
          allowRemoteApproval: defaults.allowRemoteApproval,
          ttlMinutes: defaults.approvalTtlMinutes,
        })
        const cardRes = await channel.sendApprovalCard!(
          { chatId: msg.chatId, replyMessageId: msg.messageId },
          card,
          `im-card-${msg.messageId}-${approval.id}`,
        )
        if (cardRes !== 'sent') {
          await channel.sendText(
            { chatId: msg.chatId, replyMessageId: msg.messageId },
            formatApprovalPrompt(approval, {
              allowRemoteApproval: defaults.allowRemoteApproval,
              ttlMinutes: defaults.approvalTtlMinutes,
            }),
            `im-card-fb-${msg.messageId}-${approval.id}`,
          )
        }
      }
      if (channel.sendImage && screenshotFiles.length > 0) {
        for (const shot of screenshotFiles.slice(0, 3)) {
          await channel.sendImage(
            { chatId: msg.chatId, replyMessageId: msg.messageId },
            shot.runtimePath,
            `im-shot-${msg.messageId}-${shot.id}`,
          ).catch(() => {})
        }
      }
    } catch (error) {
      const errText = redactSecrets(error instanceof Error ? error.message : String(error))
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        `处理消息时出错：${truncateText(errText, Math.min(500, defaults.maxReplyChars))}`,
        `im-err-${msg.messageId}`,
      )
    } finally {
      if (hintTimer) clearTimeout(hintTimer)
    }
  }

  private async handleSlashCommand(
    channel: GlobalImChannel,
    msg: NormalizedImMessage,
    slash: ImSlashCommand,
    effective: EffectiveImSettings,
    defaults: AssistantImAgentDefaults,
  ): Promise<void> {
    if (slash === 'help') {
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        [
          '可用快捷指令：',
          '- /new：开启新对话（旧对话保留在 Studio 历史会话中）',
          '- /compact：手动压缩当前对话上下文',
          '- /status：查看当前模型、思考程度、上下文与会话状态',
          '- /stop：终止当前正在执行的任务',
          '- 确认 短码 / 取消 短码：远程审批常规变更',
        ].join('\n'),
        `im-help-${msg.messageId}`,
      )
      return
    }
    if (slash === 'new') {
      this.deps.configStore.deleteBinding(msg.kind, msg.chatId)
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        '已重置当前会话，下一条消息将开启新对话（原记录已保留在 Studio 历史会话中）。',
        `im-new-${msg.messageId}`,
      )
      return
    }
    const existingBinding = this.deps.configStore.getBinding(msg.kind, msg.chatId)
    const conv = existingBinding ? this.deps.assistantStore.getConversation(existingBinding.conversationId) : null
    if (slash === 'stop') {
      const stopped = conv ? stopAssistantRun(conv.id) : false
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        stopped ? '已请求终止当前正在处理的任务。' : '当前没有正在运行中的任务。',
        `im-stop-${msg.messageId}`,
      )
      return
    }
    if (slash === 'status') {
      const active = conv ? getActiveRun(conv.id) : undefined
      const lines = [
        '【IM 全局助手状态】',
        `模型：${effective.modelKey || '跟随 Studio 默认模型'}`,
        `思考程度：${effective.thinkingLevel}`,
        `上下文窗口：${Math.round(effective.contextWindow / 1000)}K（自动压缩：${effective.autoCompact ? '开' : '关'}）`,
        `远程审批：${defaults.allowRemoteApproval ? `开（有效期 ${defaults.approvalTtlMinutes} 分钟）` : '关（仅网页端审批）'}`,
        `当前会话：${conv ? `${conv.title}（${conv.messages.length} 条消息${active ? ' · 生成中' : ''}）` : '尚未开始'}`,
      ]
      await channel.sendText(
        { chatId: msg.chatId, replyMessageId: msg.messageId },
        lines.join('\n'),
        `im-status-${msg.messageId}`,
      )
      return
    }
    if (slash === 'compact') {
      if (!conv || conv.messages.length < 4) {
        await channel.sendText(
          { chatId: msg.chatId, replyMessageId: msg.messageId },
          '当前会话消息较少，无需压缩。',
          `im-compact-skip-${msg.messageId}`,
        )
        return
      }
      const compactFn = this.deps.compactConversation ?? compactAssistantConversation
      try {
        const updated = await compactFn(this.deps.assistantStore, conv.id, effective.modelKey || conv.modelKey)
        const tokens = updated.lastUsage?.totalTokens
        await channel.sendText(
          { chatId: msg.chatId, replyMessageId: msg.messageId },
          `已完成上下文压缩${tokens ? `（当前约 ${tokens} tokens）` : ''}。`,
          `im-compact-ok-${msg.messageId}`,
        )
      } catch (error) {
        await channel.sendText(
          { chatId: msg.chatId, replyMessageId: msg.messageId },
          `压缩失败：${truncateText(redactSecrets(error instanceof Error ? error.message : String(error)), 300)}`,
          `im-compact-err-${msg.messageId}`,
        )
      }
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

  async handleCardAction(action: NormalizedImCardAction): Promise<void> {
    const dedupKey = `card:${action.eventId}`
    if (!this.rememberMessage(dedupKey)) return

    const config = this.deps.configStore.readConfig()
    const defaults = config.defaults
    const cfg = this.getChannelConfig(config, action.kind)
    if (!cfg?.enabled) return
    const channel = this.deps.getChannel(action.kind)
    if (!channel) return

    if (!cfg.allowUsers.length || !cfg.allowUsers.includes(action.operatorId)) {
      this.deps.assistantStore.appendAudit({
        conversationId: 'im-blocked',
        kind: 'tool_blocked',
        name: `im-card:${action.kind}`,
        summary: `拒绝未授权用户 ${action.operatorId} 点击审批卡片 ${action.messageId}`,
      })
      return
    }
    const cardBinding = this.deps.configStore.getBinding(action.kind, action.chatId)
    if (cardBinding?.direct && !cfg.directMessages) {
      return
    }
    if (cardBinding && !cardBinding.direct && !cfg.allowChats.includes(action.chatId)) {
      return
    }

    const decision = action.value.decision === 'approve' || action.value.decision === 'reject'
      ? action.value.decision
      : null
    const approvalId = typeof action.value.approvalId === 'string' ? action.value.approvalId : ''
    if (!decision || !approvalId) return

    const found = this.deps.assistantStore.findApproval(approvalId)
    const replyFallback = async (text: string) => {
      await channel.sendText(
        { chatId: action.chatId, replyMessageId: action.messageId },
        truncateText(redactSecrets(text), Math.min(2000, defaults.maxReplyChars)),
        `im-card-res-${action.eventId}`,
      )
    }

    if (!found) {
      await replyFallback('未找到对应的审批单（可能已被清理）。')
      return
    }
    const { conversation, approval } = found
    const updateCardOrReply = async (
      tone: 'approved' | 'rejected' | 'failed' | 'expired',
      message: string,
    ) => {
      if (action.token && channel.updateCard) {
        const updatedCard = buildApprovalCardPayload(approval, {
          allowRemoteApproval: defaults.allowRemoteApproval,
          ttlMinutes: defaults.approvalTtlMinutes,
          resolved: { tone, message },
        })
        const status = await channel.updateCard(action.token, updatedCard)
        if (status === 'updated') return
      }
      await replyFallback(message)
    }

    if (!defaults.allowRemoteApproval) {
      await replyFallback('当前已关闭 IM 远程审批，请前往 Studio 网页端确认或取消。')
      return
    }
    if (approval.status !== 'pending') {
      const doneTone = approval.status === 'executed' ? 'approved'
        : approval.status === 'failed' ? 'failed'
          : approval.status === 'expired' ? 'expired'
            : 'rejected'
      await updateCardOrReply(doneTone, `该审批单已处理（当前状态：${approval.status}）。`)
      return
    }
    if (Date.parse(approval.expiresAt) <= Date.now()) {
      this.deps.assistantStore.updateApproval(conversation.id, approval.id, { status: 'expired' })
      await updateCardOrReply('expired', '该审批单已过期，请重新发起请求。')
      return
    }
    if (decision === 'approve') {
      const gate = isImApprovalAllowed(approval)
      if (!gate.allowed) {
        await replyFallback(gate.reason ?? '该操作属于高危操作，请前往 Studio 网页端审批。')
        return
      }
    }

    const decide = this.deps.decideApproval ?? decideAssistantApproval
    try {
      const res = await decide(this.deps.assistantStore, approval.id, decision, this.deps.getHub())
      const msgText = res.approval.resultMessage || (decision === 'approve' ? '操作已执行。' : '已取消该操作。')
      const tone = decision === 'reject' ? 'rejected' : res.approval.status === 'failed' ? 'failed' : 'approved'
      await updateCardOrReply(tone, msgText)
    } catch (error) {
      const errText = error instanceof Error ? error.message : String(error)
      await updateCardOrReply('failed', `处理审批失败：${errText}`)
    }
  }

  async forwardCallback(
    dispatch: AssistantDispatchRecord,
    info: { projectId: string; ticketId?: string; kind: string; category?: string; text: string; messageId: string },
  ): Promise<'sent' | 'failed' | 'skipped'> {
    const originKind = dispatch.origin?.kind
    if (originKind !== 'feishu' && originKind !== 'dingtalk') return 'skipped'
    const config = this.deps.configStore.readConfig()
    const cfg = this.getChannelConfig(config, originKind)
    if (!cfg?.enabled) return 'skipped'
    if (!shouldForwardCallbackKind(config.defaults.callbackEvents, info.category || info.kind)) return 'skipped'
    const chatId = dispatch.origin?.ref
    if (!chatId) return 'skipped'
    const binding = this.deps.configStore.getBinding(originKind, chatId)
    // 投递前复核当前渠道开关与白名单，避免已移除群聊或已撤销私聊继续收到结果回推。
    if (binding?.direct) {
      const userId = dispatch.origin?.userId || binding.lastUserId
      if (!cfg.directMessages || !userId || !cfg.allowUsers.includes(userId)) return 'skipped'
    } else if (binding) {
      if (!cfg.allowChats.includes(chatId)) return 'skipped'
    } else {
      const inChats = cfg.allowChats.includes(chatId)
      const userId = dispatch.origin?.userId
      const allowedDirect = Boolean(cfg.directMessages && userId && cfg.allowUsers.includes(userId))
      if (!inChats && !allowedDirect) return 'skipped'
    }
    const channel = this.deps.getChannel(originKind)
    if (!channel) return 'skipped'
    const replyMessageId = dispatch.origin?.replyMessageId || binding?.lastMessageId
    const header = `【项目回推 · ${info.projectId}${info.ticketId ? ` · #${info.ticketId}` : ''}】`
    const body = truncateText(redactSecrets(`${header}\n${info.text}`), config.defaults.maxReplyChars)
    return await channel.sendText(
      { chatId, replyMessageId },
      body,
      `im-cb-${info.messageId}`,
    )
  }

  async forwardSystemAlert(info: {
    projectId: string
    kind: string
    incidentId?: string
    level?: number
    ticketId?: string
    text: string
    messageId: string
  }): Promise<'sent' | 'failed' | 'skipped'> {
    const config = this.deps.configStore.readConfig()
    if (!config.feishu.enabled || !config.defaults.callbackEvents.failed) return 'skipped'
    const channel = this.deps.getChannel('feishu')
    if (!channel) return 'skipped'
    // 仅投递到明确订阅的群聊/私聊，不再广播到所有 allowChats 或历史私聊绑定。
    const subs = config.alertSubscriptions
    const subscribedIds = new Set<string>([
      ...(subs?.globalChats ?? []),
      ...(subs?.projectChats?.[info.projectId] ?? []),
    ])
    if (!subscribedIds.size) return 'skipped'
    const targets = new Map<string, string | undefined>()
    for (const chatId of subscribedIds) {
      if (!chatId) continue
      const binding = this.deps.configStore.getBinding('feishu', chatId)
      if (binding?.direct) {
        if (!config.feishu.directMessages || !binding.lastUserId || !config.feishu.allowUsers.includes(binding.lastUserId)) {
          continue
        }
        targets.set(chatId, binding.lastMessageId)
      } else if (config.feishu.allowChats.includes(chatId)) {
        targets.set(chatId, binding?.lastMessageId)
      }
    }
    if (!targets.size) return 'skipped'
    const label = info.kind === 'master_stopped'
      ? '主会话异常停止'
      : info.kind === 'master_stalled'
        ? '主会话长时间无响应'
        : info.kind === 'report_unanswered'
          ? '已完成报告尚未回复来源'
          : `巡检告警 (${info.kind})`
    const header = `【项目告警 · ${info.projectId} · ${label}${info.ticketId ? ` · #${info.ticketId}` : ''}】`
    const body = truncateText(redactSecrets(`${header}\n${info.text}`), config.defaults.maxReplyChars)
    let anySent = false
    let anyFailed = false
    for (const [chatId, replyMessageId] of targets) {
      const status = await channel.sendText(
        { chatId, replyMessageId },
        body,
        `im-alert-${info.projectId}-${info.messageId}-${chatId}`,
      )
      if (status === 'sent') anySent = true
      else if (status === 'failed') anyFailed = true
    }
    if (anyFailed) return 'failed'
    return anySent ? 'sent' : 'skipped'
  }
}
