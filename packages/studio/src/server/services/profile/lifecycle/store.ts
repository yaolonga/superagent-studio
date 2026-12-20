import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { hostname } from 'node:os'
import type { LifecycleIdentity, LifecycleRecord } from './types.js'

interface LifecycleDocument {
  version: 1
  revision: number
  profiles: Record<string, LifecycleRecord>
}

export interface ProfileLifecycleStoreOptions {
  /** Windows 调用方通过 RuntimeAdapter 映射路径；本模块不加载真实运行环境。 */
  toHostPath?: (path: string) => string
  ensureDir?: (runtimePath: string) => void
  writeText?: (runtimePath: string, text: string) => void
  applyPermissions?: (runtimePath: string, mode: number) => void
  now?: () => Date
  isProcessAlive?: (pid: number) => boolean
  replaceFile?: (temporary: string, target: string) => void
}

const MAX_BYTES = 4 * 1024 * 1024
const EMPTY_LOCK_GRACE_MS = 30_000
const OWNER_NAME = /^owner-([a-f0-9]{16})-([1-9]\d*)-([a-f0-9-]{36})\.json$/
const LOCK_NAMESPACE = createHash('sha256').update(`${process.platform}:${hostname()}`).digest('hex').slice(0, 16)
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key)
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const hasOnlyKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key))
const hasRequiredKeys = (value: Record<string, unknown>, keys: string[]) => keys.every((key) => hasOwn(value, key))
const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const isDesired = (value: unknown): value is LifecycleRecord['desired'] =>
  value === 'running' || value === 'stopped'
const isPosixPath = (value: unknown): value is string =>
  typeof value === 'string' && posix.isAbsolute(value) && !/[\\\x00-\x1f]/.test(value) && posix.normalize(value) === value

function assertProfile(profile: unknown): asserts profile is string {
  if (
    typeof profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile) ||
    profile.includes('..') || ['__proto__', 'constructor', 'prototype'].includes(profile)
  ) throw new Error('生命周期记录的 Profile 名不合法')
}

export function assertIdentity(value: unknown): asserts value is LifecycleIdentity {
  const keys = ['profile', 'runtimeRoot', 'projectCreatedAt', 'stateDir', 'port']
  if (!isObject(value) || !hasOnlyKeys(value, keys) || !hasRequiredKeys(value, keys)) {
    throw new Error('生命周期记录的实例身份不合法')
  }
  assertProfile(value.profile)
  if (
    !isPosixPath(value.runtimeRoot) || !isPosixPath(value.stateDir) ||
    !(value.projectCreatedAt === null || typeof value.projectCreatedAt === 'string') ||
    !Number.isInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65535
  ) throw new Error('生命周期记录的实例身份不合法')
}

export function sameIdentity(left: LifecycleIdentity, right: LifecycleIdentity): boolean {
  return left.profile === right.profile && left.runtimeRoot === right.runtimeRoot &&
    left.projectCreatedAt === right.projectCreatedAt && left.stateDir === right.stateDir && left.port === right.port
}

function validateDocument(value: unknown): LifecycleDocument {
  if (
    !isObject(value) || !hasOnlyKeys(value, ['version', 'revision', 'profiles']) || value.version !== 1 ||
    !hasRequiredKeys(value, ['version', 'revision', 'profiles']) || !isRevision(value.revision) || !isObject(value.profiles)
  ) throw new Error('状态文件格式或版本不受支持')
  const profiles: Record<string, LifecycleRecord> = Object.create(null)
  for (const [profile, record] of Object.entries(value.profiles)) {
    assertProfile(profile)
    if (
      !isObject(record) || !hasOnlyKeys(record, ['identity', 'desired', 'revision', 'updatedAt', 'lastError']) ||
      !hasRequiredKeys(record, ['identity', 'desired', 'revision', 'updatedAt']) ||
      !isDesired(record.desired) || !isRevision(record.revision) || record.revision === 0 ||
      record.revision > value.revision || typeof record.updatedAt !== 'string' ||
      !Number.isFinite(Date.parse(record.updatedAt)) ||
      (hasOwn(record, 'lastError') && record.lastError !== null && typeof record.lastError !== 'string')
    ) throw new Error(`Profile ${profile} 的状态格式不合法`)
    assertIdentity(record.identity)
    if (record.identity.profile !== profile) throw new Error('Profile 键与实例身份不一致')
    profiles[profile] = structuredClone(record) as unknown as LifecycleRecord
  }
  return { version: 1, revision: value.revision, profiles }
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    // 无权探测也按存活处理，避免夺走其他用户进程的锁。
    return error?.code !== 'ESRCH'
  }
}

