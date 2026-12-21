import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ curl: vi.fn() }))
vi.mock('node:child_process', () => {
  const command = Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: mocks.curl })
  return { execFile: command }
})

import {
  downloadStudioRelease,
  MAX_STUDIO_ARCHIVE,
} from '../../../src/server/services/updates/studio/download.js'

describe('Manager 原生下载传输', () => {
  const repo = 'example/manager'
  const tag = 'superagent-studio@v1.2.3'
  const filename = 'superagent-studio-1.2.3.tgz'
  const assetUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${filename}`
  const bytes = Buffer.from('mock archive bytes')
  let metadata: any

  beforeEach(() => {
    metadata = {
      tag_name: tag,
      draft: false,
      prerelease: false,
      assets: [
        {
          name: filename,
          size: bytes.length,
          digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          browser_download_url: assetUrl,
        },
      ],
    }
    mocks.curl.mockReset()
    mocks.curl.mockImplementation(async (_command: string, args: string[]) => {
      if (args.at(-1) === assetUrl) return { stdout: bytes, stderr: Buffer.alloc(0) }
      if (args.at(-1)?.startsWith('https://api.github.com/'))
        return { stdout: Buffer.from(JSON.stringify(metadata)), stderr: Buffer.alloc(0) }
      throw new Error('测试禁止真实下载')
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => new Response(url === assetUrl ? bytes : JSON.stringify(metadata))),
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  it('配置代理时使用原生curl参数数组，既不进入WSL也不执行shell', async () => {
    const archive = await downloadStudioRelease(repo, tag, 'http://user:secret@127.0.0.1:7897')
    expect(archive.bytes.equals(bytes)).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
    expect(mocks.curl).toHaveBeenCalledTimes(2)
    for (const [command, args, options] of mocks.curl.mock.calls) {
      expect(command).toBe(process.platform === 'win32' ? 'curl.exe' : 'curl')
      expect(args.slice(args.indexOf('--proxy'), args.indexOf('--proxy') + 2)).toEqual([
        '--proxy',
        'http://user:secret@127.0.0.1:7897',
      ])
      expect(args).toContain('--max-filesize')
      expect(options).toMatchObject({ windowsHide: true })
      expect(options.shell).toBeUndefined()
    }
  })

  it('原生fetch网络不可达时回退curl，不把curl错误中的代理凭据写入错误', async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError('fetch failed'))
    expect((await downloadStudioRelease(repo, tag)).version).toBe('1.2.3')
    mocks.curl.mockRejectedValue(new Error('curl --proxy http://user:secret@proxy.invalid failed'))
    await expect(downloadStudioRelease(repo, tag)).rejects.toThrow('无法下载正式 Release')
    await expect(downloadStudioRelease(repo, tag)).rejects.not.toThrow('secret')
  })

  it('HTTP拒绝和下载限额不能通过备用传输绕过', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('forbidden', { status: 403 }))
    await expect(downloadStudioRelease(repo, tag)).rejects.toThrow('HTTP 403')
    expect(mocks.curl).not.toHaveBeenCalled()
    vi.mocked(fetch).mockImplementation(
      async (url) =>
        new Response(url === assetUrl ? bytes : JSON.stringify(metadata), {
          headers: url === assetUrl ? { 'content-length': String(MAX_STUDIO_ARCHIVE + 1) } : {},
        }),
    )
    await expect(downloadStudioRelease(repo, tag)).rejects.toThrow('超过大小上限')
    expect(mocks.curl).not.toHaveBeenCalled()
  })

  it.each([
    [
      '预发布',
      () => {
        metadata.prerelease = true
      },
      '不是已发布',
    ],
    [
      '超过大小上限',
      () => {
        metadata.assets[0].size = MAX_STUDIO_ARCHIVE + 1
      },
      '大小不合法',
    ],
    [
      '下载地址含额外参数',
      () => {
        metadata.assets[0].browser_download_url += '?token=secret'
      },
      '不属于',
    ],
    [
      '同名资产歧义',
      () => {
        metadata.assets.push({ ...metadata.assets[0] })
      },
      '唯一构建包',
    ],
  ])('%s被明确拒绝', async (_label, change, message) => {
    change()
    await expect(downloadStudioRelease(repo, tag)).rejects.toThrow(message)
  })
})
