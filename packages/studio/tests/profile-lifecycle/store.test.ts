import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'

import { createProfileLifecycleStore } from '../../src/server/services/profile/lifecycle/store.js'
import type { ProfileLifecycleStoreOptions } from '../../src/server/services/profile/lifecycle/store.js'
import type { LifecycleIdentity } from '../../src/server/services/profile/lifecycle/types.js'

describe('Profile 生命周期持久化', () => {
  let root: string
  let file: string
  let identity: LifecycleIdentity
  const runtimeFile = '/isolated/runtime/state/profile-lifecycle.json'
  const fixedTime = new Date('2026-12-07T08:00:00.000Z')
  const lockNamespace = createHash('sha256').update(`${process.platform}:${hostname()}`).digest('hex').slice(0, 16)
  const createStore = (options: ProfileLifecycleStoreOptions = {}) => createProfileLifecycleStore(runtimeFile, {
    toHostPath: () => file, now: () => fixedTime, ...options,
  })
  const makeLock = (pid: number, name = `owner-${lockNamespace}-${pid}-${randomUUID()}.json`) => {
    mkdirSync(`${file}.lock`)
    writeFileSync(join(`${file}.lock`, name), JSON.stringify({ pid }))
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'profile-lifecycle-store-'))
    file = join(root, 'profile-lifecycle.json')
    identity = {
      profile: 'demo', runtimeRoot: '/isolated/runtime', projectCreatedAt: '2026-12-01T01:00:00.000Z',
      stateDir: '/isolated/runtime/data/projects/demo/state', port: 3084,
    }
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  it('未知实例保持未知，begin 默认 stopped，不会采纳历史实例为 running', () => {
    const store = createStore()
    expect(store.read(identity)).toBeNull()
    expect(store.list()).toEqual([])
    expect(existsSync(file)).toBe(false)
    expect(store.begin(identity)).toEqual({
      identity, desired: 'stopped', revision: 1, updatedAt: fixedTime.toISOString(), lastError: null,
    })
  })

  it('重建 store 后仍能读入，省略 desired 保留同身份的期望状态', () => {
    const original = createStore().begin(identity, 'running')
    const rebuilt = createStore()
    expect(rebuilt.read(identity)).toEqual(original)
    expect(rebuilt.begin(identity)).toMatchObject({ desired: 'running', revision: 2 })
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(1)
  })

  it('跨实例 CAS 使最新 stop 压住迟到 start 完成及其错误回报', () => {
    const first = createStore()
    const second = createStore()
    const start = first.begin(identity)
    const stop = second.begin(identity, 'stopped')
    expect(first.complete(identity, start.revision, 'running')).toBe(false)
    expect(first.recordError(identity, start.revision, '过期启动失败')).toBe(false)
    expect(second.complete(identity, stop.revision, 'stopped')).toBe(true)
    expect(first.read(identity)).toMatchObject({ desired: 'stopped', revision: stop.revision, lastError: null })
  })

  it('不同 Profile 的独立实例交替写入不会丢失前一笔数据', () => {
    const first = createStore()
    const second = createStore()
    first.begin(identity, 'running')
    const other = { ...identity, profile: 'other', port: 3085, stateDir: '/isolated/runtime/data/projects/other/state' }
    second.begin(other, 'stopped')
    first.begin(identity)
    expect(second.list().map((item) => [item.identity.profile, item.desired])).toEqual([
      ['demo', 'running'], ['other', 'stopped'],
    ])
  })

  it('两个真实进程并发更新不同 Profile 时保留全部记录且 revision 不重复', async () => {
    const modulePath = join(root, 'store.mjs')
    const source = readFileSync(new URL('../../src/server/services/profile/lifecycle/store.ts', import.meta.url), 'utf8')
    writeFileSync(modulePath, transpileModule(source, {
      compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.ESNext },
    }).outputText)
    const worker = join(root, 'worker.mjs')
    writeFileSync(worker, `
      import { createProfileLifecycleStore } from './store.mjs'
      const [file, profile] = process.argv.slice(2)
      const identity = { profile, runtimeRoot: '/isolated/runtime', projectCreatedAt: null,
        stateDir: '/isolated/runtime/' + profile, port: profile === 'first' ? 3084 : 3085 }
      const store = createProfileLifecycleStore('/isolated/profile-lifecycle.json', { toHostPath: () => file })
      for (let i = 0; i < 25; i++) {
        let saved = false
        for (let retry = 0; retry < 1000 && !saved; retry++) {
          try { store.begin(identity, 'running'); saved = true }
          catch (error) {
            if (!String(error.message).includes('其他操作写入')) throw error
            await new Promise(resolve => setTimeout(resolve, 2))
          }
        }
        if (!saved) throw new Error('并发写入重试次数耗尽')
      }
    `)
    const children = ['first', 'second'].map((name) => spawn(process.execPath, [worker, file, name], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    }))
    try {
      await Promise.all(children.map((child) => new Promise<void>((resolve, reject) => {
        let error = ''
        child.stderr.on('data', (data) => { error += String(data) })
        child.once('error', reject)
        child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(error || `退出码 ${code}`)))
      })))
      const records = createStore().list()
      expect(records.map((record) => record.identity.profile).sort()).toEqual(['first', 'second'])
      expect(new Set(records.map((record) => record.revision)).size).toBe(2)
      expect(JSON.parse(readFileSync(file, 'utf8')).revision).toBe(50)
      expect(existsSync(`${file}.lock`)).toBe(false)
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill()
    }
  }, 15_000)

  it.each([
    { runtimeRoot: '/another/runtime' }, { stateDir: '/another/state' },
    { projectCreatedAt: '2026-12-07T09:00:00.000Z' }, { projectCreatedAt: null }, { port: 5000 },
  ])('实例身份变化后旧状态和旧 CAS 无效：%j', (changed) => {
    const store = createStore()
    const before = store.begin(identity, 'running')
    const next = { ...identity, ...changed }
    expect(store.read(next)).toBeNull()
    expect(store.complete(next, before.revision, 'running')).toBe(false)
    const after = store.begin(next)
    expect(after).toMatchObject({ desired: 'stopped', revision: before.revision + 1 })
    expect(store.read(identity)).toBeNull()
    expect(store.complete(identity, after.revision, 'running')).toBe(false)
  })

  it('错误回报保持期望状态，下一次操作或完成会清除旧错误', () => {
    const store = createStore()
    const started = store.begin(identity, 'running')
    expect(store.recordError(identity, started.revision, 'WSL 暂不可用')).toBe(true)
    expect(store.read(identity)).toMatchObject({ desired: 'running', lastError: 'WSL 暂不可用' })
    expect(store.complete(identity, started.revision, 'running')).toBe(true)
    expect(store.read(identity)?.lastError).toBeNull()
    store.recordError(identity, started.revision, 'x'.repeat(5000))
    expect(store.read(identity)?.lastError).toHaveLength(4000)
    expect(store.begin(identity).lastError).toBeNull()
  })

  it('删除后重建使用更高 revision，旧完成不能复活已删除或新建的状态', () => {
    const store = createStore()
    const old = store.begin(identity, 'running')
    store.remove(identity.profile)
    expect(store.read(identity)).toBeNull()
    expect(store.complete(identity, old.revision, 'running')).toBe(false)
    expect(store.list()).toEqual([])
    const recreated = createStore().begin(identity)
    expect(recreated.revision).toBeGreaterThan(old.revision)
    expect(store.complete(identity, old.revision, 'running')).toBe(false)
    store.remove('absent')
    expect(store.read(identity)?.desired).toBe('stopped')
  })

  it('返回值是独立副本，调用方不能改动下一次读取结果', () => {
    const store = createStore()
    const result = store.begin(identity, 'running')
    result.identity.port = 1
    result.desired = 'stopped'
    const listed = store.list()
    listed[0].identity.profile = 'changed'
    expect(store.read(identity)).toMatchObject({ desired: 'running', identity: { port: 3084 } })
  })

  it.each(['{broken', 'null', '[]', '{"version":2,"revision":0,"profiles":{}}']) (
    '损坏 JSON/schema 不得按空文件覆盖：%s', (invalid) => {
      writeFileSync(file, invalid)
      const store = createStore()
      expect(() => store.read(identity)).toThrow(/损坏/)
      expect(() => store.begin(identity, 'running')).toThrow(/损坏/)
      expect(() => store.remove(identity.profile)).toThrow(/损坏/)
      expect(readFileSync(file, 'utf8')).toBe(invalid)
      expect(existsSync(`${file}.lock`)).toBe(false)
    },
  )

  it.each([
    (document: any) => { document.profiles.demo.identity.port = '3084' },
    (document: any) => { document.profiles.demo.identity.profile = 'another' },
    (document: any) => { document.profiles.demo.revision = 0 },
    (document: any) => { document.profiles.demo.revision = 3 },
    (document: any) => { document.profiles.demo.desired = 'enabled' },
    (document: any) => { document.profiles.demo.updatedAt = 'yesterday' },
    (document: any) => { document.profiles.demo.extra = 'future-field' },
  ])('字段异常会阻止后续覆盖', (corrupt) => {
    const store = createStore()
    store.begin(identity)
    const document = JSON.parse(readFileSync(file, 'utf8'))
    corrupt(document)
    const text = JSON.stringify(document)
    writeFileSync(file, text)
    expect(() => store.begin(identity)).toThrow(/损坏/)
    expect(readFileSync(file, 'utf8')).toBe(text)
  })

  it.each(['../demo', 'demo/child', 'demo\\child', 'demo..old', '__proto__', 'constructor', 'prototype', '.hidden', '']) (
    '拒绝非法路径和原型污染键：%s', (profile) => {
      const store = createStore()
      expect(() => store.begin({ ...identity, profile }, 'running')).toThrow(/Profile/)
      expect(() => store.remove(profile)).toThrow(/Profile/)
      expect(existsSync(file)).toBe(false)
    },
  )

  it('文件中携带原型污染键时拒绝整个文件并原样保留', () => {
    const text = '{"version":1,"revision":0,"profiles":{"__proto__":{}}}'
    writeFileSync(file, text)
    expect(() => createStore().begin(identity)).toThrow(/损坏/)
    expect(readFileSync(file, 'utf8')).toBe(text)
    expect(({} as Record<string, unknown>).desired).toBeUndefined()
  })

  it('有存活持有者时快速返回可解释的忙错误，读取仍可进行', () => {
    const store = createStore({ isProcessAlive: () => true })
    store.begin(identity, 'running')
    makeLock(process.pid)
    const previous = readFileSync(file, 'utf8')
    expect(store.read(identity)?.desired).toBe('running')
    expect(() => store.begin(identity, 'stopped')).toThrow(/其他操作写入/)
    expect(readFileSync(file, 'utf8')).toBe(previous)
    expect(existsSync(`${file}.lock`)).toBe(true)
  })

  it('只回收确认已退出的锁持有者，之后可跨实例继续写入', () => {
    const first = createStore()
    first.begin(identity, 'running')
    makeLock(99999999)
    const isProcessAlive = vi.fn(() => false)
    const next = createStore({ isProcessAlive }).begin(identity, 'stopped')
    expect(isProcessAlive).toHaveBeenCalledWith(99999999)
    expect(next.revision).toBe(2)
    expect(existsSync(`${file}.lock`)).toBe(false)
    expect(first.read(identity)?.desired).toBe('stopped')
  })

  it('未完成 owner 初始化的空锁有宽限期，过期后可安全回收', () => {
    mkdirSync(`${file}.lock`)
    const store = createStore({ now: () => new Date() })
    expect(() => store.begin(identity)).toThrow(/其他操作写入/)
    const old = new Date(Date.now() - 60_000)
    utimesSync(`${file}.lock`, old, old)
    expect(store.begin(identity).desired).toBe('stopped')
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('无法识别持有者的写锁不擅自清理', () => {
    makeLock(1, 'unknown-owner')
    expect(() => createStore({ isProcessAlive: () => false }).begin(identity)).toThrow(/其他操作写入/)
    expect(existsSync(join(`${file}.lock`, 'unknown-owner'))).toBe(true)
  })

  it('不以当前系统 PID 检测结果回收其他操作系统命名空间的写锁', () => {
    const foreign = lockNamespace === '0000000000000000' ? '1111111111111111' : '0000000000000000'
    const ownerName = `owner-${foreign}-99999999-${randomUUID()}.json`
    makeLock(99999999, ownerName)
    const isProcessAlive = vi.fn(() => false)
    expect(() => createStore({ isProcessAlive }).begin(identity)).toThrow(/其他操作写入/)
    expect(isProcessAlive).not.toHaveBeenCalled()
    expect(existsSync(join(`${file}.lock`, ownerName))).toBe(true)
  })

  it('原子替换失败保留上一份完整文件，并清理临时文件和写锁', () => {
    const first = createStore()
    first.begin(identity, 'running')
    const previous = readFileSync(file, 'utf8')
    const failed = createStore({ replaceFile: () => { throw new Error('模拟替换失败') } })
    expect(() => failed.begin(identity, 'stopped')).toThrow('模拟替换失败')
    expect(readFileSync(file, 'utf8')).toBe(previous)
    expect(readdirSync(root)).toEqual(['profile-lifecycle.json'])
    expect(first.begin(identity).revision).toBe(2)
  })

  it('使用 POSIX 状态路径映射宿主文件，不接受相对路径', () => {
    const mapper = vi.fn(() => file)
    createProfileLifecycleStore(runtimeFile, { toHostPath: mapper }).begin(identity)
    expect(mapper).toHaveBeenCalledWith(runtimeFile)
    expect(() => createProfileLifecycleStore('../state.json', { toHostPath: mapper })).toThrow(/POSIX/)
    expect(() => createProfileLifecycleStore('/isolated/../state.json', { toHostPath: mapper })).toThrow(/POSIX/)
  })

  it('运行环境 hook 在替换前修正临时文件和锁的所属用户，存储不依赖真实 runtime', () => {
    const mapPath = (path: string) => `${file}${path.slice(runtimeFile.length)}`
    const ensured: string[] = []
    const written: string[] = []
    const permissions: Array<[string, number]> = []
    const store = createStore({
      toHostPath: mapPath,
      ensureDir: (path) => { ensured.push(path) },
      applyPermissions: (path, mode) => { permissions.push([path, mode]) },
      writeText: (path, text) => {
        expect(existsSync(mapPath(path))).toBe(true)
        written.push(path)
        writeFileSync(mapPath(path), text)
      },
    })
    store.begin(identity, 'running')
    expect(ensured).toEqual(['/isolated/runtime/state', `${runtimeFile}.lock`])
    expect(written).toHaveLength(2)
    expect(written[0]).toMatch(/\.lock\/owner-.*\.json$/)
    expect(written[1]).toMatch(/profile-lifecycle\.json\..*\.tmp$/)
    expect(permissions).toEqual([
      ['/isolated/runtime/state', 0o700], [`${runtimeFile}.lock`, 0o700],
      [written[0], 0o600], [written[1], 0o600],
    ])
    expect(store.read(identity)?.desired).toBe('running')
  })
})
