import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Effects } from '../../src/app/effects.ts'
import { answerFromSource } from '../../src/app/interaction/source-answer.ts'
import { Outbox } from '../../src/app/outbox.ts'
import { sourceContextOf } from '../../src/app/source-context.ts'
import { Store } from '../../src/app/store.ts'
import { authorizationMessage, authorizeTicket, Engine, key, pendingAttentions } from '@superagent-studio/core'
import type { AnswerAttentionRequest, OutboundMessage, Ticket, Trigger } from '@superagent-studio/core'
import { Commands } from '../../src/infra/commands.ts'
import { HealthBoard } from '../../src/infra/health.ts'
import { choiceText } from '../../src/infra/text.ts'
import { SettingsSchema, settingsPolicy } from '../../src/policy.ts'
import { clearDingTalkTokenCache } from '../../src/sources/dingtalk/client.ts'
import { dingtalkKind } from '../../src/sources/dingtalk/index.ts'
import { bindDingTalkCredentials, bindDingTalkState } from '../../src/sources/dingtalk/read.ts'
import { dingtalkChannel } from '../../src/sources/dingtalk/trigger.ts'
import type { SourceContext } from '../../src/sources/host.ts'
import { SourceRegistry } from '../../src/sources/registry.ts'
import { testDeployment } from '../fixtures/deployment.ts'

const at = '2026-12-06T00:00:00.000Z'
const config = { clientId: 'isolated-app', clientSecret: 'isolated-secret', cardTemplateId: 'legacy-template' }
const cleanup: (() => Promise<void>)[] = []
beforeEach(() => clearDingTalkTokenCache())
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
  vi.unstubAllGlobals()
  bindDingTalkCredentials({ clientId: '', clientSecret: '' })
  bindDingTalkState(undefined)
})