/** 生命周期意图和巡检证据分文件保存，共用权限、独占写锁与原子替换。 */
export function createAtomicProfileFile<Document>(
  filePath: string, options: ProfileLifecycleStoreOptions, validate: (value: unknown) => Document,
  empty: () => Document,
) {
  if (!isPosixPath(filePath)) throw new Error('生命周期状态文件必须使用规范的 POSIX 绝对路径')
  const target = (options.toHostPath ?? ((path: string) => path))(filePath)
  const parent = dirname(target)
  const lockDirectory = `${target}.lock`
  const now = options.now ?? (() => new Date())
  const alive = options.isProcessAlive ?? processAlive
  const busy = () => new Error('Profile 生命周期状态正在由其他操作写入，请稍后重试')
  const inspect = (path: string) => {
    try { return lstatSync(path) }
    catch (error: any) { if (error?.code === 'ENOENT') return null; throw error }
  }
  const assertPaths = () => {
    const directory = inspect(parent)
    if (directory && (!directory.isDirectory() || directory.isSymbolicLink())) {
      throw new Error('生命周期状态目录必须是普通目录')
    }
    const file = inspect(target)
    if (file && (!file.isFile() || file.isSymbolicLink())) throw new Error('生命周期状态文件必须是普通文件')
  }
  const readDocument = (): Document => {
    assertPaths()
    try {
      if ((inspect(target)?.size ?? 0) > MAX_BYTES) throw new Error('状态文件超过大小限制')
      return validate(JSON.parse(readFileSync(target, 'utf8')))
    } catch (error: any) {
      if (error?.code === 'ENOENT') return empty()
      throw new Error(`Profile 生命周期状态文件损坏，已保留原文件：${String(error?.message ?? error)}`)
    }
  }
  const unlinkIfPresent = (path: string) => {
    try { unlinkSync(path) }
    catch (error: any) { if (error?.code !== 'ENOENT') throw error }
  }
  const removeEmptyLock = () => {
    try { rmdirSync(lockDirectory); return true }
    catch (error: any) {
      if (error?.code === 'ENOENT') return true
      if (['ENOTEMPTY', 'EEXIST'].includes(error?.code)) return false
      throw error
    }
  }
  const reclaimLock = (): boolean => {
    const info = inspect(lockDirectory)
    if (!info) return true
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('生命周期写锁格式不合法，请检查状态目录')
    let owners: string[]
    try { owners = readdirSync(lockDirectory) }
    catch (error: any) { if (error?.code === 'ENOENT') return true; throw error }
    // 进程可能在建目录后、落下 owner 前退出；空锁先留出初始化宽限期。
    if (owners.length === 0) return now().getTime() - info.mtimeMs >= EMPTY_LOCK_GRACE_MS && removeEmptyLock()
    const parsed = owners.map((name) => {
      const parts = OWNER_NAME.exec(name)
      return { name, namespace: parts?.[1], pid: Number(parts?.[2]) }
    })
    // Windows 宿主与 WSL 原生进程可能共享状态目录，但 PID 不属于同一命名空间。
    if (parsed.some((owner) => owner.namespace !== LOCK_NAMESPACE ||
      !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || alive(owner.pid))) return false
    // 只删除已确认死亡的唯一 owner 文件名。并发回收者不会误删新持有者的文件。
    for (const owner of parsed) unlinkIfPresent(join(lockDirectory, owner.name))
    return removeEmptyLock()
  }
  const acquireLock = (): (() => void) => {
    assertPaths()
    options.ensureDir?.(posix.dirname(filePath))
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    options.applyPermissions?.(posix.dirname(filePath), 0o700)
    let acquired = false
    for (let attempt = 0; attempt < 3; attempt++) {
      try { mkdirSync(lockDirectory, { mode: 0o700 }); acquired = true; break }
      catch (error: any) {
        if (error?.code !== 'EEXIST') throw error
        if (!reclaimLock()) throw busy()
      }
    }
    if (!acquired) throw busy()
    const ownerName = `owner-${LOCK_NAMESPACE}-${process.pid}-${randomUUID()}.json`
    const ownerPath = join(lockDirectory, ownerName)
    const release = () => {
      unlinkIfPresent(ownerPath)
      removeEmptyLock()
    }
    try {
      // 独占建锁后允许 RuntimeAdapter 修正 WSL UID/权限，不改变锁的独占创建边界。
      options.ensureDir?.(`${filePath}.lock`)
      options.applyPermissions?.(`${filePath}.lock`, 0o700)
      const text = JSON.stringify({ pid: process.pid, at: now().toISOString() })
      writeFileSync(ownerPath, text, { flag: 'wx', mode: 0o600 })
      options.writeText?.(posix.join(`${filePath}.lock`, ownerName), text)
      options.applyPermissions?.(posix.join(`${filePath}.lock`, ownerName), 0o600)
      const owners = readdirSync(lockDirectory)
      if (owners.length !== 1 || owners[0] !== ownerName) throw busy()
      return release
    } catch (error) {
      release()
      throw error
    }
  }
  const atomicWrite = (document: Document) => {
    assertPaths()
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      const text = `${JSON.stringify(document, null, 2)}\n`
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('生命周期状态超过大小限制，未写入状态')
      const descriptor = openSync(temporary, 'wx', 0o600)
      try { writeFileSync(descriptor, text) }
      finally { closeSync(descriptor) }
      // rtWriteText 可在原子替换前将临时文件交给正确的 WSL 用户。
      options.writeText?.(`${filePath}${temporary.slice(target.length)}`, text)
      options.applyPermissions?.(`${filePath}${temporary.slice(target.length)}`, 0o600)
      const flushed = openSync(temporary, 'r+')
      try { fsyncSync(flushed) }
      finally { closeSync(flushed) }
      // Windows 上其他读者的短暂句柄会让原子替换返回 EPERM。持锁最多再等 30 毫秒，绝不先删除原文件。
      const replace = options.replaceFile ?? renameSync
      for (let attempt = 0; ; attempt++) {
        try { replace(temporary, target); break }
        catch (error: any) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error?.code) || attempt >= 4) throw error
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 ** (attempt + 1))
        }
      }
    } finally { unlinkIfPresent(temporary) }
  }
  const mutate = <T>(action: (document: Document) => { result: T; changed: boolean }): T => {
    const release = acquireLock()
    try {
      const document = readDocument()
      const mutation = action(document)
      if (mutation.changed) atomicWrite(document)
      return mutation.result
    } finally { release() }
  }
  return { readDocument, mutate }
}

