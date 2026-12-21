import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createStudioStore,
  type InternalStudioJob,
} from '../../../src/server/services/updates/studio/store.js'
import type { StudioReleaseInstallOptions } from '../../../src/server/services/updates/studio/install.js'

const mocks = vi.hoisted(() => ({
  install: vi.fn(),
  selection: { repo: 'example/manager', tag: 'v0.4.0' as string | null },
}))
vi.mock('../../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated/service-root' },
  getProxyConfig: () => ({ effective: null }),
}))
vi.mock('../../../src/server/services/updates.js', () => ({ studioUpdateSelection: () => mocks.selection }))
vi.mock('../../../src/server/services/updates/studio/install.js', () => ({
  installStudioRelease: (options: StudioReleaseInstallOptions) => mocks.install(options),
}))

type Service = typeof import('../../../src/server/services/updates/studio/service.js')

describe('Manager 更新服务与宿主任务恢复', () => {
  let root: string
  let storeDir: string
  let service: Service
  let finishInstall: ((phase?: 'ready' | 'failed') => void) | undefined
  const fakeJob = (overrides: Partial<InternalStudioJob> = {}): InternalStudioJob => ({
    id: 'existing-job',
    phase: 'downloading',
    from: '0.3.1',
    to: '0.4.0',
    repo: 'example/manager',
    tag: 'v0.4.0',
    ownerPid: process.pid,
    startedAt: new Date().toISOString(),
    endedAt: null,
    error: null,
    log: 'existing',
    ...overrides,
  })
  const settle = async () => {
    finishInstall?.('failed')
    finishInstall = undefined
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  beforeEach(async () => {
    vi.resetModules()
    root = mkdtempSync(join(tmpdir(), 'studio-update-service-'))
    storeDir = join(root, 'store')
    const pkg = join(root, 'installation')
    mkdirSync(join(pkg, 'dist', 'server'), { recursive: true })
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({ name: '@superagent-studio/studio', version: '0.3.1' }),
    )
    writeFileSync(join(pkg, 'dist', 'server', 'cli.mjs'), '// isolated CLI fixture')
    vi.stubEnv('SUPERAGENT_MANAGER_PACKAGE_ROOT', pkg)
    vi.stubEnv('SUPERAGENT_MANAGER_LAUNCH_PACKAGE', pkg)
    vi.stubEnv('SUPERAGENT_MANAGER_MANAGER_STORE', storeDir)
    vi.stubEnv('SUPERAGENT_MANAGER_SUPERVISED', '')
    vi.stubEnv('PM_TOKEN', 'fixture-secret-not-for-commands')
    mocks.selection = { repo: 'example/manager', tag: 'v0.4.0' }
    mocks.install.mockReset()
    mocks.install.mockImplementation(async (options: StudioReleaseInstallOptions) => {
      const store = createStudioStore(options.storeDir)
      const unlock = store.acquireLock(options.jobId!)
      const job = fakeJob({ id: options.jobId!, from: options.currentVersion, tag: options.tag })
      store.writeJob(job)
      return new Promise<InternalStudioJob>((done) => {
        finishInstall = (phase = 'ready') => {
          const result = {
            ...job,
            phase,
            candidateRoot: phase === 'ready' ? join(store.root, 'releases', job.id, 'package') : undefined,
            error: phase === 'failed' ? 'isolated fixture finished' : null,
          }
          store.writeJob(result)
          unlock()
          done(result)
        }
      })
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('本服务测试禁止访问网络')
      }),
    )
    service = await import('../../../src/server/services/updates/studio/service.js')
  })
  afterEach(async () => {
    await settle()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('本地状态读取不访问GitHub、不启动安装器、不创建默认更新记录', () => {
    const status = service.readStudioUpdateStatus()
    expect(status.currentVersion).toBe('0.3.1')
    expect(status.job).toBeNull()
    expect(status.installation.manualCommand).toContain('update')
    expect(status.installation.manualCommand).toContain('v0.4.0')
    expect(status.installation.manualCommand).not.toContain('fixture-secret-not-for-commands')
    expect(existsSync(join(storeDir, 'job.json'))).toBe(false)
    expect(mocks.install).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('源码安装即使存在构建CLI和ready任务也拒绝更新，不复用任务或产生安装副作用', () => {
    const launcherRoot = process.env.SUPERAGENT_MANAGER_LAUNCH_PACKAGE!
    mkdirSync(join(launcherRoot, 'src', 'server'), { recursive: true })
    writeFileSync(join(launcherRoot, 'src', 'server', 'cli.ts'), '// source CLI fixture')
    expect(existsSync(join(launcherRoot, 'dist', 'server', 'cli.mjs'))).toBe(true)

    const store = createStudioStore(storeDir)
    const ready = fakeJob({ phase: 'ready', candidateRoot: join(storeDir, 'releases', 'existing', 'package') })
    store.writeJob(ready)
    const before = readFileSync(join(storeDir, 'job.json'), 'utf8')

    expect(() => service.startStudioUpdate('v0.4.0')).toThrow('源码安装不支持')
    expect(() => service.requestStudioRestart(ready.id)).toThrow('源码安装不支持')
    expect(readFileSync(join(storeDir, 'job.json'), 'utf8')).toBe(before)
    expect(mocks.install).not.toHaveBeenCalled()
    expect(existsSync(join(storeDir, 'install.lock'))).toBe(false)
  })

  it.each(['downloading', 'verifying', 'restarting'] as const)(
    '%s任务的拥有进程退出后恢复为失败，允许配置保存与重新更新',
    (phase) => {
      const store = createStudioStore(storeDir)
      store.writeJob(fakeJob({ phase, ownerPid: 2147483647 }))
      writeFileSync(
        join(storeDir, 'install.lock'),
        JSON.stringify({ pid: 2147483647, jobId: 'existing-job' }),
      )
      const status = service.readStudioUpdateStatus()
      expect(status.job).toMatchObject({ phase: 'failed', error: expect.stringContaining('上次更新进程') })
      expect(service.studioUpdateInProgress()).toBe(false)
      const next = service.startStudioUpdate('v0.4.0')
      expect(next.id).not.toBe('existing-job')
      expect(next.phase).toBe('downloading')
      expect(mocks.install).toHaveBeenCalledTimes(1)
    },
  )

  it('ready任务不因旧下载进程退出而丢失，手动命令保留已下载任务的真实repo和tag', () => {
    const store = createStudioStore(storeDir)
    const job = fakeJob({ phase: 'ready', ownerPid: 2147483647, repo: 'previous/manager', tag: 'v0.4.0' })
    store.writeJob(job)
    mocks.selection = { repo: 'different/manager', tag: 'v0.5.0' }
    const status = service.readStudioUpdateStatus()
    expect(status.job?.phase).toBe('ready')
    expect(status.installation.manualCommand).toContain('previous/manager')
    expect(status.installation.manualCommand).toContain('v0.4.0')
    expect(status.installation.manualCommand).not.toContain('different/manager')
    expect(status.installation.manualCommand).not.toContain('v0.5.0')
    expect(mocks.install).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('新server还没有Release缓存时，持久化tag不会被规范化版本号替代', () => {
    createStudioStore(storeDir).writeJob(fakeJob({ phase: 'done', tag: 'v0.4.0', to: '0.4.0' }))
    mocks.selection.tag = null
    const command = service.readStudioUpdateStatus().installation.manualCommand!
    expect(command).toContain('v0.4.0')
    expect(command).toContain('--tag')
  })

  it('并发重复点击复用同一任务，不能启动第二个安装器或改变待安装版本', () => {
    const first = service.startStudioUpdate('v0.4.0')
    expect(service.studioUpdateInProgress()).toBe(true)
    expect(service.startStudioUpdate('0.4.0').id).toBe(first.id)
    expect(mocks.install).toHaveBeenCalledTimes(1)
    expect(() => service.startStudioUpdate('v0.5.0')).toThrow('待完成的更新')
    const persisted = createStudioStore(storeDir).readJob()
    expect(persisted?.id).toBe(first.id)
    expect(persisted?.tag).toBe('v0.4.0')
  })

  it('npm准备任务保留registry与来源，页面不会将npm版本误拼成GitHub仓库', () => {
    createStudioStore(storeDir).writeJob(
      fakeJob({
        phase: 'ready',
        source: 'npm',
        registry: 'https://registry.example.test',
        repo: 'npm:@superagent-studio/studio',
        tag: '0.4.0',
        to: '0.4.0',
      }),
    )
    const command = service.readStudioUpdateStatus().installation.manualCommand!
    expect(command).toContain('npm')
    expect(command).toContain('--registry')
    expect(command).toContain('https://registry.example.test')
    expect(command).not.toContain('--repo')
    expect(() => service.startStudioUpdate('v0.4.0')).toThrow('待完成的更新')
    expect(mocks.install).not.toHaveBeenCalled()
  })

  it('跨进程安装锁失败时不覆盖已有外部任务，也不异步写成自己的失败任务', async () => {
    const store = createStudioStore(storeDir)
    store.writeJob(fakeJob({ id: 'external-job', phase: 'done', to: '0.3.1', tag: 'v0.3.1' }))
    writeFileSync(
      join(storeDir, 'install.lock'),
      JSON.stringify({ pid: process.pid, jobId: 'external-live-owner' }),
    )
    const before = readFileSync(join(storeDir, 'job.json'), 'utf8')
    expect(() => service.startStudioUpdate('v0.4.0')).toThrow('另一个Studio进程')
    await settle()
    expect(readFileSync(join(storeDir, 'job.json'), 'utf8')).toBe(before)
    expect(JSON.parse(readFileSync(join(storeDir, 'install.lock'), 'utf8'))).toEqual({
      pid: process.pid,
      jobId: 'external-live-owner',
    })
  })

  it('后台配置或登录任务仍在运行时，在安装和落盘前拒绝更新', () => {
    service.configureStudioUpdateGuard(() => {
      throw new Error('仍有项目创建任务')
    })
    expect(() => service.startStudioUpdate('v0.4.0')).toThrow('仍有项目创建任务')
    expect(mocks.install).not.toHaveBeenCalled()
    expect(existsSync(join(storeDir, 'job.json'))).toBe(false)
  })

  it.each(['dev', 'v0.4.0-rc.1', 'v0.4.0;anything', 'v0.2.0'])('非法目标或降级%s在副作用前被拒绝', (tag) => {
    expect(() => service.startStudioUpdate(tag)).toThrow()
    expect(mocks.install).not.toHaveBeenCalled()
    expect(existsSync(join(storeDir, 'job.json'))).toBe(false)
  })

  it('公共状态只返回更新进度，不暴露内部PID与候选目录；非托管启动明确拒绝重启', () => {
    const store = createStudioStore(storeDir)
    store.writeJob(fakeJob({ phase: 'ready', candidateRoot: join(storeDir, 'releases', 'ready', 'package') }))
    const job = service.readStudioUpdateStatus().job!
    expect(job).not.toHaveProperty('candidateRoot')
    expect(job).not.toHaveProperty('ownerPid')
    expect(job).not.toHaveProperty('repo')
    expect(() => service.requestStudioRestart(job.id)).toThrow('不支持自动重启')
    expect(store.readJob()?.phase).toBe('ready')
  })
})
