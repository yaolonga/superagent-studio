import type { IncomingHttpHeaders } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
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
import { StudioConfigSchema, sendStudio, sendStudioArtifact, studioKind } from '../src/sources/studio/index.ts'
import { handleStudioIngest, signStudioIngestBody } from '../src/sources/studio/ingress.ts'

function createHarness(configOverrides: Record<string, unknown> = {}, allowed = [{ id: 'studio-owner', name: 'Studio 控制台' }]) {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-studio-src-'))
  const store = new Store(join(dir, 'db.sqlite'))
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
          callbackUrl: 'http://127.0.0.1:3091/api/assistant/callbacks/studio-source',
          ingestSecret: 'ingest-secret-test-123456',
          callbackToken: 'callback-token-test-654321',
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
  return { store, sources, engine, receive, assessor }
}

const samplePayload = (overrides: Record<string, unknown> = {}) => ({
  dispatchId: 'disp_12345678',
  messageId: 'msg_disp_12345678_0',
  conversationId: 'conv_abcdef1234',
  projectId: 'demo-proj',
  operatorId: 'studio-owner',
  title: '添加导出提示',
  text: '请在导出完成后展示成功提示文案',
  origin: { kind: 'studio', ref: 'conv_abcdef1234', userId: 'studio-owner' },
  ...overrides,
})

describe('studio source', () => {
  it('redacts secret fields and rejects non-loopback callback URLs', () => {
    const redacted = redactSourceConfig(
      { callbackUrl: 'http://127.0.0.1:3091/cb', ingestSecret: 'sec1', callbackToken: 'tok1' },
      studioKind.fields,
    )
    expect(redacted.ingestSecret).toBe('')
    expect(redacted.callbackToken).toBe('')
    expect(sourceSecretStatus({ ingestSecret: 'sec1', callbackToken: '' }, studioKind.fields)).toEqual({
      ingestSecret: true,
      callbackToken: false,
    })

    expect(() => StudioConfigSchema.parse({ callbackUrl: 'https://example.com/cb' })).toThrow()
    expect(() => StudioConfigSchema.parse({ callbackUrl: 'http://user:pass@127.0.0.1:3091/cb' })).toThrow()
    expect(StudioConfigSchema.parse({ callbackUrl: 'http://127.0.0.1:3091/api/assistant/callbacks/studio-source' }).callbackUrl)
      .toContain('127.0.0.1')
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

    // Valid request -> stored, explicit gate admission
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
      ingestStudio: (headers: IncomingHttpHeaders, raw: Buffer) => handleStudioIngest({ sources: h.sources, receive: h.receive }, headers, raw),
    } as unknown as HttpHost)

    const payload = samplePayload()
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
    expect(await invoke('127.0.0.1')).toMatchObject({ status: 200, body: { status: 'stored' } })
  })

  it('delivers outbound replies and artifact metadata callbacks and maps 410 to gone', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const cfg = {
      callbackUrl: 'http://127.0.0.1:3091/api/assistant/callbacks/studio-source',
      callbackToken: 'tok-abc',
      timeoutMs: 5000,
    }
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
    }
    expect(await sendStudio(message, cfg, mockFetch)).toBe('sent')
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer tok-abc')

    const artifactResult = await sendStudioArtifact(
      { ...message, id: 'art_out_1', artifact: { id: 'a-1', parentId: 'out_1', reportVersion: 'v2' } },
      { fileName: 'report.pdf', size: 1024, path: '/tmp/report.pdf' },
      cfg,
      mockFetch,
    )
    expect(artifactResult).toEqual({ state: 'sent', externalId: 'a-1' })
    const artifactBody = JSON.parse(String(calls[1]!.init.body))
    expect(artifactBody.artifact.url).toBe('/panel/demo-proj/orchestrator/api/tickets/t-1/artifacts/a-1?version=v2')

    const goneFetch = (async () => new Response('gone', { status: 410 })) as typeof fetch
    expect(await sendStudio(message, cfg, goneFetch)).toBe('gone')
  })
})
