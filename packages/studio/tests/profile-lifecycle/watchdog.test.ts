import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProfileLifecycleStore } from '../../src/server/services/profile/lifecycle/store.js'
import { startProfileWatchdog, watchProfile, type WatchdogDependencies } from '../../src/server/services/profile/lifecycle/watchdog.js'
import type { LifecycleIdentity, LifecycleRecord, RecoveryServiceState } from '../../src/server/services/profile/lifecycle/types.js'
import { createWatchdogStore, type Observation } from '../../src/server/services/profile/lifecycle/watchdog-store.js'
import type { ProfileHealth } from '../../src/shared/types.js'

const identity: LifecycleIdentity = {
  profile: 'alpha', runtimeRoot: '/runtime', projectCreatedAt: '2026-12-01T00:00:00.000Z',
  stateDir: '/runtime/alpha/state', port: 3100,
}
const record: LifecycleRecord = {
  identity, desired: 'running', revision: 4, updatedAt: '2026-12-01T00:00:00.000Z',
}
const fixedTime = new Date('2026-12-10T00:00:00.000Z').getTime()
let tempRoot: string

beforeEach(() => { tempRoot = mkdtempSync(join(tmpdir(), 'profile-watchdog-')) })

function harness(options: {
  pids?: number[]; manual?: boolean; attention?: RecoveryServiceState['attention']; occupied?: boolean
  health?: ProfileHealth; state?: Observation
} = {}) {
  let persisted = options.state ? structuredClone(options.state) : undefined
  let now = fixedTime
  const recover = vi.fn(async () => ({ ok: true }))
  const save = vi.fn((row: Observation) => {
    if (persisted && persisted.generation !== row.generation) return false
    persisted = structuredClone({ ...row, generation: row.generation + 1 })
    return true
  })
  const deps: WatchdogDependencies = {
    now: () => now,
    signal: new AbortController().signal,
    store: {
      read: vi.fn(() => persisted && structuredClone(persisted)), save,
    },
    current: vi.fn(() => true), markStopped: vi.fn(),
    status: vi.fn(async () => ({
      pids: options.pids ?? [123], manuallyStopped: options.manual ?? false, attention: options.attention,
    })),
    health: vi.fn(async () => options.health ?? { state: 'ready', lastPassAt: new Date(fixedTime).toISOString() }),
    occupied: vi.fn(() => options.occupied ?? false), recover, log: vi.fn(),
  }
  return { deps, recover, save, state: () => persisted && structuredClone(persisted), now: () => now, advance: (ms: number) => { now += ms } }
}

function persistentHarness(options: { recover?: () => Promise<unknown>; status?: () => Promise<RecoveryServiceState> } = {}) {
  let now = fixedTime
  const hostPath = (path: string) => join(tempRoot, basename(path))
  const fileOptions = { toHostPath: hostPath }
  const lifecycle = createProfileLifecycleStore('/runtime/state/profile-lifecycle.json', fileOptions)
  const persistedRecord = lifecycle.begin(identity, 'running')
  const store = createWatchdogStore('/runtime/state/profile-watchdog.json', fileOptions, lifecycle)
  const recover = vi.fn(options.recover ?? (async () => ({ ok: true })))
  const deps: WatchdogDependencies = {
    now: () => now,
    signal: new AbortController().signal,
    store,
    current: row => lifecycle.read(row.identity)?.revision === row.revision,
    markStopped: row => { lifecycle.complete(row.identity, row.revision, 'stopped') },
    status: options.status ?? (async () => ({ pids: [], manuallyStopped: false })),
    health: async () => ({ state: 'ready', lastPassAt: new Date(now).toISOString() }),
    occupied: () => false, recover, log: vi.fn(),
  }
  return {
    record: persistedRecord, lifecycle, store, deps, recover,
    now: () => now, advance: (ms: number) => { now += ms },
    readDocument: () => JSON.parse(readFileSync(hostPath('/runtime/state/profile-watchdog.json'), 'utf8')),
    corrupt: () => writeFileSync(hostPath('/runtime/state/profile-watchdog.json'), '{broken'),
  }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); rmSync(tempRoot, { recursive: true, force: true }) })

