/** Studio outbound channel: buffers replies and artifact metadata in a durable cursor-based SSE event bus. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ArtifactDelivery, OutboundArtifact, OutboundMessage } from '@superagent-studio/core'
import type { ChannelLink } from '../kind.ts'
import { studioTriggerId } from './trigger.ts'

export interface StudioEventArtifact {
  id: string
  fileName: string
  size: number
  url: string
}

export interface StudioStreamAlert {
  kind: string
  incidentId: string
  level: number
  ticketId?: string
}

export interface StudioStreamEvent {
  seq: number
  messageId: string
  kind: string
  dispatchId?: string
  conversationId?: string
  projectId: string
  thread?: string
  text: string
  at: string
  ticketId?: string
  reportVersion?: string
  interaction?: unknown
  artifact?: StudioEventArtifact
  alert?: StudioStreamAlert
}

interface PersistedStudioEvents {
  nextSeq: number
  events: StudioStreamEvent[]
}

const MAX_BUFFERED_EVENTS = 500

export class StudioEventBus {
  private nextSeq = 1
  private events: StudioStreamEvent[] = []
  private readonly listeners = new Set<(event: StudioStreamEvent) => void>()

  constructor(private readonly filePath?: string) {
    this.load()
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedStudioEvents>
      if (Array.isArray(parsed.events)) {
        this.events = parsed.events
          .filter((item): item is StudioStreamEvent => Boolean(item && typeof item.seq === 'number' && typeof item.messageId === 'string'))
          .slice(-MAX_BUFFERED_EVENTS)
      }
      const maxSeq = this.events.reduce((max, item) => Math.max(max, item.seq), 0)
      this.nextSeq = typeof parsed.nextSeq === 'number' && parsed.nextSeq > maxSeq ? Math.floor(parsed.nextSeq) : maxSeq + 1
    } catch {
      this.events = []
      this.nextSeq = 1
    }
  }

  private persist(): void {
    if (!this.filePath) return
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const tmp = `${this.filePath}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ nextSeq: this.nextSeq, events: this.events })}\n`, { mode: 0o600 })
      renameSync(tmp, this.filePath)
    } catch {
      /* keep in-memory delivery alive */
    }
  }

  publish(payload: Omit<StudioStreamEvent, 'seq'>): StudioStreamEvent {
    const event: StudioStreamEvent = { ...payload, seq: this.nextSeq++ }
    this.events.push(event)
    if (this.events.length > MAX_BUFFERED_EVENTS) {
      this.events = this.events.slice(-MAX_BUFFERED_EVENTS)
    }
    this.persist()
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        /* listener isolation */
      }
    }
    return event
  }

  since(afterSeq: number): StudioStreamEvent[] {
    const cursor = Number.isFinite(afterSeq) && afterSeq >= 0 ? Math.floor(afterSeq) : 0
    return this.events.filter((item) => item.seq > cursor)
  }

  subscribe(listener: (event: StudioStreamEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}

let activeEventBus: StudioEventBus | undefined

export function bindStudioEventBus(bus: StudioEventBus | undefined): void {
  activeEventBus = bus
}

export function studioEventBus(): StudioEventBus | undefined {
  return activeEventBus
}

export function studioLink(address: Record<string, string>): ChannelLink {
  return {
    url: '',
    label: { zh: 'Studio 全局会话', en: 'Studio assistant' },
    ...(address.messageId ? { triggerId: studioTriggerId(address.messageId) } : {}),
  }
}

export async function sendStudio(
  message: OutboundMessage,
  bus: StudioEventBus | undefined = activeEventBus,
): Promise<'sent' | 'gone'> {
  if (!bus) throw new Error('Studio event stream bus is unavailable')
  const { dispatchId, conversationId, projectId } = message.channel.address
  if (!dispatchId || !conversationId || !projectId) return 'gone'
  bus.publish({
    messageId: message.id,
    kind: message.kind,
    dispatchId,
    conversationId,
    projectId,
    thread: message.channel.thread,
    text: message.text,
    at: new Date().toISOString(),
    ...(message.ticketId ? { ticketId: message.ticketId } : {}),
    ...(message.reportVersion ? { reportVersion: message.reportVersion } : {}),
    ...(message.interaction ? { interaction: message.interaction } : {}),
  })
  return 'sent'
}

export function sendStudioAlert(
  projectId: string,
  alert: { kind: string; incidentId: string; level: number; text: string; ticketId?: string },
  bus: StudioEventBus | undefined = activeEventBus,
): StudioStreamEvent | undefined {
  if (!bus || !projectId) return undefined
  return bus.publish({
    messageId: `alert:${alert.incidentId}:${alert.level}`,
    kind: 'system_alert',
    projectId,
    text: alert.text,
    at: new Date().toISOString(),
    ...(alert.ticketId ? { ticketId: alert.ticketId } : {}),
    alert: {
      kind: alert.kind,
      incidentId: alert.incidentId,
      level: alert.level,
      ...(alert.ticketId ? { ticketId: alert.ticketId } : {}),
    },
  })
}

export async function sendStudioArtifact(
  message: OutboundMessage,
  artifact: OutboundArtifact,
  bus: StudioEventBus | undefined = activeEventBus,
): Promise<ArtifactDelivery> {
  if (!bus) throw new Error('Studio event stream bus is unavailable')
  const { dispatchId, conversationId, projectId } = message.channel.address
  if (!dispatchId || !conversationId || !projectId) return { state: 'gone' }
  const reportVersion = message.artifact?.reportVersion ?? message.reportVersion ?? ''
  const ticketId = message.ticketId ?? ''
  const artifactId = message.artifact?.id ?? ''
  const proxyUrl = ticketId && reportVersion && artifactId
    ? `/panel/${encodeURIComponent(projectId)}/orchestrator/api/tickets/${encodeURIComponent(ticketId)}/artifacts/${encodeURIComponent(artifactId)}?version=${encodeURIComponent(reportVersion)}`
    : ''
  bus.publish({
    messageId: message.id,
    kind: 'artifact',
    dispatchId,
    conversationId,
    projectId,
    thread: message.channel.thread,
    text: `已生成产物：${artifact.fileName}（${artifact.size} 字节）`,
    at: new Date().toISOString(),
    ...(ticketId ? { ticketId } : {}),
    ...(reportVersion ? { reportVersion } : {}),
    artifact: {
      id: artifactId,
      fileName: artifact.fileName,
      size: artifact.size,
      url: proxyUrl,
    },
  })
  return { state: 'sent', ...(artifactId ? { externalId: artifactId } : {}) }
}
