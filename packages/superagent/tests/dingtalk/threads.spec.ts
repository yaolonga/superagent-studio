import { afterEach, describe, expect, it, vi } from 'vitest'
import { sourceContextOf, type SourceContextDeps } from '../../src/app/source-context.ts'
import { Engine, MemoryRepositories, type Candidate, type Trigger } from '@superagent-studio/core'
import { DingTalkConfigSchema, dingtalkKind, dingtalkRead, dingtalkRef, dingtalkTrigger, dingtalkTriggerId } from '../../src/sources/dingtalk/index.ts'
import { processDingTalkMessage } from '../../src/sources/dingtalk/loops.ts'
import { bindDingTalkState, clearDingTalkHistory, resolveDingTalkReplyThread } from '../../src/sources/dingtalk/read.ts'
import { DINGTALK_REPLY_THREAD_TTL_MS, recordDingTalkReplyThread } from '../../src/sources/dingtalk/trigger.ts'
import type { SourceContext } from '../../src/sources/host.ts'

afterEach(() => bindDingTalkState(undefined))

function setup() {
  const kv = new Map<string, unknown>()
  const state: SourceContext['state'] = {
    get: <V>(key: string) => kv.get(key) as V | undefined,
    set: (key, value) => { kv.set(key, structuredClone(value)) }, keys: () => [],
  }
  bindDingTalkState(state)
  const config = DingTalkConfigSchema.parse({ chats: [{ chatId: 'team', listen: 'all' }, { chatId: 'other', listen: 'all' }] })
  const repo = new MemoryRepositories(), requests: Candidate[] = []
  const engine = new Engine({ repo, scope: { scope: t => dingtalkKind.scope!(t, config) },
    policy: () => ({ version: '1', paused: false, evalTimeoutMs: 60_000,
      gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
      revalidate: () => true, admitsInferred: () => false }),
    assessor: { request: candidate => { requests.push(candidate) } },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: vi.fn(), withdraw: vi.fn() },
  })
  const { triggers } = sourceContextOf({ store: repo, sources: { healthEntries: () => new Map() } } as unknown as SourceContextDeps, dingtalkKind)
  const ctx = { state, receive: (trigger: Trigger) => engine.receive(trigger), triggers, threads: { describe: vi.fn() } } as unknown as SourceContext
  const message = async (msgId: string, parentId?: string, conversationId = 'team') => {
    await processDingTalkMessage(ctx, config, {
      msgId, conversationId, conversationType: '2', senderStaffId: 'user', isInAtList: true,
      text: { content: msgId }, ...(parentId ? { repliedMsg: { msgId: parentId } } : {}),
    })
    return repo.triggers.get(dingtalkTriggerId(msgId))!
  }
  return { state, message, repo, engine, requests, config, ctx }
}

describe('钉钉多层引用与订阅直通', () => {
  it('清空内存后从 KV 找到原订阅，只把后续回复交给同一工单，保留直接父消息', async () => {
    const { message, repo, engine, requests } = setup()
    const a = await message('A')
    engine.evaluateDue()
    const { ticketId } = engine.decide(a.id, { kind: 'accept', title: '修复', reason: '已请求', scope: '示例', evalId: requests[0]!.evalId })
    expect(ticketId).toBeDefined()
    const b = await message('B', 'A')
    clearDingTalkHistory()
    const c = await message('C', 'B')
    expect(c.channel?.thread).toBe('dingtalk:team:A')
    expect(c.meta).toMatchObject({ parentId: 'B', rootId: 'A' })
    expect(dingtalkKind.repliesTo!(c)).toBe(b.id)
    expect(dingtalkRead(dingtalkRef(c)!, `dingtalk/${c.id}/root`)).toMatchObject({ message: { id: 'A' } })
    expect(dingtalkRead(dingtalkRef(c)!, `dingtalk/${c.id}/parent`)).toMatchObject({ message: { id: 'B' } })
    expect(repo.triggers.disposition(c.id)?.fanout).toEqual([ticketId])
    expect(repo.threads.get('dingtalk:team:B')).toBeUndefined()
    engine.evaluateDue()
    expect(requests).toHaveLength(1)
  })

  it('乱序时仅后续新消息采用已知根，重复回调不改写先前消息或本地历史', async () => {
    const { message } = setup()
    const c = await message('C', 'B')
    expect(c.channel?.thread).toBe('dingtalk:team:B')
    await message('B', 'A')
    expect((await message('C', 'changed')).channel?.thread).toBe('dingtalk:team:B')
    expect(dingtalkRead(dingtalkRef(c)!, `dingtalk/${c.id}/parent`)).toMatchObject({ message: { id: 'B' } })
    expect((await message('D', 'C')).channel?.thread).toBe('dingtalk:team:A')
  })

  it('仅使用同一会话已接收的消息，机器人回复映射优先，过期后退回直接父 ID', async () => {
    const { state, message } = setup()
    await message('B', 'A')
    await message('blocked', 'A', 'not-listened')
    expect(resolveDingTalkReplyThread(state, 'not-listened', 'blocked')).toBeUndefined()
    expect((await message('C', 'B', 'other')).channel?.thread).toBe('dingtalk:other:B')
    recordDingTalkReplyThread(state, 'B', 'dingtalk:team:bot-root')
    expect((await message('D', 'B')).channel?.thread).toBe('dingtalk:team:bot-root')
    expect((await message('E', 'B', 'other')).channel?.thread).toBe('dingtalk:other:B')
    expect(resolveDingTalkReplyThread(state, 'team', 'B', Date.now() + DINGTALK_REPLY_THREAD_TTL_MS + 1)).toBeUndefined()
  })

  it('重复回调从已存 Trigger 补齐接收后崩溃窗口且不覆盖原引用关系', async () => {
    const { state, ctx, config, engine, message } = setup()
    const original = dingtalkTrigger({ msgId: 'recover', conversationId: 'team', conversationType: '2', senderStaffId: 'user',
      isInAtList: true, text: { content: 'original' }, repliedMsg: { msgId: 'A' } })!
    expect(engine.receive(original)).toBe('stored')
    // Simulate a crash after Engine persistence but before the local correlation KV write.
    await processDingTalkMessage(ctx, config, { msgId: 'recover', conversationId: 'team', conversationType: '2', senderStaffId: 'user',
      isInAtList: true, text: { content: 'changed' }, repliedMsg: { msgId: 'changed-parent' } })
    expect(resolveDingTalkReplyThread(state, 'team', 'recover')).toBe('dingtalk:team:A')
    expect((await message('next', 'recover')).channel?.thread).toBe('dingtalk:team:A')
  })

  it('后续开启监听后，重复回调不会把原先被过滤的消息补进引用索引', async () => {
    const { state, config, repo, message } = setup()
    const ignored = await message('ignored', 'A', 'later')
    expect(repo.triggers.disposition(ignored.id)?.filtered).toBeDefined()
    config.chats.push({ chatId: 'later', listen: 'all' })
    await message('ignored', 'A', 'later')
    expect(resolveDingTalkReplyThread(state, 'later', 'ignored')).toBeUndefined()
    expect((await message('next', 'ignored', 'later')).channel?.thread).toBe('dingtalk:later:ignored')
  })
})
