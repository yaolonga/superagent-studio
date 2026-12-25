import { createHash, randomUUID } from 'node:crypto'
import { STUDIO_IMAGE_BYTES, STUDIO_MAX_ATTACHMENTS, STUDIO_TEXT_BYTES, StudioHandoffAttachments } from '@superagent-studio/contracts/studio-handoff'
import type { Api, Message, Model } from '@earendil-works/pi-ai'
import type {
  AssistantApproval,
  AssistantAttachment,
  AssistantDispatchPayload,
  AssistantMessage,
} from '../../../../shared/assistant.js'
import { redactProxyUrl, sanitizeSharedEnvPayload, sanitizeSourceValuePayload } from '../ops/shared.js'
import { redactSecrets, truncateText } from '../store.js'
import { ZERO_USAGE } from './models.js'

export const MAX_HISTORY_MESSAGES = 24
export const MAX_ATTACHMENTS = STUDIO_MAX_ATTACHMENTS
export const MAX_IMAGE_BYTES = STUDIO_IMAGE_BYTES
export const MAX_TEXT_ATTACHMENT_CHARS = 12_000
export const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function sanitizeAttachments(raw: unknown): AssistantAttachment[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('附件列表格式无效')
  if (raw.length > MAX_ATTACHMENTS) {
    throw new Error(`单次最多上传 ${MAX_ATTACHMENTS} 个附件`)
  }
  const result: AssistantAttachment[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new Error('附件格式无效')
    const rec = item as Partial<AssistantAttachment>
    const name = String(rec.name ?? 'attachment').trim().slice(0, 120) || 'attachment'
    const mimeType = String(rec.mimeType ?? 'application/octet-stream').trim().toLowerCase()
    const kind = rec.kind
    if (kind !== 'image' && kind !== 'text') throw new Error('不支持的附件类型')
    const rawData = typeof rec.data === 'string' ? rec.data : ''
    if (!rawData) throw new Error('附件「' + name + '」内容为空')
    if (kind === 'image') {
      if (!ALLOWED_IMAGE_MIME.has(mimeType)) {
        throw new Error(`不支持的图片格式：${mimeType}（仅支持 PNG / JPEG / WebP / GIF）`)
      }
      const bytes = Buffer.from(rawData, 'base64')
      if (bytes.toString('base64') !== rawData) throw new Error('图片「' + name + '」编码无效')
      if (bytes.length > MAX_IMAGE_BYTES) {
        throw new Error(`图片「${name}」超过 2MB 上限`)
      }
      result.push({
        id: typeof rec.id === 'string' && rec.id ? rec.id.slice(0, 40) : `att_${randomUUID().slice(0, 8)}`,
        name,
        mimeType,
        kind: 'image',
        size: bytes.length,
        data: rawData,
      })
    } else {
      const cleaned = redactSecrets(rawData)
      if (Buffer.byteLength(cleaned, 'utf8') > STUDIO_TEXT_BYTES) throw new Error('文本附件「' + name + '」超过 200KB 上限')
      result.push({
        id: typeof rec.id === 'string' && rec.id ? rec.id.slice(0, 40) : `att_${randomUUID().slice(0, 8)}`,
        name,
        mimeType,
        kind: 'text',
        size: Buffer.byteLength(cleaned, 'utf8'),
        data: cleaned,
      })
    }
  }
  return result
}

/** Bind the proposal to this turn, without copying attachment data into approvals or tool traces. */
export function dispatchAttachmentSource(message: AssistantMessage): AssistantDispatchPayload['attachmentSource'] {
  if (message.role !== 'user' || !message.attachments?.length) return undefined
  return {
    messageId: message.id,
    names: message.attachments.map(item => item.name),
    digest: createHash('sha256').update(JSON.stringify(message.attachments)).digest('hex'),
  }
}

export function approvedAttachments(source: AssistantDispatchPayload['attachmentSource'], messages: AssistantMessage[]) {
  if (!source) return undefined
  const message = messages.find(item => item.id === source.messageId)
  if (!message?.attachments?.length || dispatchAttachmentSource(message)?.digest !== source.digest) {
    throw new Error('审批时的原始附件已缺失或变更，请重新提交交接请求')
  }
  return StudioHandoffAttachments.parse(message.attachments.map(({ kind, name, data }) => ({ kind, name, data })))
}

export function formatTextWithAttachments(text: string, attachments?: AssistantAttachment[]): string {
  const textAttachments = (attachments ?? []).filter((item) => item.kind === 'text')
  if (!textAttachments.length) return text
  const blocks = textAttachments.map(
    (item) => `\n\n<attachment name="${item.name.replace(/"/g, '')}">\n${truncateText(item.data, MAX_TEXT_ATTACHMENT_CHARS)}\n</attachment>`,
  )
  return `${text}${blocks.join('')}`
}

export function historyToPiMessages(
  messages: AssistantMessage[],
  compactedCount: number,
  model: Model<Api>,
): Message[] {
  const activeSlice = messages.slice(Math.max(0, compactedCount)).slice(-MAX_HISTORY_MESSAGES)
  const result: Message[] = []
  for (const item of activeSlice) {
    const timestamp = Date.parse(item.createdAt) || Date.now()
    if (item.role === 'user') {
      result.push({
        role: 'user',
        content: formatTextWithAttachments(item.text, item.attachments),
        timestamp,
      })
    } else if (item.text.trim()) {
      result.push({
        role: 'assistant',
        content: [{ type: 'text', text: item.text }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO_USAGE,
        stopReason: 'stop',
        timestamp,
      })
    }
  }
  return result
}

export function approvalLabel(action: AssistantApproval['action'], customLabel?: string): string {
  switch (action) {
    case 'project_start':
      return '启动项目'
    case 'project_stop':
      return '停止项目'
    case 'project_restart':
      return '重启项目'
    case 'project_sync_plugins':
      return '同步公共插件'
    case 'task_dispatch':
      return '交接任务到项目'
    case 'studio_operation':
      return customLabel || 'Studio 管理操作'
  }
}

export function sanitizeToolTraceArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {}
  const copy = { ...(args as Record<string, unknown>) }
  if ('apiKey' in copy) copy.apiKey = '[REDACTED]'
  if (typeof copy.url === 'string' && /\/\/[^/@\s]+@/.test(copy.url)) {
    copy.url = redactProxyUrl(copy.url)
  }
  if (Array.isArray(copy.sharedEnv)) copy.sharedEnv = sanitizeSharedEnvPayload(copy.sharedEnv)
  if ('value' in copy && copy.value && typeof copy.value === 'object') copy.value = sanitizeSourceValuePayload(copy.value)
  if ('raw' in copy) copy.raw = '[REDACTED]'
  if (copy.headersTemplate && typeof copy.headersTemplate === 'object') {
    copy.headersTemplate = Object.fromEntries(
      Object.keys(copy.headersTemplate as Record<string, unknown>).map((k) => [k, '[REDACTED]']),
    )
  }
  return copy
}
