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
import { parseFeishuInboundEvent } from '../src/server/services/assistant/im/feishu-adapter.js'
import {
  GlobalImRouter,
  isImApprovalAllowed,
  parseImShortCodeCommand,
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
})
