import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import type {
  AssistantApproval,
  AssistantAuditEntry,
  AssistantConversation,
  AssistantConversationSummary,
  AssistantMessage,
} from '../../../shared/assistant.js'
import { PATHS } from '../../infra/exec.js'
import { IS_WIN_HOST, WSL_INFO, rtExists, rtMkdir, rtReadText, rtRemoveFileSync, rtWriteText, toHostPath } from '../../infra/runtime.js'

const SAFE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/
const MAX_AUDIT_LINES = 500
const APPROVAL_TTL_MS = 30 * 60 * 1000

export const DEFAULT_HOST_ASSISTANT_DIR = join(homedir(), '.superagent-studio', 'assistant')

export function assertSafeId(id: string, label = 'ID'): string {
  if (!SAFE_ID_RE.test(id)) throw new Error(`非法的 ${label}：${id}`)
  return id
}

export function redactSecrets(input: string): string {
  return input
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{12,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/(pm-token=)[^;\s&]+/gi, '$1[REDACTED]')
    .replace(/([?&]token=)[^&\s#]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|app[_-]?secret|client[_-]?secret|password|secret)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1[REDACTED]')
}

export function truncateText(input: string, maxChars = 4000): string {
  if (input.length <= maxChars) return input
  return `${input.slice(0, maxChars)}\n…（已截断，共 ${input.length} 字符）`
}

// 只有文件不存在才代表没有记录。I/O 故障必须保留待重放事件与原文件。
export function readAssistantText(path: string, useRuntime: boolean): string | null {
  try {
    return useRuntime ? rtReadText(path) : readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function readAssistantMap<T>(path: string, useRuntime: boolean): Record<string, T> {
  const raw = readAssistantText(path, useRuntime)
  if (raw === null) return {}
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('助手记录格式异常，请检查存储')
  return value as Record<string, T>
}

export interface AssistantStoreOptions {
  baseDir?: string
  useRuntimeStorage?: boolean
}

export interface AssistantStore {
  listConversations(): AssistantConversationSummary[]
  getConversation(id: string, strict?: boolean): AssistantConversation | null
  createConversation(title?: string, modelKey?: string): AssistantConversation
  saveConversation(conversation: AssistantConversation): AssistantConversation
  deleteConversation(id: string): boolean
  appendMessage(id: string, message: AssistantMessage): AssistantConversation
  truncateMessagesFrom(id: string, messageId: string): AssistantConversation
  findApproval(approvalId: string): { conversation: AssistantConversation; approval: AssistantApproval } | null
  createApproval(
    conversationId: string,
    input: Omit<AssistantApproval, 'id' | 'conversationId' | 'status' | 'createdAt' | 'expiresAt'>,
    options?: { ttlMs?: number },
  ): AssistantApproval
  updateApproval(
    conversationId: string,
    approvalId: string,
    patch: Partial<AssistantApproval>,
  ): AssistantApproval
  appendAudit(entry: Omit<AssistantAuditEntry, 'at'>): void
  listAudit(limit?: number): AssistantAuditEntry[]
}

function summarize(conv: AssistantConversation): AssistantConversationSummary {
  const now = Date.now()
  const pendingApprovals = conv.approvals.filter(
    (item) => item.status === 'pending' && Date.parse(item.expiresAt) > now,
  ).length
  return {
    id: conv.id,
    title: conv.title,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    messageCount: conv.messages.length,
    pendingApprovals,
    ...(conv.modelKey ? { modelKey: conv.modelKey } : {}),
    ...(conv.imBinding ? { imBinding: conv.imBinding } : {}),
  }
}

function expireApprovals(conv: AssistantConversation): boolean {
  const now = Date.now()
  let changed = false
  for (const approval of conv.approvals) {
    if (approval.status === 'pending' && Date.parse(approval.expiresAt) <= now) {
      approval.status = 'expired'
      changed = true
    }
  }
  return changed
}

export function createAssistantStore(options: AssistantStoreOptions = {}): AssistantStore {
  const useRuntime = options.useRuntimeStorage ?? (!IS_WIN_HOST || WSL_INFO.available)
  const baseDir = options.baseDir ?? (useRuntime ? posix.join(PATHS.state, 'assistant') : DEFAULT_HOST_ASSISTANT_DIR)
  const convDir = useRuntime ? posix.join(baseDir, 'conversations') : join(baseDir, 'conversations')
  const auditFile = useRuntime ? posix.join(baseDir, 'audit.jsonl') : join(baseDir, 'audit.jsonl')

  const convPath = (id: string) =>
    useRuntime ? posix.join(convDir, `${assertSafeId(id, '会话 ID')}.json`) : join(convDir, `${assertSafeId(id, '会话 ID')}.json`)

  const ensureDirs = () => {
    if (useRuntime) {
      rtMkdir(convDir)
    } else {
      mkdirSync(convDir, { recursive: true })
    }
  }

  const writeFileAtomic = (target: string, content: string): void => {
    ensureDirs()
    const temp = `${target}.${randomUUID()}.tmp`
    if (useRuntime) {
      try {
        rtWriteText(temp, content, 0o600)
        renameSync(toHostPath(temp), toHostPath(target))
      } finally {
        rtRemoveFileSync(temp)
      }
    } else {
      mkdirSync(dirname(target), { recursive: true })
      try {
        writeFileSync(temp, content, { mode: 0o600 })
        renameSync(temp, target)
      } finally {
        try {
          if (existsSync(temp)) unlinkSync(temp)
        } catch {
          /* ignore */
        }
      }
    }
  }

  const listIds = (): string[] => {
    try {
      const hostDir = useRuntime ? toHostPath(convDir) : convDir
      if (!existsSync(hostDir)) return []
      return readdirSync(hostDir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -5))
        .filter((id) => SAFE_ID_RE.test(id))
    } catch {
      return []
    }
  }

  const getConversation = (id: string, strict = false): AssistantConversation | null => {
    try {
      const raw = readAssistantText(convPath(id), useRuntime)
      if (raw === null) return null
      const parsed = JSON.parse(raw) as AssistantConversation
      if (parsed.id !== id) throw new Error('会话记录与文件名不匹配')
      parsed.messages ??= []
      parsed.approvals ??= []
      if (expireApprovals(parsed)) {
        writeFileAtomic(convPath(parsed.id), `${JSON.stringify(parsed, null, 2)}\n`)
      }
      return parsed
    } catch (error) {
      if (strict) throw error
      return null
    }
  }

  const saveConversation = (conversation: AssistantConversation): AssistantConversation => {
    conversation.updatedAt = new Date().toISOString()
    writeFileAtomic(convPath(conversation.id), `${JSON.stringify(conversation, null, 2)}\n`)
    return conversation
  }

  const listConversations = (): AssistantConversationSummary[] =>
    listIds()
      .map((id) => getConversation(id))
      .filter((item): item is AssistantConversation => item !== null)
      .map(summarize)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

  const createConversation = (title = '新对话', modelKey?: string): AssistantConversation => {
    const now = new Date().toISOString()
    const conv: AssistantConversation = {
      id: `conv_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      title: title.trim().slice(0, 60) || '新对话',
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      pendingApprovals: 0,
      messages: [],
      approvals: [],
      ...(modelKey ? { modelKey } : {}),
    }
    return saveConversation(conv)
  }

  const deleteConversation = (id: string): boolean => {
    const target = convPath(id)
    try {
      if (useRuntime) {
        if (!rtExists(target)) return false
        rtRemoveFileSync(target)
        return true
      }
      if (!existsSync(target)) return false
      unlinkSync(target)
      return true
    } catch {
      return false
    }
  }

  const appendMessage = (id: string, message: AssistantMessage): AssistantConversation => {
    const conv = getConversation(id)
    if (!conv) throw new Error('会话不存在')
    conv.messages.push(message)
    if (conv.title === '新对话' && message.role === 'user' && message.text.trim()) {
      conv.title = message.text.trim().replace(/\s+/g, ' ').slice(0, 28)
    }
    conv.messageCount = conv.messages.length
    return saveConversation(conv)
  }

  const truncateMessagesFrom = (id: string, messageId: string): AssistantConversation => {
    const conv = getConversation(id)
    if (!conv) throw new Error('会话不存在')
    const idx = conv.messages.findIndex((item) => item.id === messageId)
    if (idx >= 0) {
      conv.messages = conv.messages.slice(0, idx)
      conv.messageCount = conv.messages.length
      if (typeof conv.compactedCount === 'number' && conv.compactedCount > idx) {
        conv.compactedCount = idx
      }
      return saveConversation(conv)
    }
    return conv
  }

  const findApproval = (approvalId: string): { conversation: AssistantConversation; approval: AssistantApproval } | null => {
    for (const id of listIds()) {
      const conv = getConversation(id)
      if (!conv) continue
      const approval = conv.approvals.find((item) => item.id === approvalId)
      if (approval) return { conversation: conv, approval }
    }
    return null
  }

  const createApproval = (
    conversationId: string,
    input: Omit<AssistantApproval, 'id' | 'conversationId' | 'status' | 'createdAt' | 'expiresAt'>,
    options?: { ttlMs?: number },
  ): AssistantApproval => {
    const conv = getConversation(conversationId)
    if (!conv) throw new Error('会话不存在')
    const now = Date.now()
    const ttlMs = typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs)
      ? Math.min(180 * 60 * 1000, Math.max(5 * 60 * 1000, Math.round(options.ttlMs)))
      : APPROVAL_TTL_MS
    const approval: AssistantApproval = {
      ...input,
      id: `op_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      conversationId,
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    }
    conv.approvals.push(approval)
    saveConversation(conv)
    return approval
  }

  const updateApproval = (
    conversationId: string,
    approvalId: string,
    patch: Partial<AssistantApproval>,
  ): AssistantApproval => {
    const conv = getConversation(conversationId)
    if (!conv) throw new Error('会话不存在')
    const target = conv.approvals.find((item) => item.id === approvalId)
    if (!target) throw new Error('审批单不存在')
    Object.assign(target, patch)
    saveConversation(conv)
    return target
  }

  const appendAudit = (entry: Omit<AssistantAuditEntry, 'at'>): void => {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      ...entry,
      summary: redactSecrets(truncateText(entry.summary, 400)),
    })
    const existing = readAssistantText(auditFile, useRuntime) ?? ''
    const lines = existing ? existing.split('\n').filter(Boolean) : []
    lines.push(line)
    const kept = lines.slice(-MAX_AUDIT_LINES)
    writeFileAtomic(auditFile, `${kept.join('\n')}\n`)
  }

  const listAudit = (limit = 100): AssistantAuditEntry[] => {
    const raw = readAssistantText(auditFile, useRuntime) ?? ''
    const safeLimit = Math.min(200, Math.max(1, limit))
    return raw
      .split('\n')
      .filter(Boolean)
      .slice(-safeLimit)
      .reverse()
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as AssistantAuditEntry]
        } catch {
          return []
        }
      })
  }

  return {
    listConversations,
    getConversation,
    createConversation,
    saveConversation,
    deleteConversation,
    appendMessage,
    truncateMessagesFrom,
    findApproval,
    createApproval,
    updateApproval,
    appendAudit,
    listAudit,
  }
}
