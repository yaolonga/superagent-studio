import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildAuthCookie,
  createAccessTokenStore,
  generateAccessToken,
  validateAccessToken,
} from '../src/server/services/access-token.js'

const makeReq = (cookie?: string): IncomingMessage =>
  ({ headers: cookie ? { cookie } : {} }) as unknown as IncomingMessage

describe('Studio 访问密钥管理', () => {
  let dir: string
  let tokenFile: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-token-test-'))
    tokenFile = join(dir, 'state', 'token')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('校验密钥格式并拒绝不安全字符或无效长度', () => {
    expect(validateAccessToken('  my-secret_123!  ')).toBe('my-secret_123!')
    for (const invalid of ['', '12345', 'a'.repeat(129), 'bad token', 'bad;tok', 'bad=tok', 'bad"tok', 'bad,tok', 'bad\\tok', '中文密钥123']) {
      expect(() => validateAccessToken(invalid)).toThrow()
    }
    expect(() => validateAccessToken(123456)).toThrow('字符串')
  })

  it('生成符合规则的默认随机密钥和安全的 HttpOnly Cookie', () => {
    const generated = generateAccessToken()
    expect(generated.length).toBeGreaterThanOrEqual(20)
    expect(validateAccessToken(generated)).toBe(generated)
    const cookie = buildAuthCookie(generated)
    expect(cookie).toContain(`pm-token=${generated}`)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    expect(cookie).toContain('Path=/')
  })

  it('设置自定义密钥后立即生效并写入文件，旧密钥与旧 Cookie 立即失效', () => {
    const initial = generateAccessToken()
    const store = createAccessTokenStore({
      initialToken: initial,
      tokenFile,
      hostFallbackFile: tokenFile,
      envOverride: false,
      useRuntimeStorage: false,
      initialPersisted: false,
    })

    expect(store.describe().source).toBe('ephemeral')
    expect(store.verify(initial)).toBe(true)
    expect(store.isAuthenticated(makeReq(`pm-token=${initial}`))).toBe(true)
    expect(store.isAuthenticated(makeReq('pm-token=wrong'))).toBe(false)

    const updated = store.setCustom('StudioKey-2026!')
    expect(updated.source).toBe('file')
    expect(updated.persisted).toBe(true)
    expect(updated.token).toBe('StudioKey-2026!')
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe('StudioKey-2026!')

    expect(store.verify(initial)).toBe(false)
    expect(store.isAuthenticated(makeReq(`pm-token=${initial}`))).toBe(false)
    expect(store.verify('StudioKey-2026!')).toBe(true)
    expect(store.isAuthenticated(makeReq('foo=1; pm-token=StudioKey-2026!; bar=2'))).toBe(true)
  })

  it('重置密钥生成新的随机密钥并覆盖存储文件', () => {
    const store = createAccessTokenStore({
      initialToken: 'CustomKey-123456',
      tokenFile,
      hostFallbackFile: tokenFile,
      envOverride: false,
      useRuntimeStorage: false,
      initialPersisted: false,
    })
    store.setCustom('CustomKey-123456')

    const reset = store.reset()
    expect(reset.token).not.toBe('CustomKey-123456')
    expect(validateAccessToken(reset.token)).toBe(reset.token)
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe(reset.token)
    expect(store.isAuthenticated(makeReq('pm-token=CustomKey-123456'))).toBe(false)
    expect(store.isAuthenticated(makeReq(`pm-token=${reset.token}`))).toBe(true)
  })

  it('外部 PM_TOKEN 环境变量覆盖时返回 env 来源和告警提示', () => {
    const store = createAccessTokenStore({
      initialToken: 'env-secret-token',
      tokenFile,
      hostFallbackFile: tokenFile,
      envOverride: true,
      useRuntimeStorage: false,
    })
    const initial = store.describe()
    expect(initial.source).toBe('env')
    expect(initial.envOverride).toBe(true)
    expect(initial.warning).toContain('PM_TOKEN')

    const updated = store.setCustom('override-new-123')
    expect(updated.source).toBe('env')
    expect(updated.warning).toContain('PM_TOKEN')
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe('override-new-123')
  })
})
