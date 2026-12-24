import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import type {
  AssistantCallbackMeta,
  AssistantDispatchOrigin,
  AssistantDispatchRecord,
} from '../../../shared/assistant.js'
import { SOURCE_BY_ID } from '../../../shared/sources.js'
import { management, readOverlay } from '../../infra/dsh-client.js'
import { PATHS, PORT, RUNTIME, isPortListening } from '../../infra/exec.js'
import { IS_WIN_HOST, WSL_INFO, rtExists, rtMkdir, rtReadText, rtRemoveFileSync, rtWriteText, toHostPath } from '../../infra/runtime.js'
import { setSourceOverlayRow } from '../profile.js'
import { bundledSourceAvailable } from '../sources/availability.js'
import { type AssistantStore, assertSafeId, redactSecrets, truncateText } from './store.js'

const DEFAULT_HOST_ASSISTANT_DIR = join(homedir(), '.superagent-studio', 'assistant')
const MAX_RECEIPTS_PER_DISPATCH = 200
const DEFAULT_OPERATOR_ID = 'studio-owner'
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export interface StudioProjectKeys {
  ingestSecret: string
  callbackToken: string
  operatorId: string
  updatedAt: string
}

export interface DispatchStoreOptions {
  baseDir?: string
  useRuntimeStorage?: boolean
}

export interface StudioDispatchStore {
  getKeys(projectId: string): StudioProjectKeys | null
  getOrCreateKeys(projectId: string): StudioProjectKeys
  listDispatches(filter?: { conversationId?: string; projectId?: string }): AssistantDispatchRecord[]
  getDispatch(dispatchId: string): AssistantDispatchRecord | null
  createDispatch(input: {
    conversationId: string
    projectId: string
    title: string
    text: string
    followupOf?: string
    origin?: AssistantDispatchOrigin
  }): AssistantDispatchRecord
  updateDispatch(dispatchId: string, patch: Partial<AssistantDispatchRecord>): AssistantDispatchRecord
  recordReceipt(
    dispatchId: string,
    receiptId: string,
    patch?: Partial<AssistantDispatchRecord>,
  ): { duplicate: boolean; dispatch: AssistantDispatchRecord }
}

