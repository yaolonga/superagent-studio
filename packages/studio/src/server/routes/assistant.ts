import type { IncomingMessage, ServerResponse } from 'node:http'
import { STUDIO_HANDOFF_BYTES } from '@superagent-studio/contracts/studio-handoff'
import type { AssistantApprovalMode, AssistantSseEvent, AssistantThinkingLevel } from '../../shared/assistant.js'
import type { ExecutionHub } from '../services/execution-hub/hub.js'
import {
  compactAssistantConversation,
  decideAssistantApproval,
  getActiveRun,
  listAssistantModels,
  runAssistantChat,
  stopAssistantRun,
} from '../services/assistant/runner.js'
import {
  defaultDispatchStore,
  disableStudioSourceForProject,
  provisionStudioSourceForProject,
} from '../services/assistant/dispatches.js'
import { StudioStreamManager } from '../services/assistant/stream-client.js'
import { createAssistantStore } from '../services/assistant/store.js'
import { GlobalImManager } from '../services/assistant/im/manager.js'
import { NotificationOutbox } from '../services/assistant/notifications/outbox.js'
import { readScreenshotFile } from '../services/assistant/screenshot.js'

interface RouteHelpers {
  json(res: ServerResponse, status: number, body: unknown): void
  readBody(req: IncomingMessage, limit?: number): Promise<any>
  hub: ExecutionHub | null
}

export const defaultStore = createAssistantStore()
export const globalImManager = new GlobalImManager(defaultStore)
export const notificationOutbox = new NotificationOutbox({
  deliver: async (item) => {
    if (item.kind === 'system_alert') {
      return globalImManager.onSystemAlert({
        projectId: item.projectId,
        kind: item.eventKind,
        ...(item.incidentId ? { incidentId: item.incidentId } : {}),
        ...(item.level !== undefined ? { level: item.level } : {}),
        ...(item.ticketId ? { ticketId: item.ticketId } : {}),
        text: item.text,
        messageId: item.messageId,
      })
    }
    const dispatch = item.dispatchId ? defaultDispatchStore.getDispatch(item.dispatchId) : null
    if (!dispatch) return 'skipped'
    return globalImManager.onDispatchCallback(dispatch, {
      projectId: item.projectId,
      ...(item.ticketId ? { ticketId: item.ticketId } : {}),
      kind: item.eventKind,
      ...(item.category ? { category: item.category } : {}),
      text: item.text,
      messageId: item.messageId,
    })
  },
})
export const studioStreamManager = new StudioStreamManager(
  defaultStore,
  defaultDispatchStore,
  (dispatch, info) => {
    notificationOutbox.enqueue({
      id: `cb:${info.projectId}:${info.messageId}`,
      kind: 'dispatch_callback',
      projectId: info.projectId,
      ...(info.ticketId ? { ticketId: info.ticketId } : {}),
      eventKind: info.kind,
      ...(info.category ? { category: info.category } : {}),
      dispatchId: dispatch.dispatchId,
      messageId: info.messageId,
      text: info.text,
    })
  },
  (alert) => {
    notificationOutbox.enqueue({
      id: `alert:${alert.projectId}:${alert.messageId}`,
      kind: 'system_alert',
      projectId: alert.projectId,
      ...(alert.ticketId ? { ticketId: alert.ticketId } : {}),
      eventKind: alert.kind,
      ...(alert.incidentId ? { incidentId: alert.incidentId } : {}),
      ...(alert.level !== undefined ? { level: alert.level } : {}),
      messageId: alert.messageId,
      text: alert.text,
    })
  },
)

function sendSse(res: ServerResponse, event: AssistantSseEvent): void {
  if (res.writableEnded || res.destroyed) return
  try {
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  } catch {
    /* client detached; keep background run alive */
  }
}

