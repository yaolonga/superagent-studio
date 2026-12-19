import { describe, expect, it, vi } from 'vitest'
import { answerFromSource, type SourceAnswerHost } from '../../src/app/interaction/source-answer.ts'
import type { AnswerAttentionRequest, AnswerAttentionResult, ExecutionRepository, Thread, Ticket, Trigger } from '../../src/core/index.ts'
import type { Deployment } from '../../src/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../../src/policy.ts'
import { dingtalkKind } from '../../src/sources/dingtalk/index.ts'
import { SourceRegistry } from '../../src/sources/registry.ts'
import { testDeployment } from '../fixtures/deployment.ts'

const at = '2026-12-06T00:00:00.000Z'

/** 仅使用内存记录与注入的领域命令；真实来源注册不会启动 Stream 或发送消息。 */
function setup() {
  let configured = true, closing = false
  let deployment = testDeployment({ provider: 'github' })
  const settings = SettingsSchema.parse({
    sources: { dingtalk: { enabled: true, config: {
      clientId: 'isolated-app', clientSecret: 'isolated-secret', cardTemplateId: 'isolated-template',
      chats: [{ chatId: 'cid_team', listen: 'mentions' }], directMessages: false, otherChats: 'none',
    } } },
    policy: { sources: { dingtalk: { allowed: [{ id: 'alice' }] } } },
  })
  const sources = new SourceRegistry(() => settings)
  const unregister = sources.register(dingtalkKind)
  const trigger: Trigger = {
    id: 'card-callback', source: 'dingtalk', actor: { source: 'dingtalk', id: 'alice' },
    human: true, addressed: 'mention', at, text: '回调文本不能扩大选择授权',
    threads: [{ source: 'dingtalk', id: 'cid_team:root' }],
    channel: { source: 'dingtalk', thread: 'dingtalk:cid_team:root',
      address: { conversationId: 'cid_team', conversationType: '2', senderId: 'alice' } },
    meta: { chatId: 'cid_team', direct: false },
  }
  const origin: Trigger = { ...trigger, id: 'original-request', text: '请准备当前仓库的发布' }
  const ticket: Ticket = {
    id: 'ticket-1', title: '发布确认', decisionId: 'decision-1',
    mandate: { actor: origin.actor, strength: 'explicit', scope: '准备发布', policyVersion: 'policy-1',
      basis: { via: 'listed' } },
    channels: [trigger.channel!], assignments: [{ id: 'assignment-1', state: 'running', createdAt: at }],
    attention: { id: 'attention-1', question: '是否继续？', assignmentId: 'assignment-1',
      options: [{ id: 'continue', label: '继续' }, { id: 'cancel', label: '取消' }] },
    inputs: [], undelivered: [], origin: { triggerId: origin.id, triggerIds: [origin.id] },
    createdAt: at, updatedAt: at,
    execution: { name: 'isolated-work', directory: '/isolated/work', assignment: '等待明确选择',
      repositoryOrigin: { provider: 'github', repository: 'acme/widgets' } },
  }
  const tickets = new Map([[ticket.id, ticket]]), triggers = new Map([[origin.id, origin]])
  const accepted: AnswerAttentionResult = { status: 'accepted', question: '是否继续？', option: { id: 'continue', label: '继续' } }
  const answerAttention = vi.fn<SourceAnswerHost['engine']['answerAttention']>().mockReturnValue(accepted)
  const requestPass = vi.fn()
  const readDeployment = vi.fn(() => {
    if (!configured) throw new Error('setup 完成前不得读取 deployment')
    return deployment
  })
  const host: SourceAnswerHost = {
    configured: () => configured, closing: () => closing,
    get deployment() { return readDeployment() },
    settings: vi.fn(() => settings), sources,
    tickets: { get: id => tickets.get(id) }, triggers: { get: id => triggers.get(id) },
    engine: { answerAttention }, requestPass,
  }
  const request: AnswerAttentionRequest = {
    ticketId: ticket.id, attentionId: 'attention-1', assignmentId: 'assignment-1', optionId: 'continue', trigger,
  }
  const submit = (input = request, source = 'dingtalk') => answerFromSource(host, source, input)
  return { host, settings, sources, unregister, ticket, tickets, request, accepted, submit, answerAttention, requestPass, readDeployment,
    setConfigured: (value: boolean) => { configured = value }, setClosing: (value: boolean) => { closing = value },
    setDeployment: (value: Deployment) => { deployment = value } }
}

