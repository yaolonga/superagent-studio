import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { studioTriggerId } from '@superagent-studio/contracts/studio-handoff'
import { createStudioDispatchStore, dispatchTaskToProject, handleStudioStreamEvent } from '../src/server/services/assistant/dispatches.js'
import { NotificationOutbox } from '../src/server/services/assistant/notifications/outbox.js'
import { createAssistantStore } from '../src/server/services/assistant/store.js'
import { StudioStreamManager } from '../src/server/services/assistant/stream-client.js'

const projectId = 'proj-replay'
const getSettings = vi.hoisted(() => vi.fn())
vi.mock('../src/server/infra/dsh-client.js', () => ({
  listDir: () => [{ name: 'proj-replay', isDirectory: () => true }],
  readOverlay: () => ({ port: 3101, sources: { studio: true } }),
  management: async () => ({ base: 'https://project.example.test', get: getSettings }),
}))
vi.mock('../src/server/infra/exec.js', () => ({ PROJECTS: '/projects', RUNTIME: '/runtime', PATHS: { state: '/state' }, isPortListening: () => true }))
vi.mock('../src/server/services/profile.js', () => ({ setSourceOverlayRow: vi.fn() }))
vi.mock('../src/server/services/sources/availability.js', () => ({ bundledSourceAvailable: () => true }))

const dirs: string[] = []
let manager: StudioStreamManager | undefined
function fixture() {
  const baseDir = mkdtempSync(join(tmpdir(), 'studio-replay-'))
  dirs.push(baseDir)
  const options = { baseDir, useRuntimeStorage: false }
  const assistant = createAssistantStore(options)
  const store = createStudioDispatchStore(options)
  const keys = store.getOrCreateKeys(projectId)
  const conversationId = assistant.createConversation('回告恢复').id
  const input = { projectId, conversationId, title: '修正文案', text: '更新提示语' }
  const { dispatchId } = store.createDispatch(input)
  const event = { projectId, conversationId, dispatchId, kind: 'reply', messageId: 'm1', text: '收到', seq: 1 }
  return { options, assistant, store, keys, input, event }
}

function block(name: string, data: unknown) {
  return 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'
}

function stream(stores: ReturnType<typeof fixture>, responses: string[], failFirstAck = false) {
  const { options, assistant, store } = stores
  const requests: string[] = []
  const acks: number[] = []
  const outbox = new NotificationOutbox(options)
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      const { seq } = JSON.parse(String(init.body))
      acks.push(seq)
      if (failFirstAck && acks.length === 1) throw new Error('连接中断')
      return new Response('{}')
    }
    requests.push(new URL(url).search)
    return new Response(responses.shift() ?? '')
  })
  manager = new StudioStreamManager(assistant, store, (dispatch, info) => {
    outbox.enqueue({ id: 'cb:' + info.projectId + ':' + info.messageId, kind: 'dispatch_callback',
      projectId: info.projectId, dispatchId: dispatch.dispatchId, eventKind: info.kind, messageId: info.messageId, text: info.text })
  })
  manager.start()
  return { requests, acks, outbox }
}