function fixture() {
  const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, 'superagent-text-integration-'))
  const database = join(directory, 'orchestrator.sqlite')
  const deployment = testDeployment({ stateDir: directory, provider: 'github' })
  const seed = new Store(database)
  seed.saveSettings(SettingsSchema.parse({ sources: { dingtalk: { enabled: true, config: { ...config,
    chats: [{ chatId: 'cid_team', listen: 'mentions' }], otherChats: 'none', directMessages: false } } },
    policy: { sources: { dingtalk: { allowed: [{ id: 'alice' }] } } } }))
  seed.close()
  let paused = false
  const calls: { url: string; body: any }[] = []
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input), body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url, body })
    if (url.endsWith('/oauth2/accessToken')) {
      expect(body).toEqual({ appKey: config.clientId, appSecret: config.clientSecret })
      return Response.json({ accessToken: 'isolated-token', expireIn: 7200 })
    }
    expect(new Headers(init?.headers).get('x-acs-dingtalk-access-token')).toBe('isolated-token')
    if (url.endsWith('/robot/groupMessages/send')) {
      expect(init?.method).toBe('POST')
      expect(body).toMatchObject({ robotCode: config.clientId, openConversationId: 'cid_team', msgKey: 'sampleMarkdown' })
      expect(JSON.parse(body.msgParam).text).toContain('可直接回复选项名称，或补充说明。')
      return Response.json({ processQueryKey: `sent-${calls.length}` })
    }
    throw new Error(`测试禁止未知平台请求：${url}`)
  }))

  const open = () => {
    const store = new Store(database), board = new HealthBoard(), effects = new Effects(store, board)
    const requestPass = vi.fn(), delivered = vi.fn(), received = vi.fn(() => 'stored' as const)
    const sources = new SourceRegistry(() => store.settings(), board)
    const commands = new Commands(() => deployment, {}, new AbortController().signal)
    const unregister = sources.register(dingtalkKind)
    const outbox = new Outbox({ store, effects, sources, commands, paused: () => paused,
      authorizationIssue(ticket) {
        const decision = authorizeTicket(ticket, settingsPolicy(store.settings(), sources), store.triggers.get(ticket.origin.triggerId))
        return decision.state === 'allowed' ? undefined : authorizationMessage(decision)
      } })
    const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
      assessor: { request: vi.fn() }, executor: { start: vi.fn(), stop: vi.fn(),
        deliver: ticket => { effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) } }, outbox, now: () => at })
    effects.handle('delivery', async payload => { delivered(payload) })
    const ctx: SourceContext = sourceContextOf({ store, engine, outbox, sources, commands, deployment, ready: Promise.resolve(),
      configured: () => true, receive: received,
      answerAttentionFromSource: (source, request) => answerFromSource({ configured: () => true, closing: () => false,
        deployment, settings: () => store.settings(), sources, tickets: store.tickets, triggers: store.triggers, engine, requestPass }, source, request),
    }, { kind: 'dingtalk', health: ['dingtalk'] })
    const unbind = bindDingTalkCredentials(() => ctx.config('dingtalk'))
    bindDingTalkState(ctx.state)
    effects.start()
    return { store, effects, engine, ctx, requestPass, delivered, received, close: async () => {
      await effects.drain(); unbind(); unregister(); store.close()
    } }
  }
  let current = open()
  const channel = dingtalkChannel('cid_team', '2', 'alice', 'origin', 'root', undefined, 'corp-1', config.clientId, 'alice')
  const origin: Trigger = { id: 'origin', source: 'dingtalk', human: true, addressed: 'mention', actor: { source: 'dingtalk', id: 'alice' },
    at, text: '准备发布 acme/widgets', channel, threads: [{ source: 'dingtalk', id: 'cid_team:root' }], meta: { chatId: 'cid_team' } }
  const ticket = (id: string): Ticket => ({ id, title: '发布确认', decisionId: `decision-${id}`, channels: [channel],
    mandate: { actor: origin.actor, strength: 'explicit', policyVersion: settingsPolicy(current.store.settings(), new SourceRegistry(() => current.store.settings())).version,
      basis: { via: 'listed' }, scope: '准备发布当前仓库' },
    assignments: [{ id: `assignment-${id}`, state: 'running', createdAt: at }], inputs: [], undelivered: [],
    origin: { triggerId: origin.id, triggerIds: [origin.id] }, createdAt: at, updatedAt: at,
    execution: { name: id, directory: join(directory, id), assignment: '等待用户确认', repositoryOrigin: { provider: 'github', repository: 'acme/widgets' } } })
  current.store.triggers.save(origin)
  current.store.tickets.save(ticket('ticket-1')); current.store.tickets.save(ticket('ticket-2'))
  current.store.threads.save({ key: channel.thread, ref: origin.threads[0]!, createdAt: at,
    subscriptions: ['ticket-1', 'ticket-2'], correlated: [], pending: [], meta: {} })
  cleanup.push(async () => {
    await current.close()
    if (!directory.startsWith(`${tempRoot}${sep}`)) throw new Error('临时目录越界')
    rmSync(directory, { recursive: true, force: true })
  })
  const ask = async () => {
    const updated = current.engine.report('ticket-1', { state: 'progress', summary: '有两个独立选择需要确认', questions: [
      { key: 'release', question: '确认发布 acme/widgets v1.2.3，提交 abc123？', options: [{ id: 'yes', label: '确认发布' }, { id: 'no', label: '取消' }] },
      { key: 'docs', question: '是否更新发布文档？', options: [{ id: 'yes', label: '更新文档' }, { id: 'no', label: '暂缓' }] },
    ] })
    const messages: OutboundMessage[] = []
    for (const attention of pendingAttentions(updated)) {
      const reply = current.engine.reply({ purpose: 'attention', ticketId: updated.id, attentionId: attention.id, question: attention.question, text: '请选择。' })
      messages.push(current.store.receipts.get(reply.id)!)
    }
    await current.effects.idle('reply')
    return { updated, messages }
  }
  const answer = (attentionId: string, eventId = 'authenticated-choice'): AnswerAttentionRequest => ({
    ticketId: 'ticket-1', assignmentId: 'assignment-ticket-1', attentionId, optionId: 'yes',
    trigger: { ...origin, id: key('dingtalk', 'answer', eventId), text: '调用者文字不替代已存问题和选项' },
  })
  return { get runtime() { return current }, ask, calls, answer, pause: () => { paused = true },
    reopen: async () => { await current.close(); paused = false; current = open() } }
}

