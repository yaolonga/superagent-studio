/** Shared extractor for local Markdown image (`![alt](/abs/path)`) and file (`[label](/abs/path)`) attachments across IM channels. */
import { stat } from 'node:fs/promises'
import { basename, extname, isAbsolute } from 'node:path'

const LOCAL_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g
const LOCAL_LINK_RE = /(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/g
const MAX_PER_KIND = 5
export const DEFAULT_MAX_MEDIA_BYTES = 20 * 1024 * 1024

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function normalizeLocalPath(rawPath: string): string | undefined {
  const cleanPath = rawPath.replace(/^file:\/\//i, '')
  if (/^(?:https?:)?\/\//i.test(cleanPath)) return undefined
  if (!isAbsolute(cleanPath) && !/^[a-zA-Z]:[\\/]/.test(cleanPath)) return undefined
  return cleanPath
}

/** Extracts local Markdown image references (`![alt](/path/to/img.png)`) and returns cleaned display text. */
export function extractLocalMarkdownImages(text: string) {
  const images: { alt: string; path: string }[] = []
  let incomplete = false
  const cleanedText = text.replace(LOCAL_IMAGE_RE, (full, alt: string, rawPath: string) => {
    const cleanPath = normalizeLocalPath(rawPath)
    if (!cleanPath) return full
    const mime = IMAGE_MIME_BY_EXT[extname(cleanPath).toLowerCase()]
    if (!mime || images.length >= MAX_PER_KIND) incomplete = true
    else images.push({ alt: alt.trim(), path: cleanPath })
    return alt.trim() ? `[${alt.trim()}]` : ''
  }).replace(/\n{3,}/g, '\n\n').trim()
  return { cleanedText: cleanedText || (images.length || incomplete ? '[image]' : ''), images, incomplete }
}

/** Keep the original positions for Feishu's idempotency keys even when a file is unavailable. */
export async function extractLocalMarkdownMedia(
  text: string,
  maxBytes: number = DEFAULT_MAX_MEDIA_BYTES,
) {
  const extracted = extractLocalMarkdownImages(text)
  let incomplete = extracted.incomplete
  const files: { label: string; path: string }[] = []
  const cleanedText = extracted.cleanedText.replace(LOCAL_LINK_RE, (full, label: string, rawPath: string) => {
    const cleanPath = normalizeLocalPath(rawPath)
    if (!cleanPath || IMAGE_MIME_BY_EXT[extname(cleanPath).toLowerCase()]) return full
    if (files.length >= MAX_PER_KIND) incomplete = true
    else files.push({ label: label.trim(), path: cleanPath })
    return label.trim() ? `[${label.trim()}]` : basename(cleanPath)
  }).replace(/\n{3,}/g, '\n\n').trim()

  async function available<T extends { path: string }>(items: T[]) {
    const accepted: (T & { index: number })[] = []
    for (const [index, item] of items.entries()) {
      const info = await stat(item.path).catch(() => undefined)
      if (info?.isFile() && info.size > 0 && info.size <= maxBytes) accepted.push({ ...item, index })
      else incomplete = true
    }
    return accepted
  }
  const images = await available(extracted.images)
  const documents = await available(files)
  return { cleanedText, images, files: documents, incomplete }
}

/** The body already went out. A partial delivery needs reconciliation, never a retry of the body. */
export async function sendLocalMarkdownMedia(
  media: Awaited<ReturnType<typeof extractLocalMarkdownMedia>>,
  send: (path: string, kind: 'image' | 'file', index: number) => Promise<'sent' | 'unknown' | 'gone'>,
): Promise<'sent' | 'unknown'> {
  let incomplete = media.incomplete
  for (const [kind, items] of [['image', media.images], ['file', media.files]] as const) {
    for (const item of items) {
      try {
        if (await send(item.path, kind, item.index) !== 'sent') incomplete = true
      } catch {
        incomplete = true
      }
    }
  }
  return incomplete ? 'unknown' : 'sent'
}
