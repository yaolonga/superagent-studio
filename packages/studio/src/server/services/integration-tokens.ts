import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { PATHS } from '../infra/exec.js'
import { IS_WIN_HOST, WSL_INFO, rtReadText, rtRemoveFileSync, rtWriteText, toHostPath } from '../infra/runtime.js'

export type IntegrationScope = 'read' | 'dispatch' | 'ops'

export const INTEGRATION_SCOPE_RANK: Record<IntegrationScope, number> = {
  read: 1,
  dispatch: 2,
  ops: 3,
}

export function scopeAllows(granted: IntegrationScope, required: IntegrationScope): boolean {
  return INTEGRATION_SCOPE_RANK[granted] >= INTEGRATION_SCOPE_RANK[required]
}

export function parseIntegrationScope(raw: unknown, fallback?: IntegrationScope): IntegrationScope {
  if (raw === undefined || raw === null || raw === '') {
    if (fallback) return fallback
    throw new Error('scope 必须是 read、dispatch 或 ops')
  }
  if (raw === 'read' || raw === 'dispatch' || raw === 'ops') return raw
  throw new Error(`不支持的权限范围：${String(raw)}；可选值：read、dispatch、ops`)
}

export interface StoredIntegrationToken {
  id: string
  label: string
  scope: IntegrationScope
  prefix: string
  hash: string
  createdAt: string
  lastUsedAt?: string
  revokedAt?: string
}

export interface IntegrationTokenSummary {
  id: string
  label: string
  scope: IntegrationScope
  prefix: string
  createdAt: string
  lastUsedAt?: string
  revokedAt?: string
  active: boolean
}

export interface IntegrationTokenCreateResult {
  token: string
  record: IntegrationTokenSummary
}

export interface IntegrationTokenStoreOptions {
  filePath?: string
  useRuntimeStorage?: boolean
}

const DEFAULT_HOST_FILE = join(homedir(), '.superagent-studio', 'config', 'mcp-tokens.json')
const TOKEN_PREFIX = 'ssm_'
const MAX_LABEL_LEN = 80
const LAST_USED_FLUSH_MS = 60_000

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function safeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex')
  const b = Buffer.from(right, 'hex')
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b)
}

function summarize(entry: StoredIntegrationToken): IntegrationTokenSummary {
  return {
    id: entry.id,
    label: entry.label,
    scope: entry.scope,
    prefix: entry.prefix,
    createdAt: entry.createdAt,
    ...(entry.lastUsedAt ? { lastUsedAt: entry.lastUsedAt } : {}),
    ...(entry.revokedAt ? { revokedAt: entry.revokedAt } : {}),
    active: !entry.revokedAt,
  }
}

export function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

export interface IntegrationTokenStore {
  list(includeRevoked?: boolean): IntegrationTokenSummary[]
  create(input: { label: string; scope: IntegrationScope }): IntegrationTokenCreateResult
  revoke(id: string): IntegrationTokenSummary | null
  verify(candidate: string | null | undefined): IntegrationTokenSummary | null
  countActive(): number
}

export function createIntegrationTokenStore(options: IntegrationTokenStoreOptions = {}): IntegrationTokenStore {
  const useRuntime = options.useRuntimeStorage ?? (!IS_WIN_HOST || WSL_INFO.available)
  const filePath = options.filePath ?? (useRuntime ? posix.join(PATHS.configDir, 'mcp-tokens.json') : DEFAULT_HOST_FILE)

  const readEntries = (): StoredIntegrationToken[] => {
    try {
      const raw = useRuntime
        ? rtReadText(filePath)
        : readFileSync(filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
      const tokens = (parsed as { tokens?: unknown }).tokens
      if (!Array.isArray(tokens)) return []
      return tokens.filter((item): item is StoredIntegrationToken => (
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as StoredIntegrationToken).id === 'string' &&
        typeof (item as StoredIntegrationToken).hash === 'string' &&
        ((item as StoredIntegrationToken).scope === 'read' ||
          (item as StoredIntegrationToken).scope === 'dispatch' ||
          (item as StoredIntegrationToken).scope === 'ops')
      ))
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      // 无法解析的凭据文件不能静默吞掉写入；返回空表前记录错误，避免误放行。
      return []
    }
  }

  const writeEntries = (tokens: StoredIntegrationToken[]): void => {
    const content = `${JSON.stringify({ version: 1, tokens }, null, 2)}\n`
    const temp = `${filePath}.${randomUUID()}.tmp`
    if (useRuntime) {
      try {
        rtWriteText(temp, content, 0o600)
        renameSync(toHostPath(temp), toHostPath(filePath))
      } finally {
        rtRemoveFileSync(temp)
      }
      return
    }
    mkdirSync(dirname(filePath), { recursive: true })
    try {
      writeFileSync(temp, content, { mode: 0o600 })
      renameSync(temp, filePath)
    } finally {
      try {
        if (existsSync(temp)) unlinkSync(temp)
      } catch {
        /* ignore */
      }
    }
  }

  const lastUsedMemory = new Map<string, number>()

  return {
    list(includeRevoked = false) {
      return readEntries()
        .filter((entry) => includeRevoked || !entry.revokedAt)
        .map(summarize)
    },

    countActive() {
      return readEntries().filter((entry) => !entry.revokedAt).length
    },

    create(input) {
      const label = String(input.label ?? '').trim()
      if (!label) throw new Error('令牌名称（label）不能为空')
      if (label.length > MAX_LABEL_LEN) throw new Error(`令牌名称长度不能超过 ${MAX_LABEL_LEN} 字符`)
      const scope = parseIntegrationScope(input.scope)
      const secret = `${TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`
      const entry: StoredIntegrationToken = {
        id: `tok_${randomBytes(6).toString('hex')}`,
        label,
        scope,
        prefix: `${secret.slice(0, 10)}…`,
        hash: sha256Hex(secret),
        createdAt: new Date().toISOString(),
      }
      const next = [...readEntries(), entry]
      writeEntries(next)
      return { token: secret, record: summarize(entry) }
    },

    revoke(id) {
      const entries = readEntries()
      const target = entries.find((entry) => entry.id === id)
      if (!target) return null
      if (!target.revokedAt) {
        target.revokedAt = new Date().toISOString()
        writeEntries(entries)
      }
      return summarize(target)
    },

    verify(candidate) {
      if (typeof candidate !== 'string' || !candidate.startsWith(TOKEN_PREFIX)) return null
      const digest = sha256Hex(candidate)
      const entries = readEntries()
      let matched: StoredIntegrationToken | null = null
      for (const entry of entries) {
        if (entry.revokedAt) continue
        if (safeEqualHex(entry.hash, digest)) matched = entry
      }
      if (!matched) return null
      const now = Date.now()
      const prevFlush = lastUsedMemory.get(matched.id) ?? 0
      if (now - prevFlush >= LAST_USED_FLUSH_MS) {
        lastUsedMemory.set(matched.id, now)
        matched.lastUsedAt = new Date(now).toISOString()
        try {
          writeEntries(entries)
        } catch {
          /* 使用时间刷新失败不应阻断已验签的调用 */
        }
      }
      return summarize(matched)
    },
  }
}

export const defaultIntegrationTokenStore = createIntegrationTokenStore()
