/** Normalizes Studio global assistant dispatch payloads into domain Triggers. */
import { z } from 'zod'
import { StudioHandoffAttachments, studioTriggerId } from '@superagent-studio/contracts/studio-handoff'
import { threadKey, type ChannelRef, type Trigger } from '@superagent-studio/core'

export const SOURCE = 'studio'

export const StudioOriginSchema = z.object({
  kind: z.string().trim().min(1).max(40),
  ref: z.string().trim().min(1).max(200),
  userId: z.string().trim().max(120).optional(),
  displayName: z.string().trim().max(120).optional(),
  replyMessageId: z.string().trim().max(160).optional(),
}).strict()
export type StudioOrigin = z.infer<typeof StudioOriginSchema>

export const StudioIngestPayloadSchema = z.object({
  dispatchId: z.string().trim().regex(/^[A-Za-z0-9_-]{6,80}$/),
  messageId: z.string().trim().regex(/^[A-Za-z0-9_-]{6,100}$/),
  conversationId: z.string().trim().regex(/^[A-Za-z0-9_-]{6,64}$/),
  projectId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  operatorId: z.string().trim().regex(/^[A-Za-z0-9._-]{1,80}$/).default('studio-owner'),
  title: z.string().trim().max(160).optional(),
  text: z.string().trim().min(1).max(16_000),
  at: z.string().trim().max(64).optional(),
  followUp: z.boolean().optional(),
  origin: StudioOriginSchema.optional(),
  attachments: StudioHandoffAttachments.optional(),
}).strict()
export type StudioIngestPayload = z.infer<typeof StudioIngestPayloadSchema>

export { studioTriggerId }

export const studioThreadId = (conversationId: string, dispatchId: string): string =>
  `${conversationId}:${dispatchId}`

export const studioChannel = (
  conversationId: string,
  dispatchId: string,
  projectId: string,
): ChannelRef => ({
  source: SOURCE,
  thread: threadKey({ source: SOURCE, id: studioThreadId(conversationId, dispatchId) }),
  address: { dispatchId, conversationId, projectId },
})

export function studioTrigger(payload: StudioIngestPayload): Trigger {
  const parsedAt = payload.at && Number.isFinite(Date.parse(payload.at))
    ? new Date(Date.parse(payload.at)).toISOString()
    : new Date().toISOString()
  const threadId = studioThreadId(payload.conversationId, payload.dispatchId)
  return {
    id: studioTriggerId(payload.messageId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: threadId }],
    actor: { source: SOURCE, id: payload.operatorId },
    human: true,
    addressed: 'direct',
    at: parsedAt,
    text: payload.text,
    channel: studioChannel(payload.conversationId, payload.dispatchId, payload.projectId),
    meta: {
      dispatchId: payload.dispatchId,
      conversationId: payload.conversationId,
      projectId: payload.projectId,
      messageId: payload.messageId,
      direct: true,
      ...(payload.title ? { title: payload.title } : {}),
      ...(payload.followUp ? { followUp: true } : {}),
      ...(payload.origin ? { origin: payload.origin } : {}),
    },
  }
}
