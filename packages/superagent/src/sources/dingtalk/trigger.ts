/** Normalizes DingTalk Stream bot payloads (text, picture, richText, and replies) into domain Triggers. */
import { key, threadKey, type ChannelRef, type Trigger } from '@superagent-studio/core'
import { family, record, type Key } from '../../kv.ts'
import type { DingTalkBotMessage, DingTalkMessageContent, DingTalkRepliedMessage } from './client.ts'

export const SOURCE = 'dingtalk'
export const dingtalkReplyThreadKey = family<string, [msgId: string]>('dingtalk-reply-thread:')

export interface DingTalkReplyThreadEntry {
  id: string
  thread: string
  at: number
}

export const dingtalkReplyThreadsKey = record<DingTalkReplyThreadEntry[]>('dingtalk-reply-threads')
export const DINGTALK_REPLY_THREAD_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const DINGTALK_REPLY_THREAD_MAX = 1000

/** Records a sent DingTalk message-to-thread mapping in a bounded, TTL-pruned KV list. */
export function recordDingTalkReplyThread(
  state: { get<V>(key: Key<V>): V | undefined; set<V>(key: Key<V>, value: V): void },
  id: string,
  thread: string,
  now = Date.now(),
): void {
  const cutoff = now - DINGTALK_REPLY_THREAD_TTL_MS
  const existing = state.get(dingtalkReplyThreadsKey) ?? []
  const retained = existing.filter(entry => entry.id !== id && entry.at >= cutoff)
  retained.push({ id, thread, at: now })
  const bounded = retained.length > DINGTALK_REPLY_THREAD_MAX
    ? retained.slice(retained.length - DINGTALK_REPLY_THREAD_MAX)
    : retained
  state.set(dingtalkReplyThreadsKey, bounded)
}

/** Looks up the thread for a replied DingTalk message, falling back to legacy per-ID keys. */
export function lookupDingTalkReplyThread(
  state: { get<V>(key: Key<V>): V | undefined },
  id: string,
  now = Date.now(),
): string | undefined {
  const cutoff = now - DINGTALK_REPLY_THREAD_TTL_MS
  const entries = state.get(dingtalkReplyThreadsKey)
  if (Array.isArray(entries)) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      if (entry.id === id) return entry.at >= cutoff ? entry.thread : undefined
    }
  }
  return state.get(dingtalkReplyThreadKey(id))
}

/** Retained source message reference anchoring context reads. */
export interface DingTalkRef {
  triggerId: string
  chatId: string
  messageId: string
  at?: string
}

export const dingtalkTriggerId = (msgId: string): string => key(SOURCE, 'msg', msgId)
export const dingtalkThreadId = (conversationId: string, rootId: string): string => `${conversationId}:${rootId}`

export const dingtalkChannel = (
  conversationId: string,
  conversationType: string,
  senderId: string,
  msgId: string,
  rootId: string,
  sessionWebhook?: string,
  corpId?: string,
  appId?: string,
  staffId?: string,
): ChannelRef => ({
  source: SOURCE,
  thread: threadKey({ source: SOURCE, id: dingtalkThreadId(conversationId, rootId) }),
  address: {
    conversationId,
    conversationType,
    senderId,
    msgId,
    ...(sessionWebhook ? { sessionWebhook } : {}),
    ...(corpId ? { corpId } : {}),
    ...(appId ? { appId } : {}),
    ...(staffId ? { staffId } : {}),
  },
})

export function formatDingTalkImageTag(downloadCode: string): string {
  return `[dingtalk-image:${downloadCode}]`
}

export function formatDingTalkFileTag(fileName: string, downloadCode: string): string {
  const safeName = fileName.replace(/[|\]]+/g, '_').trim() || 'file'
  return `[dingtalk-file:${safeName}|${downloadCode}]`
}

