import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AssistantApproval, AssistantDispatchRecord } from '../src/shared/assistant.js'
import { createAssistantStore } from '../src/server/services/assistant/store.js'
import {
  checkImIdentityConflict,
  createAssistantImConfigStore,
  normalizeImConfig,
} from '../src/server/services/assistant/im/config.js'
import {
  buildFeishuApprovalCardJson,
  parseFeishuCardActionEvent,
  parseFeishuInboundEvent,
} from '../src/server/services/assistant/im/feishu-adapter.js'
import {
  GlobalImRouter,
  buildApprovalCardPayload,
  isImApprovalAllowed,
  parseImShortCodeCommand,
  parseImSlashCommand,
  resolveEffectiveImSettings,
} from '../src/server/services/assistant/im/router.js'
import type { GlobalImChannel, ImSendTarget } from '../src/server/services/assistant/im/types.js'

const tempDirs: string[] = []
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-im-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeFakeChannel() {
  const sent: Array<{ target: ImSendTarget; text: string; key: string }> = []
  const channel: GlobalImChannel = {
    kind: 'feishu',
    status: () => ({
      kind: 'feishu',
      enabled: true,
      state: 'ready',
      detail: 'ready',
      identityRef: 'assistant-bot',
      boundChats: 0,
    }),
    start: async () => {},
    stop: async () => {},
    sendText: async (target, text, key) => {
      sent.push({ target, text, key })
      return 'sent'
    },
  }
  return { channel, sent }
}

