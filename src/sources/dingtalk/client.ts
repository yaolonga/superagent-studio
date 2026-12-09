/**
 * DingTalk Stream WebSocket client and OpenAPI / SessionWebhook outbound message sender.
 * Uses Node.js built-in `fetch` and `WebSocket` so no external SDK dependency is required.
 */
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute } from 'node:path'
import type { OutboundMessage } from '../../core/index.ts'
import { checkedImText } from '../../infra/text.ts'

export interface DingTalkRichTextPart {
  text?: string
  downloadCode?: string
  type?: string
}

export interface DingTalkMessageContent {
  downloadCode?: string
  pictureDownloadCode?: string
  fileName?: string
  richText?: DingTalkRichTextPart[]
  text?: string
}

export interface DingTalkRepliedMessage {
  msgId?: string
  senderId?: string
  senderStaffId?: string
  senderNick?: string
  msgtype?: string
  createAt?: number
  content?: DingTalkMessageContent | string
  text?: { content?: string }
}

export interface DingTalkBotMessage {
  msgId: string
  conversationId: string
  conversationType: '1' | '2' | string
  conversationTitle?: string
  senderId?: string
  senderStaffId?: string
  senderCorpId?: string
  robotCode?: string
  senderNick?: string
  isInAtList?: boolean
  msgtype?: string
  text?: { content?: string }
  content?: DingTalkMessageContent
  createAt?: number
  sessionWebhook?: string
  repliedMsg?: DingTalkRepliedMessage
}

export interface StreamFrame {
  specVersion?: string
  type: 'SYSTEM' | 'CALLBACK' | string
  headers: {
    appId?: string
    connectionId?: string
    contentType?: string
    messageId: string
    time?: string
    topic: string
  }
  data: string
}

export type FetchLike = typeof fetch

interface TokenCache {
  token: string
  expiresAt: number
}

const tokenCache = new Map<string, TokenCache>()
const MAX_SENT_IDS = 500
const sentMessageIds = new Set<string>()

function rememberSent(messageId: string): void {
  sentMessageIds.add(messageId)
  if (sentMessageIds.size > MAX_SENT_IDS) {
    const oldest = sentMessageIds.values().next().value
    if (oldest) sentMessageIds.delete(oldest)
  }
}

/** Clears the cached DingTalk OpenAPI access token and sent-message idempotency cache (for tests). */
export function clearDingTalkTokenCache(): void {
  tokenCache.clear()
  sentMessageIds.clear()
}

/** Obtains and caches an enterprise DingTalk OpenAPI access token. */
export async function getDingTalkToken(clientId: string, clientSecret: string, fetchImpl: FetchLike = fetch): Promise<string> {
  const cacheKey = `${clientId}:${clientSecret}`
  const cached = tokenCache.get(cacheKey)
  if (cached && Date.now() < cached.expiresAt) return cached.token

  const res = await fetchImpl('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
  })
  if (!res.ok) throw new Error(`DingTalk accessToken HTTP ${res.status}: ${await res.text()}`)
  const body = await res.json() as { accessToken?: string; expireIn?: number }
  if (!body.accessToken) throw new Error('DingTalk accessToken response missing accessToken')
  const ttlMs = Math.max(60_000, ((body.expireIn ?? 7200) - 60) * 1000)
  tokenCache.set(cacheKey, { token: body.accessToken, expiresAt: Date.now() + ttlMs })
  return body.accessToken
}

/** Opens a DingTalk Stream gateway connection and returns `{ endpoint, ticket }`. */
export async function openDingTalkStream(
  clientId: string,
  clientSecret: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ endpoint: string; ticket: string }> {
  const res = await fetchImpl('https://api.dingtalk.com/v1.0/gateway/connections/open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clientId,
      clientSecret,
      subscriptions: [
        { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
      ],
    }),
  })
  if (!res.ok) throw new Error(`DingTalk stream open HTTP ${res.status}: ${await res.text()}`)
  const body = await res.json() as { endpoint?: string; ticket?: string }
  if (!body.endpoint || !body.ticket) throw new Error('DingTalk stream open response missing endpoint or ticket')
  return { endpoint: body.endpoint, ticket: body.ticket }
}

/** Downloads a message file or image from DingTalk using a Stream `downloadCode`. */
export async function downloadDingTalkFile(
  clientId: string,
  clientSecret: string,
  downloadCode: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ data: Buffer; contentType?: string }> {
  const token = await getDingTalkToken(clientId, clientSecret, fetchImpl)
  const metaRes = await fetchImpl('https://api.dingtalk.com/v1.0/robot/messageFiles/download', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify({ downloadCode, robotCode: clientId }),
  })
  if (!metaRes.ok) throw new Error(`DingTalk messageFiles download HTTP ${metaRes.status}: ${await metaRes.text()}`)
  const meta = await metaRes.json() as { downloadUrl?: string }
  if (!meta.downloadUrl) throw new Error('DingTalk messageFiles download response missing downloadUrl')
  const fileRes = await fetchImpl(meta.downloadUrl)
  if (!fileRes.ok) throw new Error(`DingTalk file fetch HTTP ${fileRes.status}`)
  const data = Buffer.from(await fileRes.arrayBuffer())
  const contentType = fileRes.headers.get('content-type') ?? undefined
  return { data, ...(contentType ? { contentType } : {}) }
}

