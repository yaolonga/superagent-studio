import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import type {
  AssistantAlertSubscriptions,
  AssistantImAgentDefaults,
  AssistantImConfig,
  AssistantImFeishuConfig,
  AssistantImKind,
  AssistantThinkingLevel,
} from '../../../../shared/assistant.js'
import { listDir, readOverlay, readProject } from '../../../infra/dsh-client.js'
import { PATHS, PROJECTS } from '../../../infra/exec.js'
import { IS_WIN_HOST, WSL_INFO, rtExists, rtMkdir, rtReadText, rtRemoveFileSync, rtWriteText, toHostPath } from '../../../infra/runtime.js'

const DEFAULT_HOST_ASSISTANT_DIR = join(homedir(), '.superagent-studio', 'assistant')
const IDENTITY_REF_RE = /^[A-Za-z0-9._-]{1,64}$/
const THINKING_LEVELS = new Set<AssistantThinkingLevel>(['off', 'low', 'medium', 'high'])

export interface ImChatBinding {
  kind: AssistantImKind
  chatId: string
  conversationId: string
  lastMessageId?: string
  lastUserId?: string
  direct: boolean
  updatedAt: string
}

export interface ImConfigConflict {
  kind: AssistantImKind
  projectId: string
  detail: string
}

export interface ImConfigStoreOptions {
  baseDir?: string
  useRuntimeStorage?: boolean
}

export interface AssistantImConfigStore {
  readConfig(): AssistantImConfig
  saveConfig(input: unknown): AssistantImConfig
  getBinding(kind: AssistantImKind, chatId: string): ImChatBinding | null
  saveBinding(binding: Omit<ImChatBinding, 'updatedAt'>): ImChatBinding
  deleteBinding(kind: AssistantImKind, chatId: string): boolean
  listBindings(kind?: AssistantImKind): ImChatBinding[]
  countBindings(kind: AssistantImKind): number
}

const CONTEXT_WINDOW_MIN = 8_192
const CONTEXT_WINDOW_MAX = 1_000_000

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = Number(raw)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.round(num)))
}

export function defaultImAgentDefaults(): AssistantImAgentDefaults {
  return {
    thinkingLevel: 'off',
    contextWindow: 128_000,
    autoCompact: true,
    maxReplyChars: 3_800,
    slashCommandsEnabled: true,
    allowRemoteApproval: true,
    approvalTtlMinutes: 30,
    processingHintSeconds: 5,
    rateLimitPerMinute: 20,
    callbackEvents: {
      completed: true,
      failed: true,
      waiting: true,
    },
  }
}

export function defaultImConfig(): AssistantImConfig {
  return {
    defaults: defaultImAgentDefaults(),
    feishu: {
      enabled: false,
      identityRef: 'default',
      allowUsers: [],
      allowChats: [],
      directMessages: true,
      requireMention: true,
    },
  }
}

function normalizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const val = String(item ?? '').trim()
    if (!val || val.length > 128 || /[\s,;'"\\]/.test(val) || seen.has(val)) continue
    seen.add(val)
    out.push(val)
    if (out.length >= 200) break
  }
  return out
}

export function normalizeImAgentDefaults(raw: unknown): AssistantImAgentDefaults {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const base = defaultImAgentDefaults()
  const modelKeyRaw = typeof src.modelKey === 'string' && src.modelKey.trim() ? src.modelKey.trim().slice(0, 180) : undefined
  const thinkingRaw = typeof src.thinkingLevel === 'string' && THINKING_LEVELS.has(src.thinkingLevel as AssistantThinkingLevel)
    ? (src.thinkingLevel as AssistantThinkingLevel)
    : base.thinkingLevel
  const addonRaw = typeof src.systemPromptAddon === 'string' && src.systemPromptAddon.trim()
    ? src.systemPromptAddon.trim().slice(0, 1_500)
    : undefined
  const cbSrc = src.callbackEvents && typeof src.callbackEvents === 'object' && !Array.isArray(src.callbackEvents)
    ? (src.callbackEvents as Record<string, unknown>)
    : {}
  return {
    ...(modelKeyRaw ? { modelKey: modelKeyRaw } : {}),
    thinkingLevel: thinkingRaw,
    contextWindow: clampInt(src.contextWindow, base.contextWindow, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX),
    autoCompact: src.autoCompact !== false,
    maxReplyChars: clampInt(src.maxReplyChars, base.maxReplyChars, 500, 12_000),
    ...(addonRaw ? { systemPromptAddon: addonRaw } : {}),
    slashCommandsEnabled: src.slashCommandsEnabled !== false,
    allowRemoteApproval: src.allowRemoteApproval !== false,
    approvalTtlMinutes: clampInt(src.approvalTtlMinutes, base.approvalTtlMinutes, 5, 180),
    processingHintSeconds: clampInt(src.processingHintSeconds, base.processingHintSeconds, 0, 60),
    rateLimitPerMinute: clampInt(src.rateLimitPerMinute, base.rateLimitPerMinute, 0, 120),
    callbackEvents: {
      completed: cbSrc.completed !== false,
      failed: cbSrc.failed !== false,
      waiting: cbSrc.waiting !== false,
    },
  }
}

