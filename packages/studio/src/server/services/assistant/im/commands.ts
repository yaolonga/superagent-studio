import type {
  AssistantApproval,
  AssistantImAgentDefaults,
  AssistantImFeishuConfig,
  AssistantThinkingLevel,
} from '../../../../shared/assistant.js'

export const HIGH_RISK_OPS = new Set([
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

export function shouldForwardCallbackKind(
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
