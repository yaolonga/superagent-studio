import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearDingTalkTokenCache,
  downloadDingTalkFile,
  extractLocalMarkdownImages,
  openDingTalkStream,
  sendDingTalkArtifact,
  sendDingTalkMessage,
  streamAck,
} from '../src/sources/dingtalk/client.ts'
import { processDingTalkMessage, runDingTalk } from '../src/sources/dingtalk/loops.ts'
import { replyThreadRecorder } from '../src/sources/dingtalk/channel.ts'
import { resolveDingTalkReplyThread } from '../src/sources/dingtalk/read.ts'
import { KV } from '../src/kv.ts'
import {
  DINGTALK_REPLY_THREAD_MAX,
  DINGTALK_REPLY_THREAD_TTL_MS,
  dingtalkReplyThreadKey,
  dingtalkReplyThreadsKey,
  lookupDingTalkReplyThread,
  recordDingTalkReplyThread,
} from '../src/sources/dingtalk/trigger.ts'
import {
  clearDingTalkHistory,
  DingTalkConfigSchema,
  dingtalkImageKeys,
  dingtalkKind,
  dingtalkRead,
  dingtalkRef,
  dingtalkTrigger,
  dingtalkTriggerId,
  readDingTalkAdmissionImage,
  recordDingTalkTrigger,
} from '../src/sources/dingtalk/index.ts'
import { dingtalkFileTags, downloadTriggerAttachments, feishuFileKeys } from '../src/sources/inbound-media.ts'
import { readableMarkers } from '../src/client/text.ts'