describe('钉钉文字确认与真实 SQLite 领域链', () => {
  it('两个独立问题各发一条文字，发送成功不代替用户回答或工单验收', async () => {
    const h = fixture(), { updated, messages } = await h.ask()
    const sent = h.calls.filter(call => call.url.endsWith('/groupMessages/send'))
    expect(sent).toHaveLength(2)
    for (const [index, message] of messages.entries()) {
      expect(h.runtime.store.receipts.get(message.id)?.status).toBe('sent')
      expect(JSON.parse(sent[index]!.body.msgParam).text).toBe(choiceText(message.interaction!.question, message.interaction!.options))
    }
    expect(h.calls.some(call => call.url.includes('/card/'))).toBe(false)
    expect(pendingAttentions(h.runtime.store.tickets.get('ticket-1')!)).toEqual(updated.attentions)
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(0)
    expect(h.runtime.store.tickets.get('ticket-1')).not.toHaveProperty('ended')
    expect(h.runtime.store.tickets.get('ticket-1')).not.toHaveProperty('review')
    expect(h.runtime.delivered).not.toHaveBeenCalled()
    expect(h.runtime.received).not.toHaveBeenCalled()
  })

  it('通用认证答案入口仍只消费对应问题，重复事件不重复输入或广播', async () => {
    const h = fixture(), { updated } = await h.ask()
    const request = h.answer(updated.attentions![0]!.id)
    expect(h.runtime.ctx.answerAttention!(request)).toMatchObject({ status: 'accepted', option: { id: 'yes' } })
    await h.runtime.effects.idle('delivery')
    expect(pendingAttentions(h.runtime.store.tickets.get('ticket-1')!)).toEqual([updated.attentions![1]])
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(1)
    expect(h.runtime.store.tickets.get('ticket-2')?.inputs).toHaveLength(0)
    expect(h.runtime.delivered.mock.calls).toEqual([[{ ticketId: 'ticket-1' }]])
    expect(h.runtime.received).not.toHaveBeenCalled()
    expect(h.runtime.store.triggers.disposition(request.trigger.id)?.fanout).toEqual(['ticket-1'])
    expect(h.runtime.store.triggers.get(request.trigger.id)?.text).toContain('acme/widgets v1.2.3，提交 abc123')
    expect(h.runtime.ctx.answerAttention!(request).status).toBe('duplicate')
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(1)
    expect(h.runtime.requestPass).toHaveBeenCalledOnce()
  })

  it('外层 SQLite 事务失败时通用答案、问题状态、审计及投递 effect 一起回滚', async () => {
    const h = fixture(), { updated } = await h.ask(), request = h.answer(updated.attentions![0]!.id, 'rollback')
    expect(() => h.runtime.ctx.atomic(() => {
      expect(h.runtime.ctx.answerAttention!(request).status).toBe('accepted')
      throw new Error('模拟提交前故障')
    })).toThrow('模拟提交前故障')
    await h.runtime.effects.idle('delivery')
    expect(h.runtime.store.tickets.get('ticket-1')?.attentions).toEqual(updated.attentions)
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(0)
    expect(h.runtime.store.triggers.get(request.trigger.id)).toBeUndefined()
    expect(h.runtime.store.db.prepare("SELECT COUNT(*) AS count FROM effect WHERE kind='delivery'").get()?.count).toBe(0)
    expect(h.runtime.delivered).not.toHaveBeenCalled()
    expect(h.runtime.ctx.answerAttention!(request).status).toBe('accepted')
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(1)
  })

  it('重启恢复待发回执时再核对原请求人，权限已撤销的消息不得外发', async () => {
    const h = fixture()
    h.pause()
    const { messages } = await h.ask()
    const settings = h.runtime.store.settings()
    settings.policy.sources.dingtalk!.allowed = []
    h.runtime.store.saveSettings(settings)
    await h.reopen()
    await h.runtime.effects.idle('reply')
    expect(h.calls).toEqual([])
    for (const message of messages) {
      expect(h.runtime.store.receipts.get(message.id)?.status).toBe('pending')
      expect(h.runtime.effects.pending('reply', message.id)).toBe(true)
    }
  })

  it('重启后待发的结构化问题从原回执恢复为文字，已发送回执不重复投递', async () => {
    const h = fixture()
    h.pause()
    const { updated, messages } = await h.ask()
    expect(h.calls).toHaveLength(0)
    for (const message of messages) expect(h.runtime.store.receipts.get(message.id)?.status).toBe('pending')
    await h.reopen()
    await h.runtime.effects.idle('reply')
    expect(h.calls.filter(call => call.url.endsWith('/groupMessages/send'))).toHaveLength(2)
    for (const message of messages) expect(h.runtime.store.receipts.get(message.id)?.status).toBe('sent')
    expect(h.runtime.store.tickets.get('ticket-1')?.attentions).toEqual(updated.attentions)
    await h.reopen()
    await h.runtime.effects.idle('reply')
    expect(h.calls.filter(call => call.url.endsWith('/groupMessages/send'))).toHaveLength(2)
  })
})
