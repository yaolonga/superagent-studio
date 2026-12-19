import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tarFixture, type TarFixtureEntry } from '../packages/fixtures.js'

const mocks = vi.hoisted(() => ({ download: vi.fn(), bytes: vi.fn() }))
vi.mock('../../../src/server/services/updates/packages/release.js', () => ({
  downloadGithubRelease: mocks.download,
}))
vi.mock('../../../src/server/services/updates/packages/download.js', () => ({
  downloadPackageBytes: mocks.bytes,
}))

import {
  downloadPrebuiltBundle,
  readPrebuiltBundle,
} from '../../../src/server/services/updates/release/package.js'

const source = { repo: 'example/superagent', tag: 'v0.2.0', sha256: 'a'.repeat(64) }
const manifest = { name: 'dsh-superagent', version: '0.2.0', main: 'lib/index.js' }
const archive = (pkg: unknown = manifest, entry = 'export const ready = true;', extra: TarFixtureEntry[] = []) => tarFixture([
  { name: 'package/package.json', content: typeof pkg === 'string' ? pkg : JSON.stringify(pkg) },
  { name: 'package/lib/index.js', content: entry },
  { name: 'package/prompts/master.md', content: '发布流程提示词\n' },
  ...extra,
])

beforeEach(() => {
  mocks.download.mockReset()
  mocks.bytes.mockReset()
})
afterEach(() => vi.restoreAllMocks())

describe('插件预构建包清单', () => {
  it('读取真实tar文件并保留来源、版本和运行资源字节', () => {
    const bundle = readPrebuiltBundle(archive(), source, '0.2.0')
    expect(bundle).toMatchObject({ ...source, version: '0.2.0' })
    expect(bundle.files.map(file => file.path)).toEqual([
      'package.json', 'lib/index.js', 'prompts/master.md',
    ])
    expect(bundle.files[2].data.equals(Buffer.from('发布流程提示词\n'))).toBe(true)
  })

  it.each([
    { ...manifest, name: 'another-plugin' },
    { ...manifest, version: '0.3.0' },
    { ...manifest, main: 'src/index.ts' },
  ])('包名、版本和入口必须与所选插件契约一致：%j', pkg => {
    expect(() => readPrebuiltBundle(archive(pkg), source, '0.2.0')).toThrow('名称、版本或入口')
  })

  it('拒绝损坏的清单、缺少清单、缺少入口和空入口', () => {
    expect(() => readPrebuiltBundle(archive('{broken'), source, '0.2.0')).toThrow('package.json 无效')
    expect(() => readPrebuiltBundle(tarFixture([
      { name: 'package/lib/index.js', content: 'export {}' },
    ]), source, '0.2.0')).toThrow('缺少 package.json 或 lib/index.js')
    expect(() => readPrebuiltBundle(tarFixture([
      { name: 'package/package.json', content: JSON.stringify(manifest) },
    ]), source, '0.2.0')).toThrow('缺少 package.json 或 lib/index.js')
    expect(() => readPrebuiltBundle(archive(manifest, ''), source, '0.2.0')).toThrow('缺少 package.json 或 lib/index.js')
  })

  it('声明的客户端导出缺失时拒绝，包含实际入口时允许', () => {
    const pkg = { ...manifest, exports: { '.': './lib/index.js', './client': './lib/client.js' } }
    expect(() => readPrebuiltBundle(archive(pkg), source, '0.2.0')).toThrow('缺少声明的入口：lib/client.js')
    const bundle = readPrebuiltBundle(archive(pkg, undefined, [
      { name: 'package/lib/client.js', content: 'module.exports = {};' },
    ]), source, '0.2.0')
    expect(bundle.files.some(file => file.path === 'lib/client.js')).toBe(true)
  })

  it.each([
    'export { ready } from "./chunks/runtime.js";',
    'import "./chunks/runtime.js";',
    'await import("./chunks/runtime.js");',
    'const ready = require("./chunks/runtime.js");',
  ])('相对引用的chunk缺失时拒绝：%s', entry => {
    expect(() => readPrebuiltBundle(archive(manifest, entry), source, '0.2.0')).toThrow(
      '缺少引用文件：lib/index.js → ./chunks/runtime.js',
    )
  })

  it('入口与嵌套chunk的相对引用全部存在时通过', () => {
    const bytes = archive(manifest, 'export { ready } from "./chunks/runtime.js";', [
      { name: 'package/lib/chunks/runtime.js', content: 'import "../shared.js"; export const ready = true;' },
      { name: 'package/lib/shared.js', content: 'export const shared = true;' },
    ])
    expect(readPrebuiltBundle(bytes, source, '0.2.0').files.map(file => file.path)).toContain('lib/shared.js')
  })
})