describe('DingTalk source', () => {
  beforeEach(() => {
    clearDingTalkTokenCache()
    clearDingTalkHistory()
  })

  it('translates group mentions, quoted replies, and DMs into domain Triggers', () => {
    const groupMsg = dingtalkTrigger({
      msgId: 'm1',
      conversationId: 'cidGroup1',
      conversationType: '2',
      senderStaffId: 'staff_alice',
      isInAtList: true,
      text: { content: '  @bot fix login  ' },
      createAt: Date.parse('2026-12-02T00:00:00Z'),
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
    })!
    expect(groupMsg).toMatchObject({
      id: dingtalkTriggerId('m1'),
      source: 'dingtalk',
      threads: [{ source: 'dingtalk', id: 'cidGroup1:m1' }],
      actor: { source: 'dingtalk', id: 'staff_alice' },
      human: true,
      addressed: 'mention',
      text: '@bot fix login',
      meta: { chatId: 'cidGroup1', messageId: 'm1', direct: false, mentioned: true },
    })

    const replyMsg = dingtalkTrigger({
      msgId: 'm2',
      conversationId: 'cidGroup1',
      conversationType: '2',
      senderStaffId: 'staff_alice',
      isInAtList: false,
      text: { content: 'follow up' },
      repliedMsg: { msgId: 'm1' },
    })!
    expect(replyMsg.threads).toEqual([{ source: 'dingtalk', id: 'cidGroup1:m1' }])
    expect(dingtalkKind.repliesTo!(replyMsg)).toBe(dingtalkTriggerId('m1'))

    const dmMsg = dingtalkTrigger({
      msgId: 'm3',
      conversationId: 'cidDm1',
      conversationType: '1',
      senderId: 'user_bob',
      text: { content: 'hello' },
    })!
    expect(dmMsg.addressed).toBe('direct')
    expect(dmMsg.actor.id).toBe('user_bob')

    expect(dingtalkTrigger({ msgId: 'm4', conversationId: 'cid', conversationType: '2', senderId: 'u', text: { content: '   ' } }))
      .toBeUndefined()
  })

  it('enforces scope rules for configured chats, other chats, and direct messages', () => {
    const config = DingTalkConfigSchema.parse({
      chats: [{ chatId: 'cid1', listen: 'mentions' }, { chatId: 'cid2', listen: 'all' }],
      directMessages: false,
      otherChats: 'mentions',
    })
    expect(dingtalkKind.scope!({ meta: { chatId: 'cid1', direct: false } }, config))
      .toEqual({ listened: true, observed: false, row: 'cid1' })
    expect(dingtalkKind.scope!({ meta: { chatId: 'cid2', direct: false } }, config))
      .toEqual({ listened: true, observed: true, row: 'cid2' })
    expect(dingtalkKind.scope!({ meta: { chatId: 'cidOther', direct: false } }, config))
      .toEqual({ listened: true, observed: false, row: 'other' })
    expect(dingtalkKind.scope!({ meta: { chatId: 'cidDm', direct: true } }, config))
      .toEqual({ listened: false, reason: 'direct_messages_not_allowed' })
  })

  it('opens Stream connections and sends group/DM/gone replies via OpenAPI and webhook fallback', async () => {
    const calls: { url: string; body: unknown }[] = []
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })
      if (url.endsWith('/gateway/connections/open')) return new Response(JSON.stringify({ endpoint: 'wss://dt.example/ws', ticket: 'tk1' }), { status: 200 })
      if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'tok1', expireIn: 7200 }), { status: 200 })
      if (url.endsWith('/groupMessages/send')) return new Response('{}', { status: 200 })
      if (url.endsWith('/oToMessages/batchSend')) return new Response('not found', { status: 404 })
      if (url.includes('sendBySession')) return new Response('{}', { status: 200 })
      return new Response('err', { status: 500 })
    }

    expect(await openDingTalkStream('app1', 'sec1', fakeFetch)).toEqual({ endpoint: 'wss://dt.example/ws', ticket: 'tk1' })
    expect(JSON.parse(streamAck('msg1', { response: null }))).toMatchObject({ code: 200, headers: { messageId: 'msg1' } })

    const groupOut = await sendDingTalkMessage({
      id: 'out1',
      kind: 'reply',
      text: 'Done',
      channel: { source: 'dingtalk', thread: 'dingtalk:cid1:m1', address: { conversationId: 'cid1', conversationType: '2', senderId: 'u1' } },
    }, { clientId: 'app1', clientSecret: 'sec1' }, fakeFetch)
    expect(groupOut).toBe('sent')

    const goneOut = await sendDingTalkMessage({
      id: 'out2',
      kind: 'reply',
      text: 'Done',
      channel: { source: 'dingtalk', thread: 'dingtalk:cidDm:m2', address: { conversationId: 'cidDm', conversationType: '1', senderId: 'u1' } },
    }, { clientId: 'app1', clientSecret: 'sec1' }, fakeFetch)
    expect(goneOut).toBe('gone')

    const webhookOut = await sendDingTalkMessage({
      id: 'out3',
      kind: 'reply',
      text: 'Done',
      channel: { source: 'dingtalk', thread: 'dingtalk:cid1:m3', address: { conversationId: 'cid1', conversationType: '2', senderId: 'u1', sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1' } },
    }, { clientId: '', clientSecret: '' }, fakeFetch)
    expect(webhookOut).toBe('sent')
    expect(calls.some(c => c.url.endsWith('/groupMessages/send'))).toBe(true)
  })

  it.each([true, false])('keeps an ambiguous POST unconfirmed without repeating it (OpenAPI %s)', async openApi => {
    const channel = { source: 'dingtalk', thread: 'dingtalk:cid1:m1', address: { conversationId: 'cid1', sessionWebhook: 'https://example.test/send' } }
    const message = { id: 'unknown', kind: 'reply' as const, text: 'Done', channel }
    const credentials = { clientId: openApi ? 'app' : '', clientSecret: openApi ? 'sec' : '' }
    let posts = 0
    const request: typeof fetch = async input => {
      if (String(input).endsWith('/accessToken')) return Response.json({ accessToken: 'tok' })
      posts++
      if (posts === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      throw new DOMException('No acknowledgement', 'TimeoutError')
    }
    await expect(sendDingTalkMessage(message, credentials, request)).rejects.toThrow('fetch failed')
    expect(await sendDingTalkMessage(message, credentials, request)).toBe('unknown')
    expect(await sendDingTalkMessage(message, credentials, request)).toBe('unknown')
    expect(posts).toBe(2)
  })

  it('extracts picture and richText image downloadCodes, downloads PNGs, and saves attachments', async () => {
    const picTrigger = dingtalkTrigger({
      msgId: 'm_pic',
      conversationId: 'cid1',
      conversationType: '2',
      senderStaffId: 'staff_alice',
      msgtype: 'picture',
      content: { downloadCode: 'dl_code_1' },
    })!
    expect(picTrigger.text).toBe('[dingtalk-image:dl_code_1]')
    expect(dingtalkImageKeys(picTrigger.text)).toEqual(['dl_code_1'])

    const richTrigger = dingtalkTrigger({
      msgId: 'm_rich',
      conversationId: 'cid1',
      conversationType: '2',
      senderStaffId: 'staff_alice',
      msgtype: 'richText',
      content: {
        richText: [
          { text: 'Check this screenshot' },
          { type: 'picture', downloadCode: 'dl_code_2' },
        ],
      },
    })!
    expect(richTrigger.text).toBe('Check this screenshot [dingtalk-image:dl_code_2]')
    expect(dingtalkImageKeys(richTrigger.text)).toEqual(['dl_code_2'])

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'tok1', expireIn: 7200 }), { status: 200 })
      if (url.endsWith('/robot/messageFiles/download')) return new Response(JSON.stringify({ downloadUrl: 'https://files.example/img' }), { status: 200 })
      if (url === 'https://files.example/img') return new Response(pngHeader, { status: 200 })
      return new Response('err', { status: 500 })
    }

    const downloaded = await downloadDingTalkFile('app1', 'sec1', 'dl_code_2', fakeFetch)
    expect(downloaded.data).toEqual(pngHeader)

    const saved: unknown[] = []
    const fakeAgent = {
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { requestHeader: () => undefined },
      ctx: {
        get: (name: string) => {
          if (name === 'attachments') {
            return {
              imageLimits: { maxImageBytes: 1024 * 1024, maxMessageImageBytes: 1024 * 1024 },
              saveImage: async (img: unknown) => {
                saved.push(img)
                return { id: 'att_1', mediaType: 'image/png' }
              },
            }
          }
          if (name === 'llm') {
            return { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) }
          }
          return undefined
        },
      },
    } as never

    const result = await readDingTalkAdmissionImage(
      fakeAgent,
      { clientId: 'app1', clientSecret: 'sec1' },
      'm_rich',
      richTrigger.text,
      'dl_code_2',
      new AbortController().signal,
      fakeFetch,
    )
    expect(result).toMatchObject({ source_message_id: 'm_rich', image_key: 'dl_code_2', image: { id: 'att_1' } })
    expect(saved).toHaveLength(1)
  })

  it('reads retained local chat context (thread, parent, root, around) and replySummary fallback', () => {
    const t1 = dingtalkTrigger({
      msgId: 'm10',
      conversationId: 'cidCtx',
      conversationType: '2',
      conversationTitle: '研发群',
      senderStaffId: 'u1',
      senderNick: 'Alice',
      text: { content: 'API returns 500' },
      createAt: Date.parse('2026-12-03T01:00:00Z'),
    })!
    const t2 = dingtalkTrigger({
      msgId: 'm11',
      conversationId: 'cidCtx',
      conversationType: '2',
      senderStaffId: 'u2',
      senderNick: 'Bob',
      isInAtList: true,
      text: { content: '@bot please check' },
      repliedMsg: { msgId: 'm10' },
      createAt: Date.parse('2026-12-03T01:01:00Z'),
    })!
    recordDingTalkTrigger(t1)
    recordDingTalkTrigger(t2)

    const ref2 = dingtalkRef(t2)!
    const parentRes = dingtalkRead(ref2, `dingtalk/${t2.id}/parent`, 20, t2)
    expect('message' in parentRes && parentRes.message).toMatchObject({ id: 'm10', from: 'Alice', text: 'API returns 500' })

    const threadRes = dingtalkRead(ref2, `dingtalk/${t2.id}/thread`, 20, t2)
    expect('messages' in threadRes && threadRes.messages.map(m => m.id)).toEqual(['m10', 'm11'])

    const orphanReply = dingtalkTrigger({
      msgId: 'm12',
      conversationId: 'cidOtherCtx',
      conversationType: '2',
      senderStaffId: 'u3',
      text: { content: 'see quoted' },
      repliedMsg: { msgId: 'm_old', senderNick: 'Carol', text: { content: 'old message body' } },
      createAt: Date.parse('2026-12-03T01:02:00Z'),
    })!
    const refOrphan = dingtalkRef(orphanReply)!
    const fallbackParent = dingtalkRead(refOrphan, `dingtalk/${orphanReply.id}/parent`, 20, orphanReply)
    expect('message' in fallbackParent && fallbackParent.message?.text).toBe('Carol: old message body')
  })

  it('skips local history and chat labels for out-of-scope messages and deduplicates outbound retries', async () => {
    const kv = new Map<string, unknown>()
    const received: string[] = []
    const described: string[] = []
    const fakeCtx = {
      state: {
        get: (k: string) => kv.get(k),
        set: (k: string, v: unknown) => { kv.set(k, v) },
      },
      receive: async (t: { id: string }) => { received.push(t.id); return 'stored' },
      threads: {
        describe: (key: string) => { described.push(key) },
      },
    } as never

    const config = DingTalkConfigSchema.parse({
      chats: [{ chatId: 'cidAllowed', listen: 'mentions' }],
      directMessages: false,
      otherChats: 'none',
    })

    // Out-of-scope unmentioned group message must NOT populate chat labels or local history.
    await processDingTalkMessage(fakeCtx, config, {
      msgId: 'm_ignored',
      conversationId: 'cidSecret',
      conversationType: '2',
      conversationTitle: 'Secret Group',
      senderStaffId: 'u1',
      text: { content: 'private msg' },
    })
    expect(received).toEqual([dingtalkTriggerId('m_ignored')])
    expect(kv.get(KV.sources.labels('dingtalk'))).toBeUndefined()
    expect(described).toEqual([])

    // Out-of-scope group message that explicitly @mentions the bot caches its chat title for UI selection, without recording message history.
    await processDingTalkMessage(fakeCtx, config, {
      msgId: 'm_discovered',
      conversationId: 'cidNew',
      conversationType: '2',
      conversationTitle: 'New Discovery Group',
      senderStaffId: 'u1',
      isInAtList: true,
      text: { content: '@bot hello' },
    })
    expect(kv.get(KV.sources.labels('dingtalk'))).toEqual({ cidNew: 'New Discovery Group' })

    // In-scope group message DOES populate labels and thread description.
    await processDingTalkMessage(fakeCtx, config, {
      msgId: 'm_ok',
      conversationId: 'cidAllowed',
      conversationType: '2',
      conversationTitle: 'Allowed Group',
      senderStaffId: 'u1',
      isInAtList: true,
      text: { content: '@bot hi' },
    })
    expect(kv.get(KV.sources.labels('dingtalk'))).toEqual({ cidNew: 'New Discovery Group', cidAllowed: 'Allowed Group' })
    expect(described).toHaveLength(1)

    // Outbound deduplication: second call with the same message.id does not hit fetch again.
    let sendCount = 0
    const dedupeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'tok1', expireIn: 7200 }), { status: 200 })
      if (url.endsWith('/groupMessages/send')) {
        sendCount++
        return new Response('{}', { status: 200 })
      }
      return new Response('err', { status: 500 })
    }
    const outbound = {
      id: 'out_dedupe_1',
      kind: 'reply' as const,
      text: 'Hello',
      channel: { source: 'dingtalk', thread: 'dingtalk:cidAllowed:m_ok', address: { conversationId: 'cidAllowed', conversationType: '2', senderId: 'u1' } },
    }
    expect(await sendDingTalkMessage(outbound, { clientId: 'app1', clientSecret: 'sec1' }, dedupeFetch)).toBe('sent')
    expect(await sendDingTalkMessage(outbound, { clientId: 'app1', clientSecret: 'sec1' }, dedupeFetch)).toBe('sent')
    expect(sendCount).toBe(1)
  })

  it.each([false, true])('extracts local Markdown images and sends sampleImageMsg (versioned text %s)', async versioned => {
    const dir = await mkdtemp(join(tmpdir(), 'dt-img-'))
    try {
      const imgPath = join(dir, 'shot.png')
      await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

      const extracted = extractLocalMarkdownImages(`Done!\n\n![首页截图](${imgPath})`)
      expect(extracted.cleanedText).toBe('Done!\n\n[首页截图]')
      expect(extracted.images).toEqual([{ alt: '首页截图', path: imgPath }])

      const sentMsgs: { msgKey?: string; msgParam?: string }[] = []
      let uploaded = false
      const imgFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'tok1', expireIn: 7200 }), { status: 200 })
        if (url.includes('/media/upload')) {
          uploaded = true
          return new Response(JSON.stringify({ errcode: 0, media_id: '@media_123' }), { status: 200 })
        }
        if (url.endsWith('/groupMessages/send')) {
          sentMsgs.push(JSON.parse(String(init?.body)))
          return new Response(JSON.stringify({ messageId: `msg-${sentMsgs.length}` }), { status: 200 })
        }
        return new Response('err', { status: 500 })
      }

      const sent = vi.fn()
      const status = await sendDingTalkMessage({
        id: `out_img_${versioned}`,
        ...(versioned ? { reportVersion: 'text-version', localMarkdown: true as const } : {}),
        kind: 'reply',
        text: `Summary ready.\n![首页截图](${imgPath})`,
        channel: { source: 'dingtalk', thread: 'dingtalk:cid1:m1', address: { conversationId: 'cid1', conversationType: '2', senderId: 'u1' } },
      }, { clientId: 'app1', clientSecret: 'sec1' }, imgFetch, sent)

      expect(status).toBe('sent')
      expect(sent.mock.calls).toEqual([['msg-1'], ['msg-2']])
      expect(uploaded).toBe(true)
      expect(sentMsgs.map(m => m.msgKey)).toEqual(['sampleMarkdown', 'sampleImageMsg'])
      expect(JSON.parse(sentMsgs[1]!.msgParam!)).toEqual({ photoURL: '@media_123' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['upload', 'timeout', 'gone', 'webhook'] as const)('keeps a partial DingTalk delivery unconfirmed without repeating its body (%s)', async failure => {
    const dir = await mkdtemp(join(tmpdir(), 'dt-partial-'))
    try {
      const image = join(dir, 'shot.png')
      const file = join(dir, 'notes.md')
      await writeFile(image, 'image')
      await writeFile(file, 'notes')
      const address = { conversationId: 'cid', sessionWebhook: 'https://example.test/send' }
      const message = { id: 'partial', kind: 'reply' as const, channel: { source: 'dingtalk', thread: 'dingtalk:cid:m1', address },
        text: `完成。![截图](${image}) [说明](${file})` }
      const credentials = failure === 'webhook' ? { clientId: '', clientSecret: '' } : { clientId: 'app', clientSecret: 'sec' }
      const posts: string[] = []
      const request: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url.endsWith('/accessToken')) return Response.json({ accessToken: 'tok' })
        if (url.includes('/media/upload')) {
          if (failure === 'upload' && url.includes('type=image')) return new Response('unavailable', { status: 500 })
          return Response.json({ media_id: 'media' })
        }
        const body = JSON.parse(String(init?.body))
        posts.push(body.msgKey ?? body.msgtype)
        if (body.msgKey === 'sampleImageMsg') {
          if (failure === 'timeout') throw new DOMException('No confirmation', 'TimeoutError')
          return new Response('gone', { status: 410 })
        }
        return Response.json({ messageId: 'ok' })
      }
      expect(await sendDingTalkMessage(message, credentials, request)).toBe('unknown')
      expect(await sendDingTalkMessage(message, credentials, request)).toBe('unknown')
      if (failure === 'webhook') expect(posts).toEqual(['markdown'])
      else if (failure === 'upload') expect(posts).toEqual(['sampleMarkdown', 'sampleFile'])
      else expect(posts).toEqual(['sampleMarkdown', 'sampleImageMsg', 'sampleFile'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('retains both screenshot identifiers across reconnects and rejects references from other chats', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dt-proof-'))
    try {
      const path = join(dir, 'proof.png')
      await writeFile(path, 'png')
      const memory = new Map<string, unknown>()
      const state = () => ({ get: <V>(key: string) => memory.get(key) as V | undefined,
        set: <V>(key: string, value: V) => { memory.set(key, value) } })
      const message = { id: 'shot', kind: 'reply' as const, text: '', channel: { source: 'dingtalk', thread: 'dingtalk:cid:m1',
        address: { conversationId: 'cid', conversationType: '2' } } }
      const request: typeof fetch = async (url, init) => {
        expect(init?.signal).toBeDefined()
        return Response.json(String(url).includes('oauth2') ? { accessToken: 'token', expireIn: 3600 }
          : String(url).includes('media/upload') ? { media_id: 'media', errcode: 0 } : { processQueryKey: 'pq', messageId: 'mid' })
      }
      expect(await sendDingTalkArtifact(message, { path, fileName: 'proof.png', size: 3 }, { clientId: 'a', clientSecret: 's' },
        request, replyThreadRecorder(message, state()))).toEqual({ state: 'sent', externalId: 'pq' })
      for (const id of ['pq', 'mid']) {
        expect(resolveDingTalkReplyThread(state(), 'cid', id)).toBe(message.channel.thread)
        expect(resolveDingTalkReplyThread(state(), 'other', id)).toBeUndefined()
      }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('does not open a stale socket if the gateway returns after shutdown', async () => {
    const controller = new AbortController()
    const socket = vi.fn()
    vi.stubGlobal('WebSocket', socket)
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      controller.abort()
      expect(init.signal?.aborted).toBe(true)
      return Response.json({ endpoint: 'wss://example.invalid', ticket: 'test' })
    })
    try {
      await runDingTalk({ config: () => ({ clientId: 'app', clientSecret: 'secret' }), state: {}, report: vi.fn() } as never, controller.signal)
      expect(socket).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('maps replies quoting a bot message back to the original DingTalk thread via processQueryKey', async () => {
    const state = new Map<string, string>()
    const replyFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'tok1', expireIn: 7200 }), { status: 200 })
      if (url.endsWith('/oToMessages/batchSend')) return new Response(JSON.stringify({ processQueryKey: 'bot_pqk_1' }), { status: 200 })
      return new Response('err', { status: 500 })
    }
    const status = await sendDingTalkMessage({
      id: 'out_map_1',
      kind: 'reply',
      text: 'Screenshots ready',
      channel: { source: 'dingtalk', thread: 'dingtalk:cid_dm:user_m1', address: { conversationId: 'cid_dm', conversationType: '1', senderId: 'u1' } },
    }, { clientId: 'app1', clientSecret: 'sec1' }, replyFetch, sentId => state.set(sentId, 'dingtalk:cid_dm:user_m1'))
    expect(status).toBe('sent')
    expect(state.get('bot_pqk_1')).toBe('dingtalk:cid_dm:user_m1')

    const followUp = dingtalkTrigger({
      msgId: 'user_m2',
      conversationId: 'cid_dm',
      conversationType: '1',
      senderStaffId: 'u1',
      msgtype: 'text',
      text: { content: 'Also screenshot the whitelist page' },
      repliedMsg: { msgId: 'bot_pqk_1', msgtype: 'markdown' },
    }, id => state.get(id))!

    expect(followUp.threads).toEqual([{ source: 'dingtalk', id: 'cid_dm:user_m1' }])
    expect(followUp.meta.rootId).toBe('user_m1')
  })

  it('bounds reply-thread mappings by TTL and max count while keeping legacy fallback', () => {
    const backing = new Map<string, unknown>()
    const state = {
      get: <V>(key: string) => backing.get(key) as V | undefined,
      set: <V>(key: string, value: V) => { backing.set(key, value) },
    }
    const t0 = 1_700_000_000_000
    recordDingTalkReplyThread(state, 'expired_id', 'dingtalk:c:old', t0)
    const afterTtl = t0 + DINGTALK_REPLY_THREAD_TTL_MS + 1
    expect(lookupDingTalkReplyThread(state, 'expired_id', afterTtl)).toBeUndefined()

    for (let i = 0; i < DINGTALK_REPLY_THREAD_MAX + 50; i++) {
      recordDingTalkReplyThread(state, `msg_${i}`, `dingtalk:c:t_${i}`, afterTtl + i)
    }
    const stored = state.get(dingtalkReplyThreadsKey) ?? []
    expect(stored).toHaveLength(DINGTALK_REPLY_THREAD_MAX)
    expect(lookupDingTalkReplyThread(state, 'msg_0', afterTtl + 2000)).toBeUndefined()
    expect(lookupDingTalkReplyThread(state, `msg_${DINGTALK_REPLY_THREAD_MAX + 49}`, afterTtl + 2000))
      .toBe(`dingtalk:c:t_${DINGTALK_REPLY_THREAD_MAX + 49}`)

    state.set(dingtalkReplyThreadKey('legacy_msg'), 'dingtalk:c:legacy')
    expect(lookupDingTalkReplyThread(state, 'legacy_msg', afterTtl + 2000)).toBe('dingtalk:c:legacy')
  })

  it('normalizes dingtalk file tags and downloads DingTalk & Feishu attachments into .dsh-attachments with git exclude', async () => {
    const fileTrig = dingtalkTrigger({
      msgId: 'm_file_1',
      conversationId: 'cid1',
      conversationType: '2',
      senderStaffId: 'staff_alice',
      msgtype: 'file',
      content: { fileName: 'report.md', downloadCode: 'dl_file_1' },
    })!
    expect(fileTrig.text).toBe('[dingtalk-file:report.md|dl_file_1]')
    expect(readableMarkers(((k: string) => k) as never, fileTrig.text)).toBe('[report.md]')
    expect(dingtalkFileTags(fileTrig.text)).toEqual([{ name: 'report.md', downloadCode: 'dl_file_1' }])
    expect(feishuFileKeys(JSON.stringify({ file_key: 'file_v3_1', file_name: 'notes.pdf' }))).toEqual([
      { fileKey: 'file_v3_1', fileName: 'notes.pdf' },
    ])

    const workDir = await mkdtemp(join(tmpdir(), 'dsh-att-'))
    const execAsync = promisify(execFile)
    try {
      await execAsync('git', ['init', workDir])
      const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'tok1', expireIn: 7200 }), { status: 200 })
        if (url.endsWith('/robot/messageFiles/download')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { downloadCode?: string }
          return new Response(JSON.stringify({ downloadUrl: `https://files.example/${body.downloadCode}` }), { status: 200 })
        }
        if (url === 'https://files.example/dl_img_1') return new Response(pngHeader, { status: 200 })
        if (url === 'https://files.example/dl_file_1') return new Response('# Hello Report\n', { status: 200 })
        return new Response('err', { status: 404 })
      }
      const dtResults = await downloadTriggerAttachments({
        trigger: {
          id: 't-dt', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'cid1' }],
          actor: { source: 'dingtalk', id: 'u1' }, human: true, at: '2026-01-01T00:00:00Z',
          text: '[dingtalk-image:dl_img_1] [dingtalk-file:report.md|dl_file_1]', meta: {},
        },
        text: '[dingtalk-image:dl_img_1] [dingtalk-file:report.md|dl_file_1]',
        workDir,
        dingtalk: { clientId: 'app1', clientSecret: 'sec1' },
        fetchImpl: fakeFetch,
      })
      expect(dtResults.map(r => r.kind)).toEqual(['image', 'file'])
      expect(await readFile(dtResults[1]!.path, 'utf8')).toBe('# Hello Report\n')
      const excludeText = await readFile(join(workDir, '.git/info/exclude'), 'utf8')
      expect(excludeText).toContain('.dsh-attachments/')

      const larkCalls: string[][] = []
      const fakeCommands = {
        withSignal: () => fakeCommands,
        lark: async (args: string[], cwd: string) => {
          larkCalls.push(args)
          const outArg = args[args.indexOf('--output') + 1]!
          const dest = join(cwd, outArg)
          await writeFile(dest, args.includes('image') ? pngHeader : Buffer.from('pdf-data'))
          return { saved_path: dest }
        },
      } as never
      const fsResults = await downloadTriggerAttachments({
        trigger: {
          id: 't-fs', source: 'feishu', threads: [{ source: 'feishu', id: 'oc_1' }],
          actor: { source: 'feishu', id: 'ou_1' }, human: true, at: '2026-01-01T00:00:01Z',
          text: '{"image_key":"img_v3_1","file_key":"file_v3_2","file_name":"spec.pdf"}',
          meta: { messageId: 'om_msg123' },
        },
        text: '{"image_key":"img_v3_1","file_key":"file_v3_2","file_name":"spec.pdf"}',
        workDir,
        commands: fakeCommands,
      })
      expect(larkCalls).toHaveLength(2)
      expect(fsResults.map(r => [r.kind, r.name])).toEqual([
        ['image', 'img_v3_1.png'],
        ['file', 'spec.pdf'],
      ])
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })
})
