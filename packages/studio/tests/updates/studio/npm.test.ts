import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ curl: vi.fn() }))
vi.mock('node:child_process', () => {
  const command = Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: mocks.curl })
  return { execFile: command }
})

import { MAX_STUDIO_ARCHIVE } from '../../../src/server/services/updates/studio/download.js'
import {
  downloadStudioNpm,
  MANAGER_NPM_PACKAGE,
  normalizeStudioRegistry,
  resolveStudioNpmTarget,
  type StudioNpmTarget,
} from '../../../src/server/services/updates/studio/sources/npm.js'

describe('Manager npm registry 来源', () => {
  const registry = 'https://registry.npmjs.org'
  const metadataUrl = `${registry}/${encodeURIComponent(MANAGER_NPM_PACKAGE)}`
  const tarball = `${registry}/${MANAGER_NPM_PACKAGE}/-/${MANAGER_NPM_PACKAGE.split('/')[1]}-0.3.1.tgz`
  const bytes = Buffer.from('isolated npm archive bytes')
  const sri = (algorithm: string, input = bytes) =>
    `${algorithm}-${createHash(algorithm).update(input).digest('base64')}`
  const target = (): StudioNpmTarget => ({ version: '0.3.1', registry, tarball, integrity: sri('sha512') })
  let metadata: any

  beforeEach(() => {
    metadata = {
      name: MANAGER_NPM_PACKAGE,
      'dist-tags': { latest: '0.3.1' },
      versions: {
        '0.3.1': {
          name: MANAGER_NPM_PACKAGE,
          version: '0.3.1',
          dist: { tarball, integrity: sri('sha512'), shasum: createHash('sha1').update(bytes).digest('hex') },
        },
      },
    }
    mocks.curl.mockReset()
    mocks.curl.mockRejectedValue(new Error('测试禁止真实 curl 下载'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === tarball) return new Response(bytes)
        if (url.endsWith(`/${encodeURIComponent(MANAGER_NPM_PACKAGE)}`)) return new Response(JSON.stringify(metadata))
        throw new Error('测试禁止真实网络访问')
      }),
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('latest从dist-tags解析稳定版本，并返回固定包名的经过校验的归档', async () => {
    const resolved = await resolveStudioNpmTarget()
    expect(resolved).toEqual({ ...target(), shasum: metadata.versions['0.3.1'].dist.shasum })
    expect(fetch).toHaveBeenCalledWith(
      metadataUrl,
      expect.objectContaining({
        redirect: 'manual',
        headers: expect.objectContaining({ Accept: 'application/vnd.npm.install-v1+json' }),
      }),
    )
    const archive = await downloadStudioNpm(resolved)
    expect(archive).toEqual({
      bytes,
      version: '0.3.1',
      filename: 'superagent-studio-0.3.1.tgz',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
    expect(mocks.curl).not.toHaveBeenCalled()
  })

  it('固定完整版本接受v前缀，忽略latest别名', async () => {
    metadata['dist-tags'].latest = '0.4.0-beta.1'
    expect((await resolveStudioNpmTarget('v0.3.1')).version).toBe('0.3.1')
  })

  it('允许HTTPS镜像registry子路径和不同HTTPS CDN', async () => {
    const mirror = 'https://mirror.example.test/npm/'
    metadata.versions['0.3.1'].dist.tarball = 'https://cdn.example.test/archives/superagent-studio.tgz'
    const resolved = await resolveStudioNpmTarget('latest', mirror)
    expect(resolved.registry).toBe('https://mirror.example.test/npm')
    expect(resolved.tarball).toBe('https://cdn.example.test/archives/superagent-studio.tgz')
    expect(fetch).toHaveBeenCalledWith(
      `https://mirror.example.test/npm/${encodeURIComponent(MANAGER_NPM_PACKAGE)}`,
      expect.anything(),
    )
  })

  it('只允许loopback使用HTTP registry，tarball仍要求HTTPS', async () => {
    expect(normalizeStudioRegistry('http://127.0.0.1:4398/')).toBe('http://127.0.0.1:4398')
    expect(normalizeStudioRegistry('http://[::1]:4398/')).toBe('http://[::1]:4398')
    expect((await resolveStudioNpmTarget('latest', 'http://localhost:4398/')).version).toBe('0.3.1')
    metadata.versions['0.3.1'].dist.tarball = 'http://127.0.0.1:4398/superagent-studio.tgz'
    await expect(resolveStudioNpmTarget('latest', 'http://localhost:4398/')).rejects.toThrow('HTTPS')
  })

  it.each([
    'http://registry.example.test',
    'https://user:secret@registry.example.test',
    'https://registry.example.test?token=secret',
    'https://registry.example.test#fragment',
    'https://registry.example.test/a/../npm',
    'https://registry.example.test/%2e%2e/npm',
    'https://registry.example.test/a%2f..%2fnpm',
    'https://registry.example.test\\npm',
  ])('不安全registry地址在请求之前被拒绝：%s', async (unsafeRegistry) => {
    await expect(resolveStudioNpmTarget('latest', unsafeRegistry)).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['next', '^0.3.0', '~0.3.1', '0.3', '0.3.1-beta.1', '../0.3.1', 'v01.3.1'])(
    '拒绝不稳定或非精确选择器：%s',
    async (selector) => {
      await expect(resolveStudioNpmTarget(selector)).rejects.toThrow('稳定的完整版本号')
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  it.each([
    [
      'latest指向预发布',
      () => {
        metadata['dist-tags'].latest = '0.4.0-beta.1'
      },
    ],
    [
      '包名不符',
      () => {
        metadata.name = 'other-package'
      },
    ],
    [
      '版本包名不符',
      () => {
        metadata.versions['0.3.1'].name = 'other-package'
      },
    ],
    [
      '版本号不符',
      () => {
        metadata.versions['0.3.1'].version = '0.3.2'
      },
    ],
    [
      '缺少所选版本',
      () => {
        delete metadata.versions['0.3.1']
      },
    ],
    [
      'tarball带凭据',
      () => {
        metadata.versions['0.3.1'].dist.tarball = 'https://user:secret@example.test/file.tgz'
      },
    ],
    [
      'tarball为HTTP',
      () => {
        metadata.versions['0.3.1'].dist.tarball = 'http://example.test/file.tgz'
      },
    ],
    [
      'tarball路径穿越',
      () => {
        metadata.versions['0.3.1'].dist.tarball = 'https://example.test/archives/%2e%2e/file.tgz'
      },
    ],
    [
      'tarball带查询',
      () => {
        metadata.versions['0.3.1'].dist.tarball = 'https://example.test/file.tgz?token=secret'
      },
    ],
    [
      '缺少完整性信息',
      () => {
        delete metadata.versions['0.3.1'].dist.integrity
        delete metadata.versions['0.3.1'].dist.shasum
      },
    ],
    [
      '无效SRI不回退shasum',
      () => {
        metadata.versions['0.3.1'].dist.integrity = 'sha512-invalid'
      },
    ],
  ])('拒绝无效npm元数据：%s', async (_label, change) => {
    change()
    await expect(resolveStudioNpmTarget()).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('非JSON与HTTP拒绝均不会调用备用网络绕过', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('not-json'))
    await expect(resolveStudioNpmTarget()).rejects.toThrow('元数据无效')
    vi.mocked(fetch).mockResolvedValue(new Response('not-found', { status: 404 }))
    await expect(resolveStudioNpmTarget()).rejects.toThrow('HTTP 404')
    expect(mocks.curl).not.toHaveBeenCalled()
  })

  it('SHA256 SRI与旧版仅SHA-1 shasum均可校验', async () => {
    expect((await downloadStudioNpm({ ...target(), integrity: sri('sha256') })).bytes).toEqual(bytes)
    expect(
      (
        await downloadStudioNpm({
          ...target(),
          integrity: undefined,
          shasum: createHash('sha1').update(bytes).digest('hex'),
        })
      ).bytes,
    ).toEqual(bytes)
    await expect(
      downloadStudioNpm({ ...target(), integrity: undefined, shasum: '0'.repeat(40) }),
    ).rejects.toThrow('SHA-1 完整性校验失败')
  })

  it('选择SRI最强算法，多摘要允许其中一个匹配但不因较弱摘要匹配而通过', async () => {
    const wrong512 = sri('sha512', Buffer.from('different archive'))
    expect(
      (await downloadStudioNpm({ ...target(), integrity: `${wrong512} ${sri('sha512')} ${sri('sha256')}` }))
        .bytes,
    ).toEqual(bytes)
    await expect(
      downloadStudioNpm({
        ...target(),
        integrity: `${wrong512} ${sri('sha256')} ${sri('sha1')}`,
        shasum: createHash('sha1').update(bytes).digest('hex'),
      }),
    ).rejects.toThrow('SRI 完整性校验失败')
    await expect(downloadStudioNpm({ ...target(), integrity: `sha512-bad ${sri('sha1')}` })).rejects.toThrow(
      'SRI 完整性信息无效',
    )
  })

  it('篡改或超限包不能通过完整性验证，也不触发curl回退', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('tampered archive'))
    await expect(downloadStudioNpm(target())).rejects.toThrow('SRI 完整性校验失败')
    vi.mocked(fetch).mockResolvedValue(
      new Response(bytes, { headers: { 'content-length': String(MAX_STUDIO_ARCHIVE + 1) } }),
    )
    await expect(downloadStudioNpm(target())).rejects.toThrow('超过大小上限')
    expect(mocks.curl).not.toHaveBeenCalled()
  })

  it('手工传入下载目标仍须通过版本、URL和完整性信息校验', async () => {
    await expect(downloadStudioNpm({ ...target(), version: '0.3.1-beta.1' })).rejects.toThrow(
      '稳定的完整版本号',
    )
    await expect(downloadStudioNpm({ ...target(), tarball: 'file:///tmp/archive.tgz' })).rejects.toThrow(
      'HTTPS',
    )
    await expect(downloadStudioNpm({ ...target(), integrity: undefined })).rejects.toThrow('缺少可验证')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fetch重定向逐跳拒绝HTTPS降级和含凭据目标', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'http://cdn.example.test/superagent-studio.tgz' } }),
    )
    await expect(downloadStudioNpm(target())).rejects.toThrow('重定向必须使用安全')
    vi.mocked(fetch).mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://user:secret@cdn.example.test/superagent-studio.tgz' },
      }),
    )
    await expect(downloadStudioNpm(target())).rejects.toThrow('重定向必须使用安全')
    expect(mocks.curl).not.toHaveBeenCalled()
  })

  it('HTTPS CDN重定向仍有完整性校验，重定向环受到上限约束', async () => {
    const cdn = 'https://cdn.example.test/superagent-studio.tgz'
    vi.mocked(fetch).mockImplementation(async (url) =>
      url === cdn ? new Response(bytes) : new Response(null, { status: 302, headers: { location: cdn } }),
    )
    expect((await downloadStudioNpm(target())).bytes).toEqual(bytes)
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 302, headers: { location: cdn } }))
    await expect(downloadStudioNpm(target())).rejects.toThrow('重定向次数超过上限')
    expect(mocks.curl).not.toHaveBeenCalled()
  })

  it('有代理时仅使用原生参数数组下载，传输失败不暴露代理凭据', async () => {
    mocks.curl.mockResolvedValue({ stdout: bytes, stderr: Buffer.alloc(0) })
    expect((await downloadStudioNpm(target(), 'http://user:secret@127.0.0.1:7897')).bytes).toEqual(bytes)
    expect(fetch).not.toHaveBeenCalled()
    expect(mocks.curl).toHaveBeenCalledWith(
      process.platform === 'win32' ? 'curl.exe' : 'curl',
      expect.arrayContaining(['--proto-redir', '=https', '--max-redirs', '5']),
      expect.objectContaining({ windowsHide: true }),
    )
    mocks.curl.mockRejectedValue(new Error('user:secret proxy failed'))
    await expect(downloadStudioNpm(target(), 'http://user:secret@127.0.0.1:7897')).rejects.toThrow(
      '无法下载 npm',
    )
    await expect(downloadStudioNpm(target(), 'http://user:secret@127.0.0.1:7897')).rejects.not.toThrow(
      'secret',
    )
  })
})
