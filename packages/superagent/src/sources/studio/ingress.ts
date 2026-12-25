/** HMAC-authenticated loopback ingress handler for Studio global assistant task handoffs. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import { threadKey, type ReceiveResult, type Trigger } from '@superagent-studio/core'
import type { SourceRegistry } from '../registry.ts'
import type { StudioEventBus } from './channel.ts'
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

export interface StudioStreamDeps {
  sources: Pick<SourceRegistry, 'kind' | 'instance'>
  bus: StudioEventBus
  now?: () => number
}

export function handleStudioStream(
  deps: StudioStreamDeps,
  headers: IncomingHttpHeaders,
  url: URL,
  res: ServerResponse,
): { status: number; body: Record<string, unknown> } | 'streaming' {
  if (!deps.sources.kind(SOURCE)) {
    return { status: 404, body: { error: 'Studio source is not installed' } }
  }
  const instance = deps.sources.instance<StudioConfig>(SOURCE)
  if (!instance?.enabled) {
    return { status: 403, body: { error: 'Studio source is disabled' } }
  }
  const { ingestSecret } = instance.config
  if (!ingestSecret) {
    return { status: 403, body: { error: 'Studio source ingestSecret is not configured' } }
  }

  const rawAfter = url.searchParams.get('after') ?? '0'
  const requestedAfter = /^\d+$/.test(rawAfter) ? Number(rawAfter) : 0
  const clientEpoch = (url.searchParams.get('epoch') ?? '').trim()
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
  const expected = signStudioIngestBody(ingestSecret, timestamp, `STREAM:${requestedAfter}`)
  if (!safeEqualHex(expected.toLowerCase(), signature.toLowerCase())) {
    return { status: 401, body: { error: 'Invalid Studio signature' } }
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()

  const meta = deps.bus.meta()
  const epochChanged = Boolean(clientEpoch && clientEpoch !== meta.epoch)
  const afterSeq = epochChanged ? 0 : requestedAfter
  res.write(`event: ${epochChanged ? 'stream_reset' : 'stream_meta'}\ndata: ${JSON.stringify(meta)}\n\n`)
  if (!epochChanged && afterSeq > 0 && meta.minSeq > afterSeq + 1) {
    res.write(`event: stream_gap\ndata: ${JSON.stringify({ expectedAfter: afterSeq, minSeq: meta.minSeq, nextSeq: meta.nextSeq, epoch: meta.epoch })}\n\n`)
  }

  const writeEvent = (event: { seq: number }) => {
    if (res.writableEnded || res.destroyed) return
    res.write(`id: ${event.seq}\nevent: studio\ndata: ${JSON.stringify(event)}\n\n`)
  }

  for (const event of deps.bus.since(afterSeq)) {
    writeEvent(event)
  }

  const unsubscribe = deps.bus.subscribe(writeEvent)
  const keepalive = setInterval(() => {
    if (res.writableEnded || res.destroyed) return
    res.write(': keepalive\n\n')
  }, 20_000)
  keepalive.unref?.()

  const cleanup = () => {
    clearInterval(keepalive)
    unsubscribe()
  }
  res.once('close', cleanup)
  res.once('error', cleanup)
  return 'streaming'
}

export function handleStudioStreamAck(
  deps: StudioStreamDeps,
  headers: IncomingHttpHeaders,
  rawBody: Buffer,
): { status: number; body: Record<string, unknown> } {
  if (!deps.sources.kind(SOURCE)) {
    return { status: 404, body: { error: 'Studio source is not installed' } }
  }
  const instance = deps.sources.instance<StudioConfig>(SOURCE)
  if (!instance?.enabled) {
    return { status: 403, body: { error: 'Studio source is disabled' } }
  }
  const { ingestSecret } = instance.config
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
  let parsed: { epoch?: unknown; seq?: unknown }
  try {
    parsed = JSON.parse(rawBody.toString('utf8')) as { epoch?: unknown; seq?: unknown }
  } catch {
    return { status: 400, body: { error: 'The request body is not JSON' } }
  }
  const epoch = typeof parsed.epoch === 'string' ? parsed.epoch.trim() : ''
  const seq = typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? Math.floor(parsed.seq) : -1
  if (!epoch || seq < 0) {
    return { status: 400, body: { error: 'Invalid ack payload' } }
  }
  if (epoch !== deps.bus.epoch) {
    return { status: 409, body: { error: 'Stream epoch mismatch', ...deps.bus.meta() } }
  }
  const ackedSeq = deps.bus.ack(seq)
  return { status: 200, body: { ok: true, epoch: deps.bus.epoch, ackedSeq } }
}
