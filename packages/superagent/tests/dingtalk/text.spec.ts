import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage } from '../../src/core/index.ts'
import { choiceText } from '../../src/infra/text.ts'
import { SettingsSchema } from '../../src/policy.ts'
import { sendDingTalk } from '../../src/sources/dingtalk/channel.ts'
import { clearDingTalkTokenCache, openDingTalkStream } from '../../src/sources/dingtalk/client.ts'
import { DingTalkConfigSchema, dingtalkKind } from '../../src/sources/dingtalk/index.ts'
import { runDingTalk } from '../../src/sources/dingtalk/loops.ts'
import { activeCredentials, bindDingTalkCredentials, bindDingTalkState } from '../../src/sources/dingtalk/read.ts'
import type { SourceContext } from '../../src/sources/host.ts'
import { SourceRegistry } from '../../src/sources/registry.ts'

const config = { clientId: 'isolated-app', clientSecret: 'isolated-secret', cardTemplateId: 'legacy-template' }
const message = (): OutboundMessage => ({
  id: 'text-question-1', kind: 'reply', text: '请选择。', ticketId: 'ticket-1',
  channel: { source: 'dingtalk', thread: 'dingtalk:cid_team:root',
    address: { conversationId: 'cid_team', conversationType: '2', senderId: 'alice', appId: config.clientId } },
  interaction: { ticketId: 'ticket-1', attentionId: 'attention-1', assignmentId: 'assignment-1', policyVersion: 'policy-1',
    question: '确认发布 acme/widgets v1.2.3，提交 abc123？',
    options: [{ id: 'yes', label: '确认发布' }, { id: 'no', label: '取消' }] },
})

beforeEach(() => {
  clearDingTalkTokenCache()
  bindDingTalkCredentials(config)
  bindDingTalkState(undefined)
})
afterEach(() => {
  vi.unstubAllGlobals()
  bindDingTalkCredentials({ clientId: '', clientSecret: '' })
  bindDingTalkState(undefined)
})