afterEach(() => {
  manager?.stop()
  manager = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('Studio 项目回告的持久化与重放', () => {
  const meta = block('stream_meta', { epoch: 'e1', minSeq: 1, ackedSeq: 0 })
  it('只在相同交接单、工单、报告、正文的全部产物抵达时确认 Studio 收齐，重启和重复补发不影响计数', async () => {
    const { options, store, assistant, event } = fixture()
    const body = { ...event, ticketId: 't1', reportVersion: 'v2', expectedArtifactIds: ['one', 'two'] }
    const artifact = (id: string) => ({ ...event, ticketId: 't1', reportVersion: 'v2', parentMessageId: body.messageId,
      messageId: 'msg-' + id, kind: 'artifact', artifact: { id, fileName: id + '.png', size: 8,
        url: '/panel/proj-replay/orchestrator/api/tickets/t1/artifacts/' + id + '?version=v2' } })
    const send = (value: unknown) => handleStudioStreamEvent(projectId, value, assistant, createStudioDispatchStore(options))
    const state = () => store.getDispatch(event.dispatchId)
    await send({ ...body, messageId: 'old', reportVersion: 'v1', expectedArtifactIds: [] })
    expect(state()?.status).toBe('delivered')
    await send(body)
    await send(artifact('one'))
    await send(artifact('one'))
    await send({ ...artifact('one'), messageId: 'extra' })
    await send({ ...artifact('two'), messageId: 'late', reportVersion: 'v1', parentMessageId: 'old' })
    await send({ ...artifact('two'), messageId: 'wrong-ticket', ticketId: 'other' })
    await send({ ...artifact('two'), messageId: 'wrong-parent', parentMessageId: 'other' })
    await send(artifact('unrelated'))
    expect(state()).toMatchObject({ status: 'ticket_linked', ticketId: 't1', result: { reportVersion: 'v2', receivedArtifactIds: ['one'] } })
    await send(artifact('two'))
    await send({ ...event, messageId: 'notice', kind: 'notice', ticketId: 't1' })
    expect(state()).toMatchObject({ status: 'delivered', result: { receivedArtifactIds: ['one', 'two'] } })
    expect(assistant.getConversation(event.conversationId)?.messages.at(-2)?.callback?.studioReceipt).toEqual({ received: 2, expected: 2 })
  })

  it('产物先到或报告问答到达都不完成派单；迟到的旧产物不结束追问', async () => {
    const { store, assistant, event, input } = fixture()
    const send = (value: unknown) => handleStudioStreamEvent(projectId, value, assistant, store)
    const body = { ...event, ticketId: 't1', reportVersion: 'v1' }
    const file = { ...body, messageId: 'm2', parentMessageId: body.messageId, kind: 'artifact',
      artifact: { id: 'a', fileName: 'proof.png', size: 1, url: '/panel/proj-replay/orchestrator/api/tickets/t1/artifacts/a?version=v1' } }
    await send(file)
    await send({ ...body, messageId: 'answer' })
    expect(store.getDispatch(event.dispatchId)?.status).toBe('ticket_linked')
    expect((await send({ ...body, expectedArtifactIds: [''] })).status).toBe(400)
    await send({ ...body, expectedArtifactIds: ['a'] })
    expect(store.getDispatch(event.dispatchId)?.status).toBe('delivered')
    store.createDispatch({ ...input, followupOf: event.dispatchId })
    await send({ ...file, messageId: 'late' })
    expect(store.getDispatch(event.dispatchId)?.status).toBe('queued')
    expect(store.getDispatch(event.dispatchId)?.result).toBeUndefined()
  })

  it('断线后重放的旧正文不能结束追问，空白结果清单仍可收齐', async () => {
    const { store, assistant, event, input } = fixture()
    const old = store.getDispatch(event.dispatchId)!
    const current = store.createDispatch({ ...input, followupOf: event.dispatchId })
    const body = { ...event, ticketId: 't1', reportVersion: 'v1', expectedArtifactIds: [] }
    const send = (value: unknown) => handleStudioStreamEvent(projectId, value, assistant, store)
    await send({ ...body, requestTriggerId: studioTriggerId(old.messageId) })
    await send({ ...body, messageId: 'legacy' })
    expect(store.getDispatch(event.dispatchId)?.status).toBe('queued')
    expect(assistant.getConversation(event.conversationId)?.messages).toHaveLength(2)
    await send({ ...body, messageId: 'm2', reportVersion: 'v2', requestTriggerId: studioTriggerId(current.messageId), text: '   ' })
    expect(assistant.getConversation(event.conversationId)?.messages.at(-1)?.text).toContain('未提供文字说明')
    expect(store.getDispatch(event.dispatchId)).toMatchObject({ status: 'delivered', result: { reportVersion: 'v2' } })
  })

  it.each(['成功', '超时'])('项目先回告后收到 HTTP %s，派单保留结果与有效的关联信息', async mode => {
    const { store, assistant, input, event } = fixture()
    getSettings.mockResolvedValue({
      sources: [{ id: 'studio', installed: true, value: { enabled: true, config: { allowedProjectId: projectId } }, secrets: { ingestSecret: true } }],
      blocks: { policy: { value: { sources: { studio: { allowed: [{ id: 'studio-owner' }] } } } } },
    })
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { messageId, dispatchId } = JSON.parse(String(init.body))
      const triggerId = studioTriggerId(messageId)
      await handleStudioStreamEvent(projectId, { ...event, dispatchId, ticketId: 't1', reportVersion: 'v1',
        expectedArtifactIds: [], requestTriggerId: triggerId }, assistant, store)
      if (mode === '超时') throw new DOMException('请求超时', 'TimeoutError')
      return Response.json({ triggerId, threadKey: 'studio:conv', status: 'stored' })
    })
    const result = await dispatchTaskToProject({ ...input, dispatchStore: store })
    expect(result).toMatchObject({ ok: true, dispatch: { status: 'delivered', ticketId: 't1' } })
    const saved = store.getDispatch(result.dispatch!.dispatchId)
    expect(saved).toEqual(result.dispatch)
    if (mode === '成功') expect(saved).toMatchObject({ triggerId: studioTriggerId(saved!.messageId), threadKey: 'studio:conv' })
  })

  it('进程中断后恢复发送中的通知，只重试仍有额度的项', async () => {
    const { options } = fixture()
    const queued = new NotificationOutbox({ ...options, maxAttempts: 2 })
    const row = (id: string) => queued.enqueue({ id, kind: 'dispatch_callback', projectId, eventKind: 'reply', messageId: id, text: '结果' }).item
    writeFileSync(join(options.baseDir, 'notification-outbox.json'), JSON.stringify({
      a: { ...row('a'), status: 'sending', attempts: 1 }, b: { ...row('b'), status: 'sending', attempts: 2 },
    }))
    const deliver = vi.fn(async () => 'sent' as const)
    const queue = new NotificationOutbox({ ...options, deliver })
    expect(await queue.drainOnce()).toBe(1)
    expect(queue.get('a')).toMatchObject({ status: 'sent', attempts: 2 })
    expect(queue.get('b')).toMatchObject({ status: 'failed', attempts: 2 })
    expect(deliver).toHaveBeenCalledTimes(1)
  })

  it('未转发的 IM 通知不会记成已发，也不会因手动重试而重复投递', async () => {
    const { options } = fixture()
    const deliver = vi.fn(async () => 'skipped' as const)
    const queue = new NotificationOutbox({ ...options, deliver })
    queue.enqueue({ id: 'cb1', kind: 'dispatch_callback', projectId, eventKind: 'reply', messageId: 'm1', text: '仅 Studio' })
    await queue.drainOnce()
    expect(queue.retry('cb1')?.status).toBe('skipped')
    expect(await queue.drainOnce()).toBe(0)
    expect(deliver).toHaveBeenCalledTimes(1)
  })

  it('通知队列损坏时保留原文件，停止处理后续事件，重连后只补缺少的记录', async () => {
    const stores = fixture()
    const { store, assistant, options, event } = stores
    const queueFile = join(options.baseDir, 'notification-outbox.json')
    writeFileSync(queueFile, '{bad')
    const batch = meta + block('studio', event) + block('studio', { ...event, seq: 2, messageId: 'm2', text: '完成' })
    const { requests, acks, outbox } = stream(stores, [batch, batch])
    await vi.advanceTimersByTimeAsync(0)
    expect(assistant.getConversation(event.conversationId)?.messages.map(m => m.text)).toEqual(['收到'])
    expect(readFileSync(queueFile, 'utf8')).toBe('{bad')
    expect(store.getKeys(projectId)?.lastEventSeq).toBe(0)
    expect(store.getDispatch(event.dispatchId)?.receiptIds).toEqual([])
    expect(acks).toEqual([])
    writeFileSync(queueFile, '{}')
    await vi.advanceTimersByTimeAsync(2000)
    expect(requests).toEqual(['?after=0', '?after=0&epoch=e1'])
    expect(createStudioDispatchStore(options).getKeys(projectId)?.lastEventSeq).toBe(2)
    expect(store.getDispatch(event.dispatchId)?.receiptIds).toEqual(['m1', 'm2'])
    expect(assistant.getConversation(event.conversationId)?.messages.map(m => m.text)).toEqual(['收到', '完成'])
    expect(outbox.list().map(item => item.messageId).sort()).toEqual(['m1', 'm2'])
    expect(acks).toEqual([1, 2])
  })

  it('确认包丢失且下一条序号跳跃时从上次落盘位置重连，补确认后继续', async () => {
    const stores = fixture()
    const { store, assistant, event } = stores
    const second = { ...event, messageId: 'm2', seq: 2 }
    const third = { ...event, messageId: 'm3', seq: 3 }
    const { requests, acks, outbox } = stream(stores, [
      meta + block('studio', event) + block('studio', third),
      meta + block('studio', event) + block('studio', second) + block('studio', third),
    ], true)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getKeys(projectId)?.lastEventSeq).toBe(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(requests[1]).toBe('?after=1&epoch=e1')
    expect(acks).toEqual([1, 1, 2, 3])
    expect(assistant.getConversation(event.conversationId)?.messages).toHaveLength(3)
    expect(outbox.list()).toHaveLength(3)
  })

  it('派单时发现操作员已被移除，不回写来源、策略或新交接单', async () => {
    const { store, input } = fixture()
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    getSettings.mockResolvedValue({ sources: [{ id: 'studio', installed: true, value: { enabled: true }, secrets: { ingestSecret: true } }],
      blocks: { policy: { value: { sources: { studio: { allowed: [] } } } } } })
    const result = await dispatchTaskToProject({ ...input, dispatchStore: store })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('撤销')
    expect(fetch).not.toHaveBeenCalled()
    expect(store.listDispatches()).toHaveLength(1)
  })
})