function assertProjectId(projectId: string): string {
  if (!PROJECT_ID_RE.test(projectId) || projectId.includes('..')) {
    throw new Error(`非法的项目 ID：${projectId}`)
  }
  return projectId
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function signStudioPayload(secret: string, timestamp: string, rawBody: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`
}

export function createStudioDispatchStore(options: DispatchStoreOptions = {}): StudioDispatchStore {
  const useRuntime = options.useRuntimeStorage ?? (!IS_WIN_HOST || WSL_INFO.available)
  const baseDir = options.baseDir ?? (useRuntime ? posix.join(PATHS.state, 'assistant') : DEFAULT_HOST_ASSISTANT_DIR)
  const keysFile = useRuntime ? posix.join(baseDir, 'studio-source-keys.json') : join(baseDir, 'studio-source-keys.json')
  const dispatchesFile = useRuntime ? posix.join(baseDir, 'dispatches.json') : join(baseDir, 'dispatches.json')

  const ensureDir = () => {
    if (useRuntime) rtMkdir(baseDir)
    else mkdirSync(baseDir, { recursive: true })
  }

  const readJson = <T>(file: string, fallback: T): T => {
    try {
      const raw = useRuntime
        ? (rtExists(file) ? rtReadText(file) : null)
        : (existsSync(file) ? readFileSync(file, 'utf8') : null)
      if (!raw) return fallback
      return JSON.parse(raw) as T
    } catch {
      return fallback
    }
  }

  const writeJsonAtomic = (file: string, value: unknown): void => {
    ensureDir()
    const content = `${JSON.stringify(value, null, 2)}\n`
    const temp = `${file}.${randomUUID()}.tmp`
    if (useRuntime) {
      try {
        rtWriteText(temp, content, 0o600)
        renameSync(toHostPath(temp), toHostPath(file))
      } finally {
        rtRemoveFileSync(temp)
      }
    } else {
      mkdirSync(dirname(file), { recursive: true })
      try {
        writeFileSync(temp, content, { mode: 0o600 })
        renameSync(temp, file)
      } finally {
        try {
          if (existsSync(temp)) unlinkSync(temp)
        } catch {
          /* ignore */
        }
      }
    }
  }

  const getKeys = (projectId: string): StudioProjectKeys | null => {
    const safe = assertProjectId(projectId)
    const map = readJson<Record<string, StudioProjectKeys>>(keysFile, {})
    return map[safe] ?? null
  }

  const getOrCreateKeys = (projectId: string): StudioProjectKeys => {
    const safe = assertProjectId(projectId)
    const map = readJson<Record<string, StudioProjectKeys>>(keysFile, {})
    const existing = map[safe]
    if (existing?.ingestSecret && existing.callbackToken) return existing
    const next: StudioProjectKeys = {
      ingestSecret: randomBytes(32).toString('base64url'),
      callbackToken: randomBytes(32).toString('base64url'),
      operatorId: DEFAULT_OPERATOR_ID,
      updatedAt: new Date().toISOString(),
    }
    map[safe] = next
    writeJsonAtomic(keysFile, map)
    return next
  }

  const readAllDispatches = (): Record<string, AssistantDispatchRecord> =>
    readJson<Record<string, AssistantDispatchRecord>>(dispatchesFile, {})

  const listDispatches = (filter?: { conversationId?: string; projectId?: string }): AssistantDispatchRecord[] => {
    const all = Object.values(readAllDispatches())
    return all
      .filter((item) => (!filter?.conversationId || item.conversationId === filter.conversationId))
      .filter((item) => (!filter?.projectId || item.projectId === filter.projectId))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  const getDispatch = (dispatchId: string): AssistantDispatchRecord | null => {
    try {
      const safe = assertSafeId(dispatchId, '交接 ID')
      return readAllDispatches()[safe] ?? null
    } catch {
      return null
    }
  }

  const createDispatch: StudioDispatchStore['createDispatch'] = (input) => {
    const now = new Date().toISOString()
    const safeConv = assertSafeId(input.conversationId, '会话 ID')
    const safeProj = assertProjectId(input.projectId)
    const map = readAllDispatches()
    const dispatchId = input.followupOf ? assertSafeId(input.followupOf, '交接 ID') : `disp_${randomUUID().replace(/-/g, '').slice(0, 14)}`
    const existing = map[dispatchId]
    const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 14)}`
    if (existing && input.followupOf) {
      if (existing.projectId !== safeProj || existing.conversationId !== safeConv) {
        throw new Error('追问目标交接 ID 与当前会话或项目不匹配')
      }
      const next: AssistantDispatchRecord = {
        ...existing,
        messageId,
        status: 'queued',
        updatedAt: now,
      }
      map[dispatchId] = next
      writeJsonAtomic(dispatchesFile, map)
      return next
    }
    const record: AssistantDispatchRecord = {
      dispatchId,
      conversationId: safeConv,
      projectId: safeProj,
      messageId,
      title: input.title.trim().slice(0, 160),
      status: 'queued',
      receiptIds: [],
      createdAt: now,
      updatedAt: now,
      ...(input.origin ? { origin: input.origin } : {}),
    }
    map[dispatchId] = record
    writeJsonAtomic(dispatchesFile, map)
    return record
  }

  const updateDispatch = (dispatchId: string, patch: Partial<AssistantDispatchRecord>): AssistantDispatchRecord => {
    const safe = assertSafeId(dispatchId, '交接 ID')
    const map = readAllDispatches()
    const current = map[safe]
    if (!current) throw new Error(`交接记录不存在：${safe}`)
    const next: AssistantDispatchRecord = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    }
    map[safe] = next
    writeJsonAtomic(dispatchesFile, map)
    return next
  }

  const recordReceipt = (
    dispatchId: string,
    receiptId: string,
    patch?: Partial<AssistantDispatchRecord>,
  ): { duplicate: boolean; dispatch: AssistantDispatchRecord } => {
    const safe = assertSafeId(dispatchId, '交接 ID')
    const map = readAllDispatches()
    const current = map[safe]
    if (!current) throw new Error(`交接记录不存在：${safe}`)
    if (current.receiptIds.includes(receiptId)) {
      return { duplicate: true, dispatch: current }
    }
    const receiptIds = [...current.receiptIds, receiptId].slice(-MAX_RECEIPTS_PER_DISPATCH)
    const next: AssistantDispatchRecord = {
      ...current,
      ...(patch ?? {}),
      receiptIds,
      updatedAt: new Date().toISOString(),
    }
    map[safe] = next
    writeJsonAtomic(dispatchesFile, map)
    return { duplicate: false, dispatch: next }
  }

  return {
    getKeys,
    getOrCreateKeys,
    listDispatches,
    getDispatch,
    createDispatch,
    updateDispatch,
    recordReceipt,
  }
}