function extractContentText(msgtype: string | undefined, textField: { content?: string } | undefined, content: DingTalkMessageContent | string | undefined): string {
  if (typeof content === 'string') return content.trim()
  if (textField?.content?.trim()) return textField.content.trim()
  if (!content) return ''

  if (msgtype === 'picture' || content.pictureDownloadCode || (msgtype !== 'file' && content.downloadCode && !content.richText)) {
    const code = content.downloadCode || content.pictureDownloadCode
    return code ? formatDingTalkImageTag(code) : ''
  }

  if (Array.isArray(content.richText)) {
    const parts: string[] = []
    for (const item of content.richText) {
      if (item.text) parts.push(item.text)
      else if (item.downloadCode) parts.push(formatDingTalkImageTag(item.downloadCode))
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim()
  }

  if (content.text?.trim()) return content.text.trim()
  if (content.fileName && content.downloadCode) return formatDingTalkFileTag(content.fileName, content.downloadCode)
  if (content.downloadCode && msgtype === 'file') return formatDingTalkFileTag('file', content.downloadCode)
  if (content.fileName) return `[file:${content.fileName}]`
  return ''
}

function extractReplySummary(replied: DingTalkRepliedMessage | undefined): string | undefined {
  if (!replied) return undefined
  const body = extractContentText(replied.msgtype, replied.text, replied.content)
  if (!body) return undefined
  const sender = replied.senderNick || replied.senderStaffId || replied.senderId
  return sender ? `${sender}: ${body}` : body
}

/** Translates a DingTalk Stream bot message payload into a domain `Trigger`. */
export function dingtalkTrigger(
  msg: DingTalkBotMessage,
  resolveReplyThread?: (repliedMsgId: string) => string | undefined,
): Trigger | undefined {
  if (!msg.msgId || !msg.conversationId) return undefined
  const actorId = msg.senderStaffId || msg.senderId || ''
  if (!actorId) return undefined

  const direct = msg.conversationType === '1'
  const mappedThread = msg.repliedMsg?.msgId ? resolveReplyThread?.(msg.repliedMsg.msgId) : undefined
  const threadPrefix = `${SOURCE}:${msg.conversationId}:`
  const mappedRoot = mappedThread?.startsWith(threadPrefix) ? mappedThread.slice(threadPrefix.length) : undefined
  const rootId = mappedRoot || msg.repliedMsg?.msgId || msg.msgId
  const threadId = dingtalkThreadId(msg.conversationId, rootId)
  const addressed = direct ? 'direct' as const : msg.isInAtList ? 'mention' as const : undefined
  const missingImage = msg.msgtype === 'picture' && !msg.content?.downloadCode && !msg.content?.pictureDownloadCode
  const missingFile = msg.msgtype === 'file' && !msg.content?.downloadCode
  const text = extractContentText(msg.msgtype, msg.text, msg.content) || (missingImage ? '[图片]' : missingFile ? '[文件]' : '')
  if (!text) return undefined

  const at = typeof msg.createAt === 'number' ? new Date(msg.createAt).toISOString() : new Date().toISOString()
  const replySummary = extractReplySummary(msg.repliedMsg)

  return {
    id: dingtalkTriggerId(msg.msgId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: threadId }],
    actor: { source: SOURCE, id: actorId },
    human: true,
    ...(addressed ? { addressed } : {}),
    at,
    text,
    channel: dingtalkChannel(
      msg.conversationId,
      String(msg.conversationType ?? '2'),
      actorId,
      msg.msgId,
      rootId,
      msg.sessionWebhook,
      msg.senderCorpId,
      msg.robotCode,
      msg.senderStaffId,
    ),
    meta: {
      chatId: msg.conversationId,
      messageId: msg.msgId,
      direct,
      mentioned: !!msg.isInAtList,
      ...(missingImage ? { missingImage: true } : {}),
      ...(missingFile ? { missingFile: msg.content?.fileName || '钉钉文件' } : {}),
      ...(msg.senderCorpId ? { corpId: msg.senderCorpId } : {}),
      ...(msg.senderNick ? { senderNick: msg.senderNick } : {}),
      ...(msg.conversationTitle ? { chatTitle: msg.conversationTitle } : {}),
      ...(msg.repliedMsg?.msgId ? { parentId: msg.repliedMsg.msgId, rootId } : {}),
      ...(replySummary ? { replySummary } : {}),
    },
  }
}

export const dingtalkParent = (trigger: Trigger): string | undefined =>
  trigger.source === SOURCE && typeof trigger.meta.parentId === 'string'
    ? dingtalkTriggerId(trigger.meta.parentId)
    : undefined

export function dingtalkRef(trigger: Trigger): DingTalkRef | undefined {
  const meta = trigger.meta as { chatId?: string; messageId?: string }
  if (trigger.source !== SOURCE || !meta.chatId || !meta.messageId) return undefined
  return { triggerId: trigger.id, chatId: meta.chatId, messageId: meta.messageId, at: trigger.at }
}
