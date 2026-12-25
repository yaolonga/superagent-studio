import { createHmac } from 'node:crypto'
import type { StudioHandoffAttachment } from '@superagent-studio/contracts/studio-handoff'
import type {
  AssistantDispatchOrigin,
  AssistantDispatchRecord,
} from '../../../shared/assistant.js'
import { SOURCE_BY_ID } from '../../../shared/sources.js'
import { management, readOverlay } from '../../infra/dsh-client.js'
import { RUNTIME, isPortListening } from '../../infra/exec.js'
import { setSourceOverlayRow } from '../profile.js'
import { bundledSourceAvailable } from '../sources/availability.js'
import { redactSecrets, truncateText } from './store.js'
import { assertProjectId, defaultDispatchStore, type StudioDispatchStore } from './dispatch-store.js'

export { createStudioDispatchStore, defaultDispatchStore, type StudioDispatchStore, type StudioProjectKeys, type DispatchStoreOptions } from './dispatch-store.js'
export { handleStudioStreamEvent, type StudioAlertListener, type StudioCallbackHandleResult, type StudioCallbackListener } from './stream-events.js'

export interface StudioStreamHooks {
  onEnabled(projectId: string): void
  onDisabled(projectId: string): void
}

let streamHooks: StudioStreamHooks | null = null

export function setStudioStreamHooks(hooks: StudioStreamHooks | null): void {
  streamHooks = hooks
}

export function signStudioPayload(secret: string, timestamp: string, rawBody: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`
}

/** 仅透传目标插件 `StudioOriginSchema.strict()` 接受的字段；`replyMessageId` 仅留在 Studio 本地用于回调回复。 */
export function buildStudioWireOrigin(origin?: AssistantDispatchOrigin): {
  kind: string
  ref: string
  userId?: string
  displayName?: string
} | undefined {
  if (!origin) return undefined
  return {
    kind: origin.kind,
    ref: origin.ref,
    ...(origin.userId ? { userId: origin.userId } : {}),
    ...(origin.displayName ? { displayName: origin.displayName } : {}),
  }
}

async function putProjectSetting(
  client: { base: string; cookie: string },
  block: string,
  body: { value: unknown; revision: number },
): Promise<any> {
  const response = await fetch(`${client.base}/orchestrator/api/settings/${block}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-orchestrator-request': '1',
      origin: client.base,
      cookie: client.cookie,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`写入项目配置 ${block} 失败：HTTP ${response.status}${detail ? ` ${detail.slice(0, 180)}` : ''}`)
  }
  return response.json()
}

export interface ProvisionStudioSourceResult {
  ok: boolean
  projectId: string
  overlayEnabled: boolean
  configured: boolean
  needsRestart: boolean
  message: string
}

