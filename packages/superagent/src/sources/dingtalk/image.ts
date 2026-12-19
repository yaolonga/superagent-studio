/** Downloads DingTalk message images via `downloadCode` and saves them as model-visible attachments. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import { downloadDingTalkFile, type FetchLike } from './client.ts'

const IMAGE_TAG_RE = /\[dingtalk-image:([^\]]+)\]/g

/** Extracts DingTalk download codes embedded in normalized message text. */
export function dingtalkImageKeys(text: string): string[] {
  const keys = new Set<string>()
  for (const match of text.matchAll(IMAGE_TAG_RE)) {
    const code = match[1]?.trim()
    if (code) keys.add(code)
  }
  return [...keys]
}

export interface DingTalkAdmissionImage {
  source_message_id: string
  image_key: string
  image: ImageAttachmentRef
}

export function detectImageMediaType(data: Buffer, contentType?: string): ImageMediaType | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6 && data.subarray(0, 6).toString('ascii') === 'GIF87a') return 'image/gif'
  if (data.length >= 6 && data.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif'
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'

  const normalized = contentType?.split(';')[0]?.trim().toLowerCase()
  if (normalized === 'image/png' || normalized === 'image/jpeg' || normalized === 'image/webp' || normalized === 'image/gif') {
    return normalized
  }
  return undefined
}

export const EXT_FOR_MIME: Record<ImageMediaType, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

export async function readDingTalkAdmissionImage(
  agent: Agent,
  config: { clientId: string; clientSecret: string },
  messageId: string,
  text: string,
  downloadCode: string,
  signal: AbortSignal,
  fetchImpl: FetchLike = fetch,
): Promise<DingTalkAdmissionImage> {
  if (!dingtalkImageKeys(text).includes(downloadCode)) {
    throw new Error('Choose an image key from this source message')
  }
  if (!config.clientId || !config.clientSecret) {
    throw new Error('DingTalk credentials are not configured')
  }
  const attachments = agent.ctx.get('attachments')
  if (!attachments) throw new Error('Image reading is unavailable: no attachment service is mounted')

  const route = agent.session.requestHeader()?.config
  const provider = route?.provider ?? agent.options.provider
  const model = route?.model ?? agent.options.model
  const llm = agent.ctx.get('llm')
  if (!llm || !provider || !model) throw new Error('Image reading is unavailable: the current model route is unresolved')
  const info = await llm.resolveModelInfo(provider, model, signal)
  if (!info.inputModalities?.includes('image')) {
    throw new Error(`Model ${model} does not support image input; the image has not been inspected`)
  }
  signal.throwIfAborted()

  const { data, contentType } = await downloadDingTalkFile(config.clientId, config.clientSecret, downloadCode, fetchImpl)
  signal.throwIfAborted()

  const mediaType = detectImageMediaType(data, contentType)
  if (!mediaType) throw new Error('The downloaded DingTalk resource is not a supported PNG/JPEG/WebP/GIF image')
  const maxBytes = Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)
  if (data.byteLength > maxBytes) throw new Error('The image exceeds the deployment byte limit')

  const image = await attachments.saveImage({
    data,
    mediaType,
    name: `dingtalk-${messageId}${EXT_FOR_MIME[mediaType]}`,
  })
  signal.throwIfAborted()
  return { source_message_id: messageId, image_key: downloadCode, image }
}
