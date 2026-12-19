import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { run } from '../../src/server/infra/exec.js'

const mocks = vi.hoisted(() => ({
  run: vi.fn<typeof run>(),
  repairOwnership: vi.fn<(root: string, bundle: string) => Promise<void>>(),
  deploy: vi.fn(),
  download: vi.fn(),
  readConfig: vi.fn(),
  readJson: vi.fn(),
  exists: vi.fn(),
  writeText: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
  packageExists: vi.fn(() => false),
  packageRead: vi.fn(),
  proxy: { HTTPS_PROXY: 'http://proxy.test:7897', NO_PROXY: 'localhost' },
}))

vi.mock('node:fs', () => ({ existsSync: mocks.packageExists, readFileSync: mocks.packageRead }))
vi.mock('../../src/server/services/updates/deployment.js', () => ({ deployBundle: mocks.deploy }))
vi.mock('../../src/server/services/updates/release/network.js', () => ({ fetchPrebuiltBundle: mocks.download }))
vi.mock('../../src/server/infra/dsh-client.js', () => ({ readJson: mocks.readConfig }))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: {
    root: '/isolated', state: '/isolated/state', configFile: '/isolated/config.json',
    node: '/isolated/node', dsh: '/isolated/dsh', bin: '/isolated/bin',
  },
  getProxyConfig: () => ({ effective: null }),
  proxyEnv: () => mocks.proxy,
  run: mocks.run,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  rtExists: mocks.exists,
  rtReadJson: mocks.readJson,
  rtWriteText: mocks.writeText,
  rtEnsureWslRepositoryOwnership: mocks.repairOwnership,
}))
vi.mock('../../src/server/services/profile.js', () => ({ overview: async () => ({ profiles: [] }) }))

const ROOT = '/isolated'
const BUNDLE = `${ROOT}/bundles/dsh-superagent`
const STATE_FILE = `${ROOT}/state/superagent-update.json`
const CURRENT = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)
const PREVIOUS = 'c'.repeat(40)
const success = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' })
const failure = (stderr = '') => ({ ok: false, code: 1, stdout: '', stderr })
type Entry = 'release' | 'source' | 'rollback'

let updates: typeof import('../../src/server/services/updates.js')
let events: string[]
let writable: Set<string>
let requireProxy: boolean

function invoke(entry: Entry) {
  if (entry === 'release') return updates.applySuperagentUpdate('v2.0.0')
  if (entry === 'source') return updates.applySuperagentSourceUpdate('dev')
  return updates.rollbackSuperagent()
}

function gitCalls() {
  return mocks.run.mock.calls.filter(([binary]) => binary === 'git')
}

function expectScopedGit() {
  const calls = gitCalls()
  expect(calls.length).toBeGreaterThan(0)
  for (const [, args] of calls) {
    expect(args.slice(0, 2)).toEqual(['-c', `safe.directory=${BUNDLE}`])
    expect(args.filter(arg => arg.startsWith('safe.directory='))).toEqual([`safe.directory=${BUNDLE}`])
  }
}

