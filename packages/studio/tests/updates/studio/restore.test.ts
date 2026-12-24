import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canRetryStudioRestore,
  classifyPendingRestore,
  restoreProfilesAfterUpdate,
  snapshotRunningProfiles,
  stopProfilesForUpdate,
} from '../../../src/server/services/updates/studio/restore.js'
import {
  createStudioStore,
  type InternalStudioJob,
} from '../../../src/server/services/updates/studio/store.js'
import type { StudioReleaseInstallOptions } from '../../../src/server/services/updates/studio/install.js'

const mocks = vi.hoisted(() => ({
  install: vi.fn(),
  selection: { repo: 'example/manager', tag: 'v0.5.0' as string | null },
}))
vi.mock('../../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated/restore-root' },
  getProxyConfig: () => ({ effective: null }),
}))
vi.mock('../../../src/server/services/updates.js', () => ({ studioUpdateSelection: () => mocks.selection }))
vi.mock('../../../src/server/services/updates/studio/install.js', () => ({
  installStudioRelease: (options: StudioReleaseInstallOptions) => mocks.install(options),
}))

type Service = typeof import('../../../src/server/services/updates/studio/service.js')

const makeIdentity = (profile: string) => ({
  profile,
  runtimeRoot: '/isolated/restore-root',
  projectCreatedAt: null,
  stateDir: `/isolated/restore-root/projects/${profile}/state`,
  port: 3082,
})

describe('自动停启恢复纯逻辑', () => {
  it('快照仅收集运行中或期望运行的项目，并区分带异常状态的已停项目', () => {
    const snapshot = snapshotRunningProfiles(
      [
        { identity: makeIdentity('running-a'), desired: 'running', lastError: null },
        { identity: makeIdentity('stopped-clean'), desired: 'stopped', lastError: null },
        { identity: makeIdentity('stopped-error'), desired: 'stopped', lastError: 'stop timeout' },
      ],
      ['manual-alive'],
    )
    expect(snapshot).toEqual({
      profilesToStop: ['manual-alive', 'running-a'],
      blockedStopped: ['stopped-error'],
    })
  })

  it('顺序停止项目遇到失败立刻中止，返回已停止项目列表', async () => {
    const calls: string[] = []
    const result = await stopProfilesForUpdate(['alpha', 'beta', 'gamma'], async (name) => {
      calls.push(name)
      if (name === 'beta') return { ok: false, error: 'busy' }
      return { ok: true, verified: true }
    })
    expect(calls).toEqual(['alpha', 'beta'])
    expect(result).toEqual({
      ok: false,
      stopped: ['alpha'],
      failed: { name: 'beta', error: 'busy' },
    })
  })

  it('受控并发恢复收集失败项并支持部分成功状态', async () => {
    const result = await restoreProfilesAfterUpdate(['beta', 'alpha', 'gamma'], async (name) => {
      if (name === 'alpha') throw new Error('port in use')
      if (name === 'gamma') return { ok: true, verified: false, error: 'not ready' }
      return { ok: true, verified: true }
    })
    expect(result).toEqual({
      state: 'partial',
      failures: [
        { name: 'alpha', error: 'port in use' },
        { name: 'gamma', error: 'not ready' },
      ],
    })
  })

  it('跨提交点失败禁止重试恢复，restoring 进程退出后判为 stale', () => {
    const base: InternalStudioJob = {
      id: 'job-1',
      phase: 'done',
      from: '0.4.0',
      to: '0.5.0',
      repo: 'example/manager',
      tag: 'v0.5.0',
      ownerPid: process.pid,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      log: '',
      error: null,
      restoreProfiles: ['alpha'],
      restoreState: 'partial',
    }
    expect(canRetryStudioRestore(base)).toBe(true)
    expect(canRetryStudioRestore({ ...base, phase: 'failed', error: '随包事务已跨过提交点但最终校验失败' })).toBe(false)
    expect(classifyPendingRestore({ ...base, phase: 'rolled-back', restoreState: 'pending' }, () => true)).toBe('start')
    expect(
      classifyPendingRestore({ ...base, restoreState: 'restoring', restoreOwnerPid: 2147483647 }, () => false),
    ).toBe('stale')
    expect(classifyPendingRestore({ ...base, phase: 'failed', restoreState: 'pending' }, () => true)).toBe('none')
  })
})

