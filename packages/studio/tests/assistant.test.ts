import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ASSISTANT_TOOL_META,
  buildAssistantTools,
  validateAssistantHighlight,
  validateAssistantSwitchTab,
  validateAssistantUiNavigate,
  validateToolArgs,
} from '../src/server/services/assistant/tools.js'
import {
  assertSafeId,
  createAssistantStore,
  redactSecrets,
} from '../src/server/services/assistant/store.js'
import {
  normalizeContextWindow,
  normalizeThinkingLevel,
  sanitizeAttachments,
} from '../src/server/services/assistant/runner.js'
import { approvedAttachments, dispatchAttachmentSource } from '../src/server/services/assistant/runtime/messages.js'

describe('Studio 全局助手（pi-agent）安全约束与存储', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-assistant-test-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('对日志和错误中的常见密钥做统一脱敏', () => {
    const raw =
      'key=sk-1234567890abcdef token=ghp_abcdef1234567890 Bearer eyJhbGciOiJIUzI1NiJ9 pm-token=secretval http://127.0.0.1:3090/?token=abc123 api_key="mysecret999"'
    const clean = redactSecrets(raw)
    expect(clean).not.toContain('sk-1234567890abcdef')
    expect(clean).not.toContain('ghp_abcdef1234567890')
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(clean).not.toContain('secretval')
    expect(clean).not.toContain('abc123')
    expect(clean).not.toContain('mysecret999')
  })

  it('持久化会话、待审批单、自动过期与审计日志，并拦截非法 ID', () => {
    expect(() => assertSafeId('../etc/passwd')).toThrow()
    const store = createAssistantStore({ baseDir: dir, useRuntimeStorage: false })

    const conv = store.createConversation()
    expect(conv.title).toBe('新对话')

    store.appendMessage(conv.id, {
      id: 'msg_user1',
      role: 'user',
      text: '帮我重启 demo 项目',
      createdAt: new Date().toISOString(),
    })

    const approval = store.createApproval(conv.id, {
      action: 'project_restart',
      projectId: 'demo',
      expectedState: 'ready',
      reason: '配置变更后重启',
    })
    expect(approval.status).toBe('pending')

    const found = store.findApproval(approval.id)
    expect(found?.conversation.id).toBe(conv.id)
    expect(store.listConversations()[0]?.pendingApprovals).toBe(1)
    expect(store.listConversations()[0]?.title).toBe('帮我重启 demo 项目')

    store.updateApproval(conv.id, approval.id, { expiresAt: new Date(Date.now() - 1000).toISOString() })
    const reloaded = store.getConversation(conv.id)
    expect(reloaded?.approvals[0]?.status).toBe('expired')

    store.appendAudit({
      conversationId: conv.id,
      approvalId: approval.id,
      kind: 'approval_created',
      name: 'propose_project_service',
      projectId: 'demo',
      summary: '重启项目 api_key=shouldHide123456',
    })
    const entries = store.listAudit(10)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.summary).not.toContain('shouldHide123456')
  })

  it('严格校验 UI 语义动作与工具参数白名单', () => {
    expect(validateAssistantUiNavigate({ scope: 'global', page: 'server-settings' })).toBe('#/g/server-settings')
    expect(validateAssistantUiNavigate({ scope: 'project', page: 'health', projectId: 'demo-app' })).toBe('#/p/demo-app/health')
    expect(() => validateAssistantUiNavigate({ scope: 'global', page: 'evil' })).toThrow()
    expect(() => validateAssistantUiNavigate({ scope: 'project', page: 'health' })).toThrow()

    expect(validateAssistantSwitchTab({ target: 'server-settings', tab: 'token' })).toEqual({
      type: 'switch_tab',
      target: 'server-settings',
      tab: 'token',
    })
    expect(() => validateAssistantSwitchTab({ target: 'server-settings', tab: 'bad' })).toThrow()

    expect(validateAssistantHighlight('#server-tab-token')).toBe('#server-tab-token')
    expect(() => validateAssistantHighlight('button.danger')).toThrow()

    expect(() => validateToolArgs('get_project_logs', { projectId: '../bad', lines: 50 })).toThrow()
    expect(() => validateToolArgs('get_project_logs', { projectId: 'demo', lines: 500 })).toThrow()
    expect(() => validateToolArgs('list_projects', { extra: true })).toThrow()
  })

  it('高危状态变更工具具备 fail-closed 双重拦截，绝不直接执行', async () => {
    expect(ASSISTANT_TOOL_META.propose_project_service.tier).toBe('write')
    expect(ASSISTANT_TOOL_META.propose_sync_plugins.tier).toBe('write')

    const tools = buildAssistantTools({ hub: null, emitUiAction: () => {} })
    const serviceTool = tools.find((item) => item.name === 'propose_project_service')!
    const syncTool = tools.find((item) => item.name === 'propose_sync_plugins')!

    await expect(
      serviceTool.execute('call_1', { projectId: 'demo', action: 'stop', reason: 'test' }),
    ).rejects.toThrow('安全拦截')
    await expect(
      syncTool.execute('call_2', { projectId: 'demo', reason: 'test' }),
    ).rejects.toThrow('安全拦截')
  })

  it('支持重发截断消息、校验思考强度与上下文窗口、并脱敏附件', () => {
    const store = createAssistantStore({ baseDir: dir, useRuntimeStorage: false })
    const conv = store.createConversation()
    store.appendMessage(conv.id, { id: 'msg_111111', role: 'user', text: '第一条', createdAt: new Date().toISOString() })
    store.appendMessage(conv.id, { id: 'msg_222222', role: 'assistant', text: '回答一', createdAt: new Date().toISOString() })
    store.appendMessage(conv.id, { id: 'msg_333333', role: 'user', text: '第二条', createdAt: new Date().toISOString() })
    const truncated = store.truncateMessagesFrom(conv.id, 'msg_222222')
    expect(truncated.messages.map((m) => m.id)).toEqual(['msg_111111'])

    expect(normalizeThinkingLevel('high')).toBe('high')
    expect(normalizeThinkingLevel('invalid')).toBe('off')
    expect(normalizeContextWindow(100)).toBe(8_192)
    expect(normalizeContextWindow(200_000)).toBe(200_000)
    expect(normalizeContextWindow(9_999_999)).toBe(1_000_000)

    const atts = sanitizeAttachments([
      { name: 'debug.log', mimeType: 'text/plain', kind: 'text', size: 40, data: 'token=ghp_1234567890abcdef' },
    ])
    expect(atts).toHaveLength(1)
    expect(atts[0]?.data).not.toContain('ghp_1234567890abcdef')
    expect(() =>
      sanitizeAttachments([{ name: 'x.svg', mimeType: 'image/svg+xml', kind: 'image', size: 10, data: 'AAAA' }]),
    ).toThrow('不支持的图片格式')
    expect(() => sanitizeAttachments({ name: 'lost.txt' })).toThrow('附件列表格式无效')
    expect(() => sanitizeAttachments([{ kind: 'audio' }])).toThrow('不支持的附件类型')
  })

  it('交接审批只记录附件来源与摘要，审批后从原始用户消息取完整内容并校验', () => {
    const data = '原始需求'.repeat(4000)
    const attachments = sanitizeAttachments([{ name: 'spec.txt', kind: 'text', mimeType: 'text/plain', data }])
    const message = { id: 'user_01', role: 'user' as const, text: '按附件执行', createdAt: new Date().toISOString(), attachments }
    const source = dispatchAttachmentSource(message)
    expect(source).toEqual({ messageId: message.id, names: ['spec.txt'], digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(approvedAttachments(source, [message])).toEqual([{ name: 'spec.txt', kind: 'text', data }])
    expect(() => approvedAttachments(source, [])).toThrow('缺失或变更')
    expect(() => approvedAttachments(source, [{ ...message, role: 'assistant' }])).toThrow('缺失或变更')
    attachments[0]!.data = '已替换'
    expect(() => approvedAttachments(source, [message])).toThrow('缺失或变更')
  })
})
