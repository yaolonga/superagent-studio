import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  config: {} as any,
  pkg: { version: '0.3.0', repository: 'https://github.com/example/manager.git' },
  run: vi.fn(),
  rtReadJson: vi.fn(),
  rtWriteText: vi.fn(),
}))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    existsSync: (path: any) => String(path).endsWith('package.json') || fs.existsSync(path),
    readFileSync: (path: any, ...args: any[]) => String(path).endsWith('package.json')
      ? JSON.stringify(mocks.pkg)
      : (fs.readFileSync as any)(path, ...args),
  }
})
vi.mock('../../../../src/server/services/updates/studio/context.js', () => ({
  locateStudioPackage: () => '/isolated/manager-package',
}))
vi.mock('../../../../src/server/infra/dsh-client.js', () => ({ readJson: () => mocks.config }))
vi.mock('../../../../src/server/infra/exec.js', () => ({
  PATHS: {
    root: '/isolated', state: '/isolated/state', configFile: '/isolated/config.json',
    bin: '/isolated/bin', dsh: '/isolated/dsh',
  },
  getProxyConfig: () => ({ effective: null }),
  proxyEnv: () => ({}),
  run: mocks.run,
}))
vi.mock('../../../../src/server/infra/runtime.js', () => ({
  rtReadJson: mocks.rtReadJson,
  rtWriteText: mocks.rtWriteText,
}))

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
  mocks.run.mockResolvedValue({ ok: true, stdout: 'DSH CLI version 0.2.1\r\n0.2.1\r\n', stderr: '', code: 0 })
  mocks.rtReadJson.mockImplementation((path: string) => {
    if (path === '/isolated/bundles/dsh-superagent/.studio-bundle.json') return {
      schema: 1, studioVersion: '0.3.0', pluginName: 'dsh-superagent', pluginVersion: '1.0.0',
      archiveSha256: 'a'.repeat(64), archiveBytes: 10, commit: null,
    }
    if (path === '/isolated/bundles/dsh-superagent/package.json') return {
      version: '1.0.0', engines: { dsh: '^0.2.1' },
    }
    return null
  })
  mocks.rtWriteText.mockImplementation((_path: string, body: string) => { mocks.config = JSON.parse(body) })
  fetchMock = vi.fn(async () => release('superagent-studio@v0.4.0'))
  vi.stubGlobal('fetch', fetchMock)
  service = await import('../../../../src/server/services/updates.js')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('仅 Manager 的自动更新检查', () => {
  it('只查询当前Studio仓库，selection 保留正式 Release 标签', async () => {
    expect(service.studioUpdateSelection()).toEqual({ repo: 'example/manager', tag: null })
    const result = await service.checkStudioUpdates()
    expect(result).toMatchObject({
      repo: 'example/manager', currentVersion: '0.3.0', hasUpdate: true,
      error: null, latest: { tag: 'superagent-studio@v0.4.0' },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.github.com/repos/example/manager/releases?per_page=100')
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.rtReadJson).not.toHaveBeenCalled()
    expect(mocks.rtWriteText).not.toHaveBeenCalled()
    expect(service.studioUpdateSelection()).toEqual({ repo: 'example/manager', tag: 'superagent-studio@v0.4.0' })
  })

  it('10分钟内使用缓存，过期和显式fresh会重新检查', async () => {
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    await service.checkStudioUpdates()
    now += 599_999
    await service.checkStudioUpdates()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    now += 1
    await service.checkStudioUpdates()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await service.checkStudioUpdates(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('包括fresh在内的同目标并发请求只读取一次远端', async () => {
    let finish!: (response: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((done) => { finish = done }))
    const first = service.checkStudioUpdates()
    const second = service.checkStudioUpdates(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    finish(release('superagent-studio@v0.4.0'))
    expect(await first).toEqual(await second)
    await service.checkStudioUpdates()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('仓库或真实运行包版本变化后不复用旧缓存和旧selection', async () => {
    await service.checkStudioUpdates()
    mocks.pkg.version = '0.5.0'
    expect(service.studioUpdateSelection().tag).toBeNull()
    expect(await service.checkStudioUpdates()).toMatchObject({ currentVersion: '0.5.0', hasUpdate: false })
    mocks.config = { updates: { studioRepo: 'other/manager' } }
    expect(service.studioUpdateSelection()).toEqual({ repo: 'other/manager', tag: null })
    expect(await service.checkStudioUpdates()).toMatchObject({ repo: 'other/manager' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('迁移旧配置中的 managerRepo 更新源', () => {
    mocks.config = { updates: { managerRepo: 'legacy/studio-source' } }
    expect(service.studioUpdateSelection()).toEqual({ repo: 'legacy/studio-source', tag: null })
  })

  it('保存更新源立即失效，旧在途响应不能覆盖新源的缓存和selection', async () => {
    let finishOld!: (response: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((done) => { finishOld = done }))
    const oldCheck = service.checkStudioUpdates()
    service.saveUpdateConfig({ studioRepo: 'other/manager' })
    expect(service.studioUpdateSelection()).toEqual({ repo: 'other/manager', tag: null })
    fetchMock.mockResolvedValueOnce(release('superagent-studio@v0.6.0'))
    await service.checkStudioUpdates()
    finishOld(release('superagent-studio@v0.4.0'))
    await oldCheck
    expect(service.studioUpdateSelection()).toEqual({ repo: 'other/manager', tag: 'superagent-studio@v0.6.0' })
    expect(await service.checkStudioUpdates()).toMatchObject({ repo: 'other/manager', latest: { tag: 'superagent-studio@v0.6.0' } })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('Studio 版本发现只接受已发布的稳定 superagent-studio@v 标签并按语义版本排序', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([
      { tag_name: 'superagent-studio@v1.9.0', draft: false, prerelease: false },
      { tag_name: 'superagent-studio@v1.10.0', draft: false, prerelease: false },
      { tag_name: 'v99.0.0', draft: false, prerelease: false },
      { tag_name: 'superagent@v99.0.0', draft: false, prerelease: false },
      { tag_name: 'agent-host@v99.0.0', draft: false, prerelease: false },
      { tag_name: 'superagent-studio@v2.0.0-rc.1', draft: false, prerelease: false },
      { tag_name: 'superagent-studio@v3.0.0', draft: false, prerelease: true },
      { tag_name: 'superagent-studio@v4.0.0', draft: true, prerelease: false },
      { tag_name: 'superagent-studio@v05.0.0', draft: false, prerelease: false },
      { tag_name: 'superagent-studio@v6.0.0+build.1', draft: false, prerelease: false },
      { tag_name: 'superagent-studio@v7.0.0', draft: false },
      { tag_name: 'superagent-studio@v8.0.0', prerelease: false },
    ])))
    const result = await service.checkStudioUpdates(true)
    expect(result.latest?.tag).toBe('superagent-studio@v1.10.0')
    expect(result.releases.map((item) => item.tag)).toEqual(['superagent-studio@v1.10.0', 'superagent-studio@v1.9.0'])
    expect(service.studioUpdateSelection()).toEqual({ repo: 'example/manager', tag: 'superagent-studio@v1.10.0' })
  })

  it('全部标签都不是 Manager 稳定正式版时不产生更新目标', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([
      { tag_name: 'superagent-studio@v2.0.0-rc.1', draft: false, prerelease: false },
      { tag_name: 'superagent-studio@v3.0.0', draft: false, prerelease: true },
      { tag_name: 'superagent-studio@v4.0.0', draft: true, prerelease: false },
      { tag_name: 'superagent-studio@v05.0.0', draft: false, prerelease: false },
      { tag_name: 'superagent-studio@v6.0.0+build.1', draft: false, prerelease: false },
      { tag_name: 'superagent-studio@v7.0.0', draft: false },
      { tag_name: 'superagent-studio@v8.0.0', prerelease: false },
      { tag_name: 'superagent@v99.0.0', draft: false, prerelease: false },
    ])))
    const result = await service.checkStudioUpdates(true)
    expect(result).toMatchObject({ latest: null, releases: [], hasUpdate: false, error: '该仓库尚无Studio正式 Release' })
    expect(service.studioUpdateSelection()).toEqual({ repo: 'example/manager', tag: null })
  })

  it('完整更新页只检查 Studio，并从运行根读取实际生效的随包清单', async () => {
    mocks.config = { updates: { superagentRepo: 'legacy/plugin', superagentBranch: 'main' } }
    const result = await service.checkUpdates()
    expect(result.studio).toMatchObject({ repo: 'example/manager', latest: { tag: 'superagent-studio@v0.4.0' } })
    expect(result.superagent).toMatchObject({
      repo: null, latest: null, hasUpdate: false, dshVersion: '0.2.1',
      bundleManifest: { pluginName: 'dsh-superagent', commit: null },
      updateHint: '插件不能独立更新或回退，请通过 SuperAgent Studio 正式 Release 进行整包更新或回退',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/example/manager/releases?per_page=100',
    ])
    expect(mocks.run).toHaveBeenCalledWith('/isolated/dsh/bin/dsh', ['--version'], 10_000)
    expect(mocks.rtReadJson.mock.calls.map(([path]) => path)).toEqual([
      '/isolated/bundles/dsh-superagent/package.json',
      '/isolated/bundles/dsh-superagent/.studio-bundle.json',
    ])
    const cached = await service.checkUpdates()
    expect(cached.studio).toEqual(result.studio)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([null, '', undefined, 'a'.repeat(40), 'b'.repeat(64)])('实际随包清单允许空 commit 或合法 Git commit：%s', async (commit) => {
    const readInstalled = mocks.rtReadJson.getMockImplementation()!
    mocks.rtReadJson.mockImplementation((path: string) => {
      const data = readInstalled(path)
      return path.endsWith('/.studio-bundle.json') ? { ...data, commit, createdAt: '2026-12-19T00:00:00.000Z' } : data
    })
    const result = await service.checkUpdates()
    expect(result.superagent).toMatchObject({
      error: null,
      currentVersion: '1.0.0',
      currentCommit: commit || null,
      bundleManifest: { commit: commit || null, createdAt: '2026-12-19T00:00:00.000Z' },
    })
  })

  it.each([12, true, {}, 'not-a-git-commit', 'a'.repeat(39)])('不把非法 commit 当作已生效随包清单：%s', async (commit) => {
    const readInstalled = mocks.rtReadJson.getMockImplementation()!
    mocks.rtReadJson.mockImplementation((path: string) => {
      const data = readInstalled(path)
      return path.endsWith('/.studio-bundle.json') ? { ...data, commit } : data
    })
    const result = await service.checkUpdates()
    expect(result.superagent).toMatchObject({ currentCommit: null, bundleManifest: null, hasUpdate: false })
    expect(result.superagent.error).toContain('未找到 Studio 随包清单')
  })

  it('缺少生效清单时不以运行根 runtime 源清单或旧更新状态代替', async () => {
    const readInstalled = mocks.rtReadJson.getMockImplementation()!
    mocks.rtReadJson.mockImplementation((path: string) => {
      if (path.endsWith('/.studio-bundle.json')) return null
      if (path.includes('/runtime/') || path.includes('/state/')) return {
        schema: 1, studioVersion: '99.0.0', pluginName: 'dsh-superagent', pluginVersion: '99.0.0',
        archiveSha256: 'b'.repeat(64), archiveBytes: 20, commit: 'b'.repeat(40),
      }
      return readInstalled(path)
    })
    const result = await service.checkUpdates()
    expect(result.superagent).toMatchObject({ currentVersion: '1.0.0', currentCommit: null, bundleManifest: null })
    expect(result.superagent.error).toContain('未找到 Studio 随包清单')
    expect(mocks.rtReadJson.mock.calls.map(([path]) => path)).toEqual([
      '/isolated/bundles/dsh-superagent/package.json',
      '/isolated/bundles/dsh-superagent/.studio-bundle.json',
    ])
  })

  it.each(['DSH CLI version 0.2.1\n0.2.1\n', 'DSH CLI version 0.2.1\r\n0.2.1\r\n'])('兼容 DSH LF 和 CRLF 版本输出', async (stdout) => {
    mocks.run.mockResolvedValueOnce({ ok: true, stdout, stderr: '', code: 0 })
    expect((await service.checkUpdates()).superagent).toMatchObject({ dshVersion: '0.2.1', enginesDsh: '^0.2.1' })
  })

  it('本地配置中的非字符串仓库不会使版本发现崩溃', async () => {
    mocks.config = { updates: { studioRepo: { unexpected: 'value' } } }
    expect(await service.checkStudioUpdates()).toMatchObject({ repo: 'example/manager', latest: { tag: 'superagent-studio@v0.4.0' } })
  })
})
