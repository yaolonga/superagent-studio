import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Outbox, type OutboxHost } from '../../src/app/outbox.ts'
import type { OutboundMessage } from '../../src/core/index.ts'
import { choiceText } from '../../src/infra/text.ts'
import { SettingsSchema } from '../../src/policy.ts'
import type { SourceKind } from '../../src/sources/kind.ts'
import { SourceRegistry } from '../../src/sources/registry.ts'

const message = (): OutboundMessage => ({
  id: 'attention-out', kind: 'reply', ticketId: 'ticket-1', text: '请选择部署方案。',
  channel: { source: 'dingtalk', thread: 'dingtalk:chat:root', address: {} },
  interaction: { ticketId: 'ticket-1', attentionId: 'question-1', assignmentId: 'assignment-1',
    policyVersion: 'policy-1', question: '请选择部署方案。',
    options: [{ id: 'blue', label: '蓝绿部署' }, { id: 'cancel', label: '取消' }] },
})

describe('结构化选项的传输边界', () => {
  it('在入队前拒绝加上选项后超长的 IM，避免永久发送失败却无法让模型修正文案', () => {
    const add = vi.fn(() => true), enqueue = vi.fn()
    const outbox = new Outbox({ store: { atomic: (work: () => unknown) => work(), receipts: { add } },
      effects: { handle: vi.fn(), enqueue }, paused: () => false } as unknown as OutboxHost)
    const long = message()
    long.interaction!.options = [{ id: 'long', label: 'word '.repeat(110) }]
    expect(() => outbox.send(long)).toThrow('maximum is 100')
    expect(add).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
    outbox.send(message())
    expect(add).toHaveBeenCalledOnce()
    expect(enqueue).toHaveBeenCalledOnce()
  })

  it('按来源能力自动保留结构化卡片或生成文本选项，普通消息不受影响', async () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    const sent: OutboundMessage[] = []
    const kind = (id: string, interactive: boolean): SourceKind<Record<string, never>> => ({
      kind: id, title: { zh: id, en: id }, description: { zh: '', en: '' }, health: [],
      schema: z.object({}).strict(), fields: [],
      channel: { ...(interactive ? { interactive: true as const } : {}),
        send: async (_host, outgoing) => { sent.push(outgoing); return 'sent' },
        link: () => ({ url: '', label: { zh: id, en: id } }) },
    })
    sources.register(kind('dingtalk', true))
    sources.register(kind('other', false))
    const outgoing = message()
    const commands = {} as Parameters<SourceRegistry['send']>[1]
    await sources.send(outgoing, commands)
    expect(sent[0]!.text).toBe(outgoing.text)
    await sources.send({ ...outgoing, channel: { ...outgoing.channel, source: 'other' } }, commands)
    expect(sent[1]!.text).toBe(choiceText(outgoing.interaction!.question, outgoing.interaction!.options))
    expect(sent[1]!.text).toContain('1. 蓝绿部署')
    await sources.send({ ...outgoing, interaction: undefined }, commands)
    expect(sent[2]!.text).toBe(outgoing.text)
    expect(outgoing.text).toBe('请选择部署方案。')
  })

  it('文本兼容展示持久化的原问题，不能用遗漏操作范围的重述替代批准目标', async () => {
    const sent: OutboundMessage[] = []
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    sources.register({ kind: 'plain', title: { zh: '', en: '' }, description: { zh: '', en: '' }, health: [],
      schema: z.object({}).strict(), fields: [], channel: {
        send: async (_host, outgoing) => { sent.push(outgoing); return 'sent' },
        link: () => ({ url: '', label: { zh: '', en: '' } }),
      } })
    const outgoing = message()
    outgoing.text = '是否继续？'
    outgoing.interaction!.question = '确认发布 owner/repo v1.2.3，提交 abc123 吗？'
    outgoing.channel.source = 'plain'
    await sources.send(outgoing, {} as Parameters<SourceRegistry['send']>[1])
    expect(sent[0]!.text).toContain('owner/repo v1.2.3，提交 abc123')
    expect(sent[0]!.text).not.toContain('是否继续')
  })
})