export async function routeAssistant(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  helpers: RouteHelpers,
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/assistant/')) return false

  if (url.pathname === '/api/assistant/models' && req.method === 'GET') {
    helpers.json(res, 200, listAssistantModels())
    return true
  }

  if (url.pathname === '/api/assistant/audit' && req.method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 60) || 60
    helpers.json(res, 200, { entries: defaultStore.listAudit(limit) })
    return true
  }

  if (url.pathname === '/api/assistant/notifications' && req.method === 'GET') {
    helpers.json(res, 200, { items: notificationOutbox.list() })
    return true
  }

  const retryNotificationMatch = /^\/api\/assistant\/notifications\/([^/]+)\/retry$/.exec(url.pathname)
  if (retryNotificationMatch && req.method === 'POST') {
    const id = decodeURIComponent(retryNotificationMatch[1]!)
    const item = notificationOutbox.retry(id)
    if (!item) {
      helpers.json(res, 404, { error: '通知记录不存在' })
      return true
    }
    helpers.json(res, 200, { item })
    return true
  }

  if (url.pathname === '/api/assistant/dispatches' && req.method === 'GET') {
    const conversationId = url.searchParams.get('conversationId') || undefined
    const projectId = url.searchParams.get('projectId') || undefined
    helpers.json(res, 200, { dispatches: defaultDispatchStore.listDispatches({ conversationId, projectId }) })
    return true
  }

  if (url.pathname === '/api/assistant/im/config' && req.method === 'GET') {
    globalImManager.setHub(helpers.hub)
    helpers.json(res, 200, globalImManager.describe())
    return true
  }

  if (url.pathname === '/api/assistant/im/config' && req.method === 'PUT') {
    globalImManager.setHub(helpers.hub)
    const body = await helpers.readBody(req)
    helpers.json(res, 200, await globalImManager.saveAndReload(body))
    return true
  }

  if (url.pathname === '/api/assistant/im/feishu/restart' && req.method === 'POST') {
    globalImManager.setHub(helpers.hub)
    helpers.json(res, 200, { status: await globalImManager.restartFeishu() })
    return true
  }

  const enableStudioSourceMatch = /^\/api\/assistant\/projects\/([^/]+)\/enable-studio-source$/.exec(url.pathname)
  if (enableStudioSourceMatch && req.method === 'POST') {
    const projectId = decodeURIComponent(enableStudioSourceMatch[1]!)
    const result = await provisionStudioSourceForProject(projectId, { dispatchStore: defaultDispatchStore })
    helpers.json(res, 200, result)
    return true
  }

  const disableStudioSourceMatch = /^\/api\/assistant\/projects\/([^/]+)\/disable-studio-source$/.exec(url.pathname)
  if (disableStudioSourceMatch && req.method === 'POST') {
    const projectId = decodeURIComponent(disableStudioSourceMatch[1]!)
    const result = await disableStudioSourceForProject(projectId)
    helpers.json(res, 200, result)
    return true
  }

  const screenshotMatch = /^\/api\/assistant\/screenshots\/([^/]+)$/.exec(url.pathname)
  if (screenshotMatch && req.method === 'GET') {
    const id = decodeURIComponent(screenshotMatch[1]!)
    const buf = readScreenshotFile(id)
    if (!buf) {
      helpers.json(res, 404, { error: '截图不存在或已过期清理' })
      return true
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(buf.byteLength),
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    })
    res.end(buf)
    return true
  }

  if (url.pathname === '/api/assistant/conversations' && req.method === 'GET') {
    const conversations = defaultStore.listConversations().map((item) => {
      const activeRun = getActiveRun(item.id)
      return activeRun ? { ...item, activeRun } : item
    })
    helpers.json(res, 200, { conversations })
    return true
  }

  if (url.pathname === '/api/assistant/conversations' && req.method === 'POST') {
    const body = await helpers.readBody(req)
    const conv = defaultStore.createConversation(
      typeof body?.title === 'string' ? body.title : '新对话',
      typeof body?.modelKey === 'string' ? body.modelKey : undefined,
    )
    helpers.json(res, 200, conv)
    return true
  }

  const stopMatch = /^\/api\/assistant\/conversations\/([^/]+)\/stop$/.exec(url.pathname)
  if (stopMatch && req.method === 'POST') {
    const conversationId = decodeURIComponent(stopMatch[1]!)
    helpers.json(res, 200, { ok: stopAssistantRun(conversationId) })
    return true
  }

  const compactMatch = /^\/api\/assistant\/conversations\/([^/]+)\/compact$/.exec(url.pathname)
  if (compactMatch && req.method === 'POST') {
    const conversationId = decodeURIComponent(compactMatch[1]!)
    const body = await helpers.readBody(req)
    const conv = await compactAssistantConversation(
      defaultStore,
      conversationId,
      typeof body?.modelKey === 'string' ? body.modelKey : undefined,
    )
    helpers.json(res, 200, conv)
    return true
  }

  const chatMatch = /^\/api\/assistant\/conversations\/([^/]+)\/chat$/.exec(url.pathname)
  if (chatMatch && req.method === 'POST') {
    const conversationId = decodeURIComponent(chatMatch[1]!)
    const body = await helpers.readBody(req, STUDIO_HANDOFF_BYTES)
    let detached = false
    const onClose = () => {
      detached = true
    }
    req.once('close', onClose)

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()

    try {
      // 客户端断开连接（收起面板或刷新页面）不会中止后台 run；仅显式调用 /stop 才会停止。
      await runAssistantChat({
        conversationId,
        userText: String(body?.message ?? ''),
        modelKey: typeof body?.modelKey === 'string' ? body.modelKey : undefined,
        thinkingLevel: typeof body?.thinkingLevel === 'string' ? (body.thinkingLevel as AssistantThinkingLevel) : undefined,
        approvalMode: typeof body?.approvalMode === 'string' ? (body.approvalMode as AssistantApprovalMode) : undefined,
        contextWindow: typeof body?.contextWindow === 'number' ? body.contextWindow : undefined,
        autoCompact: typeof body?.autoCompact === 'boolean' ? body.autoCompact : undefined,
        attachments: body?.attachments,
        truncateFromMessageId:
          typeof body?.truncateFromMessageId === 'string' ? body.truncateFromMessageId : undefined,
        currentRoute: typeof body?.currentRoute === 'string' ? body.currentRoute : undefined,
        store: defaultStore,
        hub: helpers.hub,
        emit: (event) => {
          if (!detached) sendSse(res, event)
        },
      })
    } catch (error) {
      if (!detached) {
        sendSse(res, {
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      req.off('close', onClose)
      if (!res.writableEnded) res.end()
    }
    return true
  }

  const convMatch = /^\/api\/assistant\/conversations\/([^/]+)$/.exec(url.pathname)
  if (convMatch) {
    const conversationId = decodeURIComponent(convMatch[1]!)
    if (req.method === 'GET') {
      const conv = defaultStore.getConversation(conversationId)
      if (!conv) {
        helpers.json(res, 404, { error: '会话不存在' })
        return true
      }
      const activeRun = getActiveRun(conv.id)
      helpers.json(res, 200, activeRun ? { ...conv, activeRun } : conv)
      return true
    }
    if (req.method === 'DELETE') {
      stopAssistantRun(conversationId)
      const deleted = defaultStore.deleteConversation(conversationId)
      if (!deleted) {
        helpers.json(res, 404, { error: '会话不存在' })
        return true
      }
      helpers.json(res, 200, { ok: true })
      return true
    }
  }

  const approvalMatch = /^\/api\/assistant\/approvals\/([^/]+)\/decide$/.exec(url.pathname)
  if (approvalMatch && req.method === 'POST') {
    const approvalId = decodeURIComponent(approvalMatch[1]!)
    const body = await helpers.readBody(req)
    const decision = body?.decision === 'approve' ? 'approve' : body?.decision === 'reject' ? 'reject' : null
    if (!decision) {
      helpers.json(res, 400, { error: 'decision 必须为 approve 或 reject' })
      return true
    }
    const result = await decideAssistantApproval(defaultStore, approvalId, decision, helpers.hub)
    helpers.json(res, 200, result)
    return true
  }

  helpers.json(res, 404, { error: 'assistant route not found' })
  return true
}