const LOCAL_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g
const LOCAL_LINK_RE = /(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/g
const MAX_DINGTALK_MEDIA_BYTES = 20 * 1024 * 1024
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function normalizeLocalPath(rawPath: string): string | undefined {
  const cleanPath = rawPath.replace(/^file:\/\//i, '')
  if (/^https?:\/\//i.test(cleanPath)) return undefined
  if (!isAbsolute(cleanPath) && !/^[a-zA-Z]:[\\/]/.test(cleanPath)) return undefined
  return cleanPath
}

/** Extracts local Markdown image references (`![alt](/path/to/img.png)`) and returns cleaned display text. */
export function extractLocalMarkdownImages(text: string): { cleanedText: string; images: { alt: string; path: string }[] } {
  const images: { alt: string; path: string }[] = []
  const cleanedText = text.replace(LOCAL_IMAGE_RE, (full, alt: string, rawPath: string) => {
    const cleanPath = normalizeLocalPath(rawPath)
    if (!cleanPath) return full
    const mime = IMAGE_MIME_BY_EXT[extname(cleanPath).toLowerCase()]
    if (!mime) return full
    if (images.length < 5) images.push({ alt: alt.trim(), path: cleanPath })
    return alt.trim() ? `[${alt.trim()}]` : ''
  }).replace(/\n{3,}/g, '\n\n').trim()
  return { cleanedText, images }
}

/** Extracts both local Markdown images and existing local non-image file links (`[label](/abs/path/doc.md)`). */
export async function extractLocalMarkdownMedia(text: string): Promise<{
  cleanedText: string
  images: { alt: string; path: string }[]
  files: { label: string; path: string }[]
}> {
  const { cleanedText: afterImages, images } = extractLocalMarkdownImages(text)
  const candidates: { full: string; label: string; path: string }[] = []
  for (const match of afterImages.matchAll(LOCAL_LINK_RE)) {
    const cleanPath = normalizeLocalPath(match[2]!)
    if (!cleanPath || IMAGE_MIME_BY_EXT[extname(cleanPath).toLowerCase()]) continue
    candidates.push({ full: match[0], label: match[1]!.trim(), path: cleanPath })
  }
  const existingPaths = new Set<string>()
  for (const candidate of candidates) {
    if (existingPaths.size >= 5) break
    try {
      const info = await stat(candidate.path)
      if (info.isFile() && info.size > 0 && info.size <= MAX_DINGTALK_MEDIA_BYTES) existingPaths.add(candidate.path)
    } catch {
      // Leave missing/unreadable paths untouched in the markdown text.
    }
  }
  const files: { label: string; path: string }[] = []
  const cleanedText = afterImages.replace(LOCAL_LINK_RE, (full, label: string, rawPath: string) => {
    const cleanPath = normalizeLocalPath(rawPath)
    if (!cleanPath || !existingPaths.has(cleanPath)) return full
    if (files.length < 5) files.push({ label: label.trim(), path: cleanPath })
    return label.trim() ? `[${label.trim()}]` : basename(cleanPath)
  }).replace(/\n{3,}/g, '\n\n').trim()
  return { cleanedText, images, files }
}

/** Uploads a local image or file to DingTalk temporary media storage and returns its `media_id`. */
export async function uploadDingTalkMedia(
  token: string,
  filePath: string,
  fetchImpl: FetchLike = fetch,
  mediaType: 'image' | 'file' = 'image',
): Promise<string> {
  const data = await readFile(filePath)
  const mime = mediaType === 'image'
    ? (IMAGE_MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'image/png')
    : 'application/octet-stream'
  const form = new FormData()
  form.append('media', new Blob([data], { type: mime }), basename(filePath))
  const res = await fetchImpl(
    `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(token)}&type=${mediaType}`,
    { method: 'POST', body: form },
  )
  if (!res.ok) throw new Error(`DingTalk media upload HTTP ${res.status}: ${await res.text()}`)
  const body = await res.json() as { errcode?: number; errmsg?: string; media_id?: string }
  if (body.errcode && body.errcode !== 0) {
    throw new Error(`DingTalk media upload error ${body.errcode}: ${body.errmsg ?? ''}`)
  }
  if (!body.media_id) throw new Error('DingTalk media upload response missing media_id')
  return body.media_id
}

async function postRobotMessage(
  token: string,
  config: { clientId: string },
  address: Record<string, string>,
  msgKey: string,
  msgParam: Record<string, unknown>,
  messageId: string,
  fetchImpl: FetchLike,
  onSent?: (sentId: string) => void,
): Promise<'sent' | 'gone'> {
  const { conversationId, conversationType, senderId } = address
  const isDm = conversationType === '1'
  const url = isDm
    ? 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'
    : 'https://api.dingtalk.com/v1.0/robot/groupMessages/send'
  const payload = isDm
    ? { robotCode: config.clientId, userIds: [senderId], msgKey, msgParam: JSON.stringify(msgParam) }
    : { robotCode: config.clientId, openConversationId: conversationId, msgKey, msgParam: JSON.stringify(msgParam) }
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
      body: JSON.stringify(payload),
    })
  } catch (error) {
    // Transport failure after dispatching the HTTP POST: DingTalk has no server-side idempotency key,
    // so treat ambiguous delivery as sent rather than risking duplicate messages on Outbox retry.
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      rememberSent(messageId)
      return 'sent'
    }
    throw error
  }
  if (res.ok) {
    if (onSent) {
      const data = await res.json().catch(() => undefined) as { processQueryKey?: string; messageId?: string } | undefined
      for (const id of [data?.processQueryKey, data?.messageId]) {
        if (typeof id === 'string' && id) onSent(id)
      }
    }
    return 'sent'
  }
  if (res.status === 404 || res.status === 410) return 'gone'
  const detail = await res.text()
  if (/conversation.*not.*exist|invalid.*conversation/i.test(detail)) return 'gone'
  throw new Error(`DingTalk send HTTP ${res.status}: ${detail}`)
}

