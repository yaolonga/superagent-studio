import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { StudioAccessTokenResponse } from '../../shared/types.js'
import { IS_WIN_HOST, WSL_INFO, rtRemoveFileSync, rtWriteText, toHostPath } from '../infra/runtime.js'

const MIN_TOKEN_LENGTH = 6
const MAX_TOKEN_LENGTH = 128
const COOKIE_VALUE_RE = /^[\x21-\x7E]+$/
const FORBIDDEN_COOKIE_CHARS = /[;=,"\\]/

export const DEFAULT_HOST_TOKEN_FILE = join(homedir(), '.superagent-studio', 'token')

export function generateAccessToken(): string {
  return randomBytes(18).toString('base64url')
}

export function validateAccessToken(input: unknown): string {
  if (typeof input !== 'string') throw new Error('访问密钥必须是字符串')
  const trimmed = input.trim()
  if (trimmed.length < MIN_TOKEN_LENGTH) {
    throw new Error(`访问密钥长度至少为 ${MIN_TOKEN_LENGTH} 位`)
  }
  if (trimmed.length > MAX_TOKEN_LENGTH) {
    throw new Error(`访问密钥长度不能超过 ${MAX_TOKEN_LENGTH} 位`)
  }
  if (!COOKIE_VALUE_RE.test(trimmed) || FORBIDDEN_COOKIE_CHARS.test(trimmed)) {
    throw new Error('访问密钥仅支持不含空格、分号、等号、引号、逗号或反斜杠的可打印字符')
  }
  return trimmed
}

export function buildAuthCookie(token: string): string {
  return `pm-token=${token}; Path=/; HttpOnly; SameSite=Strict`
}

export interface AccessTokenStoreOptions {
  initialToken: string
  tokenFile: string
  hostFallbackFile?: string
  envOverride: boolean
  useRuntimeStorage?: boolean
  initialPersisted?: boolean
}

export interface AccessTokenStore {
  get(): string
  verify(candidate: string | null | undefined): boolean
  isAuthenticated(req: IncomingMessage, options?: { allowBearer?: boolean }): boolean
  describe(): StudioAccessTokenResponse
  setCustom(rawToken: unknown): StudioAccessTokenResponse
  reset(): StudioAccessTokenResponse
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function persistRuntimeToken(target: string, token: string): void {
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    rtWriteText(temporary, `${token}\n`, 0o600)
    renameSync(toHostPath(temporary), toHostPath(target))
  } finally {
    rtRemoveFileSync(temporary)
  }
}

function persistHostToken(target: string, token: string): void {
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${token}\n`, { mode: 0o600 })
    renameSync(temporary, target)
  } finally {
    try {
      if (existsSync(temporary)) unlinkSync(temporary)
    } catch {
      /* ignore cleanup error */
    }
  }
}

export function createAccessTokenStore(options: AccessTokenStoreOptions): AccessTokenStore {
  const useRuntime = options.useRuntimeStorage ?? (!IS_WIN_HOST || WSL_INFO.available)
  const targetFile = useRuntime ? options.tokenFile : (options.hostFallbackFile ?? DEFAULT_HOST_TOKEN_FILE)
  let current = options.initialToken
  let persisted = options.initialPersisted ?? (
    options.envOverride
      ? false
      : useRuntime
        ? existsSync(toHostPath(targetFile))
        : existsSync(targetFile)
  )

  const writeToken = (next: string): void => {
    try {
      if (useRuntime) persistRuntimeToken(targetFile, next)
      else persistHostToken(targetFile, next)
      persisted = true
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`无法保存访问密钥到 ${targetFile}：${detail}`)
    }
  }

  const readStoredMatches = (): boolean => {
    try {
      const file = useRuntime ? toHostPath(targetFile) : targetFile
      if (!existsSync(file)) return false
      return safeEqual(readFileSync(file, 'utf8').trim(), current)
    } catch {
      return false
    }
  }

  const describe = (): StudioAccessTokenResponse => {
    const source: StudioAccessTokenResponse['source'] = options.envOverride
      ? 'env'
      : persisted
        ? 'file'
        : 'ephemeral'
    const warning = options.envOverride
      ? readStoredMatches()
        ? '当前启动使用了外部 PM_TOKEN 环境变量，页面修改仅对本次进程与已写入文件生效；下次重启请移除 PM_TOKEN 环境变量以免被覆盖。'
        : '当前启动使用了外部 PM_TOKEN 环境变量覆盖文件密钥；如需以页面设置的密钥为准，请移除 PM_TOKEN 后重启 Studio。'
      : !persisted
        ? '当前运行目录尚未保存密钥文件，本次进程使用临时密钥；设置或重置密钥时会尝试持久化保存。'
        : undefined
    return {
      token: current,
      source,
      filePath: targetFile,
      envOverride: options.envOverride,
      persisted,
      ...(warning ? { warning } : {}),
    }
  }

  const apply = (next: string): StudioAccessTokenResponse => {
    writeToken(next)
    current = next
    return describe()
  }

  return {
    get: () => current,
    verify: (candidate) => typeof candidate === 'string' && candidate.length > 0 && safeEqual(candidate, current),
    isAuthenticated: (req, authOptions) => {
      const header = req.headers.cookie ?? ''
      for (const part of header.split(';')) {
        const eq = part.indexOf('=')
        if (eq === -1) continue
        if (part.slice(0, eq).trim() !== 'pm-token') continue
        const value = part.slice(eq + 1).trim()
        if (value.length > 0 && safeEqual(value, current)) return true
      }
      if (authOptions?.allowBearer) {
        const auth = req.headers.authorization ?? ''
        const match = /^Bearer\s+(\S+)$/i.exec(auth.trim())
        if (match && match[1] && safeEqual(match[1], current)) return true
      }
      return false
    },
    describe,
    setCustom: (rawToken) => apply(validateAccessToken(rawToken)),
    reset: () => apply(generateAccessToken()),
  }
}
