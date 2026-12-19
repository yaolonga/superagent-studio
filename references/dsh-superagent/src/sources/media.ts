/** Shared extractor for local Markdown image (`![alt](/abs/path)`) and file (`[label](/abs/path)`) attachments across IM channels. */
import { stat } from 'node:fs/promises'
import { basename, extname, isAbsolute } from 'node:path'

const LOCAL_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g
const LOCAL_LINK_RE = /(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/g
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
export async function extractLocalMarkdownMedia(
  text: string,
  maxBytes: number = DEFAULT_MAX_MEDIA_BYTES,
): Promise<{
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
      if (info.isFile() && info.size > 0 && info.size <= maxBytes) existingPaths.add(candidate.path)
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
