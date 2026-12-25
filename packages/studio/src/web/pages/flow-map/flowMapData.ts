import type {
  AssistantConversationSummary,
  AssistantDispatchRecord,
  AssistantImChannelStatus,
} from '@shared/assistant'
import type { ProfileSummary } from '@shared/types'
import { client } from '../../api/client'
import { readable } from '../../app/activity'

export interface FlowNotificationItem {
  id: string
  kind: 'dispatch_callback' | 'system_alert'
  projectId: string
  ticketId?: string
  eventKind: string
  category?: string
  dispatchId?: string
  messageId: string
  text: string
  status: 'pending' | 'sending' | 'sent' | 'retrying' | 'failed'
  attempts: number
  maxAttempts: number
  nextAttemptAt: string
  lastError?: string
  createdAt: string
  updatedAt: string
}

export interface FlowSourceItem {
  id: string
  state: string
  detail?: string
  provider?: string
}

export interface FlowTicketItem {
  id: string
  projectId: string
  projectLabel: string
  title: string
  stage: string
  action?: string
  note?: string
  updatedAt?: string
  reply?: {
    source: string
    url: string
    conversationId?: string
  }
  sources: string[]
  attentionCount: number
}

export interface FlowProjectSnapshot {
  projectId: string
  sources: FlowSourceItem[]
  tickets: FlowTicketItem[]
  error?: string
}

export interface ProjectMonitorSnapshot {
  capturedAt: string
  paused: boolean
  capacity: {
    active: number
    max: number
    queued: number
    idle: number
    review: number
    open: number
    evaluating: number
  }
  sources?: Array<{
    id: string
    provider?: string
    title?: { zh: string; en: string }
    enabled: boolean
    state: string
    received24h: number
    filtered24h: number
    lastAt?: string
  }>
  targets?: Array<{
    id: string
    providerId: string
    placement: 'embedded' | 'local' | 'remote'
    nodeId?: string
    nodeName?: string
    model?: string
    isDefault: boolean
    online?: boolean
  }>
  workers: Array<{
    ticketId: string
    title: string
    source: string
    providerId: string
    placement: 'embedded' | 'local' | 'remote'
    nodeName?: string
    state: string
  }>
  events: Array<{
    id: string
    kind: string
    at: string
    title?: string
    tool?: string
    status?: string
    ticketId?: string
  }>
  architecture?: {
    threads: {
      activeCount: number
      subscribedCount: number
      evaluatingCount: number
      received24h: number
    }
    eval: {
      mode: 'off' | 'observe' | 'auto'
      model?: string
      enabledRules: number
      judged24h: number
      accepted24h: number
      evaluatingCount: number
      overdueCount: number
    }
    routing: {
      ruleCount: number
      aiTargetCount: number
    }
    delivery: {
      reviewGate: boolean
      pendingReview: number
      pendingAnswer: number
      pendingBlockedOrFailed?: number
      failingReplies: number
      dropped24h: number
    }
    watchdog?: {
      enabled: boolean
      intervalMinutes: number
      semanticEnabled: boolean
      lastPatrolAt?: string
      activeCount: number
      incidents: Array<{ id: string; kind: string; level: number; ticket?: { id: string; title: string } }>
      diagnoses: Array<{ id: string; title: string; category: string; at: string }>
    }
  }
}

export interface GlobalFlowSnapshot {
  updatedAt: string
  projects: Record<string, FlowProjectSnapshot>
  dispatches: AssistantDispatchRecord[]
  notifications: FlowNotificationItem[]
  conversations: AssistantConversationSummary[]
  imStatuses: AssistantImChannelStatus[]
}

export const EMPTY_FLOW_SNAPSHOT: GlobalFlowSnapshot = {
  updatedAt: '',
  projects: {},
  dispatches: [],
  notifications: [],
  conversations: [],
  imStatuses: [],
}

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    signal,
    headers: { 'x-orchestrator-request': '1' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json() as Promise<T>
}

export async function loadProjectMonitorSnapshot(
  projectId: string,
  signal: AbortSignal,
): Promise<ProjectMonitorSnapshot> {
  return fetchJson<ProjectMonitorSnapshot>(
    `/panel/${encodeURIComponent(projectId)}/orchestrator/api/execution/monitor`,
    signal,
  )
}

export async function retryFlowNotification(id: string): Promise<void> {
  const response = await fetch(`/api/assistant/notifications/${encodeURIComponent(id)}/retry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` }))
    throw new Error((body as { error?: string }).error || `HTTP ${response.status}`)
  }
}

