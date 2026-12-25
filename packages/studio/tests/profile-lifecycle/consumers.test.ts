import { beforeEach, describe, expect, it, vi } from 'vitest'

const memory = vi.hoisted(() => ({
  names: ['alpha'],
  execute: vi.fn(),
  state: vi.fn(),
  management: vi.fn(),
  health: vi.fn(),
  exists: vi.fn(),
  overlays: {} as Record<string, { host?: string; port?: number }>,
  projects: {} as Record<string, any>,
  listeningPorts: new Set<number>(),
  sharedModel: { provider: 'shared-default', model: 'm1' } as {
    provider: string | null
    model: string | null
  },
  run: vi.fn(() => {
    throw new Error('消费者测试禁止执行外部命令')
  }),
  write: vi.fn(() => {
    throw new Error('消费者测试禁止写入运行时')
  }),
}))

vi.mock('../../src/server/infra/dsh-client.js', () => ({
  listDir: () => memory.names.map((name) => ({ name, isDirectory: () => true })),
  readOverlay: (name: string) => memory.overlays[name] ?? { host: '127.0.0.1', port: 3456 },
  readProject: (name: string) => memory.projects[name] ?? {},
  readModels: () => memory.sharedModel,
  management: (...args: unknown[]) => memory.management(...args),
  health: memory.health,
  keyFromEnv: () => '',
  panelToken: () => undefined,
  panelTokens: () => new Map(),
  readProfilePackage: () => ({ dependencies: {}, bundles: [] }),
}))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated', state: '/isolated/state', node: '/isolated/toolchain/node', bin: '/isolated/bin', dshHome: '/isolated/dsh-home' },
  PROJECTS: '/isolated/projects',
  PROFILES: '/isolated/profiles',
  LOGS: '/isolated/logs',
  MODELS: '/isolated/models.patch.yml',
  PORT: 3090,
  RUNTIME: '/isolated',
  isPortListening: (port: number) => memory.listeningPorts.has(port),
  getPanelProxyEnabled: () => false,
  proxyEnv: () => ({}),
  run: memory.run,
  runStreaming: memory.run,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  IS_WIN_HOST: false,
  USES_WSL: false,
  WSL_INFO: {},
  toRuntimePath: (path: string) => path,
  rtExists: memory.exists,
  rtReadText: () => '',
  rtStat: () => ({ mtimeMs: 0 }),
  rtMkdir: memory.write,
  rtWriteText: memory.write,
  rtRemoveFileSync: memory.write,
  rtRemoveTree: memory.write,
  toHostPath: (path: string) => path,
}))
vi.mock('../../src/server/services/catalog.js', () => ({
  listDownloaded: () => [],
  specName: (value: string) => value,
  clearProfileModel: vi.fn(),
  downloadPlugins: vi.fn(),
  writeProfileModel: vi.fn(),
  writeProfileProviders: vi.fn(),
}))
vi.mock('../../src/server/services/identity.js', () => ({ readDingtalkIdentity: () => undefined }))
vi.mock('../../src/server/services/profile-env/runtime.js', () => ({ ensureProfileServiceLoadsSkillsEnv: vi.fn() }))
vi.mock('../../src/server/services/skills/catalog.js', () => ({ listSkills: () => [] }))
vi.mock('../../src/server/services/skills/bindings.js', () => ({ syncProfileSkillsAndEnv: vi.fn() }))
vi.mock('../../src/server/services/mcps/definitions.js', () => ({ listMcps: () => [] }))
vi.mock('../../src/server/services/mcps/bindings.js', () => ({ syncProfileMcpsAndEnv: vi.fn() }))
vi.mock('../../src/server/services/templates.js', () => ({
  getTemplate: () => null,
  assertSafeClonePath: (value: string) => value,
}))
vi.mock('../../src/server/services/workflow-apply.js', () => ({ syncExecutorPrepareRuntime: vi.fn() }))
vi.mock('../../src/server/services/profile/environment.js', () => ({
  applyWorkflowTemplateToProfile: vi.fn(),
  getProfileSharedEnvState: vi.fn(),
  saveProfileSharedEnv: vi.fn(),
  saveProfileSkillsConfig: vi.fn(),
  saveProfileMcpsConfig: vi.fn(),
}))
// 保留真实消费者；在生命周期边界返回结果，禁止进入服务脚本、状态库与真实 Profile。
vi.mock('../../src/server/services/profile/lifecycle/runtime.js', () => ({
  profileWatchdogView: () => ({ desired: 'running' }),
  isProfileCreationPending: () => false,
  withProfileCreation: (_name: string, action: () => Promise<unknown>) => action(),
  profileLifecycleController: () => ({ execute: memory.execute }),
  rememberCreatedProfile: vi.fn(),
  recoverRuntimeProfiles: vi.fn(),
}))
vi.mock('../../src/server/services/profile/create-job-store.js', () => ({
  loadPersistedCreateJobs: () => [],
  persistCreateJob: vi.fn(),
  sanitizeCreateJobText: (value: string) => value,
}))

import { listAffectedRunningProfiles, overview, projectSummary, restartIdleProfiles, waitReady } from '../../src/server/services/profile.js'