export async function provisionStudioSourceForProject(
  projectId: string,
  options: { dispatchStore?: StudioDispatchStore; requireAlreadyEnabled?: boolean } = {},
): Promise<ProvisionStudioSourceResult> {
  const safeId = assertProjectId(projectId)
  if (!bundledSourceAvailable(RUNTIME, SOURCE_BY_ID.studio)) {
    throw new Error('当前运行时包尚未包含 studio-watch 来源，请先执行 pnpm superagent:build:sync 并重启项目')
  }
  const store = options.dispatchStore ?? defaultDispatchStore
  const keys = store.getOrCreateKeys(safeId)
  if (options.requireAlreadyEnabled) {
    const currentOverlay = readOverlay(safeId)
    if (!currentOverlay.sources?.studio) {
      return {
        ok: false,
        projectId: safeId,
        overlayEnabled: false,
        configured: false,
        needsRestart: false,
        message: `项目 ${safeId} 的「Studio 助手」来源已停用，派单不会自动重新启用。请先在项目设置中手动启用。`,
      }
    }
  }
  const overlayResult = options.requireAlreadyEnabled ? { changed: false } : setSourceOverlayRow(safeId, 'studio', true)
  const overlay = readOverlay(safeId)

  if (!overlay.port || !isPortListening(overlay.port)) {
    store.setPendingInit(safeId, true)
    return {
      ok: true,
      projectId: safeId,
      overlayEnabled: true,
      configured: false,
      needsRestart: true,
      message: `已为项目 ${safeId} 启用 Studio 助手来源覆盖层，启动项目后将自动下发签名密钥并建立 SSE 事件流。`,
    }
  }

  const client = await management(overlay.port)
  if (!client) {
    store.setPendingInit(safeId, true)
    return {
      ok: true,
      projectId: safeId,
      overlayEnabled: true,
      configured: false,
      needsRestart: true,
      message: `已启用 Studio 助手来源覆盖层，但当前无法连接项目 ${safeId} 管理 API，请重启项目后重试。`,
    }
  }

  const settings = await client.get('settings')
  const studioEntry = (settings?.sources ?? []).find((item: any) => item.id === 'studio')
  if (!studioEntry?.installed) {
    store.setPendingInit(safeId, true)
    return {
      ok: true,
      projectId: safeId,
      overlayEnabled: true,
      configured: false,
      needsRestart: true,
      message: overlayResult.changed
        ? `已写入 dsh-superagent-studio 覆盖层，请重启项目 ${safeId} 一次以加载该来源插件。`
        : `项目 ${safeId} 尚未加载 studio 来源插件，请确认已同步运行时包并重启该项目。`,
    }
  }
  if (options.requireAlreadyEnabled && !studioEntry.value?.enabled) {
    return {
      ok: false,
      projectId: safeId,
      overlayEnabled: true,
      configured: false,
      needsRestart: false,
      message: `项目 ${safeId} 的「Studio 助手」来源已停用，派单不会自动重新启用。请先在项目设置中手动启用。`,
    }
  }

  const policyBlock = settings?.blocks?.policy
  const policyValue = structuredClone(policyBlock?.value ?? { rules: [], sources: {} })
  policyValue.sources ??= {}
  const currentStudioPolicy = policyValue.sources.studio
  const allowedList: { id: string; name?: string }[] = Array.isArray(currentStudioPolicy?.allowed)
    ? [...currentStudioPolicy.allowed]
    : []
  const authorized = allowedList.some(entry => entry?.id === keys.operatorId)
  // 仅显式启用或首次离线启用留下的全新配置允许新增操作员。
  if (options.requireAlreadyEnabled) {
    const pending = store.getKeys(safeId)?.pendingInit
    const untouched = !currentStudioPolicy && studioEntry.revision === 0 && !studioEntry.secrets?.ingestSecret
    if (!pending || !readOverlay(safeId).sources?.studio || (!authorized && !untouched)
      || (studioEntry.value?.config?.allowedProjectId && studioEntry.value.config.allowedProjectId !== safeId)) {
      store.setPendingInit(safeId, false)
      return {
        ok: false, projectId: safeId, overlayEnabled: true, configured: false, needsRestart: false,
        message: '来源设置或授权已变更，请在项目设置中核对 Studio 助手来源。',
      }
    }
  }
  const nextConfig = {
    ingestSecret: keys.ingestSecret,
    allowedProjectId: safeId,
    acceptFollowups: studioEntry.value?.config?.acceptFollowups ?? true,
  }
  await putProjectSetting(client, 'source:studio', {
    value: { enabled: true, config: nextConfig },
    revision: Number(studioEntry.revision ?? 0),
  })

  if (!authorized && readOverlay(safeId).sources?.studio) {
    allowedList.push({ id: keys.operatorId, name: 'Studio 控制台' })
    policyValue.sources.studio = { admission: {}, ...currentStudioPolicy, allowed: allowedList }
    await putProjectSetting(client, 'policy', {
      value: policyValue,
      revision: Number(policyBlock?.revision ?? 0),
    })
  }

  store.setPendingInit(safeId, false)
  streamHooks?.onEnabled(safeId)

  return {
    ok: true,
    projectId: safeId,
    overlayEnabled: true,
    configured: true,
    needsRestart: false,
    message: `项目 ${safeId} 的 Studio 助手来源已启用并完成签名密钥同步（SSE 事件流模式）。`,
  }
}

