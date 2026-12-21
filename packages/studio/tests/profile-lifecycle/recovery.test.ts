import { describe, expect, it, vi } from 'vitest'
import {
  recoverProfilesOnStartup,
  type ProfileRecoveryDependencies,
} from '../../src/server/services/profile/lifecycle/recovery.js'
import type {
  LifecycleIdentity,
  LifecycleRecord,
  RecoveryServiceState,
} from '../../src/server/services/profile/lifecycle/types.js'

function profile(name = 'alpha', patch: Partial<LifecycleIdentity> = {}): LifecycleIdentity {
  return {
    profile: name,
    runtimeRoot: '/runtime',
    projectCreatedAt: '2026-12-07T00:00:00.000Z',
    stateDir: `/runtime/projects/${name}/state`,
    port: 3100,
    ...patch,
  }
}

function harness(identities = [profile()]) {
  let revision = 0
  const records = new Map<string, LifecycleRecord>()
  const states = new Map<string, RecoveryServiceState>()
  const occupiedPorts = new Set<number>()
  const sameIdentity = (left: LifecycleIdentity, right: LifecycleIdentity) =>
    JSON.stringify(left) === JSON.stringify(right)
  const seed = (identity: LifecycleIdentity, desired: 'running' | 'stopped' = 'running') => {
    const record: LifecycleRecord = {
      identity, desired, revision: ++revision, updatedAt: '2026-12-07T01:00:00.000Z',
    }
    records.set(identity.profile, record)
    return record
  }
  const read = vi.fn((identity: LifecycleIdentity) => {
    const record = records.get(identity.profile)
    return record && sameIdentity(record.identity, identity) ? structuredClone(record) : null
  })
  const complete = vi.fn((identity: LifecycleIdentity, expected: number, desired: 'running' | 'stopped') => {
    const record = records.get(identity.profile)
    if (!record || record.revision !== expected || !sameIdentity(record.identity, identity)) return false
    records.set(identity.profile, { ...record, desired, lastError: null })
    return true
  })
  const recordError = vi.fn((identity: LifecycleIdentity, expected: number, error: string) => {
    const record = records.get(identity.profile)
    if (!record || record.revision !== expected || !sameIdentity(record.identity, identity)) return false
    records.set(identity.profile, { ...record, lastError: error })
    return true
  })
  const status = vi.fn(async (identity: LifecycleIdentity) =>
    states.get(identity.profile) ?? { pids: [], manuallyStopped: false })
  const start = vi.fn(async (identity: LifecycleIdentity) => {
    states.set(identity.profile, { pids: [1234], manuallyStopped: false })
    return { action: 'start', ok: true, state: 'running', verified: true }
  })
  const deps: ProfileRecoveryDependencies = {
    identities: () => identities,
    store: { read, complete, recordError },
    status,
    isPortListening: vi.fn((port) => occupiedPorts.has(port)),
    start,
    log: vi.fn(),
  }
  return { deps, seed, records, states, occupiedPorts, read, complete, recordError, status, start }
}