export const defaultDispatchStore = createStudioDispatchStore()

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
  options: { dispatchStore?: StudioDispatchStore; callbackPort?: number } = {},
): Promise<ProvisionStudioSourceResult> {
  const safeId = assertProjectId(projectId)
  if (!bundledSourceAvailable(RUNTIME, SOURCE_BY_ID.studio)) {
    throw new Error('当前运行时包尚未包含 studio-watch 来源，请先执行 pnpm superagent:build:sync 并重启项目')
  }
  const store = options.dispatchStore ?? defaultDispatchStore
  const keys = store.getOrCreateKeys(safeId)
  const overlayResult = setSourceOverlayRow(safeId, 'studio', true)
  const overlay = readOverlay(safeId)
  const callbackUrl = `http://127.0.0.1:${options.callbackPort ?? PORT}/api/assistant/callbacks/studio-source`

  if (!overlay.port || !isPortListening(overlay.port)) {
    return {
      ok: true,
      projectId: safeId,
      overlayEnabled: true,
      configured: false,
      needsRestart: true,
      message: `已为项目 ${safeId} 启用 Studio 助手来源覆盖层，启动项目后将自动下发签名密钥与回调配置。`,
    }
  }

  const client = await management(overlay.port)
  if (!client) {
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

  const nextConfig = {
    callbackUrl,
    ingestSecret: keys.ingestSecret,
    callbackToken: keys.callbackToken,
    allowedProjectId: safeId,
    acceptFollowups: true,
    timeoutMs: 10_000,
  }
  await putProjectSetting(client, 'source:studio', {
    value: { enabled: true, config: nextConfig },
    revision: Number(studioEntry.revision ?? 0),
  })

  const policyBlock = settings?.blocks?.policy
  const policyValue = structuredClone(policyBlock?.value ?? { rules: [], sources: {} })
  policyValue.sources ??= {}
  const currentStudioPolicy = policyValue.sources.studio ?? { allowed: [], admission: {} }
  const allowedList: { id: string; name?: string }[] = Array.isArray(currentStudioPolicy.allowed)
    ? [...currentStudioPolicy.allowed]
    : []
  if (!allowedList.some((entry) => entry?.id === keys.operatorId)) {
    allowedList.push({ id: keys.operatorId, name: 'Studio 控制台' })
    policyValue.sources.studio = { ...currentStudioPolicy, allowed: allowedList }
    await putProjectSetting(client, 'policy', {
      value: policyValue,
      revision: Number(policyBlock?.revision ?? 0),
    })
  }

  return {
    ok: true,
    projectId: safeId,
    overlayEnabled: true,
    configured: true,
    needsRestart: false,
    message: `项目 ${safeId} 的 Studio 助手来源已启用并完成双向密钥配置。`,
  }
}

export async function disableStudioSourceForProject(
  projectId: string,
): Promise<ProvisionStudioSourceResult> {
  const safeId = assertProjectId(projectId)
  const overlayResult = setSourceOverlayRow(safeId, 'studio', false)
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
  origin?: AssistantDispatchOrigin
  dispatchStore?: StudioDispatchStore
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

  const keys = store.getOrCreateKeys(safeId)
  const hasSecrets = Boolean(studioEntry.secrets?.ingestSecret && studioEntry.secrets?.callbackToken)
  const currentAllowed = settings?.blocks?.policy?.value?.sources?.studio?.allowed ?? []
  const hasOperator = Array.isArray(currentAllowed) && currentAllowed.some((entry: any) => entry?.id === keys.operatorId)
  const expectedCallback = `http://127.0.0.1:${PORT}/api/assistant/callbacks/studio-source`
  if (!studioEntry.value?.enabled || !hasSecrets || !hasOperator || studioEntry.value?.config?.callbackUrl !== expectedCallback) {
    const sync = await provisionStudioSourceForProject(safeId, { dispatchStore: store })
    if (!sync.configured) {
      return {
        ok: false,
        needsRestart: sync.needsRestart,
        message: sync.message,
      }
    }
  }

  const dispatch = store.createDispatch({
    conversationId: input.conversationId,
    projectId: safeId,
    title: input.title,
    text: input.text,
    followupOf: input.followupOf,
    origin: input.origin ?? { kind: 'studio', ref: input.conversationId, userId: keys.operatorId },
  })

  const payload = {
    dispatchId: dispatch.dispatchId,
    messageId: dispatch.messageId,
    conversationId: dispatch.conversationId,
    projectId: safeId,
    operatorId: keys.operatorId,
    title: input.title.trim().slice(0, 160),
    text: input.text.trim(),
    at: new Date().toISOString(),
    ...(input.followupOf ? { followUp: true } : {}),
    ...(dispatch.origin ? { origin: dispatch.origin } : {}),
  }
  const rawBody = JSON.stringify(payload)
  const timestamp = String(Date.now())
  const signature = signStudioPayload(keys.ingestSecret, timestamp, rawBody)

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
    if (!response.ok) {
      const errText = redactSecrets(truncateText(String(body.error ?? `HTTP ${response.status}`), 300))
      const updated = store.updateDispatch(dispatch.dispatchId, { status: 'failed', error: errText })
      return { ok: false, dispatch: updated, message: `投递到项目 ${safeId} 失败：${errText}` }
    }
    const status = body.status === 'filtered' ? 'filtered' : 'queued'
    const updated = store.updateDispatch(dispatch.dispatchId, {
      status,
      triggerId: typeof body.triggerId === 'string' ? body.triggerId : undefined,
      threadKey: typeof body.threadKey === 'string' ? body.threadKey : undefined,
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
    const errText = redactSecrets(truncateText(error instanceof Error ? error.message : String(error), 300))
    const updated = store.updateDispatch(dispatch.dispatchId, { status: 'failed', error: errText })
    return { ok: false, dispatch: updated, message: `投递到项目 ${safeId} 时网络异常：${errText}` }
  }
}

export interface StudioCallbackHandleResult {
  status: number
  body: Record<string, unknown>
}

export type StudioCallbackListener = (
  dispatch: AssistantDispatchRecord,
  info: { projectId: string; ticketId?: string; kind: string; text: string; messageId: string },
) => void | Promise<void>

export function handleStudioSourceCallback(
  authorizationHeader: string | undefined,
  rawPayload: unknown,
  assistantStore: AssistantStore,
  dispatchStore: StudioDispatchStore = defaultDispatchStore,
  onCallback?: StudioCallbackListener,
): StudioCallbackHandleResult {
  const bearer = /^Bearer\s+(.+)$/i.exec(String(authorizationHeader ?? '').trim())?.[1]?.trim() ?? ''
  if (!bearer) return { status: 401, body: { error: 'Missing bearer callback token' } }
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return { status: 400, body: { error: 'Invalid callback payload' } }
  }
  const data = rawPayload as Record<string, unknown>
  const messageId = String(data.messageId ?? '').trim()
  const dispatchId = String(data.dispatchId ?? '').trim()
  const conversationId = String(data.conversationId ?? '').trim()
  const projectId = String(data.projectId ?? '').trim()
  const kind = String(data.kind ?? 'reply').trim() || 'reply'
  const text = truncateText(redactSecrets(String(data.text ?? '').trim()), 16_000)

  if (!messageId || !dispatchId || !conversationId || !projectId || !text) {
    return { status: 400, body: { error: 'Missing required callback fields' } }
  }

  let keys: StudioProjectKeys | null
  try {
    keys = dispatchStore.getKeys(projectId)
  } catch {
    return { status: 400, body: { error: 'Invalid projectId' } }
  }
  if (!keys?.callbackToken || !safeEqual(bearer, keys.callbackToken)) {
    return { status: 403, body: { error: 'Invalid project callback token' } }
  }

  const dispatch = dispatchStore.getDispatch(dispatchId)
  if (!dispatch) {
    return { status: 404, body: { error: 'Dispatch record not found' } }
  }
  if (dispatch.projectId !== projectId || dispatch.conversationId !== conversationId) {
    return { status: 403, body: { error: 'Dispatch ownership mismatch' } }
  }

  const conv = assistantStore.getConversation(conversationId)
  if (!conv) {
    dispatchStore.updateDispatch(dispatchId, { status: 'gone' })
    return { status: 410, body: { error: 'Originating conversation was deleted' } }
  }

  const ticketId = typeof data.ticketId === 'string' && data.ticketId.trim() ? data.ticketId.trim() : undefined
  const reportVersion = typeof data.reportVersion === 'string' && data.reportVersion.trim() ? data.reportVersion.trim() : undefined
  const rawArtifact = data.artifact && typeof data.artifact === 'object' ? (data.artifact as Record<string, unknown>) : undefined
  const artifact = rawArtifact && typeof rawArtifact.id === 'string' && typeof rawArtifact.fileName === 'string'
    ? {
        id: rawArtifact.id,
        fileName: rawArtifact.fileName,
        size: Number(rawArtifact.size) || 0,
        url: typeof rawArtifact.url === 'string' ? rawArtifact.url : '',
      }
    : undefined

  const nextStatus: AssistantDispatchRecord['status'] =
    kind === 'artifact' || (kind === 'reply' && reportVersion)
      ? 'delivered'
      : ticketId
        ? 'ticket_linked'
        : dispatch.status

  const recorded = dispatchStore.recordReceipt(dispatchId, messageId, {
    status: nextStatus,
    ...(ticketId ? { ticketId } : {}),
    lastEventAt: new Date().toISOString(),
  })
  if (recorded.duplicate) {
    return { status: 200, body: { ok: true, duplicate: true } }
  }

  const callback: AssistantCallbackMeta = {
    dispatchId,
    projectId,
    kind,
    ...(ticketId ? { ticketId } : {}),
    ...(reportVersion ? { reportVersion } : {}),
    ...(artifact ? { artifact } : {}),
  }

  assistantStore.appendMessage(conversationId, {
    id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    role: 'assistant',
    text,
    createdAt: new Date().toISOString(),
    callback,
  })
  assistantStore.appendAudit({
    conversationId,
    kind: 'dispatch_callback',
    name: `studio_callback:${kind}`,
    projectId,
    summary: `收到 ${projectId}${ticketId ? ` / ${ticketId}` : ''} 回推（${kind}）：${text.slice(0, 80)}`,
  })

  if (onCallback) {
    void Promise.resolve(onCallback(recorded.dispatch, { projectId, ticketId, kind, text, messageId })).catch((error) => {
      console.error('[assistant-im] 回推消息转发失败：', error instanceof Error ? error.message : error)
    })
  }

  return { status: 200, body: { ok: true } }
}
