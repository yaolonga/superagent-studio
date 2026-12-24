import type { AssistantImChannelStatus, AssistantImKind } from '../../../../shared/assistant.js'

export interface NormalizedImMessage {
  kind: AssistantImKind
  messageId: string
  chatId: string
  direct: boolean
  mentioned: boolean
  senderId: string
  senderName?: string
  text: string
  receivedAt: string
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
}