function expectRepairBeforeWork() {
  const repaired = events.indexOf('repair:complete')
  expect(repaired).toBeGreaterThanOrEqual(0)
  const work = events.flatMap((event, index) =>
    event === 'http:releases' || event === 'git:fetch' || event === 'deploy' ? [index] : [])
  expect(work.length).toBeGreaterThan(0)
  for (const index of work) expect(index).toBeGreaterThan(repaired)
}

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  events = []
  requireProxy = false
  const directories = new Set([
    ROOT, `${ROOT}/bundles`, BUNDLE, `${BUNDLE}/.git`, `${BUNDLE}/.git/objects`,
    `${BUNDLE}/.git/refs`, `${ROOT}/state`,
  ])
  writable = new Set([...directories, STATE_FILE])
  mocks.packageExists.mockReturnValue(false)
  mocks.packageRead.mockImplementation(() => { throw new Error('本测试不允许读取真实安装包') })
  mocks.readConfig.mockReturnValue({ updates: { superagentRepo: 'example/superagent', superagentBranch: 'dev' } })
  mocks.exists.mockImplementation(path => directories.has(path) || path === STATE_FILE)
  mocks.readJson.mockImplementation(path => path === STATE_FILE
    ? { previousCommit: PREVIOUS, previousTag: 'v0.9.0', currentTag: 'v1.0.0' }
    : { version: '1.0.0', engines: { dsh: '^0.2.1' } })
  mocks.repairOwnership.mockImplementation(async () => { events.push('repair:complete') })
  mocks.download.mockImplementation(async (_bundle, repo, tag) => {
    events.push('download:release')
    return { repo, tag, version: tag.replace(/^v/, ''), sha256: 'd'.repeat(64), files: [] }
  })
  mocks.fetch.mockImplementation(async () => {
    events.push('http:releases')
    return new Response(JSON.stringify([{ tag_name: 'v2.0.0', draft: false, prerelease: false }]), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', mocks.fetch)
  mocks.run.mockImplementation(async (binary, args, _timeout, env) => {
    const path = args.at(-1)!
    if (binary === 'realpath') return success(path)
    if (binary === 'test') {
      if (args[0] === '-L') return failure()
      if (args[0] === '-d') return directories.has(path) ? success() : failure()
      if (args[0] === '-w') return writable.has(path) ? success() : failure()
    }
    if (binary === '/isolated/dsh/bin/dsh') return success('0.2.1')
    if (binary === 'cp') return success()
    if (binary === 'git') {
      // 模拟原先的 dubious ownership 症状：漏接包装器的调用直接失败。
      if (args[0] !== '-c' || args[1] !== `safe.directory=${BUNDLE}`) {
        return failure(`fatal: detected dubious ownership in repository at '${BUNDLE}'`)
      }
      const operation = args[4]
      events.push(`git:${operation}`)
      if (operation === 'ls-remote' || operation === 'fetch') {
        if (requireProxy && !env?.HTTPS_PROXY) return failure('direct connection failed')
        return success(operation === 'ls-remote' ? `${TARGET}\trefs/heads/dev\n` : '')
      }
      if (operation === 'remote') return success('https://github.com/example/superagent.git')
      if (operation === 'describe') return success('v1.0.0')
      if (operation === 'status') return success()
      if (operation === 'rev-parse') return success(args.includes('--short') ? CURRENT.slice(0, 7)
        : args.includes('v0.9.0^{commit}') ? PREVIOUS : TARGET)
    }
    throw new Error(`测试未模拟命令：${binary} ${args.join(' ')}`)
  })
  mocks.deploy.mockImplementation(async () => {
    events.push('deploy')
    return { ok: true, needRestart: true, to: 'v2.0.0' }
  })
  updates = await import('../../src/server/services/updates.js')
})

afterEach(() => { vi.unstubAllGlobals() })

describe('插件更新写入口的权限与锁', () => {
  it.each<Entry>(['release', 'source', 'rollback'])('%s：修复失败不拉取或部署，释放锁后同一入口可重试', async entry => {
    mocks.repairOwnership.mockRejectedValueOnce(new Error('无法修复插件仓库所属用户'))
    await expect(invoke(entry)).rejects.toThrow('无法修复插件仓库所属用户')
    expect(mocks.repairOwnership).toHaveBeenCalledWith(ROOT, BUNDLE)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(gitCalls()).toHaveLength(0)
    expect(mocks.deploy).not.toHaveBeenCalled()
    expect(mocks.writeText).not.toHaveBeenCalled()
    expect(updates.isSuperagentUpdateRunning()).toBe(false)

    await expect(invoke(entry)).resolves.toMatchObject({ ok: true })
    expect(mocks.repairOwnership).toHaveBeenCalledTimes(2)
    expectRepairBeforeWork()
    expect(updates.isSuperagentUpdateRunning()).toBe(false)
  })

  it('修复后仍不可写时给出具体路径，并允许权限恢复后的重试', async () => {
    writable.delete(`${BUNDLE}/.git/objects`)
    await expect(invoke('release')).rejects.toThrow(`插件更新路径不可写，请检查所属用户和权限：${BUNDLE}/.git/objects`)
    expect(mocks.repairOwnership).toHaveBeenCalledTimes(1)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(gitCalls()).toHaveLength(0)
    expect(mocks.deploy).not.toHaveBeenCalled()
    expect(updates.isSuperagentUpdateRunning()).toBe(false)

    writable.add(`${BUNDLE}/.git/objects`)
    await expect(invoke('release')).resolves.toMatchObject({ ok: true })
  })
})

describe('发布版与源码更新的 Git 调用链', () => {
  it.each<Entry>(['release', 'source'])('%s：检测、拉取与解析提交均使用精确信任，代理重试保留环境', async entry => {
    requireProxy = true
    await expect(invoke(entry)).resolves.toMatchObject({ ok: true, runningProfiles: [] })
    expectRepairBeforeWork()
    expectScopedGit()
    for (const [operation, timeout] of [['ls-remote', 15_000], ['fetch', 60_000]] as const) {
      const attempts = gitCalls().filter(([, args]) => args[4] === operation)
      expect(attempts).toHaveLength(2)
      expect(attempts[0][2]).toBe(timeout)
      expect(attempts[1][2]).toBe(timeout)
      expect(attempts[0][3]).toBeUndefined()
      expect(attempts[1][3]).toBe(mocks.proxy)
      expect(attempts[1][1]).toEqual(attempts[0][1])
    }
    const ref = entry === 'release' ? 'refs/tags/v2.0.0:refs/tags/v2.0.0' : 'refs/heads/dev'
    expect(gitCalls().find(([, args]) => args[4] === 'fetch')?.[1]).toContain(ref)
    expect(mocks.deploy).toHaveBeenCalledWith(expect.objectContaining({
      targetCommit: TARGET, targetLabel: entry === 'release' ? 'v2.0.0' : `dev@${TARGET.slice(0, 7)}`,
      bundleDir: BUNDLE, stateFile: STATE_FILE,
    }), expect.any(Object))
    if (entry === 'release') {
      expect(mocks.download).toHaveBeenCalledWith(BUNDLE, 'example/superagent', 'v2.0.0')
      expect(mocks.deploy.mock.calls[0][0].release).toMatchObject({ repo: 'example/superagent', tag: 'v2.0.0' })
    } else expect(mocks.download).not.toHaveBeenCalled()
  })

  it.each<Entry>(['release', 'source', 'rollback'])('%s：部署获得同一 runner，Git 受信任且普通命令不被改写', async entry => {
    const gitArgs = ['-C', BUNDLE, 'status', '--porcelain']
    const copyArgs = ['-a', '--', BUNDLE, `${ROOT}/bundles/.dsh-superagent-backup-test`]
    const env = { GIT_OPTIONAL_LOCKS: '0' }
    mocks.deploy.mockImplementationOnce(async (_options, io: { run: typeof run }) => {
      events.push('deploy')
      await expect(io.run('git', gitArgs, 1234, env, BUNDLE, 2048)).resolves.toMatchObject({ ok: true })
      await expect(io.run('cp', copyArgs, 0, {}, ROOT)).resolves.toMatchObject({ ok: true })
      return { ok: true, needRestart: false, to: 'test' }
    })
    await expect(invoke(entry)).resolves.toMatchObject({ ok: true, to: 'test' })
    expectRepairBeforeWork()
    expectScopedGit()
    expect(mocks.run).toHaveBeenCalledWith('git', ['-c', `safe.directory=${BUNDLE}`, ...gitArgs],
      1234, env, BUNDLE, 2048)
    expect(mocks.run).toHaveBeenCalledWith('cp', copyArgs, 0, {}, ROOT)
    expect(gitArgs).toEqual(['-C', BUNDLE, 'status', '--porcelain'])
    expect(mocks.run.mock.calls.find(([binary]) => binary === 'cp')?.[1]).toBe(copyArgs)
    if (entry === 'rollback') expect(mocks.deploy).toHaveBeenCalledWith(expect.objectContaining({
      targetCommit: PREVIOUS, targetLabel: 'v0.9.0', forceRestart: true,
    }), expect.any(Object))
  })
})

describe('预构建 Release 与历史来源', () => {
  it('发布包校验失败不拉取或构建，释放操作锁供下一次重试', async () => {
    mocks.download.mockRejectedValueOnce(new Error('Release 构建包 SHA256 校验失败'))
    await expect(updates.applySuperagentUpdate('v2.0.0')).rejects.toThrow('SHA256')
    expect(gitCalls().some(([, args]) => args[4] === 'fetch')).toBe(false)
    expect(mocks.deploy).not.toHaveBeenCalled()
    expect(updates.isSuperagentUpdateRunning()).toBe(false)
    await expect(updates.applySuperagentUpdate('v2.0.0')).resolves.toMatchObject({ ok: true })
  })

  it('回滚到历史 Release 使用记录的原仓库和校验摘要，更新源变化不改变回滚目标', async () => {
    mocks.readJson.mockImplementation(path => path === STATE_FILE ? {
      previousCommit: PREVIOUS, previousTag: 'v0.9.0', currentTag: 'v1.0.0',
      previousRelease: { repo: 'original/superagent', tag: 'v0.9.0', sha256: 'd'.repeat(64) },
    } : { version: '1.0.0' })
    await expect(updates.rollbackSuperagent()).resolves.toMatchObject({ ok: true })
    expect(mocks.download).toHaveBeenCalledWith(BUNDLE, 'original/superagent', 'v0.9.0')
    expect(mocks.deploy).toHaveBeenCalledWith(expect.objectContaining({
      targetCommit: PREVIOUS, release: expect.objectContaining({ repo: 'original/superagent', tag: 'v0.9.0' }),
    }), expect.any(Object))
  })

  it('历史 Release 被换包时停止回滚，不以新包覆盖保存的旧版本', async () => {
    mocks.readJson.mockImplementation(path => path === STATE_FILE ? {
      previousCommit: PREVIOUS, previousTag: 'v0.9.0', currentTag: 'v1.0.0',
      previousRelease: { repo: 'original/superagent', tag: 'v0.9.0', sha256: 'e'.repeat(64) },
    } : { version: '1.0.0' })
    await expect(updates.rollbackSuperagent()).rejects.toThrow('摘要已变化')
    expect(mocks.deploy).not.toHaveBeenCalled()
    expect(updates.isSuperagentUpdateRunning()).toBe(false)
  })

  it('手工切换了当前 commit 后不沿用过期记录执行回滚', async () => {
    mocks.readJson.mockImplementation(path => path === STATE_FILE ? {
      currentCommit: TARGET, previousCommit: PREVIOUS, previousTag: 'v0.9.0',
    } : { version: '1.0.0' })
    await expect(updates.rollbackSuperagent()).rejects.toThrow('与更新记录不一致')
    expect(mocks.download).not.toHaveBeenCalled()
    expect(mocks.deploy).not.toHaveBeenCalled()
  })
})

describe('仅检测更新', () => {
  it('不修复权限、不部署或写状态；归属不同的仓库仍能读取版本与远端状态', async () => {
    mocks.repairOwnership.mockRejectedValue(new Error('只读检测不应触发权限修复'))
    await expect(updates.checkUpdates(true)).resolves.toMatchObject({ superagent: {
      currentCommit: CURRENT.slice(0, 7), currentTag: 'v1.0.0', remoteCommit: TARGET.slice(0, 7),
      latest: { tag: 'v2.0.0' }, hasUpdate: true, hasBranchUpdate: true,
    } })
    expect(mocks.repairOwnership).not.toHaveBeenCalled()
    expect(mocks.deploy).not.toHaveBeenCalled()
    expect(mocks.writeText).not.toHaveBeenCalled()
    expect(mocks.run.mock.calls.some(([binary, args]) => binary === 'test' && args[0] === '-w')).toBe(false)
    expect(gitCalls().some(([, args]) => args[4] === 'fetch')).toBe(false)
    expectScopedGit()
    expect(updates.isSuperagentUpdateRunning()).toBe(false)
  })
})