describe('Studio 自动停启恢复编排', () => {
  let root: string
  let storeDir: string
  let service: Service
  const baseJob = (overrides: Partial<InternalStudioJob> = {}): InternalStudioJob => ({
    id: 'job-restore',
    phase: 'downloading',
    from: '0.4.0',
    to: '0.5.0',
    repo: 'example/manager',
    tag: 'v0.5.0',
    ownerPid: process.pid,
    startedAt: new Date().toISOString(),
    endedAt: null,
    log: '',
    error: null,
    ...overrides,
  })

  beforeEach(async () => {
    vi.resetModules()
    root = mkdtempSync(join(tmpdir(), 'studio-update-restore-'))
    storeDir = join(root, 'store')
    const pkg = join(root, 'installation')
    mkdirSync(join(pkg, 'dist', 'server'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@superagent-studio/studio', version: '0.4.0' }))
    writeFileSync(join(pkg, 'dist', 'server', 'cli.mjs'), '// cli fixture')
    vi.stubEnv('SUPERAGENT_MANAGER_PACKAGE_ROOT', pkg)
    vi.stubEnv('SUPERAGENT_MANAGER_LAUNCH_PACKAGE', pkg)
    vi.stubEnv('SUPERAGENT_MANAGER_MANAGER_STORE', storeDir)
    vi.stubEnv('SUPERAGENT_MANAGER_SUPERVISED', '')
    mocks.selection = { repo: 'example/manager', tag: 'v0.5.0' }
    mocks.install.mockReset()
    service = await import('../../../src/server/services/updates/studio/service.js')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('下载校验失败时不调用 stopProfile', async () => {
    const stopProfile = vi.fn(async () => ({ ok: true, verified: true }))
    service.configureStudioProfileHooks({
      listProfiles: async () => ({ profilesToStop: ['alpha'], blockedStopped: [] }),
      stopProfile,
      startProfile: async () => ({ ok: true, verified: true }),
    })
    mocks.install.mockImplementation(async (options: StudioReleaseInstallOptions) => {
      const store = createStudioStore(options.storeDir)
      const unlock = store.acquireLock(options.jobId!)
      const failed = baseJob({ id: options.jobId!, phase: 'failed', error: 'checksum mismatch' })
      store.writeJob(failed)
      unlock()
      return failed
    })
    service.startStudioUpdate('v0.5.0', { stopAndRestore: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stopProfile).not.toHaveBeenCalled()
  })

  it('停服失败时保留已暂停项目为 partial 并支持一键重试恢复', async () => {
    const stopped: string[] = []
    const started: string[] = []
    service.configureStudioProfileHooks({
      listProfiles: async () => ({ profilesToStop: ['alpha', 'beta'], blockedStopped: [] }),
      stopProfile: async (name) => {
        stopped.push(name)
        if (name === 'beta') return { ok: false, error: 'still busy' }
        return { ok: true, verified: true }
      },
      startProfile: async (name) => {
        started.push(name)
        return { ok: true, verified: true }
      },
    })
    mocks.install.mockImplementation(async (options: StudioReleaseInstallOptions) => {
      const store = createStudioStore(options.storeDir)
      const unlock = store.acquireLock(options.jobId!)
      const job = baseJob({ id: options.jobId! })
      store.writeJob(job)
      try {
        await options.beforePrepare?.(job)
        job.phase = 'ready'
      } catch (error: any) {
        job.phase = 'failed'
        job.error = String(error?.message ?? error)
      }
      store.writeJob(job)
      unlock()
      return job
    })
    service.startStudioUpdate('v0.5.0', { stopAndRestore: true })
    await new Promise((resolve) => setTimeout(resolve, 30))
    const status = service.readStudioUpdateStatus()
    expect(stopped).toEqual(['alpha', 'beta'])
    expect(status.job?.phase).toBe('failed')
    expect(status.job?.restoreProfiles).toEqual(['alpha'])
    expect(status.job?.restoreState).toBe('partial')
    expect(status.job).not.toHaveProperty('restoreOwnerPid')

    service.retryStudioRestore()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(started).toEqual(['alpha'])
    expect(service.readStudioUpdateStatus().job?.restoreState).toBe('done')
  })

  it('done 与 rolled-back 状态自动恢复待启动项目，且 restoring 崩溃后降级为 partial', async () => {
    const started: string[] = []
    service.configureStudioProfileHooks({
      listProfiles: async () => ({ profilesToStop: [], blockedStopped: [] }),
      stopProfile: async () => ({ ok: true, verified: true }),
      startProfile: async (name) => {
        started.push(name)
        return { ok: true, verified: true }
      },
    })
    const store = createStudioStore(storeDir)
    store.writeJob(
      baseJob({
        phase: 'rolled-back',
        restoreProfiles: ['alpha', 'beta'],
        restoreState: 'pending',
      }),
    )
    await service.runPendingStudioRestore({ waitTimeoutMs: 500, pollMs: 10 })
    expect(started.sort()).toEqual(['alpha', 'beta'])
    expect(service.readStudioUpdateStatus().job?.restoreState).toBe('done')

    store.writeJob(
      baseJob({
        phase: 'done',
        restoreProfiles: ['alpha'],
        restoreState: 'restoring',
        restoreOwnerPid: 2147483647,
      }),
    )
    const degraded = service.readStudioUpdateStatus().job!
    expect(degraded.restoreState).toBe('partial')
    expect(degraded.restoreFailures?.[0]?.name).toBe('alpha')
  })
})
