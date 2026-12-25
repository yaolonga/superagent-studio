/** Signed Studio → project handoff. Omit attachments for a text-only request. */
import { z } from 'zod'
import { key } from './ids.js'

/** Stable across HTTP retries. A follow-up keeps the dispatch ID but receives a new trigger. */
export const studioTriggerId = (messageId: string): string => key('studio', messageId)

export const STUDIO_MAX_ATTACHMENTS = 4
export const STUDIO_IMAGE_BYTES = 2 * 1024 * 1024
export const STUDIO_TEXT_BYTES = 200 * 1024
// Four base64 images, message text and JSON overhead.
export const STUDIO_HANDOFF_BYTES = 12 * 1024 * 1024

const fileName = z.string().trim().min(1).max(120)
const imageData = z.string().min(1).max(Math.ceil(STUDIO_IMAGE_BYTES / 3) * 4).refine(value => {
  const bytes = Buffer.from(value, 'base64')
  return bytes.length <= STUDIO_IMAGE_BYTES && bytes.toString('base64') === value
}, 'Invalid or oversized image')
const textData = z.string().min(1).max(STUDIO_TEXT_BYTES)
  .refine(value => Buffer.byteLength(value, 'utf8') <= STUDIO_TEXT_BYTES, 'Oversized text attachment')

export const StudioHandoffAttachments = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), name: fileName, data: imageData }).strict(),
  z.object({ kind: z.literal('text'), name: fileName, data: textData }).strict(),
])).max(STUDIO_MAX_ATTACHMENTS)
export type StudioHandoffAttachment = z.infer<typeof StudioHandoffAttachments>[number]
