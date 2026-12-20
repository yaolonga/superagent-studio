import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadGithubRelease, validateGithubReleaseTarget } from '../../../src/server/services/updates/packages/release.js'

vi.mock('node:child_process', () => ({
  execFile: vi.fn(() => { throw new Error('隔离单测禁止启动真实下载命令') }),
}))

const repo = 'example/superagent'
const tag = 'v0.2.0'
const filename = 'dsh-superagent-0.2.0.tgz'
const url = `https://github.com/${repo}/releases/download/${tag}/${filename}`
const checksumUrl = `https://github.com/${repo}/releases/download/${tag}/SHA256SUMS.txt`
const bytes = Buffer.from('prebuilt plugin archive')
const hash = createHash('sha256').update(bytes).digest('hex')
let metadata: any
let sums: string

beforeEach(() => {
  sums = `${hash}  ${filename}\n`
  metadata = { tag_name: tag, draft: false, prerelease: false, assets: [
    { name: filename, size: bytes.length, digest: `sha256:${hash}`, browser_download_url: url },
  ] }
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    if (String(input).startsWith('https://api.github.com/')) return new Response(JSON.stringify(metadata))
    if (String(input) === url) return new Response(bytes)
    if (String(input) === checksumUrl) return new Response(sums)
    return new Response('测试禁止未知下载', { status: 403 })
  }))
})
afterEach(() => vi.unstubAllGlobals())

