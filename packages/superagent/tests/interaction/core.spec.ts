import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, pendingAttentions } from '../../src/core/index.ts'
import type { AnswerAttentionRequest, Attention, AttentionQuestion, OutboundMessage, Policy, Ticket, Trigger } from '../../src/core/index.ts'

const actor = { source: 'dingtalk', id: 'alice' }
const channel = { source: 'dingtalk', thread: 'dingtalk:cid:root', address: { conversationId: 'cid', senderId: 'alice', conversationType: '2' } }
const options = [{ id: 'yes', label: '确认发布' }, { id: 'no', label: '取消' }]
const question = (key = 'release', text = '确认发布 acme/demo v1.2.3，提交 abc123？'): AttentionQuestion => ({ key, question: text, options })

function setup() {
  const repo = new MemoryRepositories(), outbox: OutboundMessage[] = [], withdrawn: string[] = []
  let version = 'policy-1', paused = false, allowed = true, scopeAllowed = true
  const policy: Policy = { get version() { return version }, get paused() { return paused }, evalTimeoutMs: 60_000,
    admitsInferred: () => false, revalidate: () => allowed,
    gate: trigger => trigger.actor.id === actor.id && allowed
      ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } }
      : { admissible: false, reason: 'not allowed' } }
  const deliver = vi.fn(), emit = vi.fn()
  const engine = new Engine({ repo, policy: () => policy, scope: { scope: () => scopeAllowed
    ? { listened: true, observed: false } : { listened: false, reason: 'scope off' } },
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), stop: vi.fn(), deliver }, emit,
    outbox: { send: message => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
      status: id => outbox.some(item => item.id === id) ? 'sent' : undefined, withdraw: id => { withdrawn.push(id) } },
    now: () => '2026-12-06T00:00:00.000Z' })
  const origin: Trigger = { id: 'origin', source: actor.source, actor, human: true, addressed: 'mention',
    threads: [{ source: 'dingtalk', id: 'cid:root' }], at: '2026-12-05T00:00:00.000Z', text: '请准备发布', channel, meta: { chatId: 'cid' } }
  const ticket: Ticket = { id: 'ticket-1', title: '发布', decisionId: 'decision-1', channels: [channel],
    mandate: { actor, basis: { via: 'listed' }, policyVersion: version, scope: '发布 acme/demo', strength: 'explicit' },
    assignments: [{ id: 'assignment-1', state: 'running', createdAt: origin.at }], inputs: [], undelivered: [],
    origin: { triggerId: origin.id, triggerIds: [origin.id] }, createdAt: origin.at, updatedAt: origin.at }
  repo.triggers.save(origin); repo.tickets.save(ticket)
  repo.threads.save({ key: channel.thread, ref: origin.threads[0]!, createdAt: origin.at, subscriptions: [ticket.id], correlated: [], pending: [], meta: {} })
  const current = () => repo.tickets.get(ticket.id)!
  const report = (questions: AttentionQuestion[] | null) => engine.report(ticket.id, { state: 'progress', summary: '等待明确选择', questions })
  const request = (attention = pendingAttentions(current())[0]!, patch: Partial<AnswerAttentionRequest> = {}): AnswerAttentionRequest => ({
    ticketId: ticket.id, attentionId: attention.id, assignmentId: attention.assignmentId!, optionId: 'yes',
    trigger: { ...origin, id: `callback-${attention.id}`, text: '应忽略回调携带的命令', meta: { chatId: 'cid' } }, ...patch })
  return { repo, engine, current, report, request, outbox, withdrawn, deliver, emit,
    setVersion: (value: string) => { version = value }, setAllowed: (value: boolean) => { allowed = value },
    setPaused: (value: boolean) => { paused = value }, setScope: (value: boolean) => { scopeAllowed = value } }
}