beforeEach(() => {
  vi.clearAllMocks()
  memory.names = ['alpha']
  memory.overlays = {}
  memory.projects = {}
  memory.listeningPorts = new Set()
  memory.sharedModel = { provider: 'shared-default', model: 'm1' }
  memory.state.mockReset().mockResolvedValue({ load: { running: 0 } })
  memory.management.mockReset().mockResolvedValue({ get: memory.state })
  memory.exists.mockReset().mockReturnValue(false)
  memory.health.mockReset().mockResolvedValue({ state: 'ready' })
  memory.execute.mockReset().mockResolvedValue({ action: 'restart', ok: true })
})

describe('单项目状态查询', () => {
  it('只探测指定端口，结果与总览中的条目一致；不存在的项目和残留目录不发健康请求', async () => {
    memory.names = ['beta', 'alpha', 'orphan']
    memory.overlays = { alpha: { port: 3210 }, beta: { port: 3211 }, orphan: { port: 3212 } }
    memory.projects = { alpha: { alias: 'Alpha' }, beta: { alias: 'Beta' } }
    memory.exists.mockImplementation((path: string) => ['/isolated/projects/alpha/project.json', '/isolated/projects/beta/project.json'].includes(path))
    const summary = await projectSummary('alpha')
    expect(summary).toMatchObject({ name: 'alpha', alias: 'Alpha', desired: 'running', health: { state: 'ready' } })
    expect(await projectSummary('missing')).toBeUndefined()
    expect(await projectSummary('orphan')).toMatchObject({ orphan: true, health: { state: 'orphan' } })
    expect(memory.health).toHaveBeenCalledOnce()
    expect(memory.health).toHaveBeenCalledWith(3210, null)
    expect((await overview()).profiles[0]).toEqual(summary)
  })

  it('等待就绪时只请求 state，等待配置的服务不能当作已经就绪', async () => {
    vi.useFakeTimers()
    try {
      memory.state.mockResolvedValueOnce({ health: { runtime: { state: 'paused' } } })
        .mockResolvedValueOnce({ health: { runtime: { state: 'ready' } } })
      const ready = waitReady('alpha', 3_000)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await ready).toBe(true)
      expect(memory.state.mock.calls).toEqual([['state'], ['state']])
    } finally { vi.useRealTimers() }
  })
})

describe('生命周期跳过结果的消费者契约', () => {
  it('维护重启被跳过时不计为 restarted，并保留生命周期给出的原原因', async () => {
    memory.execute.mockResolvedValue({ action: 'restart', ok: true, skipped: true, output: '项目已停止' })
    await expect(restartIdleProfiles()).resolves.toEqual({
      restarted: [],
      skipped: [{ name: 'alpha', reason: '项目已停止' }],
    })
    expect(memory.execute).toHaveBeenCalledOnce()
    expect(memory.execute).toHaveBeenCalledWith('alpha', 'restart', undefined)
    expect(memory.state).toHaveBeenCalledWith('state')
    expect(memory.run).not.toHaveBeenCalled()
    expect(memory.write).not.toHaveBeenCalled()
  })

  it('同一批次继续重启正常项目，普通成功结果仍计为 restarted', async () => {
    memory.names = ['alpha', 'beta']
    memory.execute.mockResolvedValueOnce({ action: 'restart', ok: true, skipped: true, output: '项目已停止' })
    memory.execute.mockResolvedValueOnce({ action: 'restart', ok: true, output: '服务已重启' })
    await expect(restartIdleProfiles()).resolves.toEqual({
      restarted: ['beta'],
      skipped: [{ name: 'alpha', reason: '项目已停止' }],
    })
    expect(memory.execute).toHaveBeenCalledTimes(2)
    expect(memory.execute).toHaveBeenNthCalledWith(2, 'beta', 'restart', undefined)
    expect(memory.run).not.toHaveBeenCalled()
    expect(memory.write).not.toHaveBeenCalled()
  })

  it('变更公共 provider 时只列出受影响且正在监听的 profile，不触发自动重启', () => {
    memory.names = ['inherit-running', 'subset-unrelated', 'subset-hit', 'stopped-profile', 'custom-model']
    memory.overlays = {
      'inherit-running': { port: 3101 },
      'subset-unrelated': { port: 3102 },
      'subset-hit': { port: 3103 },
      'stopped-profile': { port: 3104 },
      'custom-model': { port: 3105 },
    }
    memory.listeningPorts = new Set([3101, 3102, 3103, 3105])
    memory.projects = {
      'inherit-running': { providers: null },
      'subset-unrelated': {
        providers: ['other-provider'],
        model: { provider: 'other-provider', model: 'x' },
      },
      'subset-hit': { providers: ['new-provider'] },
      'stopped-profile': { providers: null },
      'custom-model': { providers: null, model: { provider: 'pinned-provider', model: 'p1' } },
    }

    expect(listAffectedRunningProfiles({ affected: ['new-provider'] })).toEqual([
      'custom-model',
      'inherit-running',
      'subset-hit',
    ])
    expect(listAffectedRunningProfiles({ affected: ['new-provider'], includeAllRunning: true })).toEqual([
      'custom-model',
      'inherit-running',
      'subset-hit',
      'subset-unrelated',
    ])
    expect(listAffectedRunningProfiles({ onlyInheritingDefault: true })).toEqual([
      'inherit-running',
      'subset-hit',
    ])
    expect(memory.execute).not.toHaveBeenCalled()
  })
})
