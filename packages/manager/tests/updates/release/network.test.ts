import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  run: vi.fn(), download: vi.fn(), exists: vi.fn(), stat: vi.fn(), read: vi.fn(),
}))
vi.mock('../../../src/server/infra/exec.js', () => ({
  PATHS: { bin: '/runtime/bin' }, getProxyConfig: () => ({ effective: 'http://proxy.test:7897' }),
  proxyEnv: () => ({ HTTPS_PROXY: 'http://proxy.test:7897' }), run: mocks.run,
}))
vi.mock('../../../src/server/infra/runtime.js', () => ({ rtExists: mocks.exists, rtStat: mocks.stat, rtReadBuffer: mocks.read }))
vi.mock('../../../src/server/services/updates/release/package.js', () => ({ downloadPrebuiltBundle: mocks.download }))
import { fetchPrebuiltBundle } from '../../../src/server/services/updates/release/network.js'

const bundle = '/runtime/bundles/dsh-superagent'
const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' })
let directories: Set<string>
beforeEach(() => {
  vi.resetAllMocks()
  directories = new Set(['/runtime/bundles'])
  mocks.exists.mockImplementation(path => directories.has(path))
  mocks.run.mockImplementation(async (command, args) => {
    if (command === 'test') return { ok: false, code: 1, stdout: '', stderr: '' }
    if (command === 'realpath') return ok(args.at(-1))
    if (command === 'mkdir') directories.add(args.at(-1))
    if (command === 'rm') directories.delete(args.at(-1))
    return ok(command === '/runtime/bin/gh-agent' && args[0] === 'api' ? '{"tag_name":"v1.0.0"}' : '')
  })
  mocks.stat.mockReturnValue({ isFile: () => true, size: 5 })
  mocks.read.mockReturnValue(Buffer.from('bytes'))
})

describe('插件发布包认证下载边界', () => {
  it('正常下载直接传递代理，不创建认证下载目录', async () => {
    mocks.download.mockResolvedValue({ version: '1.0.0' })
    expect(await fetchPrebuiltBundle(bundle, 'example/plugin', 'v1.0.0')).toEqual({ version: '1.0.0' })
    expect(mocks.download).toHaveBeenCalledWith('example/plugin', 'v1.0.0', 'http://proxy.test:7897', expect.any(Function), expect.any(Function))
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it('API限流时回退使用gh-agent身份，不接触profile配置或凭据文件', async () => {
    mocks.download.mockImplementation(async (_repo, _tag, _proxy, metadata) => metadata())
    expect(await fetchPrebuiltBundle(bundle, 'example/plugin', 'v1.0.0')).toEqual({ tag_name: 'v1.0.0' })
    expect(mocks.run).toHaveBeenCalledWith('/runtime/bin/gh-agent',
      ['api', 'repos/example/plugin/releases/tags/v1.0.0'], 15_000, { HTTPS_PROXY: 'http://proxy.test:7897' })
    expect(mocks.read).not.toHaveBeenCalled()
  })

  it('私仓资产只下载已选tag的精确文件名，读取后删除本轮隔离目录', async () => {
    mocks.download.mockImplementation(async (_repo, _tag, _proxy, _metadata, asset) => asset('dsh-superagent-1.0.0.tgz', 1024))
    expect(await fetchPrebuiltBundle(bundle, 'example/plugin', 'v1.0.0')).toEqual(Buffer.from('bytes'))
    const call = mocks.run.mock.calls.find(([command, args]) => command === '/runtime/bin/gh-agent' && args[0] === 'release')!
    const directory = call[1].at(-1)
    expect(call[1]).toEqual(['release', 'download', 'v1.0.0', '--repo', 'example/plugin',
      '--pattern', 'dsh-superagent-1.0.0.tgz', '--dir', directory])
    expect(directory).toMatch(/^\/runtime\/bundles\/\.dsh-superagent-stage-[\da-f-]{36}$/)
    expect(mocks.read).toHaveBeenCalledWith(`${directory}/dsh-superagent-1.0.0.tgz`)
    expect(mocks.run).toHaveBeenCalledWith('rm', ['-rf', '--', directory], 0)
  })

  it('下载文件超限时不读入内存，仍清理已退出下载的隔离目录', async () => {
    mocks.download.mockImplementation(async (_repo, _tag, _proxy, _metadata, asset) => asset('SHA256SUMS.txt', 1024))
    mocks.stat.mockReturnValue({ isFile: () => true, size: 1025 })
    await expect(fetchPrebuiltBundle(bundle, 'example/plugin', 'v1.0.0')).rejects.toThrow('大小不合法')
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.run.mock.calls.some(([command]) => command === 'rm')).toBe(true)
  })

  it('失败或超时的认证下载保留隔离目录，不与迟到进程共享新目标', async () => {
    mocks.download.mockImplementation(async (_repo, _tag, _proxy, _metadata, asset) => asset('SHA256SUMS.txt', 1024))
    const original = mocks.run.getMockImplementation()!
    mocks.run.mockImplementation(async (...args) => args[0] === '/runtime/bin/gh-agent'
      ? { ok: false, code: 'ETIMEDOUT', stdout: '', stderr: 'timeout' } : original(...args))
    await expect(fetchPrebuiltBundle(bundle, 'example/plugin', 'v1.0.0')).rejects.toThrow('隔离目录保留在')
    expect(mocks.run.mock.calls.some(([command]) => command === 'rm')).toBe(false)
    expect(mocks.read).not.toHaveBeenCalled()
  })

  it('不允许认证回退读写任意文件名', async () => {
    mocks.download.mockImplementation(async (_repo, _tag, _proxy, _metadata, asset) => asset('../credentials', 1024))
    await expect(fetchPrebuiltBundle(bundle, 'example/plugin', 'v1.0.0')).rejects.toThrow('资产名称不合法')
    expect(mocks.run).not.toHaveBeenCalled()
  })
})