describe('通用正式 Release 下载与资产归属校验', () => {
  it('通用下载按包名匹配固定版本资产并校验摘要', async () => {
    expect(await downloadGithubRelease(repo, tag, 'dsh-superagent')).toEqual({
      bytes, filename, version: '0.2.0', sha256: hash,
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each(['superagent-studio@v1.2.3', 'superagent-studio%40v1.2.3'] as const)('支持 Studio 产品标签资产路径：%s', async (assetTag) => {
    const managerTag = 'superagent-studio@v1.2.3'
    const studioFilename = 'superagent-studio-1.2.3.tgz'
    const studioUrl = `https://github.com/${repo}/releases/download/${assetTag}/${studioFilename}`
    const studioBytes = Buffer.from('Studio archive')
    const studioHash = createHash('sha256').update(studioBytes).digest('hex')
    const studioMetadata = {
      tag_name: managerTag,
      draft: false,
      prerelease: false,
      assets: [{ name: studioFilename, size: studioBytes.length, digest: `sha256:${studioHash}`, browser_download_url: studioUrl }],
    }
    const transfer = vi.fn(async () => studioBytes)
    expect(await downloadGithubRelease(repo, managerTag, 'superagent-studio', undefined, studioMetadata, transfer, 'superagent-studio')).toEqual({
      bytes: studioBytes, filename: studioFilename, version: '1.2.3', sha256: studioHash,
    })
    expect(transfer).toHaveBeenCalledWith(studioUrl, expect.any(Number), undefined, expect.anything())
  })

  it.each(['superagent-studio@v1.2.3', 'superagent-studio%40v1.2.3'] as const)('校验清单同样接受真实资产标签路径：%s', async (assetTag) => {
    const managerTag = 'superagent-studio@v1.2.3'
    const studioFilename = 'superagent-studio-1.2.3.tgz'
    const studioUrl = `https://github.com/${repo}/releases/download/${assetTag}/${studioFilename}`
    const studioChecksumUrl = `https://github.com/${repo}/releases/download/${assetTag}/SHA256SUMS.txt`
    const studioBytes = Buffer.from('Studio archive')
    const studioHash = createHash('sha256').update(studioBytes).digest('hex')
    const sums = `${studioHash}  ${studioFilename}\n`
    const studioMetadata = {
      tag_name: managerTag,
      draft: false,
      prerelease: false,
      assets: [
        { name: studioFilename, size: studioBytes.length, browser_download_url: studioUrl },
        { name: 'SHA256SUMS.txt', size: Buffer.byteLength(sums), browser_download_url: studioChecksumUrl },
      ],
    }
    const transfer = vi.fn(async (target: string) => Buffer.from(target === studioUrl ? studioBytes : sums))
    expect((await downloadGithubRelease(repo, managerTag, 'superagent-studio', undefined, studioMetadata, transfer, 'superagent-studio')).sha256)
      .toBe(studioHash)
    expect(transfer.mock.calls.map(([target]) => target)).toEqual([studioChecksumUrl, studioUrl])
  })

  it.each([
    ['v1.2.3', undefined],
    ['1.2.3', undefined],
    ['superagent-studio@v1.2.3', 'superagent-studio'],
    ['superagent@v1.2.3', 'superagent'],
  ] as const)('通用标签校验保留兼容：%s', (selectedTag, product) => {
    expect(validateGithubReleaseTarget(repo, selectedTag, product)).toBe('1.2.3')
  })

  it.each([
    `https://github.com/${repo}/releases/download/manager%2540v1.2.3/superagent-studio-1.2.3.tgz`,
    `https://github.com/${repo}/releases/download/manager%40v1.2.3/superagent-studio-1.2.3.tgz?x=1`,
    `http://github.com/${repo}/releases/download/manager%40v1.2.3/superagent-studio-1.2.3.tgz`,
    `https://github.com/other/repo/releases/download/superagent-studio@v1.2.3/superagent-studio-1.2.3.tgz`,
    `https://github.com/${repo}/releases/download/superagent-studio@v1.2.4/superagent-studio-1.2.3.tgz`,
    `https://github.com/${repo}/releases/download/superagent-studio@v1.2.3/other-package-1.2.3.tgz`,
    `https://github.com.example.com/${repo}/releases/download/superagent-studio@v1.2.3/superagent-studio-1.2.3.tgz`,
    `https://user@github.com/${repo}/releases/download/superagent-studio@v1.2.3/superagent-studio-1.2.3.tgz`,
    `https://github.com:444/${repo}/releases/download/superagent-studio@v1.2.3/superagent-studio-1.2.3.tgz`,
    `https://github.com/${repo}/releases/download/superagent-studio@v1.2.3/superagent-studio-1.2.3.tgz#fragment`,
  ])('严格拒绝伪造或附加信息的资产地址：%s', async (assetUrl) => {
    const transfer = vi.fn(async () => Buffer.from('unexpected'))
    const selectedTag = 'superagent-studio@v1.2.3'
    const filename = 'superagent-studio-1.2.3.tgz'
    const invalidMetadata = {
      tag_name: selectedTag,
      draft: false,
      prerelease: false,
      assets: [{ name: filename, size: 10, digest: `sha256:${'0'.repeat(64)}`, browser_download_url: assetUrl }],
    }
    await expect(downloadGithubRelease(repo, selectedTag, 'superagent-studio', undefined, invalidMetadata, transfer, 'superagent-studio'))
      .rejects.toThrow('不属于')
    expect(transfer).not.toHaveBeenCalled()
  })

  it('通用下载保留 superagent 产品标签兼容并按版本匹配资产', async () => {
    const pluginTag = 'superagent@v1.2.3'
    const pluginFilename = 'dsh-superagent-1.2.3.tgz'
    const pluginUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(pluginTag)}/${pluginFilename}`
    const pluginBytes = Buffer.from('plugin archive')
    const pluginHash = createHash('sha256').update(pluginBytes).digest('hex')
    const pluginMetadata = {
      tag_name: pluginTag,
      draft: false,
      prerelease: false,
      assets: [{ name: pluginFilename, size: pluginBytes.length, digest: `sha256:${pluginHash}`, browser_download_url: pluginUrl }],
    }
    const transfer = vi.fn(async (target: string) => Buffer.from(target === pluginUrl ? pluginBytes : 'unexpected'))
    expect(await downloadGithubRelease(repo, pluginTag, 'dsh-superagent', undefined, pluginMetadata, transfer, 'superagent')).toEqual({
      bytes: pluginBytes, filename: pluginFilename, version: '1.2.3', sha256: pluginHash,
    })
    expect(transfer).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['superagent@v1.2.3', 'superagent-studio'],
    ['superagent-studio@v1.2.3', 'superagent'],
  ] as const)('拒绝跨产品 Release 标签：%s -> %s', async (selectedTag, product) => {
    await expect(downloadGithubRelease(repo, selectedTag, 'product', undefined, undefined, undefined, product)).rejects.toThrow('不属于')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('认证读取的元数据可以复用，下载资产仍校验完整归属', async () => {
    expect((await downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, metadata)).sha256).toBe(hash)
    expect(fetch).toHaveBeenCalledTimes(1)
    metadata.assets[0].browser_download_url = url.replace(repo, 'other/repo')
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, metadata)).rejects.toThrow('不属于')
  })

  it('自定义资产传输接管tgz与校验清单，但不接管元数据请求', async () => {
    delete metadata.assets[0].digest
    metadata.assets.push({ name: 'SHA256SUMS.txt', size: sums.length, browser_download_url: checksumUrl })
    const transfer = vi.fn(async (target: string) => Buffer.from(target === checksumUrl ? sums : bytes))
    expect((await downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, undefined, transfer)).sha256).toBe(hash)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(transfer.mock.calls.map(([target]) => target)).toEqual([checksumUrl, url])
  })

  it('自定义传输不能绕过资产归属和元数据体积检查', async () => {
    const transfer = vi.fn(async () => bytes)
    metadata.assets[0].browser_download_url = url.replace(repo, 'other/repo')
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, metadata, transfer)).rejects.toThrow('不属于')
    expect(transfer).not.toHaveBeenCalled()
    metadata.assets[0].browser_download_url = url
    metadata.assets[0].size = 65 * 1024 * 1024
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, metadata, transfer)).rejects.toThrow('大小不合法')
    expect(transfer).not.toHaveBeenCalled()
  })

  it('自定义传输返回的字节仍必须与声明大小和SHA256一致', async () => {
    const transfer = vi.fn(async () => Buffer.from('x'.repeat(bytes.length)))
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, metadata, transfer)).rejects.toThrow('SHA256 校验失败')
    transfer.mockResolvedValueOnce(Buffer.from('short'))
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, metadata, transfer)).rejects.toThrow('下载不完整')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('自定义传输不能绕过校验清单的下载大小上限', async () => {
    delete metadata.assets[0].digest
    metadata.assets.push({ name: 'SHA256SUMS.txt', size: sums.length, browser_download_url: checksumUrl })
    const transfer = vi.fn(async () => Buffer.from(sums + ' '.repeat(64 * 1024)))
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, metadata, transfer)).rejects.toThrow('超过大小上限')
    expect(transfer).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('旧Release无digest时读取SHA256SUMS，拒绝歧义和篡改', async () => {
    delete metadata.assets[0].digest
    metadata.assets.push({ name: 'SHA256SUMS.txt', size: sums.length, browser_download_url: checksumUrl })
    expect((await downloadGithubRelease(repo, tag, 'dsh-superagent')).sha256).toBe(hash)
    sums += sums
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent')).rejects.toThrow('唯一 SHA256')
    sums = `${'0'.repeat(64)}  ${filename}\n`
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent')).rejects.toThrow('SHA256 校验失败')
  })

  it.each([
    ['../repo', tag, 'dsh-superagent'], ['example/repo', 'dev', 'dsh-superagent'],
    ['example/repo', 'v01.2.0', 'dsh-superagent'], ['example/repo', tag, '../plugin'],
  ])('非法目标在任何请求前拒绝：%s %s %s', async (source, selectedTag, name) => {
    await expect(downloadGithubRelease(source, selectedTag, name)).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    (value: any) => { value.tag_name = 'v0.3.0' },
    (value: any) => { value.draft = true },
    (value: any) => { value.prerelease = true },
    (value: any) => { value.assets = undefined },
  ])('认证回退元数据仍须是同一正式版本', async change => {
    change(metadata)
    await expect(downloadGithubRelease(repo, tag, 'dsh-superagent', undefined, metadata)).rejects.toThrow('不是已发布')
    expect(fetch).not.toHaveBeenCalled()
  })
})
