import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProfileLifecycleController } from '../../src/server/services/profile/lifecycle/controller.js'
import { createProfileLifecycleStore } from '../../src/server/services/profile/lifecycle/store.js'
import type { LifecycleIdentity, ProfileServiceResult } from '../../src/server/services/profile/lifecycle/types.js'

const temporaryRoots: string[] = []

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'profile-lifecycle-controller-'))
  temporaryRoots.push(root)
  const file = join(root, 'profile-lifecycle.json')
  const runtimeFile = '/isolated/state/profile-lifecycle.json'
  const identities = new Map<string, LifecycleIdentity>(['alpha', 'beta'].map((profile, index) => [
    profile,
    { profile, runtimeRoot: '/isolated', projectCreatedAt: '2026-12-07T00:00:00.000Z',
      stateDir: `/isolated/data/projects/${profile}/state`, port: 3084 + index },
  ]))
  const createStore = () => createProfileLifecycleStore(runtimeFile, { toHostPath: () => file })
  const store = createStore()
  const identity = vi.fn((name: string) => {
    const current = identities.get(name)
    if (!current) throw new Error('这台设备的 machine 覆盖层里没有端口')
    return structuredClone(current)
  })
  const invoke = vi.fn(async (_name: string, action: string, _respectStop: boolean): Promise<ProfileServiceResult> => (
    { action, ok: true, verified: true }
  ))
  const controller = createProfileLifecycleController({ store, identity, invoke })
  const alpha = identities.get('alpha')!
  return { store, createStore, identities, identity, invoke, controller, alpha }
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Profile 生命周期控制器', () => {
  it('用户启动在执行前持久化 running，重建存储仍可读入', async () => {
    const io = harness()
    const result = io.controller.execute('alpha', 'start', { origin: 'user' })
    expect(io.store.read(io.alpha)?.desired).toBe('running')
    await expect(result).resolves.toMatchObject({ action: 'start', ok: true })
    expect(io.createStore().read(io.alpha)).toMatchObject({ desired: 'running', lastError: null })
    expect(io.invoke).toHaveBeenCalledWith('alpha', 'start', false)
  })

  it('即使服务原本未启动，用户停止也持久化 stopped 并执行停止入口', async () => {
    const io = harness()
    await io.controller.execute('alpha', 'stop', { origin: 'user' })
    expect(io.createStore().read(io.alpha)).toMatchObject({ desired: 'stopped', lastError: null })
    expect(io.invoke).toHaveBeenCalledWith('alpha', 'stop', false)
  })

  it('执行中的启动尚未返回时，用户停止先落盘并排在启动后执行', async () => {
    const io = harness()
    const gate = deferred<ProfileServiceResult>()
    io.invoke.mockImplementationOnce(() => gate.promise)
    const starting = io.controller.execute('alpha', 'start', { origin: 'user' })
    await vi.waitFor(() => expect(io.invoke).toHaveBeenCalledTimes(1))
    const oldRevision = io.store.read(io.alpha)!.revision
    const stopping = io.controller.execute('alpha', 'stop', { origin: 'user' })
    expect(io.store.read(io.alpha)).toMatchObject({ desired: 'stopped' })
    expect(io.store.read(io.alpha)!.revision).toBeGreaterThan(oldRevision)
    expect(io.invoke).toHaveBeenCalledTimes(1)
    gate.resolve({ action: 'start', ok: true, verified: true })
    await starting
    await stopping
    expect(io.invoke.mock.calls.map(([, action]) => action)).toEqual(['start', 'stop'])
    expect(io.createStore().read(io.alpha)).toMatchObject({ desired: 'stopped', lastError: null })
  })

  it('已入队但尚未执行的旧启动被后来的用户停止作废', async () => {
    const io = harness()
    const gate = deferred<ProfileServiceResult>()
    io.invoke.mockImplementationOnce(() => gate.promise)
    const maintenance = io.controller.execute('alpha', 'restart')
    await vi.waitFor(() => expect(io.invoke).toHaveBeenCalledOnce())
    const starting = io.controller.execute('alpha', 'start', { origin: 'user' })
    const stopping = io.controller.execute('alpha', 'stop', { origin: 'user' })
    gate.resolve({ action: 'restart', ok: true, verified: true })
    await maintenance
    await expect(starting).resolves.toMatchObject({ skipped: true })
    await stopping
    expect(io.invoke.mock.calls.map(([, action]) => action)).toEqual(['restart', 'stop'])
    expect(io.store.read(io.alpha)?.desired).toBe('stopped')
  })

  it('旧启动迟到失败不能给新的 stopped 记录写入错误', async () => {
    const io = harness()
    const gate = deferred<ProfileServiceResult>()
    io.invoke.mockImplementationOnce(() => gate.promise)
    const starting = io.controller.execute('alpha', 'start', { origin: 'user' })
    await vi.waitFor(() => expect(io.invoke).toHaveBeenCalledOnce())
    const stopping = io.controller.execute('alpha', 'stop', { origin: 'user' })
    gate.resolve({ action: 'start', ok: false, error: '旧启动失败' })
    await starting
    await stopping
    expect(io.store.read(io.alpha)).toMatchObject({ desired: 'stopped', lastError: null })
  })

  it.each(['start', 'restart', 'stop'])('维护操作 %s 不改变已有运行意图或 revision', async (action) => {
    const io = harness()
    const before = io.store.begin(io.alpha, 'running')
    await io.controller.execute('alpha', action, { origin: 'maintenance' })
    expect(io.store.read(io.alpha)).toEqual(before)
    expect(io.invoke).toHaveBeenCalledWith('alpha', action, false)
  })

  it('对未知历史执行内部维护不会自动采纳为 running', async () => {
    const io = harness()
    await io.controller.execute('alpha', 'restart')
    expect(io.store.read(io.alpha)).toBeNull()
  })

  it.each(['start', 'restart'])('维护 %s 不会重新拉起已明确停止的 Profile', async (action) => {
    const io = harness()
    const before = io.store.begin(io.alpha, 'stopped')
    await expect(io.controller.execute('alpha', action)).resolves.toMatchObject({ skipped: true })
    expect(io.invoke).not.toHaveBeenCalled()
    expect(io.store.read(io.alpha)).toEqual(before)
  })

  it('排队恢复被新的用户停止作废，不调用真正的启动', async () => {
    const io = harness()
    const initial = io.store.begin(io.alpha, 'running')
    const gate = deferred<ProfileServiceResult>()
    io.invoke.mockImplementationOnce(() => gate.promise)
    const maintenance = io.controller.execute('alpha', 'restart')
    await vi.waitFor(() => expect(io.invoke).toHaveBeenCalledOnce())
    const recovering = io.controller.execute('alpha', 'start', { origin: 'recovery', revision: initial.revision })
    const stopping = io.controller.execute('alpha', 'stop', { origin: 'user' })
    gate.resolve({ action: 'restart', ok: true, verified: true })
    await maintenance
    await expect(recovering).resolves.toMatchObject({ skipped: true })
    await stopping
    expect(io.invoke.mock.calls.map(([, action]) => action)).toEqual(['restart', 'stop'])
    expect(io.store.read(io.alpha)?.desired).toBe('stopped')
  })

  it('恢复执行会要求运行脚本尊重手动停止标记', async () => {
    const io = harness()
    const initial = io.store.begin(io.alpha, 'running')
    await io.controller.execute('alpha', 'start', { origin: 'recovery', revision: initial.revision })
    expect(io.invoke).toHaveBeenCalledWith('alpha', 'start', true)
    expect(io.store.read(io.alpha)?.revision).toBe(initial.revision)
  })

  it('Manager 关闭后，已经排队但未执行的恢复不再调用启动脚本', async () => {
    const io = harness()
    const initial = io.store.begin(io.alpha, 'running')
    const gate = deferred<ProfileServiceResult>()
    const abort = new AbortController()
    io.invoke.mockImplementationOnce(() => gate.promise)
    const maintenance = io.controller.execute('alpha', 'restart')
    await vi.waitFor(() => expect(io.invoke).toHaveBeenCalledOnce())
    const recovering = io.controller.execute('alpha', 'start', {
      origin: 'recovery', revision: initial.revision, signal: abort.signal,
    })
    abort.abort()
    gate.resolve({ action: 'restart', ok: true, verified: true })
    await maintenance
    await expect(recovering).resolves.toMatchObject({ skipped: true })
    expect(io.invoke).toHaveBeenCalledOnce()
    expect(io.store.read(io.alpha)).toEqual(initial)
  })

  it('用户启动返回失败时保留 running，持久化错误供下次恢复与诊断', async () => {
    const io = harness()
    io.invoke.mockResolvedValueOnce({ action: 'start', ok: false, error: '启动超时' })
    await expect(io.controller.execute('alpha', 'start', { origin: 'user' })).resolves.toMatchObject({ ok: false })
    expect(io.createStore().read(io.alpha)).toMatchObject({ desired: 'running', lastError: '启动超时' })
  })

  it('启动抛出异常时保留 running，并且队列仍能执行后续停止', async () => {
    const io = harness()
    io.invoke.mockRejectedValueOnce(new Error('WSL 暂不可用'))
    await expect(io.controller.execute('alpha', 'start', { origin: 'user' })).rejects.toThrow('WSL 暂不可用')
    expect(io.store.read(io.alpha)).toMatchObject({ desired: 'running', lastError: 'WSL 暂不可用' })
    await expect(io.controller.execute('alpha', 'stop', { origin: 'user' })).resolves.toMatchObject({ ok: true })
    expect(io.store.read(io.alpha)).toMatchObject({ desired: 'stopped', lastError: null })
  })

  it('同名项目身份在入队后改变，旧操作不会触碰新实例', async () => {
    const io = harness()
    const gate = deferred<ProfileServiceResult>()
    io.invoke.mockImplementationOnce(() => gate.promise)
    const first = io.controller.execute('alpha', 'restart')
    await vi.waitFor(() => expect(io.invoke).toHaveBeenCalledOnce())
    const next = io.controller.execute('alpha', 'start', { origin: 'user' })
    io.identities.set('alpha', { ...io.alpha, projectCreatedAt: '2026-12-07T02:00:00.000Z' })
    gate.resolve({ action: 'restart', ok: true })
    await first
    await expect(next).resolves.toMatchObject({ skipped: true })
    expect(io.invoke).toHaveBeenCalledOnce()
  })

  it('不同 Profile 不互相阻塞', async () => {
    const io = harness()
    const gate = deferred<ProfileServiceResult>()
    io.invoke.mockImplementationOnce(() => gate.promise)
    const first = io.controller.execute('alpha', 'start', { origin: 'user' })
    await vi.waitFor(() => expect(io.invoke).toHaveBeenCalledOnce())
    await expect(io.controller.execute('beta', 'start', { origin: 'user' })).resolves.toMatchObject({ ok: true })
    gate.resolve({ action: 'start', ok: true })
    await first
  })

  it('删除先持久化停止，等在途启动结束后清理，最终移除恢复记录', async () => {
    const io = harness()
    const gate = deferred<ProfileServiceResult>()
    const events: string[] = []
    io.invoke.mockImplementationOnce(async () => {
      events.push('start')
      const result = await gate.promise
      events.push('start-finished')
      return result
    })
    const starting = io.controller.execute('alpha', 'start', { origin: 'user' })
    await vi.waitFor(() => expect(io.invoke).toHaveBeenCalledOnce())
    const remove = vi.fn(async () => { events.push('remove'); return { removed: true } })
    const removing = io.controller.remove('alpha', remove)
    expect(io.store.read(io.alpha)?.desired).toBe('stopped')
    expect(remove).not.toHaveBeenCalled()
    gate.resolve({ action: 'start', ok: true, verified: true })
    await starting
    await expect(removing).resolves.toEqual({ removed: true })
    expect(events).toEqual(['start', 'start-finished', 'remove'])
    expect(io.store.read(io.alpha)).toBeNull()
  })

  it('删除失败保持 stopped，不在下次启动时复活待清理实例', async () => {
    const io = harness()
    io.store.begin(io.alpha, 'running')
    await expect(io.controller.remove('alpha', async () => { throw new Error('归档失败') })).rejects.toThrow('归档失败')
    expect(io.createStore().read(io.alpha)?.desired).toBe('stopped')
  })

  it('尚无 overlay 的半成品创建也可以清理，且清掉可能残留的旧恢复记录', async () => {
    const io = harness()
    io.store.begin(io.alpha, 'running')
    io.identities.delete('alpha')
    const cleanup = vi.fn(async () => ({ removed: true }))
    await expect(io.controller.remove('alpha', cleanup, { allowIncomplete: true })).resolves.toEqual({ removed: true })
    expect(cleanup).toHaveBeenCalledOnce()
    expect(io.store.read(io.alpha)).toBeNull()
  })

  it('正常删除身份不可读时保持原恢复记录，不运行文件清理', async () => {
    const io = harness()
    const before = io.store.begin(io.alpha, 'running')
    io.identities.delete('alpha')
    const cleanup = vi.fn(async () => ({ removed: true }))
    await expect(io.controller.remove('alpha', cleanup)).rejects.toThrow('没有端口')
    expect(cleanup).not.toHaveBeenCalled()
    expect(io.store.read(io.alpha)).toEqual(before)
  })

  it('删除尚未结束时拒绝同名启停请求，不让新 running 意图混入清理', async () => {
    const io = harness()
    io.store.begin(io.alpha, 'running')
    const gate = deferred<{ removed: boolean }>()
    const cleanup = vi.fn(() => gate.promise)
    const removing = io.controller.remove('alpha', cleanup)
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce())
    await expect(io.controller.execute('alpha', 'start', { origin: 'user' })).rejects.toThrow(/删除|清理/)
    expect(io.store.read(io.alpha)?.desired).toBe('stopped')
    gate.resolve({ removed: true })
    await removing
    expect(io.invoke).not.toHaveBeenCalled()
    expect(io.store.read(io.alpha)).toBeNull()
  })

  it('创建完成登记新实例，但不会覆盖创建期间已经提交的用户停止', () => {
    const io = harness()
    io.controller.rememberRunning('alpha')
    expect(io.store.read(io.alpha)?.desired).toBe('running')
    const stopped = io.store.begin(io.alpha, 'stopped')
    io.controller.rememberRunning('alpha')
    expect(io.createStore().read(io.alpha)).toEqual(stopped)
  })

  it('status 不创建运行意图', async () => {
    const io = harness()
    await io.controller.execute('alpha', 'status', { origin: 'user' })
    expect(io.store.list()).toEqual([])
    expect(io.invoke).toHaveBeenCalledWith('alpha', 'status', false)
  })
})