export function createProfileLifecycleStore(filePath: string, options: ProfileLifecycleStoreOptions = {}) {
  const now = options.now ?? (() => new Date())
  const { readDocument, mutate } = createAtomicProfileFile<LifecycleDocument>(filePath, options, validateDocument,
    () => ({ version: 1, revision: 0, profiles: Object.create(null) }))
  const matching = (document: LifecycleDocument, identity: LifecycleIdentity) => {
    const record = document.profiles[identity.profile]
    return record && sameIdentity(record.identity, identity) ? record : null
  }
  const read = (identity: LifecycleIdentity): LifecycleRecord | null => {
    assertIdentity(identity)
    return structuredClone(matching(readDocument(), identity))
  }
  const begin = (identity: LifecycleIdentity, desired?: LifecycleRecord['desired']): LifecycleRecord => {
    assertIdentity(identity)
    if (desired !== undefined && !isDesired(desired)) throw new Error('生命周期期望状态不合法')
    return mutate((document) => {
      const previous = matching(document, identity)
      if (document.revision === Number.MAX_SAFE_INTEGER) throw new Error('生命周期版本号已耗尽，未写入状态')
      const record: LifecycleRecord = {
        identity: structuredClone(identity), desired: desired ?? previous?.desired ?? 'stopped',
        revision: ++document.revision, updatedAt: now().toISOString(), lastError: null,
      }
      document.profiles[identity.profile] = record
      return { result: structuredClone(record), changed: true }
    })
  }
  const compareAndWrite = (
    identity: LifecycleIdentity, revision: number, change: (record: LifecycleRecord) => void,
  ): boolean => {
    assertIdentity(identity)
    if (!isRevision(revision) || revision === 0) throw new Error('生命周期版本号不合法')
    return mutate((document) => {
      const record = matching(document, identity)
      if (!record || record.revision !== revision) return { result: false, changed: false }
      change(record)
      record.updatedAt = now().toISOString()
      return { result: true, changed: true }
    })
  }
  const complete = (identity: LifecycleIdentity, revision: number, desired: LifecycleRecord['desired']): boolean => {
    if (!isDesired(desired)) throw new Error('生命周期期望状态不合法')
    return compareAndWrite(identity, revision, (record) => { record.desired = desired; record.lastError = null })
  }
  const recordError = (identity: LifecycleIdentity, revision: number, error: string): boolean => {
    if (typeof error !== 'string') throw new Error('生命周期错误信息必须是文本')
    return compareAndWrite(identity, revision, (record) => { record.lastError = error.slice(0, 4000) })
  }
  const remove = (profile: string): void => {
    assertProfile(profile)
    mutate((document) => {
      const changed = hasOwn(document.profiles, profile)
      delete document.profiles[profile]
      return { result: undefined, changed }
    })
  }
  const list = (): LifecycleRecord[] => structuredClone(Object.values(readDocument().profiles))
  return { read, begin, complete, recordError, remove, list }
}
