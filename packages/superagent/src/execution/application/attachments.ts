/** Shared inbound attachment contract for both embedded and hosted Workers. */
import { latestAssignment, liveTicket, type Ticket, type Trigger } from '@superagent-studio/core'
import type { Store } from '../../app/store.ts'
import { KV } from '../../kv.ts'

export interface InboundAttachment {
  kind: 'image' | 'file'
  path: string
  name: string
}

/** Stored separately from immutable Triggers. Never include a download code, local file path or provider response. */
export interface AttachmentStatus {
  triggerId: string
  kind: InboundAttachment['kind']
  name: string
  required: boolean
  attempts: number
  status: 'staged' | 'missing'
  reason?: string
}

export type AttachmentResolver = (
  ticket: Ticket, trigger: Trigger, text: string, workDir: string, signal?: AbortSignal,
  contextOnly?: boolean, onStatus?: (items: AttachmentStatus[]) => void,
) => Promise<readonly InboundAttachment[]>

/** A required input failed staging; the worker must not receive the text on its own. */
export class InboundAttachmentsError extends Error {
  constructor(items: AttachmentStatus[]) {
    const missing = items.filter(item => item.required && item.status === 'missing')
    const details = missing.map(item => `${item.name}（${item.reason}）`).join('、')
    super(`必需附件未就绪，已暂停本次输入。请检查来源权限和原文件后重试。${details}`)
  }
}

/** A stopped or replaced Assignment must not overwrite a newer receipt for the same source message. */
export function recordAttachmentStatus(store: Pick<Store, 'tickets' | 'get' | 'set' | 'atomic'>, ticket: Ticket, items: AttachmentStatus[]) {
  if (!items.length) return
  store.atomic(() => {
    const current = store.tickets.get(ticket.id)
    const owner = current && latestAssignment(current)
    if (!current || !liveTicket(current) || !owner || owner.state === 'ended' || owner.id !== latestAssignment(ticket)?.id) return
    const key = KV.inbound.attachments(ticket.id)
    const previous = store.get(key) ?? []
    const triggers = new Set(items.map(item => item.triggerId))
    store.set(key, [...previous.filter(item => !triggers.has(item.triggerId)), ...items])
  })
}

/** Include a warning in the Worker prompt for every missing optional attachment. */
export async function stageInputAttachments(
  resolve: AttachmentResolver | undefined, ticket: Ticket, triggers: Trigger[], contextOnly: boolean, signal?: AbortSignal,
) {
  const attachments: InboundAttachment[] = []
  const missing: string[] = []
  if (resolve) for (const trigger of triggers) {
    signal?.throwIfAborted()
    try {
      const result = await resolve(ticket, trigger, trigger.text, ticket.execution?.directory ?? '', signal, contextOnly, items => {
        for (const item of items) if (item.status === 'missing' && !item.required) {
          missing.push(`${item.name}: ${item.reason}`)
        }
      })
      attachments.push(...result)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof InboundAttachmentsError) throw error
      if (contextOnly) missing.push('上下文附件解析失败')
      else throw new InboundAttachmentsError([{ triggerId: trigger.id, kind: 'file', name: '附件', required: true,
        status: 'missing', attempts: 1, reason: '解析失败' }])
    }
  }
  return { ...(attachments.length ? { attachments } : {}), ...(missing.length ? { missing_optional_attachments: missing } : {}) }
}