describe('Profile 进程外守护', () => {
  it('只认真实的新鲜调度心跳；业务 paused 保持可观察，不触发恢复', async () => {
    const io = harness({ pids: [123], health: { state: 'ready', paused: true, lastPassAt: new Date(fixedTime).toISOString() } })
    await watchProfile(record, io.deps)
    expect(io.state()?.status.state).toBe('paused')
    expect(io.recover).not.toHaveBeenCalled()
  })

  it('插件进程存活而心跳停滞时报告故障，并在后续 pass 恢复后关闭 incident', async () => {
    const stale = harness({ pids: [123], health: { state: 'ready', lastPassAt: new Date(fixedTime - 120_000).toISOString() } })
    await watchProfile(record, stale.deps)
    expect(stale.state()?.status.state).toBe('stalled')
    expect(stale.recover).not.toHaveBeenCalled()

    const incident = stale.state()!.status.incident!
    const freshAt = fixedTime + 1_000
    stale.advance(1_000)
    vi.mocked(stale.deps.health).mockResolvedValue({ state: 'ready', lastPassAt: new Date(freshAt).toISOString() })
    await watchProfile(record, stale.deps)
    expect(stale.state()?.status.state).toBe('verifying')
    stale.advance(2_000)
    await watchProfile(record, stale.deps)
    expect(stale.state()?.status.state).toBe('verifying')
    expect(stale.state()?.status.incident?.id).toBe(incident.id)
    vi.mocked(stale.deps.health).mockResolvedValue({ state: 'ready', lastPassAt: new Date(freshAt + 2_000).toISOString() })
    await watchProfile(record, stale.deps)
    expect(stale.state()?.status.state).toBe('verifying')
    stale.advance(2_000)
    vi.mocked(stale.deps.health).mockResolvedValue({ state: 'ready', lastPassAt: new Date(freshAt + 4_000).toISOString() })
    await watchProfile(record, stale.deps)
    expect(stale.state()?.status.state).toBe('healthy')
    expect(stale.state()?.status.incident).toBeNull()
    expect(stale.state()?.status.lastRecovery).toMatchObject({ id: incident.id })
  })

  it('主循环有新心跳但工单巡检超期时只记录 patrolStalled，不自动重启', async () => {
    const patrol = {
      intervalMinutes: 1, lastPatrolAt: new Date(fixedTime).toISOString(),
      activeIncidents: 0, pendingEffects: 0, oldestPendingAt: null,
    }
    const io = harness({ health: {
      state: 'ready', lastPassAt: new Date(fixedTime).toISOString(), watchdog: patrol,
    } })
    await watchProfile(record, io.deps)
    io.advance(150_001)
    vi.mocked(io.deps.health).mockResolvedValue({
      state: 'ready', lastPassAt: new Date(io.now()).toISOString(), watchdog: patrol,
    })
    await watchProfile(record, io.deps)
    expect(io.state()?.status.state).toBe('patrolStalled')
    expect(io.state()?.status.incident).toMatchObject({ cause: 'patrolStalled' })
    expect(io.recover).not.toHaveBeenCalled()

    // 一次新的巡检记录配合后续主循环心跳即可完成确认，不要求第二次巡检时间递增。
    const patrolAt = io.now() + 1_000
    io.advance(1_000)
    vi.mocked(io.deps.health).mockResolvedValue({
      state: 'ready', lastPassAt: new Date(io.now()).toISOString(),
      watchdog: { ...patrol, lastPatrolAt: new Date(patrolAt).toISOString() },
    })
    await watchProfile(record, io.deps)
    expect(io.state()?.status.state).toBe('verifying')
    io.advance(1_000)
    vi.mocked(io.deps.health).mockResolvedValue({
      state: 'ready', lastPassAt: new Date(io.now()).toISOString(),
      watchdog: { ...patrol, lastPatrolAt: new Date(patrolAt).toISOString() },
    })
    await watchProfile(record, io.deps)
    expect(io.state()?.status.state).toBe('healthy')
    expect(io.state()?.status.incident).toBeNull()
    expect(io.state()?.status.lastRecovery).toMatchObject({ cause: 'patrolStalled' })
  })

  it.each([
    { label: '关闭巡检', watchdog: { intervalMinutes: 0, lastPatrolAt: null, activeIncidents: 0, pendingEffects: 0, oldestPendingAt: null } },
    { label: '旧版插件', watchdog: undefined },
  ])('$label 不把 patrolStalled 写成成功恢复', async ({ watchdog }) => {
    const patrol = {
      intervalMinutes: 1, lastPatrolAt: new Date(fixedTime).toISOString(),
      activeIncidents: 0, pendingEffects: 0, oldestPendingAt: null,
    }
    const io = harness({ health: { state: 'ready', lastPassAt: new Date(fixedTime).toISOString(), watchdog: patrol } })
    await watchProfile(record, io.deps)
    io.advance(150_001)
    vi.mocked(io.deps.health).mockResolvedValue({
      state: 'ready', lastPassAt: new Date(io.now()).toISOString(), watchdog: patrol,
    })
    await watchProfile(record, io.deps)
    const incident = io.state()?.status.incident
    expect(incident?.cause).toBe('patrolStalled')
    io.advance(1_000)
    vi.mocked(io.deps.health).mockResolvedValue({
      state: 'ready', lastPassAt: new Date(io.now()).toISOString(), watchdog,
    })
    await watchProfile(record, io.deps)
    expect(io.state()?.status.incident).toBeNull()
    expect(io.state()?.status.lastRecovery).toBeNull()
  })

  it('工单巡检宽限跨 Manager 重建保留，未完成队列仅作观察，切换 PID 后等待真实巡检', async () => {
    let pid = 123
    const io = persistentHarness({ status: async () => ({ pids: [pid], manuallyStopped: false }) })
    const watchdog: NonNullable<ProfileHealth['watchdog']> = {
      intervalMinutes: 1, lastPatrolAt: null, activeIncidents: 9, pendingEffects: 12,
      oldestPendingAt: new Date(fixedTime - 86_400_000).toISOString(),
    }
    const poll = async (ms: number, passAge = 0) => {
      io.advance(ms)
      io.deps.health = async () => ({ state: 'ready', watchdog, lastPassAt: new Date(io.now() - passAge).toISOString() })
      await watchProfile(io.record, io.deps)
      return io.deps.store.read(io.record)!.status
    }
    expect((await poll(0)).state).toBe('healthy')
    expect((await poll(149_999)).state).toBe('healthy')
    io.deps.store = createWatchdogStore('/runtime/state/profile-watchdog.json',
      { toHostPath: path => join(tempRoot, basename(path)) }, io.lifecycle)
    const stale = await poll(1)
    expect(stale).toMatchObject({ state: 'patrolStalled', attempts: 0, incident: { cause: 'patrolStalled' } })
    expect(JSON.stringify(io.readDocument())).not.toMatch(/lastPatrolAt|pendingEffects|oldestPendingAt|activeIncidents/)
    expect((await poll(30_000, 100_000)).state).toBe('stalled')
    pid++
    expect((await poll(30_000)).state).toBe('verifying')
    expect((await poll(30_000)).incident?.id).toBe(stale.incident?.id)
    expect(io.store.read(io.record)?.status.lastRecovery).toBeNull()
    watchdog.lastPatrolAt = new Date(io.now() + 30_000).toISOString()
    expect((await poll(30_000)).state).toBe('verifying')
    expect((await poll(30_000)).lastRecovery?.id).toBe(stale.incident?.id)
    expect(io.recover).not.toHaveBeenCalled()
  })

  it('暂停、设置阶段和恢复新 PID 都重新开始巡检宽限期', async () => {
    const patrol = {
      intervalMinutes: 1, lastPatrolAt: new Date(fixedTime).toISOString(),
      activeIncidents: 0, pendingEffects: 0, oldestPendingAt: null,
    }
    const io = harness({ health: { state: 'ready', lastPassAt: new Date(fixedTime).toISOString(), watchdog: patrol } })
    await watchProfile(record, io.deps)
    const initial = io.state()!
    expect(initial.patrolEnabledAt).toBe(fixedTime)

    io.advance(120_000)
    vi.mocked(io.deps.health).mockResolvedValue({ state: 'paused', lastPassAt: new Date(io.now()).toISOString(), watchdog: patrol })
    await watchProfile(record, io.deps)
    expect(io.state()?.patrolEnabledAt).toBeNull()

    io.advance(150_000)
    vi.mocked(io.deps.health).mockResolvedValue({ state: 'ready', lastPassAt: new Date(io.now()).toISOString(), watchdog: patrol })
    await watchProfile(record, io.deps)
    expect(io.state()?.status.state).not.toBe('patrolStalled')
    expect(io.state()?.patrolEnabledAt).toBe(io.now())

    // status 的 setup/component 结果在读取插件 API 前返回，也必须清掉旧的起点。
    vi.mocked(io.deps.status).mockResolvedValueOnce({ pids: [123], manuallyStopped: false, attention: 'setup' })
    await watchProfile(record, io.deps)
    expect(io.state()?.patrolEnabledAt).toBeNull()
    vi.mocked(io.deps.status).mockResolvedValue({ pids: [456], manuallyStopped: false })
    await watchProfile(record, io.deps)
    expect(io.state()?.patrolEnabledAt).toBe(io.now())
  })

  it('同一 PID 的心跳回退再重放不关闭故障，切换 PID 重新确认两次调度', async () => {
    const io = harness({ health: { state: 'down' } })
    await watchProfile(record, io.deps)
    const original = io.state()?.status.incident?.id
    const poll = async (offset: number) => {
      io.advance(10_000)
      vi.mocked(io.deps.health).mockResolvedValue({ state: 'ready', lastPassAt: new Date(fixedTime + offset).toISOString() })
      await watchProfile(record, io.deps)
    }
    for (const offset of [10_000, 8_000, 10_000]) {
      await poll(offset)
      expect(io.state()?.status.lastPassAt).toBe(fixedTime + 10_000)
      expect(io.state()?.status.incident?.id).toBe(original)
    }
    await poll(40_000)
    vi.mocked(io.deps.status).mockResolvedValue({ pids: [456], manuallyStopped: false })
    await poll(50_000)
    expect(io.state()?.status.state).toBe('verifying')
    await poll(60_000)
    expect(io.state()?.status.state).toBe('healthy')
    expect(io.state()?.status.lastRecovery?.id).toBe(original)
  })

  it('设置问题和组件故障不重启在线进程', async () => {
    for (const [health, state] of [
      [{ state: 'ready', setup: 'token_missing' }, 'setup'],
      [{ state: 'ready', componentErrors: ['telegram'] }, 'component'],
    ] as Array<[ProfileHealth, string]>) {
      const io = harness({ pids: [123], health })
      await watchProfile(record, io.deps)
      expect(io.state()?.status.state).toBe(state)
      expect(io.recover).not.toHaveBeenCalled()
    }
  })

  it('未知插件 API 或 setup 宽限期内没有心跳时不碰仍运行的实例', async () => {
    const unknown = harness({ pids: [123], health: { state: 'down' } })
    await watchProfile(record, unknown.deps)
    expect(unknown.state()?.status.state).toBe('unavailable')
    expect(unknown.recover).not.toHaveBeenCalled()
    const firstPass = harness({ pids: [123], health: { state: 'ready', lastPassAt: null } })
    await watchProfile(record, firstPass.deps)
    expect(firstPass.state()?.status.state).toBe('starting')
    firstPass.advance(120_000)
    await watchProfile(record, firstPass.deps)
    expect(firstPass.state()?.status.state).toBe('missingHeartbeat')
    expect(firstPass.recover).not.toHaveBeenCalled()
  })

  it('手动停止、无法证明端口空闲、控制脚本异常都不会自动启动', async () => {
    const stopped = harness({ pids: [], manual: true })
    await watchProfile(record, stopped.deps)
    expect(stopped.deps.markStopped).toHaveBeenCalledWith(record)
    const busy = harness({ pids: [], occupied: true })
    await watchProfile(record, busy.deps)
    expect(busy.state()?.status.state).toBe('conflict')
    expect(busy.recover).not.toHaveBeenCalled()
    const unknown = harness()
    vi.mocked(unknown.deps.status).mockRejectedValue(new Error('control lock busy'))
    await watchProfile(record, unknown.deps)
    expect(unknown.state()?.status.state).toBe('unavailable')
    expect(unknown.recover).not.toHaveBeenCalled()
  })

  it('明确退出按持久预算和退避重试，Manager 重建后不刷新次数', async () => {
    const io = harness({ pids: [] })
    vi.mocked(io.deps.status).mockResolvedValue({ pids: [], manuallyStopped: false })
    await watchProfile(record, io.deps)
    expect(io.recover).toHaveBeenCalledOnce()
    expect(io.state()?.status).toMatchObject({ state: 'backoff', attempts: 1 })
    const saved = io.state()!
    const nextManager = harness({ pids: [] , state: saved })
    vi.mocked(nextManager.deps.status).mockResolvedValue({ pids: [], manuallyStopped: false })
    await watchProfile(record, nextManager.deps)
    expect(nextManager.recover).not.toHaveBeenCalled()
    nextManager.advance(31_000)
    await watchProfile(record, nextManager.deps)
    expect(nextManager.recover).toHaveBeenCalledOnce()
    expect(nextManager.state()?.status.attempts).toBe(2)
  })

  it('运行动作期间的心跳未知不形成事故，停止意图或过期 Manager 不能续写', async () => {
    const io = harness({ pids: [], health: { state: 'ready', lastPassAt: null } })
    vi.mocked(io.deps.status).mockResolvedValue({ pids: [], manuallyStopped: false })
    io.deps.current = vi.fn(() => false)
    await watchProfile(record, io.deps)
    expect(io.save).not.toHaveBeenCalled()
    expect(io.recover).not.toHaveBeenCalled()
  })

  it('真实落盘的恢复预算在 Manager 重建后保留，最多启动三次', async () => {
    const io = persistentHarness()
    await watchProfile(io.record, io.deps)
    expect(io.recover).toHaveBeenCalledTimes(1)
    expect(io.store.read(io.record)?.status).toMatchObject({ state: 'backoff', attempts: 1 })

    io.advance(31_000)
    await watchProfile(io.record, io.deps)
    expect(io.recover).toHaveBeenCalledTimes(2)
    io.advance(121_000)
    await watchProfile(io.record, io.deps)
    expect(io.recover).toHaveBeenCalledTimes(3)
    expect(io.store.read(io.record)?.status).toMatchObject({ state: 'exhausted', attempts: 3 })

    const rebuilt = createWatchdogStore('/runtime/state/profile-watchdog.json',
      { toHostPath: path => join(tempRoot, basename(path)) }, io.lifecycle)
    const abort = new AbortController()
    const next = { ...io.deps, store: rebuilt, signal: abort.signal, recover: vi.fn(async () => ({ ok: true })) }
    io.advance(30_000)
    try {
      startProfileWatchdog(io.lifecycle.list, next)
      await vi.waitFor(() => expect(rebuilt.read(io.record)?.status.checkedAt).toBe(io.now()))
    } finally { abort.abort() }
    expect(next.recover).not.toHaveBeenCalled()
    expect(rebuilt.read(io.record)?.status.attempts).toBe(3)
  })

  it('反复短暂恢复不能洗掉退避和三次上限，即便期间更换 Manager', async () => {
    let pid: number | null = null
    let sequence = 100
    const io = persistentHarness({
      status: async () => ({ pids: pid ? [pid] : [], manuallyStopped: false }),
      recover: async () => { pid = ++sequence },
    })
    const poll = async (delay: number) => {
      io.advance(delay)
      await watchProfile(io.record, io.deps)
      return io.store.read(io.record)!.status
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await poll(attempt === 3 ? 60_000 : 30_000)
      expect(result).toMatchObject({ state: 'verifying', attempts: attempt })
      expect(await poll(30_000)).toMatchObject({ state: 'healthy', attempts: attempt })
      pid = null
      io.deps.store = createWatchdogStore('/runtime/state/profile-watchdog.json',
        { toHostPath: path => join(tempRoot, basename(path)) }, io.lifecycle)
      if (attempt === 2) expect(await poll(30_000)).toMatchObject({ state: 'backoff', attempts: 2 })
    }
    expect(await poll(30_000)).toMatchObject({ state: 'exhausted', attempts: 3 })
    expect(await poll(10 * 60_000)).toMatchObject({ state: 'exhausted', attempts: 3 })
    expect(io.recover).toHaveBeenCalledTimes(3)
  })

  it('连续健康满十分钟才清空预算，Manager 长时离线和 PID 更换均重新计时', async () => {
    let pid: number | null = null
    const io = persistentHarness({
      status: async () => ({ pids: pid ? [pid] : [], manuallyStopped: false }),
      recover: async () => { pid = 111 },
    })
    const poll = async (delay: number) => {
      io.advance(delay)
      await watchProfile(io.record, io.deps)
      return io.store.read(io.record)!
    }
    expect((await poll(0)).status.attempts).toBe(1)
    expect((await poll(30_000)).status.state).toBe('healthy')
    io.deps.store = createWatchdogStore('/runtime/state/profile-watchdog.json',
      { toHostPath: path => join(tempRoot, basename(path)) }, io.lifecycle)
    expect((await poll(600_000)).status.attempts).toBe(1)
    for (let i = 0; i < 4; i++) await poll(30_000)
    pid = 222
    const changed = await poll(30_000)
    expect(changed.healthySince).toBe(io.now())
    for (let i = 0; i < 19; i++) expect((await poll(30_000)).status.attempts).toBe(1)
    io.deps.store = createWatchdogStore('/runtime/state/profile-watchdog.json',
      { toHostPath: path => join(tempRoot, basename(path)) }, io.lifecycle)
    expect((await poll(30_000)).status).toMatchObject({ state: 'healthy', attempts: 0, nextAttemptAt: null })
  })

  it('两个 Manager 并发看到明确退出时只有一个赢得持久 CAS 并启动', async () => {
    let release!: () => void
    const bothChecking = new Promise<void>(resolve => { release = resolve })
    let checkers = 0
    const status = vi.fn(async (): Promise<RecoveryServiceState> => {
      checkers++
      if (checkers <= 2) {
        if (checkers === 2) release()
        await bothChecking
        return { pids: [], manuallyStopped: false }
      }
      return { pids: [123], manuallyStopped: false }
    })
    const first = persistentHarness({ status })
    const second = {
      ...first,
      store: createWatchdogStore('/runtime/state/profile-watchdog.json',
        { toHostPath: path => join(tempRoot, basename(path)) }, first.lifecycle),
      recover: vi.fn(async () => ({ ok: true })),
    }
    const otherDeps = { ...first.deps, store: second.store, recover: second.recover }
    await Promise.all([watchProfile(first.record, first.deps), watchProfile(first.record, otherDeps)])
    expect(first.recover.mock.calls.length + second.recover.mock.calls.length).toBe(1)
    expect(first.store.read(first.record)?.status.attempts).toBe(1)
  })

  it('Manager 在启动中退出时，十分钟租约阻止后继 Manager 重复启动', async () => {
    let entered!: () => void
    let finish!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const finishStart = new Promise<void>(resolve => { finish = resolve })
    const io = persistentHarness({ recover: async () => { entered(); await finishStart } })
    const inFlight = watchProfile(io.record, io.deps)
    await started
    expect(io.store.read(io.record)?.status).toMatchObject({ state: 'recovering', attempts: 1 })

    const rebuilt = createWatchdogStore('/runtime/state/profile-watchdog.json',
      { toHostPath: path => join(tempRoot, basename(path)) }, io.lifecycle)
    const status = vi.fn(async () => ({ pids: [], manuallyStopped: false }))
    const next = { ...io.deps, store: rebuilt, status, recover: vi.fn(async () => ({ ok: true })) }
    await watchProfile(io.record, next)
    expect(status).not.toHaveBeenCalled()
    expect(next.recover).not.toHaveBeenCalled()
    finish()
    await inFlight
  })

  it('损坏巡检账本时停止自动恢复，不把未知状态当作全新预算', async () => {
    const io = persistentHarness()
    io.corrupt()
    await expect(watchProfile(io.record, io.deps)).rejects.toThrow('状态文件损坏')
    expect(io.recover).not.toHaveBeenCalled()
  })

  it.each(['healthySince', 'patrolEnabledAt'])('巡检账本缺少 %s 时暂停恢复，保留原文件和已用预算', async field => {
    const io = persistentHarness()
    await watchProfile(io.record, io.deps)
    const doc = io.readDocument()
    expect(doc.profiles.alpha.status.attempts).toBe(1)
    delete doc.profiles.alpha[field]
    const path = join(tempRoot, 'profile-watchdog.json')
    const before = JSON.stringify(doc)
    writeFileSync(path, before)
    io.advance(31_000)
    io.recover.mockClear()
    await expect(watchProfile(io.record, io.deps)).rejects.toThrow('暂停自动恢复')
    expect(io.recover).not.toHaveBeenCalled()
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('停止意图改变 revision 后，迟到的巡检和启动回执均不污染新状态', async () => {
    const io = persistentHarness()
    const obsolete = { ...io.record }
    io.lifecycle.begin(identity, 'stopped')
    expect(io.store.save({
      identity, revision: obsolete.revision, generation: 0, pid: null, firstSeenAt: fixedTime,
      patrolEnabledAt: null, healthySince: null,
      status: { state: 'recovering', checkedAt: fixedTime, lastPassAt: null, attempts: 1,
        nextAttemptAt: fixedTime + 600_000, incident: null, lastRecovery: null },
    })).toBe(false)
    await watchProfile(obsolete, io.deps)
    expect(io.recover).not.toHaveBeenCalled()
    expect(io.store.read(obsolete)).toBeFalsy()
    expect(io.lifecycle.read(identity)?.desired).toBe('stopped')
  })

  it('容忍小幅 WSL/跨环境时钟超前，明显超前时报告 clockSkew 且不误报 missingHeartbeat 或重启', async () => {
    const slight = harness({ pids: [123], health: { state: 'ready', lastPassAt: new Date(fixedTime + 1_200).toISOString() } })
    await watchProfile(record, slight.deps)
    expect(slight.state()?.status.state).toBe('healthy')
    expect(slight.state()?.status.lastPassAt).toBe(fixedTime)
    expect(slight.recover).not.toHaveBeenCalled()

    const skewed = harness({ pids: [123], health: { state: 'ready', lastPassAt: new Date(fixedTime + 10_000).toISOString() } })
    await watchProfile(record, skewed.deps)
    expect(skewed.state()?.status.state).toBe('clockSkew')
    expect(skewed.state()?.status.incident).toMatchObject({ cause: 'clockSkew' })
    expect(skewed.recover).not.toHaveBeenCalled()
  })

  it('巡检定时器在 Manager 关闭后不再执行', async () => {
    vi.useFakeTimers()
    const abort = new AbortController()
    const io = harness()
    startProfileWatchdog(() => [record], { ...io.deps, signal: abort.signal })
    expect(io.deps.status).toHaveBeenCalledOnce()
    abort.abort()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(io.deps.status).toHaveBeenCalledOnce()
  })
})
