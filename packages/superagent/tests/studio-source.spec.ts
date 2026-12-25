import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readStudioAttachment } from '../src/sources/studio/attachments.ts'
import { downloadTriggerAttachments } from '../src/sources/inbound-media.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Engine, type Assessor, type Executor, type Trigger } from '@superagent-studio/core'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { redactSourceConfig, sourceSecretStatus } from '../src/sources/secrets.ts'
import { StudioConfigSchema, StudioEventBus, sendStudio, sendStudioAlert, sendStudioArtifact, studioKind } from '../src/sources/studio/index.ts'
import { handleStudioIngest, handleStudioStream, handleStudioStreamAck, signStudioIngestBody } from '../src/sources/studio/ingress.ts'

function createHarness(configOverrides: Record<string, unknown> = {}, allowed = [{ id: 'studio-owner', name: 'Studio 控制台' }]) {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-studio-src-'))
  const store = new Store(join(dir, 'db.sqlite'))
  const bus = new StudioEventBus(join(dir, 'studio-events.json'))
  onTestFinished(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const settings = SettingsSchema.parse({
    eval: { mode: 'auto' },
    sources: {
      studio: {
        enabled: true,
        config: {
          ingestSecret: 'ingest-secret-test-123456',
          allowedProjectId: 'demo-proj',
          ...configOverrides,
        },
      },
    },
    policy: {
      sources: {
        studio: { allowed },
      },
    },
  })
  store.saveSettings(settings)
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(studioKind)
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const receive = (trigger: Trigger) => engine.receive(trigger)
  return { dir, store, bus, sources, engine, receive, assessor }
}

const samplePayload = (overrides: Record<string, unknown> = {}) => ({
  dispatchId: 'disp_12345678',
  messageId: 'msg_disp_12345678_0',
  conversationId: 'conv_abcdef1234',
  projectId: 'demo-proj',
  operatorId: 'studio-owner',
  title: '添加导出提示',
  text: '请在导出完成后展示成功提示文案',
  origin: { kind: 'studio', ref: 'conv_abcdef1234', userId: 'studio-owner', replyMessageId: 'om_reply_1' },
  ...overrides,
})

describe('studio source (SSE stream mode)', () => {
  it('redacts ingestSecret and enforces strict stream config schema', () => {
    const redacted = redactSourceConfig({ ingestSecret: 'sec1', allowedProjectId: 'demo-proj' }, studioKind.fields)
    expect(redacted.ingestSecret).toBe('')
    expect(sourceSecretStatus({ ingestSecret: 'sec1' }, studioKind.fields)).toEqual({ ingestSecret: true })
    expect(StudioConfigSchema.parse({ ingestSecret: 'sec1', allowedProjectId: 'demo-proj' }).acceptFollowups).toBe(true)
    expect(() => StudioConfigSchema.parse({ callbackUrl: 'http://127.0.0.1:3091/cb' })).toThrow()
  })

  it('verifies HMAC signatures, timestamp window, project binding, and idempotency', async () => {
    const h = createHarness()
    const payload = samplePayload()
    const rawBody = Buffer.from(JSON.stringify(payload))
    const ts = String(Date.now())
    const sig = signStudioIngestBody('ingest-secret-test-123456', ts, rawBody)

    // Invalid signature
    expect((await handleStudioIngest({ sources: h.sources, receive: h.receive }, {
      'x-studio-timestamp': ts,
      'x-studio-signature': `v1=${'0'.repeat(64)}`,
    }, rawBody)).status).toBe(401)

    // Expired timestamp
    const oldTs = String(Date.now() - 10 * 60 * 1000)
    expect((await handleStudioIngest({ sources: h.sources, receive: h.receive }, {
      'x-studio-timestamp': oldTs,
      'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', oldTs, rawBody),
    }, rawBody)).status).toBe(401)

    // Mismatched project ID
    const wrongRaw = Buffer.from(JSON.stringify(samplePayload({ projectId: 'other-proj' })))
    expect((await handleStudioIngest({ sources: h.sources, receive: h.receive }, {
      'x-studio-timestamp': ts,
      'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', ts, wrongRaw),
    }, wrongRaw)).status).toBe(403)

    // Valid request -> stored, explicit gate admission (including replyMessageId)
    const ok = await handleStudioIngest({ sources: h.sources, receive: h.receive }, {
      'x-studio-timestamp': ts,
      'x-studio-signature': sig,
    }, rawBody)
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('stored')
    expect(ok.body.threadKey).toBe('studio:conv_abcdef1234:disp_12345678')

    // Duplicate messageId -> duplicate
    const dup = await handleStudioIngest({ sources: h.sources, receive: h.receive }, {
      'x-studio-timestamp': ts,
      'x-studio-signature': sig,
    }, rawBody)
    expect(dup.status).toBe(200)
    expect(dup.body.status).toBe('duplicate')

    // Policy gate admits listed operator as explicit direct request
    const trigger = h.store.triggers.get(String(ok.body.triggerId))!
    const policy = settingsPolicy(h.store.settings(), h.sources)
    const thread = h.store.threads.get(String(ok.body.threadKey))!
    expect(policy.gate(trigger, thread, [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'direct' } })

    // Unlisted operator is denied
    const unlistedTrigger = { ...trigger, actor: { source: 'studio', id: 'stranger' } }
    expect(policy.gate(unlistedTrigger, thread, [])).toMatchObject({ admissible: false, reason: 'not_a_member' })
  })

  it('serves /orchestrator/sources/studio/ingest without panel cookie while enforcing loopback', async () => {
    const h = createHarness()
    let handler: (req: unknown, res: unknown) => Promise<void> = async () => {}
    const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (r: { handler: typeof handler }) => { handler = r.handler; return () => {} } } }
    registerHttp(ctx as never, {
      ready: Promise.resolve(),
      ingestStudio: (headers: IncomingHttpHeaders, raw: Buffer) => handleStudioIngest({ stateDir: h.dir, sources: h.sources, receive: h.receive }, headers, raw),
    } as unknown as HttpHost)

    const payload = samplePayload({ attachments: [
      { kind: 'text', name: 'requirements.txt', data: '需求'.repeat(20_000) },
      { kind: 'image', name: 'screen.png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3dsAAAAASUVORK5CYII=' },
    ] })
    const raw = Buffer.from(JSON.stringify(payload))
    const ts = String(Date.now())
    const invoke = async (remoteAddress: string) => {
      let status = 0
      let text = ''
      const req = {
        method: 'POST',
        url: '/orchestrator/sources/studio/ingest',
        headers: {
          host: '127.0.0.1:3082',
          'x-studio-timestamp': ts,
          'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', ts, raw),
        },
        socket: { remoteAddress },
        async *[Symbol.asyncIterator]() { yield raw },
      }
      await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
      return { status, body: JSON.parse(text) }
    }

    expect((await invoke('10.0.0.5')).status).toBe(403)
    const result = await invoke('127.0.0.1')
    expect(result).toMatchObject({ status: 200, body: { status: 'stored' } })
    expect(await invoke('127.0.0.1')).toMatchObject({ status: 200, body: { status: 'duplicate' } })
    const trigger = h.store.triggers.get(result.body.triggerId)!
    const refs = trigger.meta.attachments as Array<{ id: string }>
    expect(refs).toMatchObject([{ name: 'requirements.txt', kind: 'file', required: true }, { name: 'screen.png', kind: 'image' }])
    expect(JSON.stringify(trigger)).not.toContain('iVBORw0KGgo')
    expect(JSON.stringify(trigger)).not.toContain('需求需求')
    const read = (id: string) => readStudioAttachment(h.dir, id)
    expect((await read(refs[0]!.id)).toString()).toBe('需求'.repeat(20_000))
    const items = await downloadTriggerAttachments({ trigger, text: trigger.text, workDir: h.dir, readStudioAttachment: read })
    expect(items.map(item => item.kind)).toEqual(['file', 'image'])
    writeFileSync(join(h.dir, 'studio-attachments', refs[0]!.id), 'changed')
    await expect(read(refs[0]!.id)).rejects.toThrow('校验失败')
  })

  it('rejects incomplete or invalid signed attachments before accepting the task', async () => {
    const h = createHarness()
    const receive = vi.fn(h.receive)
    const post = (data: string) => {
      const raw = Buffer.from(JSON.stringify(samplePayload({ attachments: [{ name: 'screen.png', kind: 'image', data }] })))
      const timestamp = String(Date.now())
      return handleStudioIngest({ sources: h.sources, receive }, {
        'x-studio-timestamp': timestamp,
        'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', timestamp, raw),
      }, raw)
    }
    expect((await post('not valid base64')).status).toBe(400)
    expect((await post('YQ==')).status).toBe(503)
    expect(receive).not.toHaveBeenCalled()
  })

  it('buffers replies and artifacts in StudioEventBus and streams replay + live SSE frames with HMAC auth', async () => {
    const h = createHarness()
    const message = {
      id: 'out_1',
      channel: {
        source: 'studio',
        thread: 'studio:conv_abcdef1234:disp_12345678',
        address: { dispatchId: 'disp_12345678', conversationId: 'conv_abcdef1234', projectId: 'demo-proj' },
      },
      text: '已完成处理',
      kind: 'reply' as const,
      ticketId: 't-1',
      reportVersion: 'v2',
      requestTriggerId: 'request-1',
      expectedArtifactIds: ['a-1'],
    }
    expect(await sendStudio(message, h.bus)).toBe('sent')

    const chunks: string[] = []
    const res = Object.assign(new EventEmitter(), {
      statusCode: 0,
      writableEnded: false,
      destroyed: false,
      writeHead(code: number) { res.statusCode = code },
      flushHeaders() {},
      end: vi.fn(),
      write(chunk: string) { chunks.push(chunk); return true },
    })
    const ts = String(Date.now())
    const badSig = handleStudioStream(
      { sources: h.sources, bus: h.bus },
      { 'x-studio-timestamp': ts, 'x-studio-signature': `v1=${'0'.repeat(64)}` },
      new URL('http://127.0.0.1:3082/orchestrator/sources/studio/stream?after=0'),
      res as unknown as ServerResponse,
    )
    expect(badSig).toMatchObject({ status: 401 })

    const ok = handleStudioStream(
      { sources: h.sources, bus: h.bus },
      { 'x-studio-timestamp': ts, 'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', ts, 'STREAM:0') },
      new URL('http://127.0.0.1:3082/orchestrator/sources/studio/stream?after=0'),
      res as unknown as ServerResponse,
    )
    expect(ok).toBe('streaming')
    expect(res.statusCode).toBe(200)
    expect(chunks.join('')).toContain('id: 1')
    expect(chunks.join('')).toContain('已完成处理')

    const artifactResult = await sendStudioArtifact(
      { ...message, id: 'art_out_1', artifact: { id: 'a-1', parentId: 'out_1', reportVersion: 'v2' } },
      { fileName: 'report.pdf', size: 1024, path: '/tmp/report.pdf' },
      h.bus,
    )
    expect(artifactResult).toEqual({ state: 'sent', externalId: 'a-1' })
    expect(h.bus.since(0)).toMatchObject([
      { messageId: 'out_1', requestTriggerId: 'request-1', expectedArtifactIds: ['a-1'] },
      { messageId: 'art_out_1', requestTriggerId: 'request-1', parentMessageId: 'out_1', artifact: { id: 'a-1' } },
    ])
    expect(chunks.join('')).toContain('id: 2')
    expect(chunks.join('')).toContain('/panel/demo-proj/orchestrator/api/tickets/t-1/artifacts/a-1?version=v2')

    const alertEvt = sendStudioAlert('demo-proj', {
      kind: 'master_stopped',
      incidentId: 'inc-9',
      level: 0,
      text: '主 Session 已停止：CONTEXT_WINDOW_EXCEEDED',
      ticketId: 't-1',
    }, h.bus)
    expect(alertEvt).toMatchObject({
      seq: 3,
      messageId: 'alert:inc-9:0',
      kind: 'system_alert',
      projectId: 'demo-proj',
      ticketId: 't-1',
    })
    expect(chunks.join('')).toContain('id: 3')
    expect(chunks.join('')).toContain('system_alert')
    const settings = h.store.settings()
    settings.sources.studio!.config.allowedProjectId = 'another-project'
    h.store.saveSettings(settings)
    sendStudioAlert('another-project', { kind: 'master_stopped', incidentId: 'inc-10', level: 0, text: 'new project alert' }, h.bus)
    expect(res.end).toHaveBeenCalledTimes(1)
    expect(chunks.join('')).not.toContain('new project alert')
    res.emit('close')
  })

  it('preserves corrupt queues without advancing the stream and resumes at the original sequence after repair', () => {
    const { dir, bus } = createHarness()
    const file = join(dir, 'studio-events.json')
    const payload = { kind: 'reply', projectId: 'demo-proj', text: 'done', at: new Date().toISOString() }
    bus.publish({ ...payload, messageId: 'm1' })
    const saved = readFileSync(file, 'utf8')
    for (const invalid of ['{bad', JSON.stringify({ ...JSON.parse(saved), events: [] })]) {
      writeFileSync(file, invalid)
      const restarted = new StudioEventBus(file)
      expect(restarted.available).toBe(false)
      expect(() => restarted.publish({ ...payload, messageId: 'm2' })).toThrow(/事件队列/)
      expect(() => restarted.ack(2)).toThrow(/事件队列/)
      expect(readFileSync(file, 'utf8')).toBe(invalid)
      writeFileSync(file, saved)
      expect(restarted.publish({ ...payload, messageId: 'm2' }).seq).toBe(2)
      expect(restarted.epoch).toBe(bus.epoch)
      expect(restarted.since(0).map(event => event.messageId)).toEqual(['m1', 'm2'])
    }
  })

  it('retains all 501+ unacked events, supports epoch reset, gap detection, HMAC ack pruning, and throws on persist failure', async () => {
    const h = createHarness()
    for (let i = 1; i <= 501; i++) {
      await sendStudio({
        id: `out_bulk_${i}`,
        kind: 'reply',
        ticketId: 't-bulk',
        text: `event_${i}`,
        channel: { source: 'studio', thread: 'studio:c1:d1', address: { dispatchId: 'd1', conversationId: 'c1', projectId: 'demo-proj' } },
      }, h.bus)
    }
    const all = h.bus.since(0)
    expect(all).toHaveLength(501)
    expect(all[0]!.text).toBe('event_1')
    expect(all[500]!.text).toBe('event_501')

    // Wrong epoch ack -> 409
    const ts = String(Date.now())
    const badAckRaw = Buffer.from(JSON.stringify({ epoch: 'stale-epoch', seq: 450 }))
    expect(handleStudioStreamAck({ sources: h.sources, bus: h.bus }, {
      'x-studio-timestamp': ts,
      'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', ts, badAckRaw),
    }, badAckRaw).status).toBe(409)

    // Valid ack prunes only acked events older than retention window while keeping all unacked (451..501)
    const okAckRaw = Buffer.from(JSON.stringify({ epoch: h.bus.epoch, seq: 450 }))
    expect(handleStudioStreamAck({ sources: h.sources, bus: h.bus }, {
      'x-studio-timestamp': ts,
      'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', ts, okAckRaw),
    }, okAckRaw)).toEqual({ status: 200, body: { ok: true, epoch: h.bus.epoch, ackedSeq: 450 } })
    expect(h.bus.since(450)).toHaveLength(51)
    expect(new StudioEventBus(join(h.dir, 'studio-events.json')).since(450)).toEqual(h.bus.since(450))
    expect(h.bus.minSeq).toBeGreaterThan(1)

    // Client with stale epoch receives stream_reset and full replay from 0
    const resetChunks: string[] = []
    const resetRes = Object.assign(new EventEmitter(), {
      statusCode: 0,
      writableEnded: false,
      destroyed: false,
      writeHead(code: number) { this.statusCode = code },
      flushHeaders() {},
      write(chunk: string) { resetChunks.push(chunk); return true },
    })
    handleStudioStream(
      { sources: h.sources, bus: h.bus },
      { 'x-studio-timestamp': ts, 'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', ts, 'STREAM:999') },
      new URL('http://127.0.0.1:3082/orchestrator/sources/studio/stream?after=999&epoch=old-epoch'),
      resetRes as unknown as ServerResponse,
    )
    expect(resetChunks.join('')).toContain('event: stream_reset')
    expect(resetChunks.join('')).toContain('event_501')
    resetRes.emit('close')

    // Client with skipped cursor on same epoch receives stream_gap
    const gapChunks: string[] = []
    const gapRes = Object.assign(new EventEmitter(), {
      statusCode: 0,
      writableEnded: false,
      destroyed: false,
      writeHead(code: number) { this.statusCode = code },
      flushHeaders() {},
      write(chunk: string) { gapChunks.push(chunk); return true },
    })
    handleStudioStream(
      { sources: h.sources, bus: h.bus },
      { 'x-studio-timestamp': ts, 'x-studio-signature': signStudioIngestBody('ingest-secret-test-123456', ts, 'STREAM:1') },
      new URL(`http://127.0.0.1:3082/orchestrator/sources/studio/stream?after=1&epoch=${encodeURIComponent(h.bus.epoch)}`),
      gapRes as unknown as ServerResponse,
    )
    expect(gapChunks.join('')).toContain('event: stream_gap')
    gapRes.emit('close')

    // Persist failure must throw instead of silently returning sent, and roll back nextSeq
    const unwritable = new StudioEventBus(join(tmpdir(), `nonexistent-parent-${Date.now()}\0bad`, 'events.json'))
    const seqBefore = unwritable.nextSeq
    await expect(sendStudio({
      id: 'out_fail',
      kind: 'reply',
      text: 'should fail',
      channel: { source: 'studio', thread: 'studio:c1:d1', address: { dispatchId: 'd1', conversationId: 'c1', projectId: 'demo-proj' } },
    }, unwritable)).rejects.toThrow()
    expect(unwritable.nextSeq).toBe(seqBefore)
    expect(unwritable.since(0)).toHaveLength(0)
  })
})