describe('钉钉文字确认', () => {
  it('旧模板配置保持来源可用，但不再显示模板字段或声明卡片能力', () => {
    const settings = SettingsSchema.parse({ sources: { dingtalk: { enabled: true, config } } })
    const sources = new SourceRegistry(() => settings)
    sources.register(dingtalkKind)
    expect(sources.instance('dingtalk')).toMatchObject({ enabled: true, config: { cardTemplateId: 'legacy-template' } })
    expect(dingtalkKind.fields.some(field => field.key === 'cardTemplateId')).toBe(false)
    expect(dingtalkKind.channel?.interactive).toBeUndefined()
    expect(DingTalkConfigSchema.parse({}).clientId).toBe('')
  })

  it('Stream 只订阅机器人消息，不申请互动卡片回调', async () => {
    const http = vi.fn<typeof fetch>(async () => Response.json({ endpoint: 'wss://example.invalid', ticket: 'isolated' }))
    await openDingTalkStream(config.clientId, config.clientSecret, http)
    const body = JSON.parse(String(http.mock.calls[0]![1]?.body))
    expect(body.subscriptions).toEqual([{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }])
  })

  it('实际 Registry → 钉钉发送链保留原问题并只附加一份文字选项，旧模板不会启用卡片', async () => {
    const calls: { url: string; body: any }[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input), body = JSON.parse(String(init?.body))
      calls.push({ url, body })
      if (url.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'isolated-token' })
      if (url.endsWith('/robot/groupMessages/send')) return Response.json({ processQueryKey: 'sent-1' })
      throw new Error(`测试禁止未知网络请求：${url}`)
    }))
    const settings = SettingsSchema.parse({ sources: { dingtalk: { enabled: true, config } } })
    const sources = new SourceRegistry(() => settings)
    sources.register(dingtalkKind)
    const outgoing = message()
    await sources.send(outgoing, {} as Parameters<SourceRegistry['send']>[1])
    const payload = calls.find(call => call.url.endsWith('/groupMessages/send'))!.body
    expect(payload.msgKey).toBe('sampleMarkdown')
    const text = JSON.parse(payload.msgParam).text as string
    expect(text).toBe(choiceText(outgoing.interaction!.question, outgoing.interaction!.options))
    expect(text.match(/1\. 确认发布/g)).toHaveLength(1)
    expect(text).not.toContain('请选择。')
    expect(calls.some(call => call.url.includes('/card/'))).toBe(false)
    expect(outgoing.text).toBe('请选择。')
  })

  it('旧机器人确认不投递给新机器人；历史无 appId 的普通回复继续兼容', async () => {
    const outgoing = message(), http = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', http)
    expect(await sendDingTalk(outgoing, { ...config, clientId: 'new-app' })).toBe('gone')
    expect(http).not.toHaveBeenCalled()
    const current = DingTalkConfigSchema.parse({ ...config, otherChats: 'mentions' })
    expect(dingtalkKind.channel!.allowed!(outgoing.channel.address, { ...current, clientId: 'new-app' })).toBe(false)
    const { appId: _appId, ...legacyAddress } = outgoing.channel.address
    expect(dingtalkKind.channel!.allowed!(legacyAddress, current)).toBe(true)
  })

  it('凭据读取立即跟随配置变化，旧绑定的清理不会清除新绑定', () => {
    let current: typeof config | undefined = config
    const closeOld = bindDingTalkCredentials(() => current)
    expect(activeCredentials().clientId).toBe(config.clientId)
    current = { ...config, clientId: 'next-app' }
    expect(activeCredentials().clientId).toBe('next-app')
    current = undefined
    expect(activeCredentials()).toEqual({ clientId: '', clientSecret: '' })
    const closeNew = bindDingTalkCredentials(config)
    closeOld()
    expect(activeCredentials().clientId).toBe(config.clientId)
    closeNew()
    expect(activeCredentials()).toEqual({ clientId: '', clientSecret: '' })
  })

  it('旧卡片的迟到回调不会回答问题或成为普通输入，机器人文字仍正常接收', async () => {
    class Socket extends EventTarget {
      static opened: Socket[] = []
      sent: string[] = []
      constructor(_url: string) { super(); Socket.opened.push(this) }
      send(value: string) { this.sent.push(value) }
      close() { this.dispatchEvent(new Event('close')) }
    }
    vi.stubGlobal('WebSocket', Socket)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ endpoint: 'wss://example.invalid', ticket: 'isolated' })))
    const values = new Map<string, unknown>(), receive = vi.fn(), answerAttention = vi.fn()
    const ctx = { ready: Promise.resolve(), config: () => DingTalkConfigSchema.parse(config),
      state: { get: (key: string) => values.get(key), set: (key: string, value: unknown) => values.set(key, value) },
      report: vi.fn(), receive, answerAttention, threads: { describe: vi.fn() } } as unknown as SourceContext
    const controller = new AbortController()
    const running = runDingTalk(ctx, controller.signal)
    try {
      await vi.waitFor(() => expect(Socket.opened).toHaveLength(1))
      const socket = Socket.opened[0]!
      const send = (topic: string, messageId: string, data: unknown) => socket.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'CALLBACK', headers: { topic, messageId }, data: JSON.stringify(data) }),
      }))
      send('/v1.0/card/instances/callback', 'old-card-callback', {
        type: 'actionCallback', outTrackId: 'legacy-card', userId: 'alice', corpId: 'corp-1',
        content: { cardPrivateData: { actionIds: ['choice_1'] } },
      })
      send('/v1.0/im/bot/messages/get', 'text-message', { msgId: 'message-1', conversationId: 'dm-1',
        conversationType: '1', senderStaffId: 'alice', text: { content: '确认发布' } })
      await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce())
      expect(receive.mock.calls[0]![0]).toMatchObject({ source: 'dingtalk', text: '确认发布' })
      expect(answerAttention).not.toHaveBeenCalled()
      expect(socket.sent.map(frame => JSON.parse(frame).headers.messageId)).toEqual(['text-message'])
    } finally {
      controller.abort()
      await running
    }
    expect(activeCredentials()).toEqual({ clientId: '', clientSecret: '' })
  })

  it('自动上传本地 Markdown 文件链接为 sampleFile 并清理正文中的本地路径，忽略不存在路径与公网链接', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dingtalk-file-'))
    const mdFile = join(dir, 'changelog.md')
    writeFileSync(mdFile, '# v0.5.2\n- fix\n', 'utf8')
    const uploads: { url: string; fieldName: string | null }[] = []
    const sends: { url: string; body: any }[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'tok-file' })
      if (url.includes('/media/upload')) {
        const form = init?.body as FormData
        const entry = form.get('media')
        uploads.push({ url, fieldName: entry && typeof entry === 'object' && 'name' in entry ? String((entry as File).name) : null })
        return Response.json({ errcode: 0, media_id: 'media-md-1' })
      }
      if (url.endsWith('/robot/oToMessages/batchSend')) {
        sends.push({ url, body: JSON.parse(String(init?.body)) })
        return Response.json({ processQueryKey: 'sent-file-1' })
      }
      throw new Error(`测试禁止未知网络请求：${url}`)
    }))

    try {
      const outgoing: OutboundMessage = {
        id: 'file-reply-1',
        kind: 'reply',
        ticketId: 'ticket-file-1',
        text: `整理完了。\n\n[下载 changelog.md](${mdFile})\n[不存在](${join(dir, 'missing.md')})\n[在线](https://example.com/a.md)`,
        channel: {
          source: 'dingtalk',
          thread: 'dingtalk:dm_1:root',
          address: { conversationId: 'dm_1', conversationType: '1', senderId: 'alice', appId: config.clientId },
        },
      }
      expect(await sendDingTalk(outgoing, config)).toBe('sent')
      expect(uploads).toEqual([{ url: expect.stringContaining('type=file'), fieldName: 'changelog.md' }])
      expect(sends).toHaveLength(2)
      expect(sends[0]!.body.msgKey).toBe('sampleMarkdown')
      expect(JSON.parse(sends[0]!.body.msgParam).text).toContain('[下载 changelog.md]')
      expect(JSON.parse(sends[0]!.body.msgParam).text).not.toContain(mdFile)
      expect(JSON.parse(sends[0]!.body.msgParam).text).toContain('https://example.com/a.md')
      expect(JSON.parse(sends[0]!.body.msgParam).text).toContain('missing.md')
      expect(sends[1]!.body.msgKey).toBe('sampleFile')
      expect(JSON.parse(sends[1]!.body.msgParam)).toEqual({ mediaId: 'media-md-1', fileName: 'changelog.md', fileType: 'md' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
