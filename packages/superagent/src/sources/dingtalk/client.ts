/**
 * DingTalk Stream WebSocket client and OpenAPI / SessionWebhook outbound message sender.
 * Uses Node.js built-in `fetch` and `WebSocket` so no external SDK dependency is required.
 */
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { ArtifactDelivery, OutboundArtifact, OutboundMessage } from '@superagent-studio/core'
import { checkedImText } from '../../infra/text.ts'
import { DEFAULT_MAX_MEDIA_BYTES, IMAGE_MIME_BY_EXT, extractLocalMarkdownImages, extractLocalMarkdownMedia } from '../media.ts'

export { extractLocalMarkdownImages, extractLocalMarkdownMedia } from '../media.ts'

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
const REQUEST_TIMEOUT = 30_000
const MEDIA_TIMEOUT = 90_000
const MAX_SENT_IDS = 500
type PostOutcome = 'sent' | 'gone' | 'unknown'
const sentMessageIds = new Map<string, 'sent' | 'unknown'>()

function rememberPost(messageId: string, status: 'sent' | 'unknown'): void {
  sentMessageIds.set(messageId, status)
  if (sentMessageIds.size > MAX_SENT_IDS) {
    const oldest = sentMessageIds.keys().next().value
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
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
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
  signal?: AbortSignal,
): Promise<{ endpoint: string; ticket: string }> {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT)
  const res = await fetchImpl('https://api.dingtalk.com/v1.0/gateway/connections/open', {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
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
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify({ downloadCode, robotCode: clientId }),
  })
  if (!metaRes.ok) throw new Error(`DingTalk messageFiles download HTTP ${metaRes.status}: ${await metaRes.text()}`)
  const meta = await metaRes.json() as { downloadUrl?: string }
  if (!meta.downloadUrl) throw new Error('DingTalk messageFiles download response missing downloadUrl')
  const fileRes = await fetchImpl(meta.downloadUrl, { signal: AbortSignal.timeout(MEDIA_TIMEOUT) })
  if (!fileRes.ok) throw new Error(`DingTalk file fetch HTTP ${fileRes.status}`)
  const data = Buffer.from(await fileRes.arrayBuffer())
  const contentType = fileRes.headers.get('content-type') ?? undefined
  return { data, ...(contentType ? { contentType } : {}) }
}

/** Uploads a local image or file to DingTalk temporary media storage and returns its `media_id`. */
export async function uploadDingTalkMedia(
  token: string,
  filePath: string,
  fetchImpl: FetchLike = fetch,
  mediaType: 'image' | 'file' = 'image',
  fileName = basename(filePath),
): Promise<string> {
  const data = await readFile(filePath)
  const mime = mediaType === 'image'
    ? (IMAGE_MIME_BY_EXT[extname(fileName).toLowerCase()] ?? 'image/png')
    : 'application/octet-stream'
  const form = new FormData()
  form.append('media', new Blob([data], { type: mime }), fileName)
  const res = await fetchImpl(
    `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(token)}&type=${mediaType}`,
    { method: 'POST', body: form, signal: AbortSignal.timeout(MEDIA_TIMEOUT) },
  )
  if (!res.ok) throw new Error(`DingTalk media upload HTTP ${res.status}: ${await res.text()}`)
  const body = await res.json() as { errcode?: number; errmsg?: string; media_id?: string }
  if (body.errcode && body.errcode !== 0) {
    throw new Error(`DingTalk media upload error ${body.errcode}: ${body.errmsg ?? ''}`)
  }
  if (!body.media_id) throw new Error('DingTalk media upload response missing media_id')
  return body.media_id
}

// Only failures known to precede transmission may be retried without a server-side idempotency key.
async function postOnce(fetchImpl: FetchLike, url: string, headers: Record<string, string>, payload: unknown) {
  const body = JSON.stringify(payload)
  try {
    return await fetchImpl(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT), method: 'POST', headers, body })
  } catch (error) {
    const cause = error instanceof Error && error.cause ? error.cause : error
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    if (code && ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) throw error
    return undefined
  }
}

