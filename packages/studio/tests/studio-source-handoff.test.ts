import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildStudioWireOrigin,
  createStudioDispatchStore,
  handleStudioStreamEvent,
  signStudioPayload,
} from '../src/server/services/assistant/dispatches.js'
import { createAssistantStore } from '../src/server/services/assistant/store.js'
import { buildAssistantTools } from '../src/server/services/assistant/tools.js'
import { redactRepositorySecrets } from '../src/server/services/repositories/profile.js'
import { NotificationOutbox } from '../src/server/services/assistant/notifications/outbox.js'
import { createAssistantImConfigStore } from '../src/server/services/assistant/im/config.js'
import { GlobalImRouter, stripBotMentions } from '../src/server/services/assistant/im/router.js'
import { shouldRequireApproval } from '../src/server/services/assistant/runner.js'

const dirs: string[] = []

function makeStores() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-handoff-test-'))
  dirs.push(dir)
  return {
    dir,
    assistant: createAssistantStore({ baseDir: dir, useRuntimeStorage: false }),
    dispatches: createStudioDispatchStore({ baseDir: dir, useRuntimeStorage: false }),
  }
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('studio source SSE stream handoff & event delivery', () => {
  it('enforces project/conversation ownership, deleted conversation 410, receipt idempotency, and cursor persistence', async () => {
    const { assistant, dispatches } = makeStores()
    const convA = assistant.createConversation('对话 A')
    const convB = assistant.createConversation('对话 B')
    const keysA = dispatches.getOrCreateKeys('proj-a')
    const keysB = dispatches.getOrCreateKeys('proj-b')
    expect(keysA.ingestSecret).not.toBe(keysB.ingestSecret)
    expect(keysA.lastEventSeq).toBe(0)

    const dispA = dispatches.createDispatch({
      conversationId: convA.id,
      projectId: 'proj-a',
      title: '修复导出按钮文案',
      text: '把“确定导出”改为“导出文件”',
    })

    const evt1 = {
      seq: 1,
      messageId: 'out_cb_001',
      kind: 'reply' as const,
      dispatchId: dispA.dispatchId,
      conversationId: convA.id,
      projectId: 'proj-a',
      ticketId: 't-100',
      text: '已创建工单并开始处理。',
      at: new Date().toISOString(),
    }

    // 跨项目流事件越权 -> 403
    expect((await handleStudioStreamEvent('proj-b', evt1, assistant, dispatches)).status).toBe(403)
    // 尝试劫持到对话 B -> 403
    expect((await handleStudioStreamEvent(
      'proj-a',
      { ...evt1, conversationId: convB.id },
      assistant,
      dispatches,
    )).status).toBe(403)
    // 未知交接单 -> 404
    expect((await handleStudioStreamEvent(
      'proj-a',
      { ...evt1, dispatchId: 'disp_nonexistent1' },
      assistant,
      dispatches,
    )).status).toBe(404)

    // 正常流事件 -> 200 并写入消息与审计
    const ok = await handleStudioStreamEvent('proj-a', evt1, assistant, dispatches)
    expect(ok).toEqual({ status: 200, body: { ok: true } })
    dispatches.setLastEventSeq('proj-a', evt1.seq)
    expect(dispatches.getKeys('proj-a')?.lastEventSeq).toBe(1)

    const afterOk = assistant.getConversation(convA.id)!
    expect(afterOk.messages).toHaveLength(1)
    expect(afterOk.messages[0]!.callback).toMatchObject({
      dispatchId: dispA.dispatchId,
      projectId: 'proj-a',
      ticketId: 't-100',
      kind: 'reply',
    })
    expect(dispatches.getDispatch(dispA.dispatchId)?.status).toBe('ticket_linked')
    expect(dispatches.getDispatch(dispA.dispatchId)?.ticketId).toBe('t-100')

    // 重放相同 messageId -> 200 duplicate: true，不重复追加
    const dup = await handleStudioStreamEvent('proj-a', evt1, assistant, dispatches)
    expect(dup).toEqual({ status: 200, body: { ok: true, duplicate: true } })
    expect(assistant.getConversation(convA.id)!.messages).toHaveLength(1)

    // 后续游标事件：artifact 投递与游标推进
    const evt2 = {
      seq: 2,
      messageId: 'out_cb_002',
      kind: 'artifact' as const,
      dispatchId: dispA.dispatchId,
      conversationId: convA.id,
      projectId: 'proj-a',
      ticketId: 't-100',
      reportVersion: 'v2',
      text: '已生成产物：manual.pdf（2048 字节）',
      at: new Date().toISOString(),
      artifact: {
        id: 'art_1',
        fileName: 'manual.pdf',
        size: 2048,
        url: '/panel/proj-a/orchestrator/api/tickets/t-100/artifacts/art_1?version=v2',
      },
    }
    const art = await handleStudioStreamEvent('proj-a', evt2, assistant, dispatches)
    expect(art.status).toBe(200)
    dispatches.setLastEventSeq('proj-a', evt2.seq)
    expect(dispatches.getKeys('proj-a')?.lastEventSeq).toBe(2)
    // 旧版产物没有正文清单和父消息 ID，仍可在会话中查看，但不能据此判定整单已送达。
    expect(dispatches.getDispatch(dispA.dispatchId)?.status).toBe('ticket_linked')

    // 删除原会话后到达事件 -> 410 并标记 gone
    assistant.deleteConversation(convA.id)
    const gone = await handleStudioStreamEvent('proj-a', { ...evt1, messageId: 'out_cb_003' }, assistant, dispatches)
    expect(gone.status).toBe(410)
    expect(dispatches.getDispatch(dispA.dispatchId)?.status).toBe('gone')
  })

  it('produces deterministic HMAC signatures and blocks direct propose_dispatch_task execution', async () => {
    const sig1 = signStudioPayload('sec', '1700000000000', 'STREAM:0')
    const sig2 = signStudioPayload('sec', '1700000000000', 'STREAM:0')
    expect(sig1).toMatch(/^v1=[0-9a-f]{64}$/)
    expect(sig1).toBe(sig2)

    const tools = buildAssistantTools({ hub: null, emitUiAction: () => {} })
    const dispatchTool = tools.find((tool) => tool.name === 'propose_dispatch_task')!
    await expect(dispatchTool.execute('call_1', {
      projectId: 'proj-a',
      title: '测试',
      text: '内容',
      reason: '原因',
    })).rejects.toThrow(/人工审批/)
  })

  it('preserves boolean source secret status flags while still redacting raw credentials', () => {
    const projected = redactRepositorySecrets({
      id: 'studio',
      value: {
        enabled: true,
        config: {
          ingestSecret: 'super-secret-value',
          allowedProjectId: 'proj-a',
        },
      },
      secrets: {
        ingestSecret: true,
      },
      rawEntry: {
        secrets: {
          ingestSecret: 'leak-me',
        },
      },
    })
    expect(projected.secrets).toEqual({ ingestSecret: true })
    expect(projected.value.config.ingestSecret).toBe('••••••')
    expect(projected.value.config.allowedProjectId).toBe('proj-a')
    expect(projected.rawEntry.secrets).toBe('••••••')
  })

  it('strips replyMessageId from wire origin so strict ingest schema accepts Feishu handoffs', () => {
    const wire = buildStudioWireOrigin({
      kind: 'feishu',
      ref: 'oc_chat_1',
      userId: 'ou_owner',
      displayName: '跃龙',
      replyMessageId: 'om_msg_1',
    })
    expect(wire).toEqual({
      kind: 'feishu',
      ref: 'oc_chat_1',
      userId: 'ou_owner',
      displayName: '跃龙',
    })
    expect(wire && 'replyMessageId' in wire).toBe(false)
  })

  it('handles system_alert events with ownership validation, dedup, audit logging, and callback forwarding', async () => {
    const { assistant, dispatches } = makeStores()
    const alerts: Array<{ projectId: string; kind: string; ticketId?: string; text: string; messageId: string }> = []
    const alertEvt = {
      seq: 3,
      messageId: 'alert:inc-1:0',
      kind: 'system_alert',
      projectId: 'proj-a',
      ticketId: 't-100',
      text: '主 Session 因异常或超时已停止：CONTEXT_WINDOW_EXCEEDED',
      at: new Date().toISOString(),
      alert: { kind: 'master_stopped', incidentId: 'inc-1', level: 0, ticketId: 't-100' },
    }
    // 跨项目越权 -> 403
    expect((await handleStudioStreamEvent('proj-b', alertEvt, assistant, dispatches, undefined, (info) => { alerts.push(info) })).status).toBe(403)
    expect(alerts).toHaveLength(0)

    // 正常告警 -> 200 写审计并触发 onAlert
    expect(await handleStudioStreamEvent('proj-a', alertEvt, assistant, dispatches, undefined, (info) => { alerts.push(info) })).toEqual({
      status: 200,
      body: { ok: true },
    })
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ projectId: 'proj-a', kind: 'master_stopped', ticketId: 't-100' })
    expect(assistant.listAudit(10).some((e) => e.kind === 'system_alert' && e.projectId === 'proj-a')).toBe(true)

    // 重复投递 -> 200 duplicate: true，不重复转发
    expect(await handleStudioStreamEvent('proj-a', alertEvt, assistant, dispatches, undefined, (info) => { alerts.push(info) })).toEqual({
      status: 200,
      body: { ok: true, duplicate: true },
    })
    expect(alerts).toHaveLength(1)
  })

  it('persists failed IM notifications in NotificationOutbox, retries with backoff, supports manual retry, and isolates alert subscriptions', async () => {
    const { dir, assistant, dispatches } = makeStores()
    let nowMs = Date.parse('2026-12-25T02:00:00Z')
    let calls = 0
    const outbox = new NotificationOutbox({
      baseDir: dir,
      useRuntimeStorage: false,
      now: () => nowMs,
      maxAttempts: 2,
      deliver: async () => {
        calls += 1
        return calls >= 2 ? 'sent' : 'failed'
      },
    })
    outbox.enqueue({
      id: 'cb:proj-a:m1',
      kind: 'dispatch_callback',
      projectId: 'proj-a',
      eventKind: 'reply',
      dispatchId: 'disp-1',
      messageId: 'm1',
      text: 'PR ready',
    })
    expect(await outbox.drainOnce()).toBe(1)
    expect(outbox.get('cb:proj-a:m1')?.status).toBe('retrying')
    // Not due yet
    expect(await outbox.drainOnce()).toBe(0)
    // Backoff elapsed -> retry succeeds
    nowMs += 10_000
    expect(await outbox.drainOnce()).toBe(1)
    expect(outbox.get('cb:proj-a:m1')?.status).toBe('sent')

    // Exhausted retries become failed, manual retry recovers
    calls = -10
    outbox.enqueue({
      id: 'cb:proj-a:m2',
      kind: 'dispatch_callback',
      projectId: 'proj-a',
      eventKind: 'reply',
      dispatchId: 'disp-1',
      messageId: 'm2',
      text: 'Second',
    })
    await outbox.drainOnce()
    nowMs += 10_000
    await outbox.drainOnce()
    expect(outbox.get('cb:proj-a:m2')?.status).toBe('failed')
    calls = 10
    outbox.retry('cb:proj-a:m2')
    await outbox.drainOnce()
    expect(outbox.get('cb:proj-a:m2')?.status).toBe('sent')

    // Cursor epoch reset
    dispatches.getOrCreateKeys('proj-a')
    dispatches.setLastEventSeq('proj-a', 42, 'epoch-1')
    expect(dispatches.getKeys('proj-a')).toMatchObject({ lastEventSeq: 42, streamEpoch: 'epoch-1' })
    dispatches.resetStreamCursor('proj-a', 'epoch-2')
    expect(dispatches.getKeys('proj-a')).toMatchObject({ lastEventSeq: 0, streamEpoch: 'epoch-2' })

    // Alert subscriptions must NOT leak to unsubscribed allowChats or historical DM bindings
    const imConfig = createAssistantImConfigStore({ baseDir: dir, useRuntimeStorage: false })
    imConfig.saveConfig({
      feishu: {
        enabled: true,
        identityRef: 'default',
        allowUsers: ['ou_admin'],
        allowChats: ['oc_group_a', 'oc_group_b'],
        directMessages: true,
      },
      alertSubscriptions: {
        globalChats: [],
        projectChats: { 'proj-a': ['oc_group_a'] },
      },
    })
    imConfig.saveBinding({ kind: 'feishu', chatId: 'oc_dm_old', conversationId: 'conv-dm', direct: true, lastUserId: 'ou_removed' })
    const sentTo: string[] = []
    const router = new GlobalImRouter({
      assistantStore: assistant,
      configStore: imConfig,
      getHub: () => null,
      getChannel: () => ({
        kind: 'feishu',
        start: async () => {},
        stop: async () => {},
        status: () => ({ kind: 'feishu', enabled: true, state: 'ready', detail: '', identityRef: 'default', boundChats: 0 }),
        sendText: async (target) => { sentTo.push(target.chatId); return 'sent' },
      }),
    })
    expect(await router.forwardSystemAlert({
      projectId: 'proj-a',
      kind: 'master_stopped',
      text: 'boom',
      messageId: 'alert:1:0',
    })).toBe('sent')
    expect(sentTo).toEqual(['oc_group_a'])

    sentTo.length = 0
    expect(await router.forwardSystemAlert({
      projectId: 'proj-b',
      kind: 'master_stopped',
      text: 'boom b',
      messageId: 'alert:2:0',
    })).toBe('skipped')
    expect(sentTo).toEqual([])
  })

  it('enforces P2 contracts: business category filter, smart approval risk levels, strict followupOf, retry messageId preservation, pendingInit, and precise mention stripping', async () => {
    const { dir, assistant, dispatches } = makeStores()
    const conv = assistant.createConversation('P2 测试')
    const keys = dispatches.getOrCreateKeys('proj-p2')
    expect(keys.pendingInit).toBeUndefined()
    dispatches.setPendingInit('proj-p2', true)
    expect(dispatches.getKeys('proj-p2')?.pendingInit).toBe(true)
    dispatches.setPendingInit('proj-p2', false)
    expect(dispatches.getKeys('proj-p2')?.pendingInit).toBe(false)

    // followupOf pointing to nonexistent dispatch must throw instead of silently creating a new record
    expect(() => dispatches.createDispatch({
      conversationId: conv.id,
      projectId: 'proj-p2',
      title: '追问',
      text: '补一条',
      followupOf: 'disp_missing1234',
    })).toThrow(/不存在/)

    // retryDispatchId preserves original messageId for idempotent retry after timeout
    const original = dispatches.createDispatch({
      conversationId: conv.id,
      projectId: 'proj-p2',
      title: '主任务',
      text: '初始内容',
    })
    const retried = dispatches.createDispatch({
      conversationId: conv.id,
      projectId: 'proj-p2',
      title: '主任务',
      text: '初始内容',
      retryDispatchId: original.dispatchId,
    })
    expect(retried.dispatchId).toBe(original.dispatchId)
    expect(retried.messageId).toBe(original.messageId)

    // Smart approval mode must require confirmation for project_restart and hub_node_lifecycle stop/restart
    expect(shouldRequireApproval('smart', { action: 'project_restart' })).toBe(true)
    expect(shouldRequireApproval('smart', { action: 'studio_operation', operation: { op: 'hub_node_lifecycle', payload: { action: 'stop' } } })).toBe(true)
    expect(shouldRequireApproval('smart', { action: 'studio_operation', operation: { op: 'hub_node_lifecycle', payload: { action: 'restart' } } })).toBe(true)
    expect(shouldRequireApproval('smart', { action: 'studio_operation', operation: { op: 'hub_node_lifecycle', payload: { action: 'start' } } })).toBe(false)

    // stripBotMentions must preserve emails, npm scopes, and non-bot mentions
    expect(stripBotMentions('@总控机器人 升级 @deepseek-ai/dsh 并通知 dev@example.com 和 @张三', ['@总控机器人', '@_user_1']))
      .toBe('升级 @deepseek-ai/dsh 并通知 dev@example.com 和 @张三')

    // Business category overrides generic reply kind when filtering IM callbacks
    const imConfig = createAssistantImConfigStore({ baseDir: dir, useRuntimeStorage: false })
    imConfig.saveConfig({
      defaults: { callbackEvents: { completed: false, waiting: true, failed: true } },
      feishu: {
        enabled: true,
        identityRef: 'default',
        allowUsers: ['ou_owner'],
        allowChats: ['oc_group_1'],
        directMessages: true,
      },
    })
    const forwarded: string[] = []
    const router = new GlobalImRouter({
      assistantStore: assistant,
      configStore: imConfig,
      getHub: () => null,
      getChannel: () => ({
        kind: 'feishu',
        start: async () => {},
        stop: async () => {},
        status: () => ({ kind: 'feishu', enabled: true, state: 'ready', detail: '', identityRef: 'default', boundChats: 0 }),
        sendText: async (_target, text) => { forwarded.push(text); return 'sent' },
      }),
    })
    const dispatchRecord = {
      ...original,
      origin: { kind: 'feishu' as const, ref: 'oc_group_1', userId: 'ou_owner' },
    }
    expect(await router.forwardCallback(dispatchRecord, {
      projectId: 'proj-p2',
      kind: 'reply',
      category: 'waiting',
      text: '需要确认分支',
      messageId: 'm-wait',
    })).toBe('sent')
    expect(await router.forwardCallback(dispatchRecord, {
      projectId: 'proj-p2',
      kind: 'reply',
      category: 'completed',
      text: '已完成',
      messageId: 'm-done',
    })).toBe('skipped')
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]).toContain('需要确认分支')
  })
})
