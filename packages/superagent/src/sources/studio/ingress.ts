/** HMAC-authenticated loopback ingress handler for Studio global assistant task handoffs. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { threadKey, type ReceiveResult, type Trigger } from '@superagent-studio/core'
import type { SourceRegistry } from '../registry.ts'
import type { StudioConfig } from './index.ts'
import { SOURCE, StudioIngestPayloadSchema, studioTrigger } from './trigger.ts'

export const STUDIO_SIGNATURE_WINDOW_MS = 5 * 60 * 1000

export function signStudioIngestBody(secret: string, timestamp: string, rawBody: string | Buffer): string {
  const hmac = createHmac('sha256', secret)
  hmac.update(`${timestamp}.`)
  hmac.update(rawBody)
  return `v1=${hmac.digest('hex')}`
}

function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const raw = headers[name.toLowerCase()]
  return Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '')
}

function safeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export interface StudioIngestDeps {
  sources: Pick<SourceRegistry, 'kind' | 'instance'>
  receive(trigger: Trigger): ReceiveResult
  describeThread?(key: string, label: string): void
  now?: () => number
}

export async function handleStudioIngest(
  deps: StudioIngestDeps,
  headers: IncomingHttpHeaders,
  rawBody: Buffer,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!deps.sources.kind(SOURCE)) {
    return { status: 404, body: { error: 'Studio source is not installed' } }
  }
  const instance = deps.sources.instance<StudioConfig>(SOURCE)
  if (!instance?.enabled) {
    return { status: 403, body: { error: 'Studio source is disabled' } }
  }
  const { ingestSecret, allowedProjectId, acceptFollowups } = instance.config
  if (!ingestSecret) {
    return { status: 403, body: { error: 'Studio source ingestSecret is not configured' } }
  }

  const timestamp = headerValue(headers, 'x-studio-timestamp').trim()
  const signature = headerValue(headers, 'x-studio-signature').trim()
  if (!/^\d{10,16}$/.test(timestamp) || !/^v1=[0-9a-f]{64}$/i.test(signature)) {
    return { status: 401, body: { error: 'Missing or malformed Studio signature headers' } }
  }
  const tsMs = timestamp.length <= 10 ? Number(timestamp) * 1000 : Number(timestamp)
  const currentMs = (deps.now ?? Date.now)()
  if (!Number.isFinite(tsMs) || Math.abs(currentMs - tsMs) > STUDIO_SIGNATURE_WINDOW_MS) {
    return { status: 401, body: { error: 'Studio request timestamp expired' } }
  }
  const expected = signStudioIngestBody(ingestSecret, timestamp, rawBody)
  if (!safeEqualHex(expected.toLowerCase(), signature.toLowerCase())) {
    return { status: 401, body: { error: 'Invalid Studio signature' } }
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'))
  } catch {
    return { status: 400, body: { error: 'The request body is not JSON' } }
  }
  const parsed = StudioIngestPayloadSchema.safeParse(parsedJson)
  if (!parsed.success) {
    return {
      status: 400,
      body: {
        error: 'Invalid Studio ingest payload',
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      },
    }
  }
  const payload = parsed.data
  if (allowedProjectId && payload.projectId !== allowedProjectId) {
    return { status: 403, body: { error: 'Project ID does not match allowedProjectId' } }
  }
  if (payload.followUp && !acceptFollowups) {
    return { status: 403, body: { error: 'Studio follow-up messages are disabled' } }
  }

  const trigger = studioTrigger(payload)
  const key = threadKey(trigger.threads[0]!)
  const result = deps.receive(trigger)
  if (result === 'stored') {
    deps.describeThread?.(key, payload.title || 'Studio 任务交接')
  }
  return {
    status: 200,
    body: {
      status: result,
      triggerId: trigger.id,
      threadKey: key,
    },
  }
}