export async function disableStudioSourceForProject(
  projectId: string,
): Promise<ProvisionStudioSourceResult> {
  const safeId = assertProjectId(projectId)
  const overlayResult = setSourceOverlayRow(safeId, 'studio', false)
  defaultDispatchStore.setPendingInit(safeId, false)
  const overlay = readOverlay(safeId)
  let runtimeLoaded = false

  if (overlay.port && isPortListening(overlay.port)) {
    const client = await management(overlay.port).catch(() => undefined)
    if (client) {
      const settings = await client.get('settings').catch(() => undefined)
      const studioEntry = (settings?.sources ?? []).find((item: any) => item.id === 'studio')
      if (studioEntry?.installed) {
        runtimeLoaded = true
        if (studioEntry.value?.enabled) {
          await putProjectSetting(client, 'source:studio', {
            value: { enabled: false, config: studioEntry.value?.config ?? {} },
            revision: Number(studioEntry.revision ?? 0),
          })
        }
      }
    }
  }

  streamHooks?.onDisabled(safeId)

  return {
    ok: true,
    projectId: safeId,
    overlayEnabled: false,
    configured: false,
    needsRestart: overlayResult.changed && runtimeLoaded,
    message: overlayResult.changed && runtimeLoaded
      ? `已停用项目 ${safeId} 的 Studio 助手来源，重启项目后完全卸载插件。`
      : `已停用项目 ${safeId} 的 Studio 助手来源。`,
  }
}