export function normalizeImFeishuConfig(raw: unknown): AssistantImFeishuConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const identityRefRaw = String(src.identityRef ?? 'default').trim() || 'default'
  if (!IDENTITY_REF_RE.test(identityRefRaw)) {
    throw new Error(`非法的飞书身份标识：${identityRefRaw}`)
  }
  const thinkingRaw = typeof src.thinkingLevel === 'string' ? src.thinkingLevel : undefined
  const modelKeyRaw = typeof src.modelKey === 'string' && src.modelKey.trim() ? src.modelKey.trim().slice(0, 180) : undefined
  const contextRaw = src.contextWindow !== undefined && src.contextWindow !== null && src.contextWindow !== ''
    ? clampInt(src.contextWindow, 128_000, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX)
    : undefined
  const autoCompactRaw = typeof src.autoCompact === 'boolean' ? src.autoCompact : undefined
  const addonRaw = typeof src.systemPromptAddon === 'string' && src.systemPromptAddon.trim()
    ? src.systemPromptAddon.trim().slice(0, 1_500)
    : undefined
  return {
    enabled: Boolean(src.enabled),
    identityRef: identityRefRaw,
    allowUsers: normalizeIdList(src.allowUsers),
    allowChats: normalizeIdList(src.allowChats),
    directMessages: src.directMessages !== false,
    requireMention: src.requireMention !== false,
    ...(modelKeyRaw ? { modelKey: modelKeyRaw } : {}),
    ...(thinkingRaw && THINKING_LEVELS.has(thinkingRaw as AssistantThinkingLevel)
      ? { thinkingLevel: thinkingRaw as AssistantThinkingLevel }
      : {}),
    ...(contextRaw !== undefined ? { contextWindow: contextRaw } : {}),
    ...(autoCompactRaw !== undefined ? { autoCompact: autoCompactRaw } : {}),
    ...(addonRaw ? { systemPromptAddon: addonRaw } : {}),
  }
}

export function normalizeAlertSubscriptions(raw: unknown): AssistantAlertSubscriptions {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const rawProjects = src.projectChats && typeof src.projectChats === 'object' && !Array.isArray(src.projectChats)
    ? (src.projectChats as Record<string, unknown>)
    : {}
  const projectChats: Record<string, string[]> = {}
  for (const [projectId, list] of Object.entries(rawProjects)) {
    const safeProj = projectId.trim()
    if (!safeProj) continue
    const normalized = normalizeIdList(list)
    if (normalized.length) projectChats[safeProj] = normalized
  }
  return {
    globalChats: normalizeIdList(src.globalChats),
    projectChats,
  }
}

export function normalizeImConfig(raw: unknown): AssistantImConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    defaults: normalizeImAgentDefaults(src.defaults),
    feishu: normalizeImFeishuConfig(src.feishu),
    alertSubscriptions: normalizeAlertSubscriptions(src.alertSubscriptions),
  }
}

