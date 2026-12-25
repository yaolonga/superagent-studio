import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import type { AssistantDispatchOrigin, AssistantDispatchRecord } from '../../../shared/assistant.js'
import { PATHS } from '../../infra/exec.js'
import { IS_WIN_HOST, WSL_INFO, rtMkdir, rtRemoveFileSync, rtWriteText, toHostPath } from '../../infra/runtime.js'
import { assertSafeId, DEFAULT_HOST_ASSISTANT_DIR, readAssistantMap } from './store.js'

const MAX_RECEIPTS_PER_DISPATCH = 200
const DEFAULT_OPERATOR_ID = 'studio-owner'
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export interface StudioProjectKeys {
  ingestSecret: string
  operatorId: string
  streamEpoch?: string
  lastEventSeq?: number
  pendingInit?: boolean
  updatedAt: string
}

export interface DispatchStoreOptions {
  baseDir?: string
  useRuntimeStorage?: boolean
}

export interface StudioDispatchStore {
  getKeys(projectId: string): StudioProjectKeys | null
  getOrCreateKeys(projectId: string): StudioProjectKeys
  setLastEventSeq(projectId: string, seq: number, epoch?: string): void
  resetStreamCursor(projectId: string, epoch: string): void
  setPendingInit(projectId: string, pending: boolean): void
  listDispatches(filter?: { conversationId?: string; projectId?: string }): AssistantDispatchRecord[]
  getDispatch(dispatchId: string): AssistantDispatchRecord | null
  createDispatch(input: {
    conversationId: string
    projectId: string
    title: string
    text: string
    followupOf?: string
    retryDispatchId?: string
    origin?: AssistantDispatchOrigin
  }): AssistantDispatchRecord
  updateDispatch(dispatchId: string, patch: Partial<AssistantDispatchRecord>): AssistantDispatchRecord
  recordReceipt(
    dispatchId: string,
    receiptId: string,
    patch?: Partial<AssistantDispatchRecord>,
  ): { duplicate: boolean; dispatch: AssistantDispatchRecord }
}

export function assertProjectId(projectId: string): string {
  if (!PROJECT_ID_RE.test(projectId) || projectId.includes('..')) {
    throw new Error(`非法的项目 ID：${projectId}`)
  }
  return projectId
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
    const map = readAssistantMap<StudioProjectKeys>(keysFile, useRuntime)
    return map[safe] ?? null
  }

  const getOrCreateKeys = (projectId: string): StudioProjectKeys => {
    const safe = assertProjectId(projectId)
    const map = readAssistantMap<StudioProjectKeys>(keysFile, useRuntime)
    const existing = map[safe]
    if (existing?.ingestSecret) return existing
    const next: StudioProjectKeys = {
      ingestSecret: randomBytes(32).toString('base64url'),
      operatorId: DEFAULT_OPERATOR_ID,
      lastEventSeq: 0,
      updatedAt: new Date().toISOString(),
    }
    map[safe] = next
    writeJsonAtomic(keysFile, map)
    return next
  }

  const setLastEventSeq = (projectId: string, seq: number, epoch?: string): void => {
    const safe = assertProjectId(projectId)
    const nextSeq = Number.isFinite(seq) && seq >= 0 ? Math.floor(seq) : 0
    const map = readAssistantMap<StudioProjectKeys>(keysFile, useRuntime)
    const existing = map[safe]
    if (!existing) throw new Error('项目签名配置丢失，无法保存游标')
    const epochChanged = Boolean(epoch && epoch !== existing.streamEpoch)
    if (!epochChanged && (existing.lastEventSeq ?? 0) >= nextSeq) return
    map[safe] = {
      ...existing,
      ...(epoch ? { streamEpoch: epoch } : {}),
      lastEventSeq: Math.max(epochChanged ? 0 : (existing.lastEventSeq ?? 0), nextSeq),
      updatedAt: new Date().toISOString(),
    }
    writeJsonAtomic(keysFile, map)
  }

  const resetStreamCursor = (projectId: string, epoch: string): void => {
    const safe = assertProjectId(projectId)
    const map = readAssistantMap<StudioProjectKeys>(keysFile, useRuntime)
    const existing = map[safe]
    if (!existing) return
    map[safe] = {
      ...existing,
      streamEpoch: epoch,
      lastEventSeq: 0,
      updatedAt: new Date().toISOString(),
    }
    writeJsonAtomic(keysFile, map)
  }

  const setPendingInit = (projectId: string, pending: boolean): void => {
    const safe = assertProjectId(projectId)
    const map = readAssistantMap<StudioProjectKeys>(keysFile, useRuntime)
    const existing = map[safe]
    if (!existing || Boolean(existing.pendingInit) === pending) return
    map[safe] = { ...existing, pendingInit: pending, updatedAt: new Date().toISOString() }
    writeJsonAtomic(keysFile, map)
  }

  const readAllDispatches = (): Record<string, AssistantDispatchRecord> =>
    readAssistantMap<AssistantDispatchRecord>(dispatchesFile, useRuntime)

  const listDispatches = (filter?: { conversationId?: string; projectId?: string }): AssistantDispatchRecord[] => {
    const all = Object.values(readAllDispatches())
    return all
      .filter((item) => (!filter?.conversationId || item.conversationId === filter.conversationId))
      .filter((item) => (!filter?.projectId || item.projectId === filter.projectId))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  const getDispatch = (dispatchId: string): AssistantDispatchRecord | null => {
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(dispatchId)) return null
    return readAllDispatches()[dispatchId] ?? null
  }

  const createDispatch: StudioDispatchStore['createDispatch'] = (input) => {
    const now = new Date().toISOString()
    const safeConv = assertSafeId(input.conversationId, '会话 ID')
    const safeProj = assertProjectId(input.projectId)
    const map = readAllDispatches()
    if (input.retryDispatchId) {
      const retryId = assertSafeId(input.retryDispatchId, '交接 ID')
      const target = map[retryId]
      if (!target) throw new Error(`待重试的交接单不存在：${retryId}`)
      if (target.projectId !== safeProj || target.conversationId !== safeConv) {
        throw new Error('重试交接 ID 与当前会话或项目不匹配')
      }
      // 重试保留原 messageId，以便项目侧按幂等键去重，避免网络超时后重复建单。
      const next: AssistantDispatchRecord = { ...target, status: 'queued', error: undefined, updatedAt: now }
      map[retryId] = next
      writeJsonAtomic(dispatchesFile, map)
      return next
    }
    const dispatchId = input.followupOf ? assertSafeId(input.followupOf, '交接 ID') : `disp_${randomUUID().replace(/-/g, '').slice(0, 14)}`
    const existing = map[dispatchId]
    const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 14)}`
    if (input.followupOf) {
      if (!existing) {
        throw new Error(`追问目标交接单不存在：${dispatchId}`)
      }
      if (existing.projectId !== safeProj || existing.conversationId !== safeConv) {
        throw new Error('追问目标交接 ID 与当前会话或项目不匹配')
      }
      const next: AssistantDispatchRecord = {
        ...existing,
        messageId,
        followUp: true,
        triggerId: undefined,
        status: 'queued',
        result: undefined,
        error: undefined,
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
    setLastEventSeq,
    resetStreamCursor,
    setPendingInit,
    listDispatches,
    getDispatch,
    createDispatch,
    updateDispatch,
    recordReceipt,
  }
}

export const defaultDispatchStore = createStudioDispatchStore()
