/** Studio outbound channel: delivers replies and artifact metadata back to the originating Studio conversation. */
import type { ArtifactDelivery, OutboundArtifact, OutboundMessage } from '@superagent-studio/core'
import type { ChannelLink } from '../kind.ts'
import { studioTriggerId } from './trigger.ts'

export interface StudioChannelConfig {
  callbackUrl: string
  callbackToken: string
  timeoutMs: number
}

let activeConfigReader: (() => StudioChannelConfig | undefined) | undefined

export function bindStudioConfigReader(reader: (() => StudioChannelConfig | undefined) | undefined): void {
  activeConfigReader = reader
}

export function isLoopbackCallbackUrl(value: string): boolean {
  if (!value.trim()) return true
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

export function studioLink(address: Record<string, string>): ChannelLink {
  return {
    url: '',
    label: { zh: 'Studio 全局会话', en: 'Studio assistant' },
    ...(address.messageId ? { triggerId: studioTriggerId(address.messageId) } : {}),
  }
}

async function postStudioCallback(
  config: StudioChannelConfig,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<'sent' | 'gone'> {
  if (!config.callbackUrl || !config.callbackToken) {
    throw new Error('Studio callback URL or token is not configured')
  }
  if (!isLoopbackCallbackUrl(config.callbackUrl)) {
    throw new Error('Studio callback URL must target loopback HTTP')
  }
  const response = await fetchImpl(config.callbackUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.callbackToken}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.timeoutMs || 10_000),
  })
  if (response.status === 200 || response.status === 204) return 'sent'
  if (response.status === 404 || response.status === 410) return 'gone'
  const detail = await response.text().catch(() => '')
  throw new Error(`Studio callback failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
}

export async function sendStudio(
  message: OutboundMessage,
  config: StudioChannelConfig | undefined = activeConfigReader?.(),
  fetchImpl: typeof fetch = fetch,
): Promise<'sent' | 'gone' | 'unknown'> {
  if (!config) throw new Error('Studio source config is unavailable')
  const { dispatchId, conversationId, projectId } = message.channel.address
  if (!dispatchId || !conversationId || !projectId) return 'gone'
  return postStudioCallback(
    config,
    {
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
    },
    fetchImpl,
  )
}

export async function sendStudioArtifact(
  message: OutboundMessage,
  artifact: OutboundArtifact,
  config: StudioChannelConfig | undefined = activeConfigReader?.(),
  fetchImpl: typeof fetch = fetch,
): Promise<ArtifactDelivery> {
  if (!config) throw new Error('Studio source config is unavailable')
  const { dispatchId, conversationId, projectId } = message.channel.address
  if (!dispatchId || !conversationId || !projectId) return { state: 'gone' }
  const reportVersion = message.artifact?.reportVersion ?? message.reportVersion ?? ''
  const ticketId = message.ticketId ?? ''
  const artifactId = message.artifact?.id ?? ''
  const proxyUrl = ticketId && reportVersion && artifactId
    ? `/panel/${encodeURIComponent(projectId)}/orchestrator/api/tickets/${encodeURIComponent(ticketId)}/artifacts/${encodeURIComponent(artifactId)}?version=${encodeURIComponent(reportVersion)}`
    : ''
  const state = await postStudioCallback(
    config,
    {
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
    },
    fetchImpl,
  )
  return state === 'gone' ? { state: 'gone' } : { state: 'sent', ...(artifactId ? { externalId: artifactId } : {}) }
}