export function createAssistantImConfigStore(options: ImConfigStoreOptions = {}): AssistantImConfigStore {
  const useRuntime = options.useRuntimeStorage ?? (!IS_WIN_HOST || WSL_INFO.available)
  const baseDir = options.baseDir ?? (useRuntime ? posix.join(PATHS.state, 'assistant') : DEFAULT_HOST_ASSISTANT_DIR)
  const configFile = useRuntime ? posix.join(baseDir, 'im-config.json') : join(baseDir, 'im-config.json')
  const bindingsFile = useRuntime ? posix.join(baseDir, 'im-bindings.json') : join(baseDir, 'im-bindings.json')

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

  const readAllBindings = (): Record<string, ImChatBinding> =>
    readJson<Record<string, ImChatBinding>>(bindingsFile, {})

  const readConfig = (): AssistantImConfig => {
    const raw = readJson<unknown>(configFile, null)
    if (!raw) return defaultImConfig()
    try {
      return normalizeImConfig(raw)
    } catch {
      return defaultImConfig()
    }
  }

  const saveConfig = (input: unknown): AssistantImConfig => {
    const normalized = normalizeImConfig(input)
    writeJsonAtomic(configFile, normalized)
    return normalized
  }

  const getBinding = (kind: AssistantImKind, chatId: string): ImChatBinding | null => {
    const key = `${kind}:${chatId}`
    return readAllBindings()[key] ?? null
  }

  const saveBinding = (binding: Omit<ImChatBinding, 'updatedAt'>): ImChatBinding => {
    const key = `${binding.kind}:${binding.chatId}`
    const map = readAllBindings()
    const next: ImChatBinding = { ...binding, updatedAt: new Date().toISOString() }
    map[key] = next
    writeJsonAtomic(bindingsFile, map)
    return next
  }

  const deleteBinding = (kind: AssistantImKind, chatId: string): boolean => {
    const key = `${kind}:${chatId}`
    const map = readAllBindings()
    if (!(key in map)) return false
    delete map[key]
    writeJsonAtomic(bindingsFile, map)
    return true
  }

  const listBindings = (kind?: AssistantImKind): ImChatBinding[] =>
    Object.values(readAllBindings())
      .filter((item) => (!kind || item.kind === kind))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

  const countBindings = (kind: AssistantImKind): number =>
    Object.values(readAllBindings()).filter((item) => item.kind === kind).length

  return {
    readConfig,
    saveConfig,
    getBinding,
    saveBinding,
    deleteBinding,
    listBindings,
    countBindings,
  }
}

export function checkImIdentityConflict(
  config: AssistantImFeishuConfig,
  entries?: Array<{
    projectId: string
    feishuEnabled: boolean
    identityRef: string
    directMessages: boolean
    chatIds: string[]
    broad: boolean
  }>,
): ImConfigConflict[] {
  if (!config.enabled) return []
  const list = entries ?? readProjectFeishuEntries()
  const conflicts: ImConfigConflict[] = []
  const targetId = config.identityRef || 'default'

  for (const proj of list) {
    if (!proj.feishuEnabled) continue
    if ((proj.identityRef || 'default') !== targetId) continue
    if (config.directMessages && proj.directMessages) {
      conflicts.push({
        kind: 'feishu',
        projectId: proj.projectId,
        detail: `项目 ${proj.projectId} 已使用同一飞书机器人（${targetId}）并开启了私聊，建议为全局助手新建独立机器人身份。`,
      })
      continue
    }
    const overlap = config.allowChats.filter((id) => proj.chatIds.includes(id))
    if (overlap.length) {
      conflicts.push({
        kind: 'feishu',
        projectId: proj.projectId,
        detail: `项目 ${proj.projectId} 已监听同一机器人（${targetId}）的群聊：${overlap.join('、')}。`,
      })
    } else if (proj.broad && config.allowChats.length) {
      conflicts.push({
        kind: 'feishu',
        projectId: proj.projectId,
        detail: `项目 ${proj.projectId} 已对该机器人（${targetId}）开启全部提及群聊监听，可能与全局助手冲突。`,
      })
    } else {
      conflicts.push({
        kind: 'feishu',
        projectId: proj.projectId,
        detail: `项目 ${proj.projectId} 正在使用同一飞书机器人（${targetId}）；同一机器人长连接可能竞争消息，建议使用独立机器人。`,
      })
    }
  }
  return conflicts
}

function readProjectFeishuEntries() {
  try {
    return listDir(PROJECTS)
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const overlay = readOverlay(entry.name)
        const project = readProject(entry.name)
        const feishu = project.feishu
        return {
          projectId: entry.name,
          feishuEnabled: Boolean(overlay.sources?.feishu ?? overlay.feishu ?? feishu),
          identityRef: feishu?.identityRef || 'default',
          directMessages: Boolean(feishu?.directMessages),
          chatIds: (feishu?.chats ?? []).map((c) => c.chatId),
          broad: feishu?.otherChats === 'mentions',
        }
      })
  } catch {
    return []
  }
}
