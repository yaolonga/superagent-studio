import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  readConfig: vi.fn(),
  run: vi.fn(),
  readJson: vi.fn(),
  writeText: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
}))

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    existsSync: (path: any) => String(path).endsWith('package.json') || fs.existsSync(path),
    readFileSync: (path: any, ...args: any[]) => String(path).endsWith('package.json')
      ? JSON.stringify({ version: '0.3.0', repository: 'https://github.com/example/manager.git' })
      : (fs.readFileSync as any)(path, ...args),
  }
})
vi.mock('../../src/server/infra/dsh-client.js', () => ({ readJson: mocks.readConfig }))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated', state: '/isolated/state', configFile: '/isolated/config.json', bin: '/isolated/bin', dsh: '/isolated/dsh' },
  getProxyConfig: () => ({ effective: null }),
  proxyEnv: () => ({}),
  run: mocks.run,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  rtReadJson: mocks.readJson,
  rtWriteText: mocks.writeText,
}))

let updates: typeof import('../../src/server/services/updates.js')

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  mocks.readConfig.mockReturnValue({ updates: { studioRepo: 'example/manager', superagentRepo: 'legacy/plugin', superagentBranch: 'dev' } })
  mocks.readJson.mockReturnValue(null)
  mocks.run.mockImplementation(async () => { throw new Error('不应调用命令执行器') })
  mocks.fetch.mockImplementation(async () => { throw new Error('独立插件更新不能访问网络') })
  vi.stubGlobal('fetch', mocks.fetch)
  updates = await import('../../src/server/services/updates.js')
})

afterEach(() => vi.unstubAllGlobals())

describe('旧插件更新入口拒绝契约', () => {
  it.each([
    ['Release 更新', () => updates.applySuperagentUpdate('superagent-studio@v1.0.0')],
    ['源码分支更新', () => updates.applySuperagentSourceUpdate('main')],
    ['独立回滚', () => updates.rollbackSuperagent()],
  ])('%s 始终以 STUDIO_UPDATE_REQUIRED 拒绝且没有任何更新副作用', async (_name, invoke) => {
    await expect(invoke()).rejects.toMatchObject({
      code: updates.STUDIO_UPDATE_REQUIRED,
      message: expect.stringContaining('请通过 SuperAgent Studio 正式 Release'),
    })
    expect(updates.isSuperagentUpdateRunning()).toBe(false)
    expect(mocks.readConfig).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.readJson).not.toHaveBeenCalled()
    expect(mocks.writeText).not.toHaveBeenCalled()
  })

  it('保存配置清除独立插件仓库和分支，同时保留 Manager 更新源', () => {
    mocks.readConfig.mockReturnValue({
      version: 1,
      updates: { studioRepo: 'example/manager', superagentRepo: 'legacy/plugin', superagentBranch: 'dev' },
    })
    const result = updates.saveUpdateConfig({ studioRepo: 'example/new-manager' })
    expect(result).toEqual({ studioRepo: 'example/new-manager' })
    expect(mocks.writeText).toHaveBeenCalledWith('/isolated/config.json', expect.stringContaining('example/new-manager'))
    const saved = JSON.parse(mocks.writeText.mock.calls[0][1])
    expect(saved.updates).toEqual({ studioRepo: 'example/new-manager' })
    expect(saved.updates).not.toHaveProperty('superagentRepo')
    expect(saved.updates).not.toHaveProperty('superagentBranch')
    expect(saved.version).toBe(1)
  })

  it.each([
    ['example/manager', 'example/manager'],
    [' https://github.com/example/manager.git ', 'example/manager'],
    ['git+https://github.com/example/manager.git', 'example/manager'],
    ['git@github.com:example/manager.git', 'example/manager'],
    ['ssh://git@github.com/example/manager.git', 'example/manager'],
    ['', null],
    [null, null],
    [undefined, null],
  ])('解析受支持的 GitHub 仓库配置：%s', (input, expected) => {
    expect(updates.parseGithubRepo(input)).toBe(expected)
  })

  it.each([
    'https://notgithub.com/example/manager',
    'https://github.com.example.com/example/manager',
    'https://github.com/example/manager/extra',
    'https://github.com/example/manager?ref=main',
    'https://github.com/example/manager#main',
    'https://user@github.com/example/manager',
    '../manager',
    'example/..',
    'main',
    123,
    {},
    false,
  ])('非法更新源明确拒绝且不写入配置：%s', (studioRepo) => {
    expect(updates.parseGithubRepo(studioRepo as any)).toBeNull()
    expect(() => updates.saveUpdateConfig({ studioRepo } as any)).toThrow('owner/repo')
    expect(mocks.writeText).not.toHaveBeenCalled()
  })

  it.each([null, ''])('允许清除 Manager 覆盖更新源：%s', (studioRepo) => {
    expect(updates.saveUpdateConfig({ studioRepo })).toEqual({ studioRepo: null })
    expect(JSON.parse(mocks.writeText.mock.calls[0][1]).updates).toEqual({ studioRepo: null })
  })
})