async function postRobotMessage(
  token: string,
  config: { clientId: string },
  address: Record<string, string>,
  msgKey: string,
  msgParam: Record<string, unknown>,
  fetchImpl: FetchLike,
  onSent?: (sentId: string) => void,
): Promise<PostOutcome> {
  const { conversationId, conversationType, senderId } = address
  const isDm = conversationType === '1'
  const url = isDm
    ? 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'
    : 'https://api.dingtalk.com/v1.0/robot/groupMessages/send'
  const payload = isDm
    ? { robotCode: config.clientId, userIds: [senderId], msgKey, msgParam: JSON.stringify(msgParam) }
    : { robotCode: config.clientId, openConversationId: conversationId, msgKey, msgParam: JSON.stringify(msgParam) }
  const res = await postOnce(fetchImpl, url, { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token }, payload)
  if (!res) return 'unknown'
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

/** Sends one artifact. An ambiguous robot POST is surfaced for reconciliation. */
export async function sendDingTalkArtifact(message: OutboundMessage, artifact: OutboundArtifact,
  config: { clientId: string; clientSecret: string }, fetchImpl: FetchLike = fetch, onSent?: (sentId: string) => void): Promise<ArtifactDelivery> {
  const { conversationId, appId } = message.channel.address
  if (appId && appId !== config.clientId) return { state: 'gone' }
  if (!conversationId || !config.clientId || !config.clientSecret || artifact.size > DEFAULT_MAX_MEDIA_BYTES) return { state: 'unsupported' }
  const extension = extname(artifact.fileName).toLowerCase()
  const isImage = !!IMAGE_MIME_BY_EXT[extension]
  const token = await getDingTalkToken(config.clientId, config.clientSecret, fetchImpl)
  const mediaId = await uploadDingTalkMedia(token, artifact.path, fetchImpl, isImage ? 'image' : 'file', artifact.fileName)
  const payload = isImage ? { photoURL: mediaId }
    : { mediaId, fileName: artifact.fileName, fileType: extension.slice(1) || 'txt' }
  let externalId: string | undefined
  const outcome = await postRobotMessage(token, config, message.channel.address, isImage ? 'sampleImageMsg' : 'sampleFile',
    payload, fetchImpl, value => { externalId ??= value; onSent?.(value) })
  return outcome === 'sent' ? { state: 'sent', externalId } : { state: outcome }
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
): Promise<PostOutcome> {
  const { conversationId, sessionWebhook } = message.channel.address
  const cacheKey = JSON.stringify([config.clientId, conversationId, message.channel.thread, message.id])
  const prior = sentMessageIds.get(cacheKey)
  if (prior) return prior
  const rawText = checkedImText(message.text)
  const hasOpenApi = Boolean(config.clientId && config.clientSecret && conversationId)
  const { cleanedText, images, files } = message.reportVersion && !message.localMarkdown ? { cleanedText: rawText, images: [], files: [] }
    : hasOpenApi ? await extractLocalMarkdownMedia(rawText) : { ...extractLocalMarkdownImages(rawText), files: [] }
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
      fetchImpl,
      onSent,
    )
    if (status === 'gone') return 'gone'
    rememberPost(cacheKey, status)
    if (status === 'unknown') return status

    const sendAttachments = async <T extends { path: string }>(
      items: readonly T[],
      mediaType: 'image' | 'file',
      format: (mediaId: string, item: T) => [msgKey: string, msgParam: Record<string, unknown>],
    ) => {
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!
        try {
          const mediaId = await uploadDingTalkMedia(token, item.path, fetchImpl, mediaType)
          const [msgKey, msgParam] = format(mediaId, item)
          await postRobotMessage(token, config, message.channel.address, msgKey, msgParam, fetchImpl, onSent)
        } catch {
          // Best-effort attachment upload; never fail the already-delivered text reply.
        }
      }
    }

    await sendAttachments(images, 'image', mediaId => ['sampleImageMsg', { photoURL: mediaId }])
    await sendAttachments(files, 'file', (mediaId, file) => {
      const fileName = basename(file.path)
      return ['sampleFile', { mediaId, fileName, fileType: extname(fileName).slice(1).toLowerCase() || 'txt' }]
    })
    return 'sent'
  }

  if (sessionWebhook) {
    const res = await postOnce(fetchImpl, sessionWebhook, { 'content-type': 'application/json' }, { msgtype: 'markdown', markdown: { title, text } })
    if (!res) { rememberPost(cacheKey, 'unknown'); return 'unknown' }
    if (res.ok) {
      const result = await res.json().catch(() => undefined) as { errcode?: number } | undefined
      if (result?.errcode) throw new Error(`DingTalk webhook rejected message (${result.errcode})`)
      rememberPost(cacheKey, 'sent')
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