function expectUnconsumed(h: ReturnType<typeof setup>): void {
  expect(h.answerAttention).not.toHaveBeenCalled()
  expect(h.requestPass).not.toHaveBeenCalled()
}

describe('来源互动回答的运行时与身份边界', () => {
  it.each(['未完成部署', '正在关闭'] as const)('%s 时返回 stale，不读取 deployment 或消费选择', state => {
    const h = setup()
    if (state === '未完成部署') h.setConfigured(false)
    else h.setClosing(true)
    expect(h.submit()).toEqual({ status: 'stale' })
    expect(h.readDeployment).not.toHaveBeenCalled()
    expect(h.host.settings).not.toHaveBeenCalled()
    expectUnconsumed(h)
  })

  const invalidEvents: [string, (trigger: Trigger) => Trigger][] = [
    ['非人类事件', trigger => ({ ...trigger, human: false })],
    ['事件来自其它来源', trigger => ({ ...trigger, source: 'feishu' })],
    ['操作者来自其它来源', trigger => ({ ...trigger, actor: { source: 'feishu', id: 'alice' } })],
    ['缺少操作者身份', trigger => ({ ...trigger, actor: { source: 'dingtalk', id: '' } })],
    ['回复频道来自其它来源', trigger => ({ ...trigger, channel: { ...trigger.channel!, source: 'feishu' } })],
    ['缺少回复频道', trigger => ({ ...trigger, channel: undefined })],
  ]
  it.each(invalidEvents)('%s 时拒绝，不进入领域命令', (_name, change) => {
    const h = setup()
    expect(h.submit({ ...h.request, trigger: change(h.request.trigger) })).toEqual({ status: 'forbidden' })
    expect(h.readDeployment).not.toHaveBeenCalled()
    expectUnconsumed(h)
  })

  it('来源上下文的身份不能由完整伪装成其它来源的回调改变', () => {
    const h = setup()
    expect(h.submit(h.request, 'feishu')).toEqual({ status: 'forbidden' })
    expectUnconsumed(h)
  })

  it('点击时已移出名单，即使当前 admission 可以授予 explicit，也拒绝卡片选择', () => {
    const h = setup()
    h.settings.policy.sources.dingtalk!.allowed = []
    h.settings.policy.sources.dingtalk!.admission.cid_team = { unlistedAddressed: 'explicit' }
    const thread: Thread = { key: 'dingtalk:cid_team:root', ref: h.request.trigger.threads[0]!,
      createdAt: at, subscriptions: [], correlated: [], pending: [], meta: {} }
    const gate = settingsPolicy(h.settings, h.sources).gate(h.request.trigger, thread, [])
    expect(gate).toMatchObject({ admissible: true, strength: 'explicit' })
    expect(h.submit()).toEqual({ status: 'forbidden' })
    expectUnconsumed(h)
  })

  it('其它来源同名用户在名单内，也不能代替当前钉钉名单授权', () => {
    const h = setup()
    h.settings.policy.sources.dingtalk!.allowed = []
    h.settings.policy.sources.feishu = { allowed: [{ id: 'alice' }], admission: {} }
    expect(h.submit()).toEqual({ status: 'forbidden' })
    expectUnconsumed(h)
  })
})

describe('来源互动回答使用当前接收范围', () => {
  it.each(['禁用', '卸载'] as const)('来源已%s 后拒绝旧卡片', state => {
    const h = setup()
    if (state === '禁用') h.settings.sources.dingtalk!.enabled = false
    else h.unregister()
    expect(h.submit()).toEqual({ status: 'forbidden' })
    expectUnconsumed(h)
  })

  it('卡片原群已从当前接收范围移除时拒绝', () => {
    const h = setup()
    h.settings.sources.dingtalk!.config.chats = []
    expect(h.sources.scope(h.request.trigger).listened).toBe(false)
    expect(h.submit()).toEqual({ status: 'forbidden' })
    expectUnconsumed(h)
  })

  it('事件 scope 可接收也必须独立验证持久化的回复频道', () => {
    const h = setup()
    const trigger: Trigger = { ...h.request.trigger, channel: { ...h.request.trigger.channel!,
      address: { ...h.request.trigger.channel!.address, conversationId: 'cid_unlisted' } } }
    expect(h.sources.scope(trigger).listened).toBe(true)
    expect(h.sources.channelAllowed(trigger.channel!)).toBe(false)
    expect(h.submit({ ...h.request, trigger })).toEqual({ status: 'forbidden' })
    expectUnconsumed(h)
  })

  it('群仍接收时，已关闭的私聊不能沿用旧卡片授权', () => {
    const h = setup()
    const trigger: Trigger = { ...h.request.trigger, addressed: 'direct', meta: { chatId: 'cid_direct', direct: true },
      channel: { ...h.request.trigger.channel!, address: { conversationId: 'cid_direct', conversationType: '1', senderId: 'alice' } } }
    expect(h.sources.scope(h.request.trigger).listened).toBe(true)
    expect(h.submit({ ...h.request, trigger })).toEqual({ status: 'forbidden' })
    expectUnconsumed(h)
  })
})