/**
 * Sends a markdown reply (and uploads any local Markdown image or file attachments as `sampleImageMsg` / `sampleFile`)
 * to a DingTalk group chat or 1:1 DM via OpenAPI (with SessionWebhook fallback).
 * DingTalk's robot send APIs do not support a client idempotency key; we deduplicate confirmed/ambiguous
 * sends locally by `message.id` so Outbox retries do not double-post when a response times out.
 */
export async function sendDingTalkMessage(
  message: OutboundMessage,
  config: { clientId: string; clientSecret: string },
  fetchImpl: FetchLike = fetch,
  onSent?: (sentId: string) => void,
): Promise<'sent' | 'gone'> {
  if (sentMessageIds.has(message.id)) return 'sent'
  const { conversationId, sessionWebhook } = message.channel.address
  const rawText = checkedImText(message.text)
  const hasOpenApi = Boolean(config.clientId && config.clientSecret && conversationId)
  const { cleanedText, images, files } = hasOpenApi
    ? await extractLocalMarkdownMedia(rawText)
    : { ...extractLocalMarkdownImages(rawText), files: [] }
  const text = cleanedText || rawText
  const title = text.split('\n')[0]?.slice(0, 40) || 'Superagent'

  if (hasOpenApi) {
    const token = await getDingTalkToken(config.clientId, config.clientSecret, fetchImpl)
    const status = await postRobotMessage(
      token,
      config,
      message.channel.address,
      'sampleMarkdown',
      { title, text },
      message.id,
      fetchImpl,
      onSent,
    )
    if (status === 'gone') return 'gone'
    rememberSent(message.id)

    const sendAttachments = async <T extends { path: string }>(
      items: readonly T[],
      mediaType: 'image' | 'file',
      suffix: string,
      format: (mediaId: string, item: T) => [msgKey: string, msgParam: Record<string, unknown>],
    ) => {
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!
        try {
          const mediaId = await uploadDingTalkMedia(token, item.path, fetchImpl, mediaType)
          const [msgKey, msgParam] = format(mediaId, item)
          await postRobotMessage(token, config, message.channel.address, msgKey, msgParam, `${message.id}:${suffix}:${i}`, fetchImpl)
        } catch {
          // Best-effort attachment upload; never fail the already-delivered text reply.
        }
      }
    }

    await sendAttachments(images, 'image', 'img', mediaId => ['sampleImageMsg', { photoURL: mediaId }])
    await sendAttachments(files, 'file', 'file', (mediaId, file) => {
      const fileName = basename(file.path)
      return ['sampleFile', { mediaId, fileName, fileType: extname(fileName).slice(1).toLowerCase() || 'txt' }]
    })
    return 'sent'
  }

  if (sessionWebhook) {
    const res = await fetchImpl(sessionWebhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
    })
    if (res.ok) {
      rememberSent(message.id)
      return 'sent'
    }
    if (res.status === 404 || res.status === 410) return 'gone'
    throw new Error(`DingTalk webhook HTTP ${res.status}: ${await res.text()}`)
  }

  return 'gone'
}

/** Builds a DingTalk Stream acknowledgment frame. */
export function streamAck(messageId: string, data: unknown): string {
  return JSON.stringify({
    code: 200,
    headers: { contentType: 'application/json', messageId },
    message: 'OK',
    data: typeof data === 'string' ? data : JSON.stringify(data),
  })
}