describe('插件发布包下载接入', () => {
  const result = () => ({ bytes: archive(), version: '0.2.0', sha256: source.sha256 })

  it('固定使用插件包名并把下载完成的摘要关联到实际文件', async () => {
    mocks.download.mockResolvedValue(result())
    const bundle = await downloadPrebuiltBundle(source.repo, source.tag, 'http://127.0.0.1:7897')
    expect(mocks.download).toHaveBeenCalledOnce()
    expect(mocks.download).toHaveBeenCalledWith(
      source.repo, source.tag, 'dsh-superagent', 'http://127.0.0.1:7897', undefined, expect.any(Function),
    )
    expect(bundle).toMatchObject({ ...source, version: '0.2.0' })
    expect(bundle.files.find(file => file.path === 'lib/index.js')?.data.toString()).toContain('ready')
  })

  it.each(['HTTP 403', 'HTTP 404', 'HTTP 429', '无法下载正式 Release'])('%s时允许认证元数据回退', async error => {
    const metadata = { tag_name: source.tag, assets: [] }
    const fallback = vi.fn(async () => metadata)
    mocks.download.mockRejectedValueOnce(new Error(error)).mockResolvedValueOnce(result())
    expect((await downloadPrebuiltBundle(source.repo, source.tag, undefined, fallback)).sha256).toBe(source.sha256)
    expect(fallback).toHaveBeenCalledOnce()
    expect(mocks.download).toHaveBeenNthCalledWith(
      2, source.repo, source.tag, 'dsh-superagent', undefined, metadata, expect.any(Function),
    )
    expect(mocks.download.mock.calls[1][5]).toBe(mocks.download.mock.calls[0][5])
  })

  it('摘要或包清单失败不回退认证元数据，也不绕过校验', async () => {
    const fallback = vi.fn()
    mocks.download.mockRejectedValueOnce(new Error('Release 构建包 SHA256 校验失败'))
    await expect(downloadPrebuiltBundle(source.repo, source.tag, undefined, fallback)).rejects.toThrow('SHA256')
    expect(fallback).not.toHaveBeenCalled()
    mocks.download.mockResolvedValueOnce({ ...result(), bytes: archive({ ...manifest, version: '9.9.9' }) })
    await expect(downloadPrebuiltBundle(source.repo, source.tag, undefined, fallback)).rejects.toThrow('名称、版本或入口')
    expect(fallback).not.toHaveBeenCalled()
  })

  it('认证回退失败原样传播，不反复重试', async () => {
    const fallback = vi.fn(async () => { throw new Error('认证读取失败') })
    mocks.download.mockRejectedValueOnce(new Error('HTTP 401'))
    await expect(downloadPrebuiltBundle(source.repo, source.tag, undefined, fallback)).rejects.toThrow('认证读取失败')
    expect(mocks.download).toHaveBeenCalledOnce()
    expect(fallback).toHaveBeenCalledOnce()
  })

  it('资产认证回退只传文件名与限额，保留通用下载器校验接口', async () => {
    const bytes = archive()
    const fallback = vi.fn(async () => bytes)
    mocks.bytes.mockRejectedValueOnce(new Error('下载失败（HTTP 403）'))
    mocks.download.mockImplementationOnce(async (...args: any[]) => {
      const actual = await args[5](
        `https://github.com/${source.repo}/releases/download/${source.tag}/dsh-superagent-0.2.0.tgz`,
        64 * 1024 * 1024, args[3], { unavailableMessage: '无法下载正式 Release' },
      )
      return { bytes: actual, version: '0.2.0', sha256: source.sha256 }
    })
    const bundle = await downloadPrebuiltBundle(source.repo, source.tag, undefined, undefined, fallback)
    expect(bundle.sha256).toBe(source.sha256)
    expect(fallback).toHaveBeenCalledWith('dsh-superagent-0.2.0.tgz', 64 * 1024 * 1024)
    expect(fallback).toHaveBeenCalledOnce()
  })

  it.each(['下载失败（HTTP 500）', '下载内容超过大小上限', 'Release 构建包 SHA256 校验失败'])(
    '资产传输或校验错误不通过认证回退绕过：%s', async message => {
      const fallback = vi.fn()
      mocks.bytes.mockRejectedValueOnce(new Error(message))
      mocks.download.mockImplementationOnce(async (...args: any[]) => {
        await args[5](
          `https://github.com/${source.repo}/releases/download/${source.tag}/dsh-superagent-0.2.0.tgz`,
          64 * 1024 * 1024, args[3],
        )
        return result()
      })
      await expect(downloadPrebuiltBundle(source.repo, source.tag, undefined, undefined, fallback)).rejects.toThrow(message)
      expect(fallback).not.toHaveBeenCalled()
      expect(mocks.download).toHaveBeenCalledOnce()
    },
  )
})