describe('global assistant IM integration', () => {
  it('parses IM short-code confirmation and cancellation commands', () => {
    expect(parseImShortCodeCommand('确认 a7k2')).toEqual({ decision: 'approve', code: 'A7K2' })
    expect(parseImShortCodeCommand('@助手 取消 B9C4')).toEqual({ decision: 'reject', code: 'B9C4' })
    expect(parseImShortCodeCommand('approve xy98')).toEqual({ decision: 'approve', code: 'XY98' })
    expect(parseImShortCodeCommand('帮我查一下项目状态')).toBeNull()
  })

  it('blocks destructive and critical system ops from remote IM approval', () => {
    const baseApproval: AssistantApproval = {
      id: 'apr_1',
      conversationId: 'conv_1',
      action: 'studio_operation',
      projectId: 'global',
      reason: 'test',
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    expect(isImApprovalAllowed({ ...baseApproval, action: 'task_dispatch' }).allowed).toBe(true)
    expect(isImApprovalAllowed({
      ...baseApproval,
      operation: { op: 'project_alias_set', label: '修改别名', summary: [], payload: {} },
    }).allowed).toBe(true)
    expect(isImApprovalAllowed({
      ...baseApproval,
      operation: { op: 'skill_delete', label: '删除技能', destructive: true, summary: [], payload: {} },
    }).allowed).toBe(false)
    expect(isImApprovalAllowed({
      ...baseApproval,
      operation: { op: 'proxy_save', label: '保存代理', summary: [], payload: {} },
    }).allowed).toBe(false)
  })

  it('validates IM config and detects project bot identity conflicts', () => {
    const normalized = normalizeImConfig({
      feishu: {
        enabled: true,
        identityRef: 'assistant-bot',
        allowUsers: ['ou_1', 'ou_1', 'ou_2'],
        allowChats: ['oc_a'],
        directMessages: true,
      },
    })
    expect(normalized.feishu.allowUsers).toEqual(['ou_1', 'ou_2'])
    expect(() => normalizeImConfig({ feishu: { identityRef: '../bad' } })).toThrow()

    expect(checkImIdentityConflict(normalized.feishu, [{
      projectId: 'proj-1',
      feishuEnabled: true,
      identityRef: 'assistant-bot',
      directMessages: true,
      chatIds: [],
      broad: false,
    }])).toHaveLength(1)

    expect(checkImIdentityConflict(normalized.feishu, [{
      projectId: 'proj-1',
      feishuEnabled: true,
      identityRef: 'other-bot',
      directMessages: true,
      chatIds: ['oc_a'],
      broad: true,
    }])).toHaveLength(0)
  })

  it('parses Feishu inbound events and ignores bots', () => {
    const botLine = JSON.stringify({
      message_id: 'om_bot',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      sender_id: 'ou_bot',
      sender_type: 'bot',
      content: 'hi',
      create_time: '1700000000000',
    })
    expect(parseFeishuInboundEvent(botLine, { botId: 'ou_bot' })).toBeNull()

    const groupLine = JSON.stringify({
      message_id: 'om_user',
      chat_id: 'oc_group',
      chat_type: 'group',
      sender_id: 'ou_owner',
      sender_type: 'user',
      content: '@_user_1 查看项目状态',
      create_time: '1700000000000',
      mentions: [{ id: 'ou_bot', key: '@_user_1', name: '助手' }],
    })
    const parsed = parseFeishuInboundEvent(groupLine, { botId: 'ou_bot' })
    expect(parsed).toMatchObject({
      kind: 'feishu',
      messageId: 'om_user',
      chatId: 'oc_group',
      direct: false,
      mentioned: true,
      senderId: 'ou_owner',
      text: '@助手 查看项目状态',
    })
  })

  it('enforces fail-closed allowlist, deduplication, ask mode, short-code approvals, and callback forwarding', async () => {
    const dir = makeTempDir()
    const assistantStore = createAssistantStore({ baseDir: dir, useRuntimeStorage: false })
    const configStore = createAssistantImConfigStore({ baseDir: dir, useRuntimeStorage: false })
    const { channel, sent } = makeFakeChannel()

    const runChat = vi.fn(async (input: any) => {
      expect(input.forceApprovalMode).toBe('ask')
      const approval = assistantStore.createApproval(input.conversationId, {
        action: 'project_restart',
        projectId: 'demo',
        projectName: '演示项目',
        reason: '用户请求重启',
      })
      input.emit({ type: 'approval', approval })
      return assistantStore.appendMessage(input.conversationId, {
        id: 'msg_a1',
        role: 'assistant',
        text: '已生成重启审批单。',
        createdAt: new Date().toISOString(),
        approvalIds: [approval.id],
      })
    })
    const decideApproval = vi.fn(async (_store, approvalId: string, decision: 'approve' | 'reject') => {
      const found = assistantStore.findApproval(approvalId)!
      const updated = assistantStore.updateApproval(found.conversation.id, approvalId, {
        status: decision === 'approve' ? 'executed' : 'rejected',
        resultMessage: decision === 'approve' ? '已重启演示项目。' : '已取消重启。',
      })
      return { approval: updated, conversation: assistantStore.getConversation(found.conversation.id)! }
    })

    const router = new GlobalImRouter({
      assistantStore,
      configStore,
      getHub: () => null,
      getChannel: () => channel,
      runChat,
      decideApproval,
    })

    // 1. Empty allowUsers fails closed and warns once
    configStore.saveConfig({
      feishu: { enabled: true, identityRef: 'assistant-bot', allowUsers: [], allowChats: [], directMessages: true },
    })
    await router.handleInbound({
      kind: 'feishu',
      messageId: 'om_empty',
      chatId: 'oc_dm',
      direct: true,
      mentioned: false,
      senderId: 'ou_owner',
      text: '你好',
      receivedAt: new Date().toISOString(),
    })
    expect(runChat).not.toHaveBeenCalled()
    expect(sent[0]?.text).toContain('白名单')

    // 2. Authorized DM creates approval with shortCode and enforces ask mode
    configStore.saveConfig({
      feishu: { enabled: true, identityRef: 'assistant-bot', allowUsers: ['ou_owner'], allowChats: ['oc_grp'], directMessages: true },
    })
    await router.handleInbound({
      kind: 'feishu',
      messageId: 'om_1',
      chatId: 'oc_dm',
      direct: true,
      mentioned: false,
      senderId: 'ou_stranger',
      text: '重启',
      receivedAt: new Date().toISOString(),
    })
    expect(runChat).not.toHaveBeenCalled()

    await router.handleInbound({
      kind: 'feishu',
      messageId: 'om_2',
      chatId: 'oc_dm',
      direct: true,
      mentioned: false,
      senderId: 'ou_owner',
      text: '重启演示项目',
      receivedAt: new Date().toISOString(),
    })
    // Duplicate messageId ignored
    await router.handleInbound({
      kind: 'feishu',
      messageId: 'om_2',
      chatId: 'oc_dm',
      direct: true,
      mentioned: false,
      senderId: 'ou_owner',
      text: '重启演示项目',
      receivedAt: new Date().toISOString(),
    })
    expect(runChat).toHaveBeenCalledTimes(1)
    const reply = sent[sent.length - 1]!.text
    const codeMatch = /确认 ([A-Z0-9]{4})/.exec(reply)
    expect(codeMatch).not.toBeNull()

    // 3. Confirm via shortCode executes decision
    await router.handleInbound({
      kind: 'feishu',
      messageId: 'om_3',
      chatId: 'oc_dm',
      direct: true,
      mentioned: false,
      senderId: 'ou_owner',
      text: `确认 ${codeMatch![1]}`,
      receivedAt: new Date().toISOString(),
    })
    expect(decideApproval).toHaveBeenCalledTimes(1)
    expect(sent[sent.length - 1]!.text).toContain('已重启演示项目')

    // 4. Callback forwards back to IM origin
    const dispatch: AssistantDispatchRecord = {
      dispatchId: 'disp_123456',
      conversationId: 'conv_1',
      projectId: 'demo',
      messageId: 'msg_1',
      title: '测试任务',
      status: 'delivered',
      receiptIds: [],
      origin: { kind: 'feishu', ref: 'oc_dm', userId: 'ou_owner', replyMessageId: 'om_3' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await router.forwardCallback(dispatch, {
      projectId: 'demo',
      ticketId: 'T-1',
      kind: 'result',
      text: '已完成任务。',
      messageId: 'cb_1',
    })
    expect(sent[sent.length - 1]).toMatchObject({
      target: { chatId: 'oc_dm', replyMessageId: 'om_3' },
    })
    expect(sent[sent.length - 1]!.text).toContain('【项目回推 · demo · #T-1】')
  })

  it('normalizes IM defaults with backward compatibility and resolves channel overrides', () => {
    // Legacy config without defaults
    const legacy = normalizeImConfig({
      feishu: {
        enabled: true,
        identityRef: 'assistant-bot',
        allowUsers: ['ou_1'],
        allowChats: ['oc_g1'],
        directMessages: true,
      },
    })
    expect(legacy.defaults.contextWindow).toBe(128_000)
    expect(legacy.defaults.autoCompact).toBe(true)
    expect(legacy.defaults.maxReplyChars).toBe(3_800)
    expect(legacy.defaults.callbackEvents).toEqual({ completed: true, failed: true, waiting: true })
    expect(legacy.feishu.requireMention).toBe(true)

    const merged = normalizeImConfig({
      defaults: {
        modelKey: 'openai::gpt-4o-mini',
        thinkingLevel: 'low',
        contextWindow: 64_000,
        autoCompact: true,
        maxReplyChars: 999_999,
        approvalTtlMinutes: 1,
        rateLimitPerMinute: 10,
        systemPromptAddon: '回答尽量精简',
        callbackEvents: { completed: false, failed: true, waiting: true },
      },
      feishu: {
        enabled: true,
        identityRef: 'assistant-bot',
        requireMention: false,
        thinkingLevel: 'high',
        contextWindow: 200_000,
        autoCompact: false,
      },
    })
    expect(merged.defaults.maxReplyChars).toBe(12_000)
    expect(merged.defaults.approvalTtlMinutes).toBe(5)
    expect(merged.feishu.requireMention).toBe(false)

    const effective = resolveEffectiveImSettings(merged.defaults, merged.feishu)
    expect(effective).toEqual({
      modelKey: 'openai::gpt-4o-mini',
      thinkingLevel: 'high',
      contextWindow: 200_000,
      autoCompact: false,
      systemPromptAddon: '回答尽量精简',
    })
  })

  it('supports slash commands, requireMention=false, remote approval toggle, rate limit, and callback event filtering', async () => {
    expect(parseImSlashCommand('/new')).toBe('new')
    expect(parseImSlashCommand('@助手 /status')).toBe('status')
    expect(parseImSlashCommand('/compact')).toBe('compact')
    expect(parseImSlashCommand('/stop')).toBe('stop')
    expect(parseImSlashCommand('帮我查一下')).toBeNull()

    const dir = makeTempDir()
    const assistantStore = createAssistantStore({ baseDir: dir, useRuntimeStorage: false })
    const configStore = createAssistantImConfigStore({ baseDir: dir, useRuntimeStorage: false })
    configStore.saveConfig({
      defaults: {
        modelKey: 'demo::fast',
        thinkingLevel: 'low',
        contextWindow: 64_000,
        autoCompact: true,
        maxReplyChars: 1200,
        slashCommandsEnabled: true,
        allowRemoteApproval: false,
        approvalTtlMinutes: 15,
        processingHintSeconds: 0,
        rateLimitPerMinute: 2,
        callbackEvents: { completed: false, failed: true, waiting: true },
      },
      feishu: {
        enabled: true,
        identityRef: 'assistant-bot',
        allowUsers: ['ou_owner'],
        allowChats: ['oc_grp'],
        directMessages: true,
        requireMention: false,
      },
    })

    const { channel, sent } = makeFakeChannel()
    const runChat = vi.fn(async (input: any) => {
      const approval = assistantStore.createApproval(input.conversationId, {
        action: 'project_restart',
        projectId: 'demo',
        reason: '测试重启',
      }, { ttlMs: input.approvalTtlMs })
      input.emit({ type: 'approval', approval })
      const updated = assistantStore.appendMessage(input.conversationId, {
        id: 'msg_a1',
        role: 'assistant',
        text: '需要确认。',
        createdAt: new Date().toISOString(),
      })
      return updated
    })
    const router = new GlobalImRouter({
      assistantStore,
      configStore,
      getHub: () => null,
      getChannel: () => channel,
      runChat: runChat as any,
    })

    // 1. requireMention=false allows group message without @mention
    await router.handleInbound({
      kind: 'feishu',
      messageId: 'om_g1',
      chatId: 'oc_grp',
      direct: false,
      mentioned: false,
      senderId: 'ou_owner',
      text: '重启演示项目',
      receivedAt: new Date().toISOString(),
    })
    expect(runChat).toHaveBeenCalledTimes(1)
    expect(runChat.mock.calls[0]![0]).toMatchObject({
      modelKey: 'demo::fast',
      thinkingLevel: 'low',
      contextWindow: 64_000,
      autoCompact: true,
      approvalTtlMs: 15 * 60_000,
    })
    expect(sent[sent.length - 1]!.text).toContain('当前已关闭 IM 远程审批')

    // 2. /status reports active model and settings
    await router.handleInbound({
      kind: 'feishu',
      messageId: 'om_g2',
      chatId: 'oc_grp',
      direct: false,
      mentioned: false,
      senderId: 'ou_owner',
      text: '/status',
      receivedAt: new Date().toISOString(),
    })
    expect(sent[sent.length - 1]!.text).toContain('demo::fast')
    expect(sent[sent.length - 1]!.text).toContain('64K')

    // 3. /new unbinds chat while keeping old conversation
    const prevBinding = configStore.getBinding('feishu', 'oc_grp')
    expect(prevBinding).not.toBeNull()
    await router.handleInbound({
      kind: 'feishu',
      messageId: 'om_g3',
      chatId: 'oc_grp',
      direct: false,
      mentioned: false,
      senderId: 'ou_owner',
      text: '/new',
      receivedAt: new Date().toISOString(),
    })
    expect(configStore.getBinding('feishu', 'oc_grp')).toBeNull()
    expect(assistantStore.getConversation(prevBinding!.conversationId)).not.toBeNull()

    // 4. Rate limit blocks 3rd non-command message within a minute
    await router.handleInbound({
      kind: 'feishu', messageId: 'om_r2', chatId: 'oc_grp', direct: false, mentioned: false,
      senderId: 'ou_owner', text: '第二次查询', receivedAt: new Date().toISOString(),
    })
    await router.handleInbound({
      kind: 'feishu', messageId: 'om_r3', chatId: 'oc_grp', direct: false, mentioned: false,
      senderId: 'ou_owner', text: '第三次查询', receivedAt: new Date().toISOString(),
    })
    expect(runChat).toHaveBeenCalledTimes(2)
    expect(sent[sent.length - 1]!.text).toContain('发送过于频繁')

    // 5. Callback event filter suppresses completed when disabled, forwards failed
    const dispatch: AssistantDispatchRecord = {
      dispatchId: 'disp_cb_filter',
      conversationId: 'conv_1',
      projectId: 'demo',
      messageId: 'msg_1',
      title: '回调过滤测试',
      status: 'delivered',
      receiptIds: [],
      origin: { kind: 'feishu', ref: 'oc_grp', userId: 'ou_owner' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const beforeCb = sent.length
    await router.forwardCallback(dispatch, { projectId: 'demo', kind: 'result', text: '完成了', messageId: 'cb_ok' })
    expect(sent.length).toBe(beforeCb)
    await router.forwardCallback(dispatch, { projectId: 'demo', kind: 'failed', text: '出错了', messageId: 'cb_err' })
    expect(sent.length).toBe(beforeCb + 1)
  })

  it('builds Feishu Card 2.0 approval cards, parses button callbacks, and updates cards in place', async () => {
    const parsed = parseFeishuCardActionEvent(JSON.stringify({
      type: 'card.action.trigger',
      event_id: 'evt_card_1',
      message_id: 'om_card_1',
      chat_id: 'oc_dm',
      operator_id: 'ou_owner',
      action_tag: 'button',
      action_value: JSON.stringify({ approvalId: 'op_1', conversationId: 'conv_1', decision: 'approve' }),
      token: 'tok_update_1',
      timestamp: '1700000000000',
    }))
    expect(parsed).toMatchObject({
      kind: 'feishu',
      eventId: 'evt_card_1',
      operatorId: 'ou_owner',
      token: 'tok_update_1',
      value: { approvalId: 'op_1', decision: 'approve' },
    })

    const baseApproval: AssistantApproval = {
      id: 'op_card_test',
      conversationId: 'conv_1',
      action: 'project_restart',
      projectId: 'demo',
      projectName: '演示项目',
      reason: '测试重启',
      status: 'pending',
      shortCode: 'ABCD',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    const pendingCard = buildApprovalCardPayload(baseApproval, { allowRemoteApproval: true, ttlMinutes: 30 })
    expect(pendingCard.buttons).toHaveLength(2)
    const cardJson = buildFeishuApprovalCardJson(pendingCard) as any
    expect(cardJson.schema).toBe('2.0')
    expect(cardJson.header.template).toBe('blue')
    expect(cardJson.body.elements.some((el: any) => el.tag === 'column_set')).toBe(true)

    const highRiskCard = buildApprovalCardPayload({
      ...baseApproval,
      operation: { op: 'skill_delete', label: '删除技能', destructive: true, summary: [], payload: {} },
    }, { allowRemoteApproval: true, ttlMinutes: 30 })
    expect(highRiskCard.tone).toBe('high_risk')
    expect(highRiskCard.buttons).toBeUndefined()

    const dir = makeTempDir()
    const assistantStore = createAssistantStore({ baseDir: dir, useRuntimeStorage: false })
    const configStore = createAssistantImConfigStore({ baseDir: dir, useRuntimeStorage: false })
    configStore.saveConfig({
      feishu: {
        enabled: true,
        identityRef: 'assistant-bot',
        allowUsers: ['ou_owner'],
        allowChats: [],
        directMessages: true,
      },
    })
    const conv = assistantStore.createConversation('飞书测试')
    const approval = assistantStore.createApproval(conv.id, {
      action: 'project_restart',
      projectId: 'demo',
      projectName: '演示项目',
      reason: '测试按钮审批',
    })

    const sentCards: any[] = []
    const updatedCards: Array<{ token: string; card: any }> = []
    const channel: GlobalImChannel = {
      kind: 'feishu',
      status: () => ({ kind: 'feishu', enabled: true, state: 'ready', detail: 'ok', identityRef: 'assistant-bot', boundChats: 1 }),
      start: async () => {},
      stop: async () => {},
      sendText: async () => 'sent',
      sendApprovalCard: async (_target, card) => {
        sentCards.push(card)
        return 'sent'
      },
      updateCard: async (token, card) => {
        updatedCards.push({ token, card })
        return 'updated'
      },
    }
    const decideApproval = vi.fn(async (_store: any, id: string) => ({
      approval: assistantStore.updateApproval(conv.id, id, { status: 'executed', resultMessage: '已成功重启演示项目' }),
    }))
    const router = new GlobalImRouter({
      assistantStore,
      configStore,
      getHub: () => null,
      getChannel: () => channel,
      decideApproval: decideApproval as any,
    })

    // Unauthorized click is blocked
    await router.handleCardAction({
      kind: 'feishu',
      eventId: 'evt_unauth',
      messageId: 'om_card_2',
      chatId: 'oc_dm',
      operatorId: 'ou_stranger',
      token: 'tok_unauth',
      value: { approvalId: approval.id, decision: 'approve' },
      receivedAt: new Date().toISOString(),
    })
    expect(decideApproval).not.toHaveBeenCalled()

    // Authorized click executes and updates card in place
    await router.handleCardAction({
      kind: 'feishu',
      eventId: 'evt_ok',
      messageId: 'om_card_2',
      chatId: 'oc_dm',
      operatorId: 'ou_owner',
      token: 'tok_ok',
      value: { approvalId: approval.id, decision: 'approve' },
      receivedAt: new Date().toISOString(),
    })
    expect(decideApproval).toHaveBeenCalledTimes(1)
    expect(updatedCards).toHaveLength(1)
    expect(updatedCards[0]!.token).toBe('tok_ok')
    expect(updatedCards[0]!.card.tone).toBe('approved')
    expect(updatedCards[0]!.card.buttons).toBeUndefined()

    // Duplicate eventId ignored
    await router.handleCardAction({
      kind: 'feishu',
      eventId: 'evt_ok',
      messageId: 'om_card_2',
      chatId: 'oc_dm',
      operatorId: 'ou_owner',
      token: 'tok_ok',
      value: { approvalId: approval.id, decision: 'approve' },
      receivedAt: new Date().toISOString(),
    })
    expect(decideApproval).toHaveBeenCalledTimes(1)
    expect(sentCards).toHaveLength(0)
  })
})
