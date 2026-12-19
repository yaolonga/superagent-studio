import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadGithubRelease } from '../../../src/server/services/updates/packages/release.js'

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

describe('插件与Manager共用正式Release下载校验', () => {
  it('插件使用自身包名下载固定版本并校验摘要', async () => {
    expect(await downloadGithubRelease(repo, tag, 'dsh-superagent')).toEqual({
      bytes, filename, version: '0.2.0', sha256: hash,
    })
    expect(fetch).toHaveBeenCalledTimes(2)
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
