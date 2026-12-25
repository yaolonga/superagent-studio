import { randomUUID } from 'node:crypto'
import type { Api, Message, Model } from '@earendil-works/pi-ai'
import type {
  AssistantApproval,
  AssistantAttachment,
  AssistantMessage,
} from '../../../../shared/assistant.js'
import { redactProxyUrl, sanitizeSharedEnvPayload, sanitizeSourceValuePayload } from '../ops/shared.js'
import { redactSecrets, truncateText } from '../store.js'
import { ZERO_USAGE } from './models.js'

export const MAX_HISTORY_MESSAGES = 24
export const MAX_ATTACHMENTS = 4
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024
export const MAX_TEXT_ATTACHMENT_CHARS = 12_000
export const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function sanitizeAttachments(raw: unknown): AssistantAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  if (raw.length > MAX_ATTACHMENTS) {
    throw new Error(`单次最多上传 ${MAX_ATTACHMENTS} 个附件`)
  }
  const result: AssistantAttachment[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<AssistantAttachment>
    const name = String(rec.name ?? 'attachment').trim().slice(0, 120) || 'attachment'
    const mimeType = String(rec.mimeType ?? 'application/octet-stream').trim().toLowerCase()
    const kind = rec.kind === 'image' ? 'image' : 'text'
    const rawData = typeof rec.data === 'string' ? rec.data : ''
    if (!rawData) continue
    if (kind === 'image') {
      if (!ALLOWED_IMAGE_MIME.has(mimeType)) {
        throw new Error(`不支持的图片格式：${mimeType}（仅支持 PNG / JPEG / WebP / GIF）`)
      }
      const approxBytes = Math.ceil((rawData.length * 3) / 4)
      if (approxBytes > MAX_IMAGE_BYTES) {
        throw new Error(`图片「${name}」超过 2MB 上限`)
      }
      result.push({
        id: typeof rec.id === 'string' && rec.id ? rec.id.slice(0, 40) : `att_${randomUUID().slice(0, 8)}`,
        name,
        mimeType,
        kind: 'image',
        size: approxBytes,
        data: rawData,
      })
    } else {
      const cleaned = truncateText(redactSecrets(rawData), MAX_TEXT_ATTACHMENT_CHARS)
      result.push({
        id: typeof rec.id === 'string' && rec.id ? rec.id.slice(0, 40) : `att_${randomUUID().slice(0, 8)}`,
        name,
        mimeType,
        kind: 'text',
        size: Number(rec.size) || Buffer.byteLength(cleaned, 'utf8'),
        data: cleaned,
      })
    }
  }
  return result
}

export function formatTextWithAttachments(text: string, attachments?: AssistantAttachment[]): string {
  const textAttachments = (attachments ?? []).filter((item) => item.kind === 'text')
  if (!textAttachments.length) return text
  const blocks = textAttachments.map(
    (item) => `\n\n<attachment name="${item.name.replace(/"/g, '')}">\n${item.data}\n</attachment>`,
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
