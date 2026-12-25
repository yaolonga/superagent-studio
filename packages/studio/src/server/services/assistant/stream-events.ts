import { createHash } from 'node:crypto'
import { studioTriggerId } from '@superagent-studio/contracts/studio-handoff'
import type { AssistantCallbackMeta, AssistantDispatchRecord } from '../../../shared/assistant.js'
import { defaultDispatchStore, type StudioDispatchStore } from './dispatch-store.js'
import { type AssistantStore, redactSecrets, truncateText } from './store.js'

export interface StudioCallbackHandleResult {
  status: number
  body: Record<string, unknown>
}

export type StudioCallbackListener = (
  dispatch: AssistantDispatchRecord,
  info: { projectId: string; ticketId?: string; kind: string; category?: string; text: string; messageId: string },
) => void | Promise<void>

export type StudioAlertListener = (
  info: { projectId: string; kind: string; incidentId?: string; level?: number; ticketId?: string; text: string; messageId: string },
) => void | Promise<void>

/** 结果正文是唯一能开启新版本的事件。旧版消息或普通问答不提供清单，不能据此确认全部交付。 */
function resultReceipt(
  dispatch: AssistantDispatchRecord, callback: AssistantCallbackMeta, messageId: string,
  manifest: string[] | undefined, history: { callback?: AssistantCallbackMeta }[],
): AssistantDispatchRecord['result'] {
  const { ticketId, reportVersion, kind, artifact, parentMessageId } = callback
  if (!ticketId || !reportVersion) return
  if (kind === 'reply' && manifest) {
    const expectedArtifactIds = [...new Set(manifest)]
    const received = new Set<string>()
    // Outbox 正常先发正文；兼容恢复、补录时已到达的同一批产物。
    if (expectedArtifactIds.length) for (const { callback: item } of history) {
      if (item?.kind === 'artifact' && item.dispatchId === dispatch.dispatchId && item.projectId === dispatch.projectId
        && item.ticketId === ticketId && item.reportVersion === reportVersion && item.parentMessageId === messageId
        && item.requestTriggerId === callback.requestTriggerId && item.artifact?.url) received.add(item.artifact.id)
    }
    return { ticketId, reportVersion, messageId, expectedArtifactIds, receivedArtifactIds: expectedArtifactIds.filter(id => received.has(id)) }
  }
  const current = dispatch.result
  if (kind !== 'artifact' || !artifact?.url || !current || current.messageId !== parentMessageId
    || current.ticketId !== ticketId || current.reportVersion !== reportVersion || !current.expectedArtifactIds.includes(artifact.id)) return
  return { ...current, receivedArtifactIds: [...new Set([...current.receivedArtifactIds, artifact.id])] }
}

