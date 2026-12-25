/** Studio outbound channel: durable, ack-gated cursor-based SSE event bus (never drops unacked events). */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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
  category?: string
  dispatchId?: string
  conversationId?: string
  projectId: string
  thread?: string
  text: string
  at: string
  ticketId?: string
  reportVersion?: string
  requestTriggerId?: string
  expectedArtifactIds?: string[]
  parentMessageId?: string
  interaction?: unknown
  artifact?: StudioEventArtifact
  alert?: StudioStreamAlert
}

interface PersistedStudioEvents {
  epoch: string
  ackedSeq: number
  nextSeq: number
  events: StudioStreamEvent[]
}

/** 仅保留最近已确认（acked）的事件供短暂回放；未确认事件永不丢弃。 */
const MAX_RETAINED_ACKED_EVENTS = 100

/** Persists the project stream and keeps unacknowledged events for Studio to replay after a disconnect. */
export class StudioEventBus {
  private _epoch: string = randomUUID()
  private _ackedSeq = 0
  private _nextSeq = 1
  private events: StudioStreamEvent[] = []
  private unreadable = false
  private readonly listeners = new Set<(event: StudioStreamEvent) => void>()

  constructor(private readonly filePath?: string) {
    this.load()
  }

  get epoch(): string { return this._epoch }
  get ackedSeq(): number { return this._ackedSeq }
  get nextSeq(): number { return this._nextSeq }
  get minSeq(): number { return this.events[0]?.seq ?? this._nextSeq }
  get available(): boolean {
    if (this.unreadable) this.load()
    return !this.unreadable
  }

  meta() {
    return {
      epoch: this._epoch,
      ackedSeq: this._ackedSeq,
      minSeq: this.minSeq,
      nextSeq: this._nextSeq,
    }
  }

  private load(): void {
    if (!this.filePath) return
    try {
      const { epoch, ackedSeq, nextSeq, events } = JSON.parse(readFileSync(this.filePath, 'utf8')) as PersistedStudioEvents
      if (typeof epoch !== 'string' || !epoch.trim() || !Number.isSafeInteger(ackedSeq) || ackedSeq < 0
        || !Number.isSafeInteger(nextSeq) || nextSeq <= ackedSeq || !Array.isArray(events)
        || nextSeq - events.length < 1 || nextSeq - events.length > ackedSeq + 1
        || events.some((event, i) => event?.seq !== nextSeq - events.length + i || !event.messageId)) {
        throw new Error('Invalid Studio event queue')
      }
      this._epoch = epoch
      this._ackedSeq = ackedSeq
      this._nextSeq = nextSeq
      this.events = events
      this.unreadable = false
      this.pruneAcked()
    } catch (error) {
      // 只把首次启动时文件不存在视为新队列。保留异常文件，允许修复后原地恢复，其他来源照常运行。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.unreadable = true
    }
  }

  private pruneAcked(): void {
    const acked: StudioStreamEvent[] = []
    const unacked: StudioStreamEvent[] = []
    for (const item of this.events) {
      if (item.seq <= this._ackedSeq) acked.push(item)
      else unacked.push(item)
    }
    const keptAcked = acked.slice(-MAX_RETAINED_ACKED_EVENTS)
    this.events = [...keptAcked, ...unacked]
  }

  private persist(): void {
    if (!this.filePath) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.${randomUUID().slice(0, 8)}.tmp`
    try {
      const payload: PersistedStudioEvents = {
        epoch: this._epoch,
        ackedSeq: this._ackedSeq,
        nextSeq: this._nextSeq,
        events: this.events,
      }
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 })
      renameSync(tmp, this.filePath)
    } catch (error) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        /* ignore cleanup failure */
      }
      throw error
    }
  }

  publish(payload: Omit<StudioStreamEvent, 'seq'>): StudioStreamEvent {
    if (!this.available) throw new Error('Studio 事件队列读取失败，请检查并恢复 studio-events.json 后重试')
    const prevNextSeq = this._nextSeq
    const prevEvents = this.events
    const event: StudioStreamEvent = { ...payload, seq: this._nextSeq++ }
    this.events = [...this.events, event]
    this.pruneAcked()
    try {
      this.persist()
    } catch (error) {
      this._nextSeq = prevNextSeq
      this.events = prevEvents
      throw error
    }
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        /* listener isolation */
      }
    }
    return event
  }

  ack(seq: number): number {
    if (!this.available) throw new Error('Studio 事件队列不可用，无法确认回告')
    const clamped = Math.max(0, Math.min(Math.floor(Number(seq) || 0), this._nextSeq - 1))
    if (clamped <= this._ackedSeq) return this._ackedSeq
    const prevAck = this._ackedSeq
    const prevEvents = this.events
    this._ackedSeq = clamped
    this.pruneAcked()
    try {
      this.persist()
    } catch (error) {
      this._ackedSeq = prevAck
      this.events = prevEvents
      throw error
    }
    return this._ackedSeq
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
    ...(address.conversationId ? { conversationId: address.conversationId } : {}),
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
    ...(message.category ? { category: message.category } : {}),
    dispatchId,
    conversationId,
    projectId,
    thread: message.channel.thread,
    text: message.text,
    at: new Date().toISOString(),
    ...(message.ticketId ? { ticketId: message.ticketId } : {}),
    ...(message.reportVersion ? { reportVersion: message.reportVersion } : {}),
    ...(message.requestTriggerId ? { requestTriggerId: message.requestTriggerId } : {}),
    ...(message.expectedArtifactIds ? { expectedArtifactIds: message.expectedArtifactIds } : {}),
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
    category: 'completed',
    dispatchId,
    conversationId,
    projectId,
    thread: message.channel.thread,
    text: `已生成产物：${artifact.fileName}（${artifact.size} 字节）`,
    at: new Date().toISOString(),
    ...(ticketId ? { ticketId } : {}),
    ...(reportVersion ? { reportVersion } : {}),
    ...(message.requestTriggerId ? { requestTriggerId: message.requestTriggerId } : {}),
    ...(message.artifact ? { parentMessageId: message.artifact.parentId } : {}),
    artifact: {
      id: artifactId,
      fileName: artifact.fileName,
      size: artifact.size,
      url: proxyUrl,
    },
  })
  return { state: 'sent', ...(artifactId ? { externalId: artifactId } : {}) }
}