describe('来源互动回答不能跨执行仓库', () => {
  const mismatches: [string, ExecutionRepository, Partial<Deployment>][] = [
    ['仓库名称', { provider: 'github', repository: 'acme/other' }, { provider: 'github' }],
    ['仓库平台', { provider: 'github', repository: 'acme/widgets' }, { provider: 'gitea',
      gitea: { baseUrl: 'https://git.example/team', token: 'isolated', login: 'bot', noreply: 'bot@example.test' } }],
    ['Gitea 主机', { provider: 'gitea', baseUrl: 'https://old.example/team', repository: 'acme/widgets' },
      { provider: 'gitea', gitea: { baseUrl: 'https://git.example/team', token: 'isolated', login: 'bot', noreply: 'bot@example.test' } }],
    ['Gitea 部署路径大小写', { provider: 'gitea', baseUrl: 'https://git.example/Team', repository: 'acme/widgets' },
      { provider: 'gitea', gitea: { baseUrl: 'https://git.example/team', token: 'isolated', login: 'bot', noreply: 'bot@example.test' } }],
  ]
  it.each(mismatches)('冻结身份与当前%s不同时返回 stale', (_name, origin, deployment) => {
    const h = setup()
    h.ticket.execution!.repositoryOrigin = origin
    h.setDeployment(testDeployment(deployment))
    expect(h.submit()).toEqual({ status: 'stale' })
    expectUnconsumed(h)
  })

  it.each(['缺失', '明确未知'] as const)('旧 IM 工单的冻结仓库身份%s时不自动继承当前部署', state => {
    const h = setup()
    if (state === '缺失') delete h.ticket.execution!.repositoryOrigin
    else h.ticket.execution!.repositoryOrigin = null
    expect(h.submit()).toEqual({ status: 'stale' })
    expectUnconsumed(h)
  })

  it('未知工单返回 stale，不向领域命令投递', () => {
    const h = setup()
    h.tickets.delete(h.request.ticketId)
    expect(h.submit()).toEqual({ status: 'stale' })
    expectUnconsumed(h)
  })
})

describe('来源互动回答的领域结果与调度', () => {
  it('验证通过后原样调用领域命令，仅 accepted 调度一次 pass', () => {
    const h = setup()
    expect(h.submit()).toBe(h.accepted)
    expect(h.answerAttention).toHaveBeenCalledExactlyOnceWith(h.request)
    expect(h.requestPass).toHaveBeenCalledTimes(1)
    expect(h.readDeployment).toHaveBeenCalledTimes(1)
  })

  it.each(['duplicate', 'stale', 'forbidden'] as const)('领域返回 %s 时转发结果而不调度', status => {
    const h = setup(), result: AnswerAttentionResult = { status }
    h.answerAttention.mockReturnValue(result)
    expect(h.submit()).toBe(result)
    expect(h.answerAttention).toHaveBeenCalledExactlyOnceWith(h.request)
    expect(h.requestPass).not.toHaveBeenCalled()
  })

  it('同一选择首次 accepted 后再次 duplicate，不增加 pass 调度', () => {
    const h = setup()
    h.answerAttention.mockReturnValueOnce(h.accepted).mockReturnValue({ status: 'duplicate' })
    expect(h.submit().status).toBe('accepted')
    expect(h.submit().status).toBe('duplicate')
    expect(h.answerAttention).toHaveBeenCalledTimes(2)
    expect(h.requestPass).toHaveBeenCalledTimes(1)
  })
})