function normalizeTicket(projectId: string, projectLabel: string, raw: Record<string, unknown>): FlowTicketItem {
  const rawThreads = Array.isArray(raw.threads) ? raw.threads : []
  const sources = Array.from(
    new Set(
      rawThreads
        .map((thread) => (thread && typeof thread === 'object' ? String((thread as { source?: unknown }).source ?? '') : ''))
        .filter(Boolean),
    ),
  )
  const rawReply = raw.reply && typeof raw.reply === 'object' ? (raw.reply as Record<string, unknown>) : undefined
  const rawNote = raw.note
  const note = typeof rawNote === 'string'
    ? rawNote
    : rawNote && typeof rawNote === 'object' && 'text' in rawNote
      ? String((rawNote as { text?: unknown }).text ?? '')
      : undefined
  return {
    id: String(raw.id ?? ''),
    projectId,
    projectLabel,
    title: String(raw.title ?? raw.id ?? '未命名工单'),
    stage: String(raw.stage ?? 'open'),
    action: typeof raw.action === 'string' ? raw.action : undefined,
    note,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
    ...(rawReply
      ? {
          reply: {
            source: String(rawReply.source ?? ''),
            url: String(rawReply.url ?? ''),
            ...(typeof rawReply.conversationId === 'string' && rawReply.conversationId
              ? { conversationId: rawReply.conversationId }
              : {}),
          },
        }
      : {}),
    sources,
    attentionCount: typeof raw.attentionCount === 'number' ? raw.attentionCount : 0,
  }
}

export async function loadGlobalFlowSnapshot(
  profiles: ProfileSummary[],
  signal: AbortSignal,
): Promise<GlobalFlowSnapshot> {
  const online = profiles.filter(readable)
  const [dispatchesRes, notificationsRes, conversationsRes, imRes, projectEntries] = await Promise.all([
    client.assistantDispatches().catch(() => ({ dispatches: [] })),
    fetchJson<{ items?: FlowNotificationItem[] }>('/api/assistant/notifications', signal).catch(() => ({ items: [] })),
    client.assistantConversations().catch(() => ({ conversations: [] })),
    client.assistantImConfig().catch(() => ({ statuses: [] })),
    Promise.all(
      online.map(async (profile): Promise<[string, FlowProjectSnapshot]> => {
        const label = profile.alias || profile.name
        const base = `/panel/${encodeURIComponent(profile.name)}/orchestrator/api`
        try {
          const [sourcesRaw, ticketsRaw] = await Promise.all([
            fetchJson<unknown>(`${base}/sources`, signal).catch(() => []),
            fetchJson<{ items?: Record<string, unknown>[] } | Record<string, unknown>[]>(`${base}/tickets?stage=open&limit=50`, signal).catch(() => ({ items: [] })),
          ])
          const sourcesList = Array.isArray(sourcesRaw)
            ? sourcesRaw
            : sourcesRaw && typeof sourcesRaw === 'object' && Array.isArray((sourcesRaw as { sources?: unknown[] }).sources)
              ? (sourcesRaw as { sources: unknown[] }).sources
              : []
          const sources: FlowSourceItem[] = sourcesList
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .map((item) => ({
              id: String(item.id ?? ''),
              state: String(item.state ?? 'unknown'),
              detail: typeof item.detail === 'string' ? item.detail : undefined,
              provider: typeof item.provider === 'string' ? item.provider : undefined,
            }))
            .filter((item) => item.id)

          const rawItems = Array.isArray(ticketsRaw)
            ? ticketsRaw
            : ticketsRaw && typeof ticketsRaw === 'object' && Array.isArray(ticketsRaw.items)
              ? ticketsRaw.items
              : []
          const tickets = rawItems
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .map((item) => normalizeTicket(profile.name, label, item))
            .filter((item) => item.id)

          return [profile.name, { projectId: profile.name, sources, tickets }]
        } catch (error) {
          return [
            profile.name,
            {
              projectId: profile.name,
              sources: [],
              tickets: [],
              error: error instanceof Error ? error.message : String(error),
            },
          ]
        }
      }),
    ),
  ])

  const projects: Record<string, FlowProjectSnapshot> = {}
  for (const [name, snap] of projectEntries) projects[name] = snap

  return {
    updatedAt: new Date().toISOString(),
    projects,
    dispatches: dispatchesRes.dispatches ?? [],
    notifications: Array.isArray(notificationsRes.items) ? notificationsRes.items : [],
    conversations: conversationsRes.conversations ?? [],
    imStatuses: imRes.statuses ?? [],
  }
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  const diff = Math.max(0, Date.now() - ms)
  if (diff < 60_000) return `${Math.max(1, Math.floor(diff / 1000))} 秒前`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

export function formatClock(iso?: string): string {
  if (!iso) return '--:--:--'
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return '--:--:--'
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}