export async function dispatchTaskToProject(input: {
  conversationId: string
  projectId: string
  title: string
  text: string
  followupOf?: string
  retryDispatchId?: string
  origin?: AssistantDispatchOrigin
  dispatchStore?: StudioDispatchStore
  attachments?: StudioHandoffAttachment[]
}): Promise<{ ok: boolean; dispatch?: AssistantDispatchRecord; message: string; needsEnable?: boolean; needsRestart?: boolean }> {
  const safeId = assertProjectId(input.projectId)
  const store = input.dispatchStore ?? defaultDispatchStore
  const overlay = readOverlay(safeId)
  if (!overlay.port || !isPortListening(overlay.port)) {
    return {
      ok: false,
      message: `项目 ${safeId} 当前未启动，请先启动项目后再确认交接。`,
    }
  }
  const client = await management(overlay.port)
  if (!client) {
    return {
      ok: false,
      message: `暂时无法连接项目 ${safeId} 的管理接口，请检查服务状态或重启项目。`,
    }
  }
  const settings = await client.get('settings')
  const studioEntry = (settings?.sources ?? []).find((item: any) => item.id === 'studio')
  if (!studioEntry?.installed) {
    return {
      ok: false,
      needsEnable: true,
      needsRestart: true,
      message: `项目 ${safeId} 尚未启用「Studio 助手」来源插件。请先启用该来源并重启项目一次，再重新确认交接。`,
    }
  }

  const keys = store.getKeys(safeId)
  if (!keys?.ingestSecret) {
    return { ok: false, needsEnable: true, message: '缺少 Studio 助手签名配置，请在项目设置中初始化来源。' }
  }
  const currentAllowed = settings?.blocks?.policy?.value?.sources?.studio?.allowed ?? []
  const hasOperator = Array.isArray(currentAllowed) && currentAllowed.some((entry: any) => entry?.id === keys.operatorId)
  // 严格区分三种状态：已停用 / 首次待初始化密钥 / 操作员授权已撤销。
  // 派单绝不越权重新启用来源或将已撤销的操作员重新加入允许名单。
  if (!readOverlay(safeId).sources?.studio || !studioEntry.value?.enabled) {
    return {
      ok: false,
      needsEnable: true,
      message: `项目 ${safeId} 的「Studio 助手」来源已停用，派单不会自动重新启用。请先在项目设置中手动启用。`,
    }
  }
  if (!hasOperator) {
    return {
      ok: false,
      message: `操作员 ${keys.operatorId} 不在项目 ${safeId} 的 Studio 来源允许名单中（可能已被撤销），派单不会自动恢复授权。请先在项目策略中重新授权。`,
    }
  }
  if (!studioEntry.secrets?.ingestSecret) {
    return { ok: false, needsEnable: true, message: '项目尚未配置 Studio 助手签名密钥，请先在来源设置中完成初始化。' }
  }
  const config = studioEntry.value.config
  if (config?.allowedProjectId && config.allowedProjectId !== safeId) {
    return { ok: false, message: '交接目标与项目来源绑定不符，请核对项目设置。' }
  }
  const followUp = Boolean(input.followupOf || (input.retryDispatchId && store.getDispatch(input.retryDispatchId)?.followUp))
  if (followUp && config?.acceptFollowups === false) {
    return { ok: false, message: '该项目已关闭后续追问，请核对项目来源设置。' }
  }
  streamHooks?.onEnabled(safeId)

  const dispatch = store.createDispatch({
    conversationId: input.conversationId,
    projectId: safeId,
    title: input.title,
    text: input.text,
    followupOf: input.followupOf,
    retryDispatchId: input.retryDispatchId,
    origin: input.origin ?? { kind: 'studio', ref: input.conversationId, userId: keys.operatorId },
  })

  const wireOrigin = buildStudioWireOrigin(dispatch.origin)
  const payload = {
    dispatchId: dispatch.dispatchId,
    messageId: dispatch.messageId,
    conversationId: dispatch.conversationId,
    projectId: safeId,
    operatorId: keys.operatorId,
    title: input.title.trim().slice(0, 160),
    text: input.text.trim(),
    at: new Date().toISOString(),
    ...(followUp ? { followUp: true } : {}),
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    ...(wireOrigin ? { origin: wireOrigin } : {}),
  }
  const rawBody = JSON.stringify(payload)
  const timestamp = String(Date.now())
  const signature = signStudioPayload(keys.ingestSecret, timestamp, rawBody)

  // 项目可能先经 SSE 回告，HTTP 回包或超时不能再覆盖已确认的状态，也不能影响随后发出的追问。
  const acknowledged = (identifiers?: Pick<AssistantDispatchRecord, 'triggerId' | 'threadKey'>) => {
    const latest = store.getDispatch(dispatch.dispatchId)
    if (!latest || latest.messageId !== dispatch.messageId || latest.status === 'gone') {
      return { ok: false, message: '当前交接已结束或已有更新请求，请查看会话中的最新状态。' }
    }
    if (latest.status === 'ticket_linked' || latest.status === 'delivered') {
      const confirmed = identifiers ? store.updateDispatch(dispatch.dispatchId, identifiers) : latest
      return { ok: true, dispatch: confirmed, message: '已收到项目 ' + safeId + ' 的工单回告。' }
    }
  }

  try {
    const response = await fetch(`${client.base}/orchestrator/sources/studio/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studio-timestamp': timestamp,
        'x-studio-signature': signature,
        'x-studio-dispatch-id': dispatch.dispatchId,
      },
      body: rawBody,
      signal: AbortSignal.timeout(10_000),
    })
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
    const identifiers = {
      ...(typeof body.triggerId === 'string' ? { triggerId: body.triggerId } : {}),
      ...(typeof body.threadKey === 'string' ? { threadKey: body.threadKey } : {}),
    }
    const confirmed = acknowledged(response.ok ? identifiers : undefined)
    if (confirmed) return confirmed
    if (!response.ok) {
      const issues = Array.isArray(body.issues)
        ? body.issues
            .map((item: any) => `${item?.path || ''}: ${item?.message || ''}`.replace(/^:\s*/, ''))
            .filter(Boolean)
            .join('; ')
        : ''
      const rawErr = `${String(body.error ?? `HTTP ${response.status}`)}${issues ? ` (${issues})` : ''}`
      const errText = redactSecrets(truncateText(rawErr, 360))
      const updated = store.updateDispatch(dispatch.dispatchId, { status: 'failed', error: errText })
      return { ok: false, dispatch: updated, message: `投递到项目 ${safeId} 失败：${errText}` }
    }
    const status = body.status === 'filtered' ? 'filtered' : 'queued'
    const updated = store.updateDispatch(dispatch.dispatchId, {
      status,
      ...identifiers,
      error: undefined,
    })
    if (status === 'filtered') {
      return {
        ok: false,
        dispatch: updated,
        message: `项目 ${safeId} 接收了消息但被来源规则过滤（请检查项目「来源设置 → Studio 助手」是否启用）。`,
      }
    }
    return {
      ok: true,
      dispatch: updated,
      message: `已将任务「${dispatch.title}」交接到项目 ${safeId}（交接单 ${dispatch.dispatchId}），项目完成评估与执行后会回推到此会话。`,
    }
  } catch (error) {
    const confirmed = acknowledged()
    if (confirmed) return confirmed
    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    const rawMsg = error instanceof Error ? error.message : String(error)
    const errText = redactSecrets(truncateText(
      isTimeout
        ? `投递请求超时（项目可能已接单；保留原 messageId=${dispatch.messageId}，可安全幂等重试）`
        : rawMsg,
      300,
    ))
    const updated = store.updateDispatch(dispatch.dispatchId, { status: 'failed', error: errText })
    return { ok: false, dispatch: updated, message: `投递到项目 ${safeId} 时网络异常：${errText}` }
  }
}
