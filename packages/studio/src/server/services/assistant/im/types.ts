import type { AssistantImChannelStatus, AssistantImKind } from '../../../../shared/assistant.js'

export interface NormalizedImMessage {
  kind: AssistantImKind
  messageId: string
  chatId: string
  chatName?: string
  direct: boolean
  mentioned: boolean
  senderId: string
  senderName?: string
  text: string
  /** 仅包含实际 @ 本机器人的文本标记（例如 "@总控机器人"），供精确清洗，避免误删邮箱或 @scope/pkg。 */
  botMentionTexts?: string[]
  receivedAt: string
}

export interface NormalizedImCardAction {
  kind: AssistantImKind
  eventId: string
  messageId: string
  chatId: string
  operatorId: string
  token?: string
  value: Record<string, unknown>
  receivedAt: string
}

export interface ApprovalCardButton {
  label: string
  type: 'primary' | 'default' | 'danger'
  value: Record<string, unknown>
}

export interface ApprovalCardPayload {
  title: string
  subtitle?: string
  tone: 'pending' | 'high_risk' | 'disabled' | 'approved' | 'rejected' | 'failed' | 'expired'
  fields: Array<{ key: string; value: string }>
  note?: string
  buttons?: ApprovalCardButton[]
}

export interface ImSendTarget {
  chatId: string
  replyMessageId?: string
}

export interface GlobalImChannel {
  readonly kind: AssistantImKind
  status(): AssistantImChannelStatus
  start(): Promise<void>
  stop(): Promise<void>
  sendText(target: ImSendTarget, text: string, idempotencyKey: string): Promise<'sent' | 'failed'>
  sendImage?(target: ImSendTarget, filePath: string, idempotencyKey: string): Promise<'sent' | 'failed'>
  sendApprovalCard?(target: ImSendTarget, card: ApprovalCardPayload, idempotencyKey: string): Promise<'sent' | 'failed'>
  updateCard?(token: string, card: ApprovalCardPayload): Promise<'updated' | 'failed'>
}
