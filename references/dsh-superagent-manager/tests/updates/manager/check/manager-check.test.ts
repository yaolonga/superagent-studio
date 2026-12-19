import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  config: {} as any,
  pkg: { version: '0.3.0', repository: 'https://github.com/example/manager.git' },
  run: vi.fn(),
  rtExists: vi.fn(),
  rtReadJson: vi.fn(),
  rtWriteText: vi.fn(),
}))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    existsSync: (path: any) => String(path).endsWith('package.json') || fs.existsSync(path),
    readFileSync: (path: any, ...args: any[]) =>
      String(path).endsWith('package.json')
        ? JSON.stringify(mocks.pkg)
        : (fs.readFileSync as any)(path, ...args),
  }
})
vi.mock('../../../../src/server/infra/dsh-client.js', () => ({ readJson: () => mocks.config }))
vi.mock('../../../../src/server/infra/exec.js', () => ({
  PATHS: {
    root: '/isolated',
    state: '/isolated/state',
    configFile: '/isolated/config.json',
    bin: '/isolated/bin',
    dsh: '/isolated/dsh',
  },
  getProxyConfig: () => ({ effective: null }),
  proxyEnv: () => ({}),
  run: mocks.run,
}))
vi.mock('../../../../src/server/infra/runtime.js', () => ({
  rtExists: mocks.rtExists,
  rtReadJson: mocks.rtReadJson,
  rtWriteText: mocks.rtWriteText,
}))
vi.mock('../../../../src/server/services/profile.js', () => ({ overview: vi.fn() }))
vi.mock('../../../../src/server/services/updates/deployment.js', () => ({ deployBundle: vi.fn() }))

type UpdatesService = typeof import('../../../../src/server/services/updates.js')
let service: UpdatesService
let fetchMock: ReturnType<typeof vi.fn>
const release = (tag: string) =>
  new Response(JSON.stringify([{ tag_name: tag, draft: false, prerelease: false, body: '发布说明' }]))

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.config = {}
  mocks.pkg = { version: '0.3.0', repository: 'https://github.com/example/manager.git' }
  mocks.run.mockResolvedValue({ ok: true, stdout: '0.2.1', stderr: '', code: 0 })
  mocks.rtExists.mockReturnValue(false)
  mocks.rtReadJson.mockReturnValue({ version: '0.2.1' })
  mocks.rtWriteText.mockImplementation((_path: string, body: string) => {
    mocks.config = JSON.parse(body)
  })
  fetchMock = vi.fn(async () => release('v0.4.0'))
  vi.stubGlobal('fetch', fetchMock)
  service = await import('../../../../src/server/services/updates.js')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('仅 Manager 的自动更新检查', () => {
  it('只查询当前管理台仓库，不访问插件、WSL 或 DSH，selection 使用同一已检测目标', async () => {
    expect(service.managerUpdateSelection()).toEqual({ repo: 'example/manager', tag: null })
    const result = await service.checkManagerUpdates()
    expect(result).toMatchObject({
      repo: 'example/manager',
      currentVersion: '0.3.0',
      hasUpdate: true,
      error: null,
      latest: { tag: 'v0.4.0' },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.github.com/repos/example/manager/releases?per_page=10',
    )
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.rtExists).not.toHaveBeenCalled()
    expect(mocks.rtReadJson).not.toHaveBeenCalled()
    expect(mocks.rtWriteText).not.toHaveBeenCalled()
    expect(service.managerUpdateSelection()).toEqual({ repo: 'example/manager', tag: 'v0.4.0' })
  })

  it('10分钟内使用缓存，过期和显式fresh会重新检查', async () => {
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    await service.checkManagerUpdates()
    now += 599_999
    await service.checkManagerUpdates()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    now += 1
    await service.checkManagerUpdates()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await service.checkManagerUpdates(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('包括fresh在内的同目标并发请求只读取一次远端', async () => {
    let finish!: (response: Response) => void
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((done) => {
          finish = done
        }),
    )
    const first = service.checkManagerUpdates()
    const second = service.checkManagerUpdates(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    finish(release('v0.4.0'))
    expect(await first).toEqual(await second)
    await service.checkManagerUpdates()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('仓库或真实运行包版本变化后不复用旧缓存和旧selection', async () => {
    await service.checkManagerUpdates()
    mocks.pkg.version = '0.5.0'
    expect(service.managerUpdateSelection().tag).toBeNull()
    expect(await service.checkManagerUpdates()).toMatchObject({ currentVersion: '0.5.0', hasUpdate: false })
    mocks.config = { updates: { managerRepo: 'other/manager' } }
    expect(service.managerUpdateSelection()).toEqual({ repo: 'other/manager', tag: null })
    expect(await service.checkManagerUpdates()).toMatchObject({ repo: 'other/manager' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('保存更新源立即失效，旧在途响应不能覆盖新源的缓存和selection', async () => {
    let finishOld!: (response: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((done) => {
          finishOld = done
        }),
    )
    const oldCheck = service.checkManagerUpdates()
    service.saveUpdateConfig({ managerRepo: 'other/manager' })
    expect(service.managerUpdateSelection()).toEqual({ repo: 'other/manager', tag: null })
    fetchMock.mockResolvedValueOnce(release('v0.6.0'))
    await service.checkManagerUpdates()
    finishOld(release('v0.4.0'))
    await oldCheck
    expect(service.managerUpdateSelection()).toEqual({ repo: 'other/manager', tag: 'v0.6.0' })
    expect(await service.checkManagerUpdates()).toMatchObject({
      repo: 'other/manager',
      latest: { tag: 'v0.6.0' },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('完整更新页复用独立检查的Manager结果，同时保留插件检测', async () => {
    const result = await service.checkUpdates()
    expect(result.manager).toMatchObject({ repo: 'example/manager', latest: { tag: 'v0.4.0' } })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/example/manager/releases?per_page=10',
      'https://api.github.com/repos/yaolonga/dsh-superagent-prototype/releases?per_page=10',
    ])
    expect(mocks.run).toHaveBeenCalled()
    const cached = await service.checkUpdates()
    expect(cached.manager).toEqual(result.manager)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