describe('结构化人类问题', () => {
  it('保留旧字符串问题并只在提供有限选项时附带卡片数据', () => {
    const h = setup()
    const plain = h.engine.report('ticket-1', { state: 'progress', summary: '等待回答', question: '请提供版本号' })
    h.engine.reply({ purpose: 'attention', ticketId: 'ticket-1', question: plain.attention!.question, text: '请提供版本号' })
    expect(h.outbox[0]).not.toHaveProperty('interaction')
    const selected = h.engine.report('ticket-1', { state: 'progress', summary: '等待选择', question: question().question, options })
    h.engine.reply({ purpose: 'attention', ticketId: 'ticket-1', question: selected.attention!.question,
      attentionId: selected.attention!.id, text: '请确认这次发布' })
    expect(h.outbox[1]?.interaction).toMatchObject({ ticketId: 'ticket-1', attentionId: selected.attention!.id,
      assignmentId: 'assignment-1', policyVersion: 'policy-1', options })
    expect(h.engine.report('ticket-1', { state: 'progress', summary: '其他工作继续' }).attention).toEqual(selected.attention)
  })

  it('多个独立问题分别发送和回答，只推进目标工单且不进入通用消息路由', () => {
    const h = setup()
    h.report([question(), question('docs', '是否同时更新文档？')])
    const before = pendingAttentions(h.current())
    for (const item of before) h.engine.reply({ purpose: 'attention', ticketId: 'ticket-1', attentionId: item.id, question: item.question, text: item.question })
    const other = { ...h.current(), id: 'ticket-2' }
    h.repo.tickets.save(other)
    const thread = h.repo.threads.get(channel.thread)!
    thread.subscriptions.push(other.id); h.repo.threads.save(thread)
    h.deliver.mockClear(); h.emit.mockClear()
    expect(h.engine.answerAttention(h.request(before[1]!))).toMatchObject({ status: 'accepted', option: { id: 'yes' } })
    expect(pendingAttentions(h.current())).toEqual([before[0]])
    expect(pendingAttentions(h.repo.tickets.get(other.id)!)).toHaveLength(2)
    expect(h.current().inputs).toHaveLength(1)
    expect(h.repo.tickets.get(other.id)!.inputs).toHaveLength(0)
    expect(h.repo.triggers.disposition(h.request(before[1]!).trigger.id)?.fanout).toEqual(['ticket-1'])
    expect(h.repo.threads.get(channel.thread)?.pending).toEqual([])
    expect(h.emit).not.toHaveBeenCalled()
    expect(h.deliver).toHaveBeenCalledTimes(1)
    expect(h.deliver.mock.calls[0]![0].id).toBe('ticket-1')
    const trace = h.repo.triggers.get(h.request(before[1]!).trigger.id)!
    expect(trace.text).toContain(before[1]!.question)
    expect(trace.text).toContain('确认发布')
    expect(trace.text).not.toContain('应忽略回调携带的命令')
    expect(h.current()).not.toHaveProperty('review')
    expect(h.current()).not.toHaveProperty('ended')
  })

  it('同一回调稳定去重，不允许相同事件ID改选项或冒用其他操作者', () => {
    const h = setup(); h.report([question()])
    const request = h.request()
    expect(h.engine.answerAttention(request).status).toBe('accepted')
    expect(h.engine.answerAttention(request).status).toBe('duplicate')
    expect(h.current().inputs).toHaveLength(1)
    expect(h.engine.answerAttention({ ...request, optionId: 'no' }).status).toBe('forbidden')
    expect(h.engine.answerAttention({ ...request, trigger: { ...request.trigger, actor: { ...actor, id: 'bob' } } }).status).toBe('forbidden')
  })

  it('重复完整列表保留问题ID，修改同key问题或选项后旧按钮失效', () => {
    const h = setup(); h.report([question(), question('docs', '是否更新文档？')])
    const first = pendingAttentions(h.current()), oldRequest = h.request(first[0])
    h.report([question(), question('docs', '是否更新文档？')])
    expect(pendingAttentions(h.current()).map(item => item.id)).toEqual(first.map(item => item.id))
    h.report([{ ...question(), options: [{ id: 'yes', label: '发布新版本' }] }, question('docs', '是否更新文档？')])
    expect(h.engine.answerAttention(oldRequest).status).toBe('stale')
    expect(pendingAttentions(h.current())[1]!.id).toBe(first[1]!.id)
    const old = h.request()
    h.report([question('release', '确认发布 v2.0.0？'), question('docs', '是否更新文档？')])
    expect(h.engine.answerAttention(old).status).toBe('stale')
  })

  it('固定时钟下清除再提出相同问题也生成新版本，旧消息与旧按钮无法复活', () => {
    const h = setup(); h.report([question()])
    const original = pendingAttentions(h.current())[0]!, old = h.request(original)
    const oldReply = h.engine.reply({ purpose: 'attention', ticketId: 'ticket-1', attentionId: original.id, question: original.question, text: original.question })
    h.report(null); h.report([question()])
    const next = pendingAttentions(h.current())[0]!
    const nextReply = h.engine.reply({ purpose: 'attention', ticketId: 'ticket-1', attentionId: next.id, question: next.question, text: next.question })
    expect(next.id).not.toBe(original.id)
    expect(nextReply.id).not.toBe(oldReply.id)
    expect(h.outbox).toHaveLength(2)
    expect(h.engine.answerAttention(old).status).toBe('stale')
    expect(h.engine.answerAttention(h.request(next)).status).toBe('accepted')
  })

  it('新attempt、已结束工单与新策略版本都拒绝旧按钮', () => {
    const h = setup(); h.report([question()]); const old = h.request()
    h.engine.report('ticket-1', { state: 'blocked', summary: '等待用户' })
    h.engine.retryTicket('ticket-1')
    expect(pendingAttentions(h.current())).toEqual([])
    expect(h.engine.answerAttention(old).status).toBe('stale')
    h.report([question()]); const later = h.request()
    h.setVersion('policy-2')
    expect(h.engine.answerAttention(later).status).toBe('stale')
    h.report([question()]); expect(h.current().attention!.id).not.toBe(later.attentionId)
    const stopped = h.request(); h.engine.stopTicket('ticket-1')
    expect(h.engine.answerAttention(stopped).status).toBe('stale')
  })

  it('当前授权、接收范围、暂停及原操作者/原会话在消费时重查', () => {
    const h = setup(); h.report([question()]); const original = h.request()
    for (const toggle of [h.setAllowed, h.setScope, h.setPaused]) {
      const disabled = toggle === h.setPaused
      toggle(disabled)
      expect(h.engine.answerAttention(original).status).toBe('forbidden')
      toggle(!disabled)
    }
    for (const trigger of [
      { ...original.trigger, actor: { ...actor, id: 'bob' } },
      { ...original.trigger, actor: { source: 'feishu', id: 'alice' } },
      { ...original.trigger, source: 'github' },
      { ...original.trigger, human: false },
      { ...original.trigger, channel: { ...channel, thread: 'dingtalk:other:root' } },
      { ...original.trigger, threads: [{ source: 'dingtalk', id: 'other:root' }] },
    ]) expect(h.engine.answerAttention({ ...original, trigger }).status).toBe('forbidden')
    expect(h.current().inputs).toHaveLength(0)
    expect(h.engine.answerAttention(original).status).toBe('accepted')
  })

  it('拒绝未知选项、重复key/option ID和混合单问题与列表，保持事务原子性', () => {
    const h = setup(); h.report([question()]); const before = h.current()
    expect(h.engine.answerAttention({ ...h.request(), optionId: 'run-anything' }).status).toBe('forbidden')
    expect(() => h.report([question(), question()])).toThrow()
    expect(() => h.report([{ ...question(), options: [{ id: 'same', label: 'A' }, { id: 'same', label: 'B' }] }])).toThrow()
    expect(() => h.engine.report('ticket-1', { state: 'progress', summary: '', question: 'one', questions: [question()] })).toThrow()
    expect(h.current()).toEqual(before)
  })

  it('相同正文的多个问题必须以attentionId精确选择', () => {
    const h = setup(); h.report([question('one'), question('two')])
    const item = pendingAttentions(h.current())[1]!
    expect(() => h.engine.reply({ purpose: 'attention', ticketId: 'ticket-1', question: item.question, text: item.question })).toThrow()
    expect(h.engine.reply({ purpose: 'attention', ticketId: 'ticket-1', attentionId: item.id, question: item.question, text: item.question })).toHaveProperty('id')
    expect(h.outbox[0]?.interaction?.attentionId).toBe(item.id)
  })

  it('旧工单的单一attention不需要迁移；旧问题没有assignment绑定时不能靠卡片点击补授权', () => {
    const h = setup(), old = h.current()
    const attention: Attention = { id: 'legacy-question', question: '旧问题', options }
    old.attention = attention; h.repo.tickets.save(old)
    expect(pendingAttentions(h.current())).toEqual([attention])
    expect(h.engine.answerAttention(h.request(attention, { assignmentId: 'assignment-1' })).status).toBe('stale')
    h.report([question()]); expect(h.current().attentions).toHaveLength(1)
  })
})
