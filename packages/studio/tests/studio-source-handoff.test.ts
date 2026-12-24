import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createStudioDispatchStore,
  handleStudioSourceCallback,
  signStudioPayload,
} from '../src/server/services/assistant/dispatches.js'
import { createAssistantStore } from '../src/server/services/assistant/store.js'
import { buildAssistantTools } from '../src/server/services/assistant/tools.js'

const dirs: string[] = []

function makeStores() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-handoff-test-'))
  dirs.push(dir)
  return {
    assistant: createAssistantStore({ baseDir: dir, useRuntimeStorage: false }),
    dispatches: createStudioDispatchStore({ baseDir: dir, useRuntimeStorage: false }),
  }
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('studio source handoff & callbacks', () => {
  it('enforces per-project callback token, dispatch ownership, deleted conversation 410, and receipt idempotency', () => {
    const { assistant, dispatches } = makeStores()
    const convA = assistant.createConversation('对话 A')
    const convB = assistant.createConversation('对话 B')
    const keysA = dispatches.getOrCreateKeys('proj-a')
    const keysB = dispatches.getOrCreateKeys('proj-b')
    expect(keysA.callbackToken).not.toBe(keysB.callbackToken)

    const dispA = dispatches.createDispatch({
      conversationId: convA.id,
      projectId: 'proj-a',
      title: '修复导出按钮文案',
      text: '把“确定导出”改为“导出文件”',
    })

    const basePayload = {
      messageId: 'out_cb_001',
      kind: 'reply',
      dispatchId: dispA.dispatchId,
      conversationId: convA.id,
      projectId: 'proj-a',
      ticketId: 't-100',
      text: '已创建工单并开始处理。',
    }

    // 缺少令牌 -> 401
    expect(handleStudioSourceCallback(undefined, basePayload, assistant, dispatches).status).toBe(401)
    // 项目 B 的令牌尝试回调项目 A -> 403
    expect(handleStudioSourceCallback(`Bearer ${keysB.callbackToken}`, basePayload, assistant, dispatches).status).toBe(403)
    // 尝试劫持到对话 B -> 403
    expect(handleStudioSourceCallback(
      `Bearer ${keysA.callbackToken}`,
      { ...basePayload, conversationId: convB.id },
      assistant,
      dispatches,
    ).status).toBe(403)
    // 未知交接单 -> 404
    expect(handleStudioSourceCallback(
      `Bearer ${keysA.callbackToken}`,
      { ...basePayload, dispatchId: 'disp_nonexistent1' },
      assistant,
      dispatches,
    ).status).toBe(404)

    // 正常回推 -> 200 并写入消息与审计
    const ok = handleStudioSourceCallback(`Bearer ${keysA.callbackToken}`, basePayload, assistant, dispatches)
    expect(ok).toEqual({ status: 200, body: { ok: true } })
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

    // 重复 messageId -> 200 duplicate: true，不重复追加
    const dup = handleStudioSourceCallback(`Bearer ${keysA.callbackToken}`, basePayload, assistant, dispatches)
    expect(dup).toEqual({ status: 200, body: { ok: true, duplicate: true } })
    expect(assistant.getConversation(convA.id)!.messages).toHaveLength(1)

    // 产物回调 -> delivered
    const art = handleStudioSourceCallback(
      `Bearer ${keysA.callbackToken}`,
      {
        ...basePayload,
        messageId: 'out_cb_002',
        kind: 'artifact',
        reportVersion: 'v2',
        text: '已生成产物：manual.pdf（2048 字节）',
        artifact: {
          id: 'art_1',
          fileName: 'manual.pdf',
          size: 2048,
          url: '/panel/proj-a/orchestrator/api/tickets/t-100/artifacts/art_1?version=v2',
        },
      },
      assistant,
      dispatches,
    )
    expect(art.status).toBe(200)
    expect(dispatches.getDispatch(dispA.dispatchId)?.status).toBe('delivered')

    // 删除原会话后回推 -> 410 并标记 gone
    assistant.deleteConversation(convA.id)
    const gone = handleStudioSourceCallback(
      `Bearer ${keysA.callbackToken}`,
      { ...basePayload, messageId: 'out_cb_003' },
      assistant,
      dispatches,
    )
    expect(gone.status).toBe(410)
    expect(dispatches.getDispatch(dispA.dispatchId)?.status).toBe('gone')
  })

  it('produces deterministic HMAC signatures and blocks direct propose_dispatch_task execution', async () => {
    const sig1 = signStudioPayload('sec', '1700000000000', '{"a":1}')
    const sig2 = signStudioPayload('sec', '1700000000000', '{"a":1}')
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
})
