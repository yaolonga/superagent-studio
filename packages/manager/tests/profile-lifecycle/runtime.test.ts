import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProfileLifecycleStoreOptions } from '../../src/server/services/profile/lifecycle/store.js'
import type {
  LifecycleIdentity,
  LifecycleRecord,
  ProfileServiceResult,
} from '../../src/server/services/profile/lifecycle/types.js'

const mocks = vi.hoisted(() => {
  const records = new Map<string, LifecycleRecord>()
  const sameIdentity = (left: LifecycleIdentity, right: LifecycleIdentity) =>
    JSON.stringify(left) === JSON.stringify(right)
  const store = {
    read: vi.fn((identity: LifecycleIdentity) => {
      const record = records.get(identity.profile)
      return record && sameIdentity(record.identity, identity) ? structuredClone(record) : null
    }),
    begin: vi.fn((identity: LifecycleIdentity, desired: 'running' | 'stopped' = 'stopped') => {
      const record = {
        identity, desired, revision: (records.get(identity.profile)?.revision ?? 0) + 1,
        updatedAt: '2026-12-07T00:00:00.000Z', lastError: null,
      }
      records.set(identity.profile, record)
      return structuredClone(record)
    }),
    complete: vi.fn((identity: LifecycleIdentity, revision: number, desired: 'running' | 'stopped') => {
      const record = records.get(identity.profile)
      if (!record || record.revision !== revision || !sameIdentity(record.identity, identity)) return false
      record.desired = desired
      record.lastError = null
      return true
    }),
    recordError: vi.fn((identity: LifecycleIdentity, revision: number, error: string) => {
      const record = records.get(identity.profile)
      if (!record || record.revision !== revision || !sameIdentity(record.identity, identity)) return false
      record.lastError = error
      return true
    }),
    remove: vi.fn((name: string) => { records.delete(name) }),
    list: vi.fn(() => [...records.values()]),
  }
  return {
    records, store, sameIdentity,
    health: vi.fn(), watchdogRead: vi.fn(), watchdogSave: vi.fn(() => true),
    createStore: vi.fn((_path: string, _options?: ProfileLifecycleStoreOptions) => store),
    files: new Map<string, string>(),
    overlays: new Map<string, { port?: number; stateDir?: string }>(),
    projects: new Map<string, { createdAt?: string }>(),
    listDir: vi.fn(), readOverlay: vi.fn(), readProject: vi.fn(),
    run: vi.fn(), isPortListening: vi.fn(),
    rtExists: vi.fn(), rtReadText: vi.fn(), rtMkdir: vi.fn(), rtWriteText: vi.fn(),
    rtChmod: vi.fn(), toHostPath: vi.fn((path: string) => `/host${path}`),
  }
})

vi.mock('../../src/server/infra/dsh-client.js', () => ({
  listDir: mocks.listDir, readOverlay: mocks.readOverlay, readProject: mocks.readProject, health: mocks.health,
}))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated/runtime', lifecycleFile: '/isolated/runtime/state/profile-lifecycle.json' },
  PROFILES: '/isolated/runtime/profiles',
  PROJECTS: '/isolated/runtime/projects',
  run: mocks.run,
  isPortListening: mocks.isPortListening,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  rtExists: mocks.rtExists, rtReadText: mocks.rtReadText,
  rtMkdir: mocks.rtMkdir, rtWriteText: mocks.rtWriteText,
  rtChmod: mocks.rtChmod, toHostPath: mocks.toHostPath,
}))
vi.mock('../../src/server/services/profile/lifecycle/store.js', () => ({
  createProfileLifecycleStore: mocks.createStore, sameIdentity: mocks.sameIdentity,
}))
vi.mock('../../src/server/services/profile/lifecycle/watchdog-store.js', () => ({
  createWatchdogStore: () => ({ read: mocks.watchdogRead, save: mocks.watchdogSave }),
}))