describe('Profile 启动恢复', () => {
  it('仅恢复明确 running、无进程、无停止标记且端口空闲的当前 Profile', async () => {
    const io = harness()
    io.seed(profile())
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result).toEqual({ started: ['alpha'], alreadyRunning: [], skipped: [], failed: [] })
    expect(io.start).toHaveBeenCalledOnce()
    expect(io.complete).toHaveBeenCalledWith(profile(), 1, 'running')
  })

  it.each([{ pids: [] }, { pids: [1234] }])('未知历史即使有进程也不采纳运行意图：%j', async ({ pids }) => {
    const io = harness()
    io.states.set('alpha', { pids, manuallyStopped: false })
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.skipped[0].reason).toContain('没有明确的运行意图')
    expect(io.records.size).toBe(0)
    expect(io.start).not.toHaveBeenCalled()
    expect(io.complete).not.toHaveBeenCalled()
  })

  it('明确 stopped 的 Profile 保持停止', async () => {
    const io = harness()
    io.seed(profile(), 'stopped')
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.skipped[0].reason).toContain('明确停止')
    expect(io.status).not.toHaveBeenCalled()
    expect(io.start).not.toHaveBeenCalled()
  })

  it.each([{ pids: [1234] }, { pids: [1234, 2345] }])('进程仍活时不依赖 API 就绪状态，也不重复启动：%j', async ({ pids }) => {
    const io = harness()
    io.seed(profile())
    io.states.set('alpha', { pids, manuallyStopped: false })
    expect((await recoverProfilesOnStartup(io.deps)).alreadyRunning).toEqual(['alpha'])
    expect(io.deps.isPortListening).not.toHaveBeenCalled()
    expect(io.start).not.toHaveBeenCalled()
  })

  it.each([{ pids: [] }, { pids: [1234] }])('手动停止标记优先于 running 记录和进程：%j', async ({ pids }) => {
    const io = harness()
    io.seed(profile())
    io.states.set('alpha', { pids, manuallyStopped: true })
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.skipped[0].reason).toContain('手动停止标记')
    expect(io.records.get('alpha')?.desired).toBe('stopped')
    expect(io.start).not.toHaveBeenCalled()
  })

  it('端口被其他进程占用时不启动、不停止其他进程', async () => {
    const io = harness()
    io.seed(profile())
    io.occupiedPorts.add(3100)
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.skipped[0].reason).toContain('端口 3100 已被占用')
    expect(io.start).not.toHaveBeenCalled()
    expect(io.records.get('alpha')?.desired).toBe('running')
  })

  it.each([
    { runtimeRoot: '/another-runtime' },
    { projectCreatedAt: '2026-12-07T03:00:00.000Z' },
    { projectCreatedAt: null },
    { stateDir: '/another-state' },
    { port: 4100 },
  ])('同名旧身份不恢复：%j', async (patch) => {
    const io = harness()
    io.seed(profile('alpha', patch))
    expect((await recoverProfilesOnStartup(io.deps)).skipped[0].reason).toContain('没有明确')
    expect(io.start).not.toHaveBeenCalled()
  })

  it('即使存储误返回同名旧身份，也不会启动', async () => {
    const io = harness()
    const old = io.seed(profile('alpha', { runtimeRoot: '/old' }))
    io.read.mockReturnValue(old)
    expect((await recoverProfilesOnStartup(io.deps)).skipped).toHaveLength(1)
    expect(io.start).not.toHaveBeenCalled()
  })

  it('运行意图存储不可读时保守跳过', async () => {
    const io = harness()
    io.read.mockImplementation(() => { throw new Error('状态文件损坏') })
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.failed[0].error).toContain('状态文件损坏')
    expect(io.status).not.toHaveBeenCalled()
    expect(io.start).not.toHaveBeenCalled()
  })

  it('进程状态不可读时不启动', async () => {
    const io = harness()
    io.seed(profile())
    io.status.mockRejectedValue(new Error('无法运行状态脚本'))
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.failed[0].error).toContain('无法确认进程状态')
    expect(io.start).not.toHaveBeenCalled()
  })

  it.each([
    null, {}, { pids: [], manuallyStopped: undefined },
    { pids: [-1], manuallyStopped: false },
    { pids: ['1234'], manuallyStopped: false },
  ])('状态格式无效时不把它当成没有进程：%j', async (invalid) => {
    const io = harness()
    io.seed(profile())
    io.status.mockResolvedValue(invalid as RecoveryServiceState)
    expect((await recoverProfilesOnStartup(io.deps)).failed[0].error).toContain('状态格式无效')
    expect(io.start).not.toHaveBeenCalled()
  })

  it('等待状态期间的新停止意图阻止恢复', async () => {
    const io = harness()
    io.seed(profile())
    io.status.mockImplementation(async () => {
      io.seed(profile(), 'stopped')
      return { pids: [], manuallyStopped: false }
    })
    expect((await recoverProfilesOnStartup(io.deps)).skipped[0].reason).toContain('运行意图已变化')
    expect(io.start).not.toHaveBeenCalled()
  })

  it('即使新操作仍是 running，revision 变化也使旧恢复失效', async () => {
    const io = harness()
    io.seed(profile())
    io.status.mockImplementation(async () => {
      io.seed(profile())
      return { pids: [], manuallyStopped: false }
    })
    expect((await recoverProfilesOnStartup(io.deps)).skipped).toHaveLength(1)
    expect(io.start).not.toHaveBeenCalled()
  })

  it('端口探测之后再次复读，避免覆盖刚发生的停止', async () => {
    const io = harness()
    io.seed(profile())
    io.deps.isPortListening = () => {
      io.seed(profile(), 'stopped')
      return false
    }
    expect((await recoverProfilesOnStartup(io.deps)).skipped[0].reason).toContain('运行意图已变化')
    expect(io.start).not.toHaveBeenCalled()
  })

  it('复读存储失败时不启动', async () => {
    const io = harness()
    const record = io.seed(profile())
    io.read.mockReturnValueOnce(record).mockImplementation(() => { throw new Error('读取失败') })
    expect((await recoverProfilesOnStartup(io.deps)).failed[0].error).toContain('读取失败')
    expect(io.start).not.toHaveBeenCalled()
  })

  it('手动停止标记不会用旧 revision 覆盖并发的新操作', async () => {
    const io = harness()
    io.seed(profile())
    io.status.mockImplementation(async () => {
      io.seed(profile())
      return { pids: [], manuallyStopped: true }
    })
    await recoverProfilesOnStartup(io.deps)
    expect(io.complete).not.toHaveBeenCalled()
    expect(io.records.get('alpha')?.desired).toBe('running')
    expect(io.start).not.toHaveBeenCalled()
  })

  it('启动失败保留 running 并记录错误，当前 pass 不会无限重试', async () => {
    const io = harness()
    io.seed(profile())
    io.start.mockResolvedValue({ action: 'start', ok: false, state: 'stopped', verified: false })
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.failed).toEqual([{ name: 'alpha', error: 'Profile 启动失败' }])
    expect(io.records.get('alpha')).toMatchObject({ desired: 'running', lastError: 'Profile 启动失败' })
    expect(io.start).toHaveBeenCalledOnce()
  })

  it('启动抛错也保留运行意图并记录错误', async () => {
    const io = harness()
    io.seed(profile())
    io.start.mockRejectedValue(new Error('启动脚本失败'))
    expect((await recoverProfilesOnStartup(io.deps)).failed[0].error).toBe('启动脚本失败')
    expect(io.records.get('alpha')).toMatchObject({ desired: 'running', lastError: '启动脚本失败' })
  })

  it('启动结果显式未通过验证时不能算启动成功', async () => {
    const io = harness()
    io.seed(profile())
    io.start.mockResolvedValue({ action: 'start', ok: true, state: 'stopped', verified: false })
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.started).toEqual([])
    expect(result.failed).toHaveLength(1)
  })

  it('排队期间被停止所拦截的启动归为跳过', async () => {
    const io = harness()
    io.seed(profile())
    io.deps.start = vi.fn(async () => ({
      action: 'start', ok: true, skipped: true, output: 'Profile 已手动停止，跳过恢复',
    }))
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.skipped[0].reason).toContain('手动停止')
    expect(result.failed).toEqual([])
    expect(io.complete).not.toHaveBeenCalled()
    expect(io.recordError).not.toHaveBeenCalled()
  })

  it('旧启动的迟到失败不污染后续 stop 操作', async () => {
    const io = harness()
    io.seed(profile())
    io.start.mockImplementation(async () => {
      io.seed(profile(), 'stopped')
      throw new Error('旧启动失败')
    })
    await recoverProfilesOnStartup(io.deps)
    expect(io.records.get('alpha')).toMatchObject({ desired: 'stopped', revision: 2 })
    expect(io.records.get('alpha')?.lastError).toBeUndefined()
  })

  it('旧启动的迟到成功不覆盖后续 stop 操作', async () => {
    const io = harness()
    io.seed(profile())
    io.start.mockImplementation(async () => {
      io.seed(profile(), 'stopped')
      return { action: 'start', ok: true, state: 'running', verified: true }
    })
    await recoverProfilesOnStartup(io.deps)
    expect(io.records.get('alpha')).toMatchObject({ desired: 'stopped', revision: 2 })
  })

  it('一个 Profile 状态失败不阻止其他明确 running 的 Profile 恢复', async () => {
    const first = profile()
    const second = profile('beta', { port: 3101 })
    const io = harness([first, second])
    io.seed(first)
    io.seed(second)
    io.status.mockRejectedValueOnce(new Error('alpha 不可读'))
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.failed[0].name).toBe('alpha')
    expect(result.started).toEqual(['beta'])
  })

  it('已取消时不探测也不启动任何后续 Profile', async () => {
    const io = harness([profile(), profile('beta', { port: 3101 })])
    io.seed(profile())
    const controller = new AbortController()
    controller.abort()
    io.deps.signal = controller.signal
    expect((await recoverProfilesOnStartup(io.deps)).skipped).toHaveLength(2)
    expect(io.status).not.toHaveBeenCalled()
    expect(io.start).not.toHaveBeenCalled()
  })

  it('等待状态时关闭 Manager，不启动当前及后续 Profile', async () => {
    const first = profile()
    const second = profile('beta', { port: 3101 })
    const io = harness([first, second])
    io.seed(first)
    io.seed(second)
    const controller = new AbortController()
    io.deps.signal = controller.signal
    io.status.mockImplementation(async () => {
      controller.abort()
      return { pids: [], manuallyStopped: false }
    })
    expect((await recoverProfilesOnStartup(io.deps)).skipped).toHaveLength(2)
    expect(io.start).not.toHaveBeenCalled()
  })

  it('启动完成后关闭 Manager，不再启动下一个 Profile', async () => {
    const first = profile()
    const second = profile('beta', { port: 3101 })
    const io = harness([first, second])
    io.seed(first)
    io.seed(second)
    const controller = new AbortController()
    io.deps.signal = controller.signal
    io.start.mockImplementation(async () => {
      controller.abort()
      return { action: 'start', ok: true, state: 'running', verified: true }
    })
    const result = await recoverProfilesOnStartup(io.deps)
    expect(result.started).toEqual(['alpha'])
    expect(result.skipped[0].name).toBe('beta')
    expect(io.start).toHaveBeenCalledOnce()
  })

  it('连续两次恢复保持幂等，已恢复的进程不再启动', async () => {
    const io = harness()
    io.seed(profile())
    expect((await recoverProfilesOnStartup(io.deps)).started).toEqual(['alpha'])
    expect((await recoverProfilesOnStartup(io.deps)).alreadyRunning).toEqual(['alpha'])
    expect(io.start).toHaveBeenCalledOnce()
  })
})