export async function handleStudioStreamEvent(
  expectedProjectId: string,
  rawPayload: unknown,
  assistantStore: AssistantStore,
  dispatchStore: StudioDispatchStore = defaultDispatchStore,
  onCallback?: StudioCallbackListener,
  onAlert?: StudioAlertListener,
): Promise<StudioCallbackHandleResult> {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return { status: 400, body: { error: 'Invalid stream event payload' } }
  }
  const data = rawPayload as Record<string, unknown>
  const messageId = String(data.messageId ?? '').trim()
  const dispatchId = String(data.dispatchId ?? '').trim()
  const conversationId = String(data.conversationId ?? '').trim()
  const projectId = String(data.projectId ?? '').trim()
  const eventId = 'msg_' + createHash('sha256').update(JSON.stringify([projectId, dispatchId, messageId])).digest('hex').slice(0, 32)
  const kind = String(data.kind ?? 'reply').trim() || 'reply'
  const text = truncateText(redactSecrets(String(data.text ?? '').trim()), 16_000)
    || (kind === 'reply' && Array.isArray(data.expectedArtifactIds) ? '项目已回传结果，未提供文字说明。' : '')

  if (kind === 'system_alert') {
    if (!messageId || !projectId || !text) {
      return { status: 400, body: { error: 'Missing required alert event fields' } }
    }
    if (projectId !== expectedProjectId) {
      return { status: 403, body: { error: 'Stream project ownership mismatch' } }
    }
    if (assistantStore.listAudit(200).some(entry => entry.eventId === eventId)) {
      return { status: 200, body: { ok: true, duplicate: true } }
    }
    const rawAlert = data.alert && typeof data.alert === 'object' ? (data.alert as Record<string, unknown>) : undefined
    const alertKind = typeof rawAlert?.kind === 'string' && rawAlert.kind.trim() ? rawAlert.kind.trim() : 'watchdog'
    const incidentId = typeof rawAlert?.incidentId === 'string' ? rawAlert.incidentId.trim() : undefined
    const level = typeof rawAlert?.level === 'number' && Number.isFinite(rawAlert.level) ? rawAlert.level : undefined
    const ticketId = typeof data.ticketId === 'string' && data.ticketId.trim()
      ? data.ticketId.trim()
      : (typeof rawAlert?.ticketId === 'string' && rawAlert.ticketId.trim() ? rawAlert.ticketId.trim() : undefined)
    await onAlert?.({ projectId, kind: alertKind, incidentId, level, ticketId, text, messageId })
    assistantStore.appendAudit({
      eventId,
      conversationId: 'system',
      kind: 'system_alert',
      name: 'studio_alert:' + alertKind,
      projectId,
      summary: '收到 ' + projectId + ' 巡检告警（' + alertKind + (ticketId ? ' / ' + ticketId : '') + '）：' + text.slice(0, 120),
    })
    return { status: 200, body: { ok: true } }
  }

  if (!messageId || !dispatchId || !conversationId || !projectId || !text) {
    return { status: 400, body: { error: 'Missing required event fields' } }
  }
  if (projectId !== expectedProjectId) {
    return { status: 403, body: { error: 'Stream project ownership mismatch' } }
  }

  const dispatch = dispatchStore.getDispatch(dispatchId)
  if (!dispatch) {
    return { status: 404, body: { error: 'Dispatch record not found' } }
  }
  if (dispatch.projectId !== projectId || dispatch.conversationId !== conversationId) {
    return { status: 403, body: { error: 'Dispatch ownership mismatch' } }
  }

  const conv = assistantStore.getConversation(conversationId, true)
  if (!conv) {
    dispatchStore.updateDispatch(dispatchId, { status: 'gone' })
    return { status: 410, body: { error: 'Originating conversation was deleted' } }
  }

  const ticketId = typeof data.ticketId === 'string' && data.ticketId.trim() ? data.ticketId.trim() : undefined
  const category = typeof data.category === 'string' && data.category.trim() ? data.category.trim() : undefined
  const reportVersion = typeof data.reportVersion === 'string' && data.reportVersion.trim() ? data.reportVersion.trim() : undefined
  const parentMessageId = typeof data.parentMessageId === 'string' ? data.parentMessageId.trim() : undefined
  const manifest = data.expectedArtifactIds
  if (manifest !== undefined && (kind !== 'reply' || !ticketId || !reportVersion || !Array.isArray(manifest)
    || !manifest.every(id => typeof id === 'string' && id.trim() === id && id.length))) {
    return { status: 400, body: { error: 'Invalid result artifact manifest' } }
  }
  const rawArtifact = data.artifact && typeof data.artifact === 'object' ? (data.artifact as Record<string, unknown>) : undefined
  const artifact = rawArtifact && typeof rawArtifact.id === 'string' && typeof rawArtifact.fileName === 'string'
    ? {
        id: rawArtifact.id,
        fileName: rawArtifact.fileName,
        size: Number(rawArtifact.size) || 0,
        url: typeof rawArtifact.url === 'string' ? rawArtifact.url : '',
      }
    : undefined

  if (kind === 'artifact' && (!artifact?.id || !ticketId || !reportVersion || !artifact.fileName || !artifact.url)) {
    return { status: 400, body: { error: 'Missing artifact reference' } }
  }

  const hasReceipt = dispatch.receiptIds.includes(messageId)
  const hasMessage = conv.messages.some(item => item.id === eventId)
  // 旧版本使用随机消息 ID。保留已有消息，也允许只写了回执的旧事件补齐会话。
  if (hasReceipt && (hasMessage || conv.messages.some(item => item.callback?.dispatchId === dispatchId
      && item.callback.kind === kind && item.callback.reportVersion === reportVersion && item.text === text))) {
    return { status: 200, body: { ok: true, duplicate: true } }
  }

  // HTTP 可能尚未返回 triggerId；用派单时已落盘的消息 ID 复算，避免重连时旧结果结束后续追问。
  const requestTriggerId = typeof data.requestTriggerId === 'string' ? data.requestTriggerId : undefined
  const currentRequest = requestTriggerId === undefined ? !dispatch.followUp : requestTriggerId === studioTriggerId(dispatch.messageId)
  const callback: AssistantCallbackMeta = {
    dispatchId,
    ...(requestTriggerId ? { requestTriggerId } : {}),
    projectId,
    kind,
    ...(ticketId ? { ticketId } : {}),
    ...(reportVersion ? { reportVersion } : {}),
    ...(parentMessageId ? { parentMessageId } : {}),
    ...(artifact ? { artifact } : {}),
  }
  const result = currentRequest ? resultReceipt(dispatch, callback, messageId, manifest, conv.messages) : undefined
  const patch: Partial<AssistantDispatchRecord> = { lastEventAt: new Date().toISOString() }
  if (result) {
    const received = result.receivedArtifactIds.length
    const expected = result.expectedArtifactIds.length
    callback.studioReceipt = { received, expected }
    patch.result = result
    patch.ticketId = result.ticketId
    patch.status = received === expected ? 'delivered' : 'ticket_linked'
    patch.error = undefined
  } else if (currentRequest && ticketId && !dispatch.result && dispatch.status !== 'delivered' && kind !== 'artifact') {
    patch.ticketId = ticketId
    patch.status = 'ticket_linked'
    patch.error = undefined
  }

  // 事件可以在任一写入后重放。会话和通知都用稳定 ID，最后才提交派单回执。
  if (!hasMessage) {
    assistantStore.appendMessage(conversationId, {
      id: eventId,
      role: 'assistant',
      text,
      createdAt: new Date().toISOString(),
      callback,
    })
  }
  if (!assistantStore.listAudit(200).some(entry => entry.eventId === eventId)) {
    await onCallback?.({ ...dispatch, ...patch }, { projectId, ticketId, kind, category, text, messageId })
    assistantStore.appendAudit({
      eventId,
      conversationId,
      kind: 'dispatch_callback',
      name: 'studio_callback:' + kind,
      projectId,
      summary: '收到 ' + projectId + (ticketId ? ' / ' + ticketId : '') + ' 回推（' + kind + '）：' + text.slice(0, 80),
    })
  }
  // 通知写入期间可能已发起下一条追问。保留旧回执，但不能用旧结果结束新请求。
  const latest = dispatchStore.getDispatch(dispatchId)
  dispatchStore.recordReceipt(dispatchId, messageId, latest?.messageId === dispatch.messageId ? patch : undefined)
  return { status: 200, body: { ok: true } }
}