type Runtime = typeof import('../../src/server/services/profile/lifecycle/runtime.js')
const identity: LifecycleIdentity = {
  profile: 'alpha', runtimeRoot: '/isolated/runtime',
  projectCreatedAt: '2026-12-07T00:00:00.000Z',
  stateDir: '/isolated/runtime/projects/alpha/state', port: 3100,
}
const entry = (name: string, directory = true) => ({ name, isDirectory: () => directory })
const statusResult = (pids: number[], manuallyStopped = false, code = pids.length === 1 ? 0 : 1) => ({
  ok: code === 0, code,
  stdout: JSON.stringify({ pids, manually_stopped: manuallyStopped }), stderr: '',
})
const rememberRunning = () => {
  mocks.records.set('alpha', {
    identity: structuredClone(identity), desired: 'running', revision: 7,
    updatedAt: '2026-12-07T00:00:00.000Z',
  })
}

describe('Profile 生命周期 RuntimeAdapter', () => {
  let runtime: Runtime

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    mocks.records.clear()
    mocks.files.clear()
    mocks.overlays.clear()
    mocks.projects.clear()
    mocks.overlays.set('alpha', { port: 3100 })
    mocks.projects.set('alpha', { createdAt: identity.projectCreatedAt! })
    mocks.files.set('/isolated/runtime/projects/alpha/machine.patch.yml', 'fixture')
    mocks.listDir.mockReturnValue([entry('alpha')])
    mocks.readOverlay.mockImplementation((name: string) => mocks.overlays.get(name) ?? {})
    mocks.readProject.mockImplementation((name: string) => mocks.projects.get(name) ?? {})
    mocks.rtExists.mockImplementation((path: string) => mocks.files.has(path))
    mocks.rtReadText.mockImplementation((path: string) => mocks.files.get(path))
    mocks.isPortListening.mockReturnValue(false)
    mocks.run.mockReset().mockResolvedValue(statusResult([]))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    runtime = await import('../../src/server/services/profile/lifecycle/runtime.js')
  })

  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  const supervise = () => {
    rememberRunning()
    mocks.files.set('/isolated/runtime/profiles/alpha', '')
    mocks.files.set('/isolated/runtime/projects/alpha/project.json', JSON.stringify({ createdAt: identity.projectCreatedAt }))
    mocks.health.mockImplementation(async () => ({ state: 'ready', lastPassAt: new Date().toISOString() }))
    const abort = new AbortController()
    const invoke = vi.fn(async (_name: string, action: string) => ({ action, ok: true, verified: true }))
    const controller = runtime.profileLifecycleController(invoke)
    runtime.superviseRuntimeProfiles(controller, abort.signal)
    return { controller, invoke, abort }
  }

  it.each([
    ['初检', 1], ['启动前核查', 2], ['启动后确认', 3], ['恢复后复查', 4],
  ] as const)('在%s期间手停，意图立即生效，停止脚本等 status 释放锁后才执行', async (_stage, probe) => {
    for (let i = 1; i < probe; i++) mocks.run.mockResolvedValueOnce(statusResult(i < 3 ? [] : [1234]))
    let release!: (status: ReturnType<typeof statusResult>) => void
    mocks.run.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const { abort, controller, invoke } = supervise()
    try {
      await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(probe))
      const stopping = controller.execute('alpha', 'stop', { origin: 'user' })
      expect(mocks.records.get('alpha')).toMatchObject({ desired: 'stopped', revision: 8 })
      await new Promise(resolve => setImmediate(resolve))
      const started = probe > 2 ? ['start'] : []
      expect(invoke.mock.calls.map(([, action]) => action)).toEqual(started)
      release(statusResult(probe < 3 ? [] : [1234]))
      await expect(stopping).resolves.toMatchObject({ ok: true, action: 'stop' })
      await new Promise(resolve => setImmediate(resolve))
      expect(invoke.mock.calls.map(([, action]) => action)).toEqual([...started, 'stop'])
      expect(mocks.run).toHaveBeenCalledTimes(probe)
      expect(mocks.health).not.toHaveBeenCalled()
      expect(mocks.records.get('alpha')).toMatchObject({ desired: 'stopped', lastError: null })
    } finally {
      abort.abort()
      release(statusResult([]))
    }
  })

  it('巡检确认进程退出后可在同一 Profile 启动、复查并观察心跳', async () => {
    mocks.run.mockResolvedValueOnce(statusResult([])).mockResolvedValueOnce(statusResult([]))
      .mockResolvedValue(statusResult([1234]))
    const { abort, invoke, controller } = supervise()
    try {
      await vi.waitFor(() => expect(mocks.watchdogSave).toHaveBeenLastCalledWith(expect.objectContaining({
        pid: 1234, status: expect.objectContaining({ state: 'verifying', attempts: 1 }),
      })))
      expect(invoke).toHaveBeenCalledOnce()
      expect(invoke).toHaveBeenCalledWith('alpha', 'start', true)
      expect(mocks.health).toHaveBeenCalledWith(3100)
      expect(controller.isBusy('alpha')).toBe(false)
    } finally { abort.abort() }
  })

  it('手停未确认后仅公开重试状态，重试成功后清除且保持取消自动恢复', async () => {
    rememberRunning()
    const invoke = vi.fn().mockResolvedValueOnce({ action: 'stop', ok: false, verified: false, error: '脚本内部输出' })
      .mockResolvedValueOnce({ action: 'stop', ok: true, verified: true })
    const controller = runtime.profileLifecycleController(invoke)
    await controller.execute('alpha', 'stop', { origin: 'user' })
    expect(runtime.profileWatchdogView('alpha')).toEqual({ desired: 'stopped', stopUnconfirmed: true })
    await controller.execute('alpha', 'stop', { origin: 'user' })
    expect(runtime.profileWatchdogView('alpha')).toEqual({ desired: 'stopped', stopUnconfirmed: false })
    expect(mocks.watchdogRead).not.toHaveBeenCalled()
  })

  it.each([
    { code: 1, pids: [], manual: true, attention: undefined },
    { code: 2, pids: [1234], manual: false, attention: 'component' },
    { code: 3, pids: [2345], manual: false, attention: 'setup' },
  ])('status 退出 $code 仍解析合法 JSON，而不依赖管理 API', async ({ code, pids, manual, attention }) => {
    mocks.run.mockResolvedValue(statusResult(pids, manual, code))
    await expect(runtime.profileServiceState(identity)).resolves.toEqual({ pids, manuallyStopped: manual, attention })
    expect(mocks.run).toHaveBeenCalledWith('python3', [
      '/isolated/runtime/bundles/dsh-superagent/scripts/dsh-superagent',
      '--profile', 'alpha', '--url', 'http://127.0.0.1:3100', 'status',
    ], 15_000, expect.objectContaining({
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
      http_proxy: '', https_proxy: '', all_proxy: '',
      NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
    }))
  })

  it.each([
    'invalid json', 'null', '{}', '[]',
    '{"pids":[],"manually_stopped":"false"}',
    '{"pids":[0],"manually_stopped":false}',
    '{"pids":[-1],"manually_stopped":false}',
    '{"pids":[1.5],"manually_stopped":false}',
    '{"pids":["1234"],"manually_stopped":false}',
    '{"pids":[],"manually_stopped":false,"url":"http://127.0.0.1:3101"}',
  ])('status 非法返回 fail closed：%s', async (stdout) => {
    mocks.run.mockResolvedValue({ ok: false, code: 1, stdout, stderr: '状态不可读' })
    await expect(runtime.profileServiceState(identity)).rejects.toThrow()
  })

  it.each([0, 2, 3, 127, -1])('空 PID 但退出码为 %d 时不可视为确认退出', async code => {
    mocks.run.mockResolvedValue(statusResult([], false, code))
    await expect(runtime.profileServiceState(identity)).rejects.toThrow()
  })

  it('单个坏 metadata、缺端口或普通文件不阻止有效 Profile 恢复', async () => {
    rememberRunning()
    mocks.listDir.mockReturnValue([
      entry('bad-json'), entry('no-port'), entry('README.md', false), entry('alpha'),
    ])
    mocks.overlays.set('bad-json', { port: 3101 })
    mocks.files.set('/isolated/runtime/projects/bad-json/project.json', '{ invalid json')
    const start = vi.fn(async () => ({ action: 'start', ok: true, verified: true }))
    mocks.run.mockResolvedValueOnce(statusResult([])).mockResolvedValueOnce(statusResult([1234]))
    const result = await runtime.recoverRuntimeProfiles(start, new AbortController().signal)
    expect(result.started).toEqual(['alpha'])
    expect(start).toHaveBeenCalledOnce()
    expect(start).toHaveBeenCalledWith(identity, 7)
    expect(console.warn).toHaveBeenCalledTimes(2)
    expect(mocks.readOverlay).not.toHaveBeenCalledWith('README.md')
    expect(mocks.run).toHaveBeenCalledTimes(2)
  })

  it('unknown 历史不运行状态脚本、不启动、不采纳 running', async () => {
    const start = vi.fn()
    const result = await runtime.recoverRuntimeProfiles(start, new AbortController().signal)
    expect(result.skipped[0].reason).toContain('没有明确的运行意图')
    expect(start).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.store.begin).not.toHaveBeenCalled()
  })

  it('旧巡检不能用过期的手停标记覆盖新一轮用户启动', async () => {
    rememberRunning()
    const target = structuredClone(mocks.records.get('alpha')!)
    mocks.records.get('alpha')!.revision++
    mocks.run.mockResolvedValue(statusResult([], true))
    const start = vi.fn()
    const summary = await runtime.recoverRuntimeProfiles(start, new AbortController().signal, target)
    expect(summary.skipped).toHaveLength(1)
    expect(mocks.run).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(mocks.records.get('alpha')?.desired).toBe('running')
  })

  it('恢复进入真实 controller 时传 respect-stop，脚本后的手动停止结果归为跳过', async () => {
    rememberRunning()
    mocks.run.mockResolvedValueOnce(statusResult([])).mockResolvedValueOnce(statusResult([], true, 1))
    const invoke = vi.fn(async (name: string, action: string, respectStop: boolean): Promise<ProfileServiceResult> => ({
      action, ok: true, output: `${name} ${respectStop ? '--respect-stop' : ''}：已手动停止`,
    }))
    const controller = runtime.profileLifecycleController(invoke)
    const result = await runtime.recoverRuntimeProfiles((item, revision) =>
      controller.execute(item.profile, 'start', { origin: 'recovery', revision }),
    new AbortController().signal)
    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledWith('alpha', 'start', true)
    expect(result.started).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.failed).toEqual([])
    expect(mocks.run).toHaveBeenCalledTimes(2)
  })

  it.each([{ pids: [] }, { pids: [1234, 2345] }])('启动返回成功但没有唯一 PID 时标记恢复失败：%j', async ({ pids }) => {
    rememberRunning()
    mocks.run.mockResolvedValueOnce(statusResult([])).mockResolvedValueOnce(statusResult(pids))
    const result = await runtime.recoverRuntimeProfiles(
      vi.fn(async () => ({ action: 'start', ok: true })), new AbortController().signal,
    )
    expect(result.started).toEqual([])
    expect(result.failed[0].error).toContain('未找到唯一的服务进程')
    expect(mocks.records.get('alpha')?.desired).toBe('running')
    expect(mocks.records.get('alpha')?.lastError).toContain('未找到唯一')
  })

  it('创建成功且唯一 PID 无 manual 标记时才登记 running', async () => {
    mocks.run.mockResolvedValue(statusResult([1234]))
    const controller = runtime.profileLifecycleController(vi.fn())
    await runtime.rememberCreatedProfile('alpha', controller)
    expect(mocks.store.begin).toHaveBeenCalledOnce()
    expect(mocks.store.begin).toHaveBeenCalledWith(identity, 'running')
  })

  it.each([
    { pids: [], manual: false },
    { pids: [1234, 2345], manual: false },
    { pids: [1234], manual: true },
  ])('创建后状态不满足唯一运行条件时拒绝登记：%j', async ({ pids, manual }) => {
    mocks.run.mockResolvedValue(statusResult(pids, manual))
    const controller = runtime.profileLifecycleController(vi.fn())
    await expect(runtime.rememberCreatedProfile('alpha', controller)).rejects.toThrow('未登记自动恢复')
    expect(mocks.store.begin).not.toHaveBeenCalled()
  })

  it('创建期间已收到停止意图时，不用创建完成覆盖它', async () => {
    rememberRunning()
    mocks.records.get('alpha')!.desired = 'stopped'
    mocks.run.mockResolvedValue(statusResult([1234]))
    await runtime.rememberCreatedProfile('alpha', runtime.profileLifecycleController(vi.fn()))
    expect(mocks.store.begin).not.toHaveBeenCalled()
    expect(mocks.records.get('alpha')?.desired).toBe('stopped')
  })

  it('创建执行期间 pending 为 true，同名重入拒绝，成功后清理标记', async () => {
    let finish!: (value: string) => void
    const duplicate = vi.fn(async () => '不应执行')
    expect(runtime.isProfileCreationPending('alpha')).toBe(false)
    const task = runtime.withProfileCreation('alpha', () => new Promise<string>((resolve) => { finish = resolve }))
    try {
      expect(runtime.isProfileCreationPending('alpha')).toBe(true)
      await expect(runtime.withProfileCreation('alpha', duplicate)).rejects.toThrow('项目正在创建')
      expect(duplicate).not.toHaveBeenCalled()
      expect(runtime.isProfileCreationPending('alpha')).toBe(true)
    } finally { finish('created') }
    await expect(task).resolves.toBe('created')
    expect(runtime.isProfileCreationPending('alpha')).toBe(false)
  })

  it('不同项目创建标记彼此独立，一个完成不清除另一个 pending', async () => {
    let finishAlpha!: () => void
    let finishBeta!: () => void
    const alpha = runtime.withProfileCreation('alpha', () => new Promise<void>((resolve) => { finishAlpha = resolve }))
    const beta = runtime.withProfileCreation('beta', () => new Promise<void>((resolve) => { finishBeta = resolve }))
    try {
      expect(runtime.isProfileCreationPending('alpha')).toBe(true)
      expect(runtime.isProfileCreationPending('beta')).toBe(true)
      finishBeta()
      await beta
      expect(runtime.isProfileCreationPending('beta')).toBe(false)
      expect(runtime.isProfileCreationPending('alpha')).toBe(true)
    } finally { finishAlpha(); finishBeta() }
    await Promise.all([alpha, beta])
    expect(runtime.isProfileCreationPending('alpha')).toBe(false)
    expect(runtime.isProfileCreationPending('beta')).toBe(false)
  })

  it('异步拒绝或同步抛错均 finally 清理创建标记，允许随后再次创建', async () => {
    const failure = new Error('创建脚本失败')
    await expect(runtime.withProfileCreation('alpha', async () => {
      expect(runtime.isProfileCreationPending('alpha')).toBe(true)
      throw failure
    })).rejects.toBe(failure)
    expect(runtime.isProfileCreationPending('alpha')).toBe(false)
    await expect(runtime.withProfileCreation('alpha', () => { throw failure })).rejects.toBe(failure)
    expect(runtime.isProfileCreationPending('alpha')).toBe(false)
    await expect(runtime.withProfileCreation('alpha', async () => 'retry-created')).resolves.toBe('retry-created')
    expect(runtime.isProfileCreationPending('alpha')).toBe(false)
  })

  it('状态写入与权限 hooks 显式注入，创建 store 不操作真实运行时', () => {
    expect(runtime.profileLifecycleStore()).toBe(mocks.store)
    expect(runtime.profileLifecycleStore()).toBe(mocks.store)
    expect(mocks.createStore).toHaveBeenCalledOnce()
    const [file, hooks] = mocks.createStore.mock.calls[0]
    expect(file).toBe('/isolated/runtime/state/profile-lifecycle.json')
    expect(mocks.rtMkdir).not.toHaveBeenCalled()
    expect(mocks.rtWriteText).not.toHaveBeenCalled()
    expect(mocks.rtChmod).not.toHaveBeenCalled()
    hooks!.ensureDir!('/isolated/runtime/state')
    hooks!.writeText!('/isolated/runtime/state/fixture.tmp', '{}')
    hooks!.applyPermissions!('/isolated/runtime/state/fixture.tmp', 0o600)
    expect(hooks!.toHostPath!('/isolated/runtime/state')).toBe('/host/isolated/runtime/state')
    expect(mocks.rtMkdir).toHaveBeenCalledWith('/isolated/runtime/state')
    expect(mocks.rtWriteText).toHaveBeenCalledWith('/isolated/runtime/state/fixture.tmp', '{}', 0o600)
    expect(mocks.rtChmod).toHaveBeenCalledWith('/isolated/runtime/state/fixture.tmp', 0o600)
  })
})
