import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installStudioRelease } from '../../../src/server/services/updates/studio/install.js'
import { createStudioStore } from '../../../src/server/services/updates/studio/store.js'
import { readBundleTransaction, recoverBundleTransaction, runBundleOperation } from '../../../src/server/services/updates/studio/bundle.js'

vi.mock('../../../src/server/services/updates/studio/bundle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/server/services/updates/studio/bundle.js')>()
  return {
    ...actual,
    readBundleTransaction: vi.fn(() => null),
    recoverBundleTransaction: vi.fn(),
    runBundleOperation: vi.fn(),
  }
})

const repo = 'example/manager'
const tag = 'v0.4.0'
const filename = 'superagent-studio-0.4.0.tgz'
const assetUrl = `https://github.com/${repo}/releases/download/${tag}/${filename}`
const checksumUrl = `https://github.com/${repo}/releases/download/${tag}/SHA256SUMS.txt`

function tarFixture(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content)
    const header = Buffer.alloc(512)
    header.write(name, 0, 100)
    header.write('0000600\0', 100, 8)
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12)
    header.fill(32, 148, 156)
    header[156] = 48
    header.write('ustar\0', 257, 6)
    const checksum = header.reduce((sum, byte) => sum + byte, 0)
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8)
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

function fixture(overrides: Record<string, string> = {}) {
  const runtimeArchive = tarFixture({
    'package.json': JSON.stringify({ name: 'dsh-superagent', version: '1.2.3' }),
    'cordis.patch.yml': 'patch: test\n',
    'lib/index.js': 'export {};',
    'lib/client.js': 'export {};',
    'lib/github-watch.js': 'export {};',
    'lib/feishu-watch.js': 'export {};',
    'lib/dingtalk-watch.js': 'export {};',
    'scripts/dsh-superagent': '#!/bin/sh\nexit 0\n',
    'agent-host/package.json': JSON.stringify({ name: 'dsh-agent-host', version: '1.2.3' }),
    'agent-host/lib/cli.js': 'export {};',
    'agent-host/lib/agent-host.js': 'export {};',
  })
  const files: Record<string, string | Buffer> = {
    'package/package.json': JSON.stringify({
      name: 'superagent-studio',
      version: '0.4.0',
      type: 'module',
      studioUpdateProtocol: 2,
      engines: { node: '>=20.11' },
    }),
    'package/dist/server/cli.mjs':
      'if (process.argv.includes("--help")) console.log("Manager usage"); else throw new Error("测试不得启动服务");',
    'package/dist/server/index.mjs': 'import "./chunk.mjs"; console.log("测试入口");',
    'package/dist/server/chunk.mjs': 'export const value = 1;',
    'package/dist/web/index.html':
      '<link rel="stylesheet" href="/assets/main.css"><script type="module" src="/assets/main.js"></script>',
    'package/dist/web/assets/main.js': 'console.log("frontend");',
    'package/dist/web/assets/main.css': 'body { color: black; }',
    'package/scripts/init.sh': '#!/bin/sh\nexit 1\n',
    'package/scripts/gen-shims.sh': '#!/bin/sh\nexit 1\n',
    'package/scripts/install-bundled-superagent.sh': '#!/bin/sh\nexit 1\n',
    'package/scripts/install-bundled-superagent.py': 'raise RuntimeError("不得执行")\n',
    'package/templates/bin/dsh': '#!/bin/sh\nexit 1\n',
    'package/templates/bin/prepare-profile-workspace': '#!/bin/sh\nexit 1\n',
    'package/templates/bin/new-project': '#!/bin/sh\nexit 1\n',
    'package/templates/bin/configure-project.py': 'raise RuntimeError("不得执行")\n',
    'package/runtime/dsh-superagent.tar.gz': runtimeArchive,
    'package/runtime/dsh-superagent.manifest.json': JSON.stringify({
      schema: 1,
      studioVersion: '0.4.0',
      pluginName: 'dsh-superagent',
      pluginVersion: '1.2.3',
      commit: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      archiveBytes: runtimeArchive.length,
      archiveSha256: createHash('sha256').update(runtimeArchive).digest('hex'),
    }),
    ...overrides,
  }
  return tarFixture(files)
}

describe('Manager 正式包隔离安装', () => {
  let root: string
  let archive: Buffer
  let metadata: any
  let blockDownload: (() => void) | undefined
  let bundleContext: { packageRoot: string; runtimeRoot: string }
  beforeEach(() => {
    vi.mocked(readBundleTransaction).mockReset().mockReturnValue(null)
    vi.mocked(recoverBundleTransaction).mockReset()
    vi.mocked(runBundleOperation).mockReset()
    root = mkdtempSync(join(tmpdir(), 'manager-installer-test-'))
    bundleContext = { packageRoot: root, runtimeRoot: join(root, 'studio-runtime') }
    archive = fixture()
    metadata = {
      tag_name: tag,
      draft: false,
      prerelease: false,
      assets: [
        {
          name: filename,
          size: archive.length,
          browser_download_url: assetUrl,
          digest: `sha256:${createHash('sha256').update(archive).digest('hex')}`,
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify(metadata))
        if (url === assetUrl) {
          if (blockDownload)
            await new Promise<void>((resolve) => {
              blockDownload = resolve
            })
          return new Response(new Uint8Array(archive), {
            headers: { 'content-length': String(archive.length) },
          })
        }
        if (url === checksumUrl)
          return new Response(`${createHash('sha256').update(archive).digest('hex')}  ${filename}\n`)
        return new Response('禁止测试访问未知网络地址', { status: 403 })
      }),
    )
  })
  afterEach(() => {
    blockDownload = undefined
    vi.unstubAllGlobals()
    rmSync(root, { recursive: true, force: true })
  })
  const install = (jobId = 'installation-test') =>
    installStudioRelease({
      repo,
      tag,
      storeDir: root,
      currentVersion: '0.3.1',
      jobId,
      bundleContext,
    })
  const refreshDigest = () => {
    metadata.assets[0].size = archive.length
    metadata.assets[0].digest = `sha256:${createHash('sha256').update(archive).digest('hex')}`
  }

  it('仅将经过完整校验的构建包标为ready，不切换active、不执行项目脚本', async () => {
    const store = createStudioStore(root)
    const oldRoot = join(root, 'releases', 'old', 'package')
    store.writeActive({ packageRoot: oldRoot, version: '0.3.1', launcherVersion: '0.3.0' })
    const before = readFileSync(join(root, 'active.json'), 'utf8')
    const job = await install()
    expect(job.phase).toBe('ready')
    expect(job.candidateRoot).toBe(join(root, 'releases', job.id, 'package'))
    expect(readFileSync(join(root, 'active.json'), 'utf8')).toBe(before)
    expect(JSON.parse(readFileSync(join(job.candidateRoot!, 'package.json'), 'utf8')).version).toBe('0.4.0')
    expect(existsSync(join(root, 'install.lock'))).toBe(false)
    expect(store.readJob()).toMatchObject({ phase: 'ready', repo, tag, ownerPid: process.pid })
  })

  it('API没有digest时使用该Release的唯一SHA256SUMS记录', async () => {
    metadata.assets[0].digest = null
    metadata.assets.push({ name: 'SHA256SUMS.txt', size: 102, browser_download_url: checksumUrl })
    expect((await install()).phase).toBe('ready')
  })

  it.each([
    [
      '摘要不符',
      () => {
        metadata.assets[0].digest = `sha256:${'0'.repeat(64)}`
      },
      'SHA256',
    ],
    [
      '发布包缺失',
      () => {
        metadata.assets = []
      },
      '未提供唯一构建包',
    ],
    [
      '未正式发布',
      () => {
        metadata.draft = true
      },
      '不是已发布的正式',
    ],
    [
      'URL跨仓库',
      () => {
        metadata.assets[0].browser_download_url =
          'https://github.com/other/repo/releases/download/v0.4.0/a.tgz'
      },
      '不属于',
    ],
    [
      '下载不完整',
      () => {
        metadata.assets[0].size++
      },
      '下载不完整',
    ],
    [
      '无校验信息',
      () => {
        delete metadata.assets[0].digest
      },
      '缺少 SHA256',
    ],
  ])('%s时保留当前版本并释放锁', async (_name, change, message) => {
    change()
    const job = await install()
    expect(job.phase).toBe('failed')
    expect(job.error).toContain(message)
    expect(createStudioStore(root).readActive()).toBeNull()
    expect(existsSync(join(root, 'install.lock'))).toBe(false)
  })

  it.each([
    [
      '缺失前端资源',
      { 'package/dist/web/index.html': '<script src="/assets/missing.js"></script>' },
      '缺少完整文件',
    ],
    ['缺失共享chunk', { 'package/dist/server/index.mjs': 'import "./missing.mjs";' }, '缺少完整文件'],
    [
      '版本错误',
      { 'package/package.json': JSON.stringify({ name: 'superagent-studio', version: '0.5.0' }) },
      '名称或版本',
    ],
    [
      '旧版不支持协议',
      {
        'package/package.json': JSON.stringify({
          name: 'superagent-studio',
          version: '0.4.0',
          engines: { node: '>=20.11' },
        }),
      },
      '不支持 Studio 与 SuperAgent 整包更新',
    ],
    [
      '不兼容Node',
      {
        'package/package.json': JSON.stringify({
          name: 'superagent-studio',
          version: '0.4.0',
          studioUpdateProtocol: 2,
          engines: { node: '>=999' },
        }),
      },
      'Node.js',
    ],
    ['tar路径越界', { 'package/../../outside.txt': 'forbidden' }, '非法路径'],
    ['服务端语法损坏', { 'package/dist/server/index.mjs': 'export const = ;' }, '预检查失败'],
  ])('%s时不会进入待重启状态', async (_name, overrides, message) => {
    archive = fixture(overrides)
    refreshDigest()
    const job = await install()
    expect(job.phase).toBe('failed')
    expect(job.error).toContain(message)
    expect(job.candidateRoot).toBeUndefined()
  })

  it('同目录同时下载被锁拒绝，不覆盖第一个任务的记录', async () => {
    blockDownload = () => {}
    const first = install('first')
    await vi.waitFor(() => expect(createStudioStore(root).readJob()?.id).toBe('first'))
    await expect(install('second')).rejects.toThrow('正在下载或验证')
    blockDownload?.()
    expect((await first).phase).toBe('ready')
    expect(createStudioStore(root).readJob()?.id).toBe('first')
  })

  it('非法目标在任何网络或持久化前拒绝', async () => {
    await expect(
      installStudioRelease({ repo: '../manager', tag, storeDir: root, currentVersion: '0.3.1' }),
    ).rejects.toThrow('更新源格式')
    await expect(
      installStudioRelease({ repo, tag: 'dev', storeDir: root, currentVersion: '0.3.1' }),
    ).rejects.toThrow('正式语义版本')
    expect(fetch).not.toHaveBeenCalled()
    expect(existsSync(join(root, 'job.json'))).toBe(false)
  })

  it('另一个CLI不能覆盖已准备但尚未应用的更新', async () => {
    const ready = await install('prepared')
    expect(ready.phase).toBe('ready')
    const original = readFileSync(join(root, 'job.json'), 'utf8')
    vi.mocked(fetch).mockClear()
    await expect(
      installStudioRelease({
        repo: 'other/manager',
        tag: 'v0.5.0',
        storeDir: root,
        currentVersion: '0.3.1',
        jobId: 'another-cli',
      }),
    ).rejects.toThrow('请先应用已有更新')
    expect(fetch).not.toHaveBeenCalled()
    expect(readFileSync(join(root, 'job.json'), 'utf8')).toBe(original)
    expect(existsSync(join(root, 'install.lock'))).toBe(false)
  })

  it('运行中的其他入口任务即使暂未持有安装锁也不能被覆盖', async () => {
    const store = createStudioStore(root)
    store.writeJob({
      id: 'service-request',
      phase: 'downloading',
      repo,
      tag,
      from: '0.3.1',
      to: '0.4.0',
      startedAt: '',
      endedAt: null,
      log: '',
      error: null,
      ownerPid: process.pid,
    })
    const original = readFileSync(join(root, 'job.json'), 'utf8')
    await expect(install('direct-cli')).rejects.toThrow('已有下载、验证或重启任务')
    expect(fetch).not.toHaveBeenCalled()
    expect(readFileSync(join(root, 'job.json'), 'utf8')).toBe(original)
    expect(existsSync(join(root, 'install.lock'))).toBe(false)
  })
})

describe('Manager 宿主持久化', () => {
  const roots: string[] = []
  const store = () => {
    const root = mkdtempSync(join(tmpdir(), 'manager-store-test-'))
    roots.push(root)
    return createStudioStore(root)
  }
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it('死进程的下载锁可回收，ready任务不被标成失败', () => {
    const s = store()
    const job = {
      id: 'old',
      phase: 'ready' as const,
      from: '0.3.1',
      to: '0.4.0',
      startedAt: '',
      endedAt: null,
      log: '',
      error: null,
      repo,
      tag,
      ownerPid: 2147483647,
    }
    s.writeJob(job)
    writeFileSync(join(s.root, 'install.lock'), JSON.stringify({ pid: 2147483647, jobId: 'old' }))
    const release = s.acquireLock('new')
    expect(s.readJob()?.phase).toBe('ready')
    release()
    s.writeJob({ ...job, phase: 'downloading' })
    writeFileSync(join(s.root, 'install.lock'), JSON.stringify({ pid: 2147483647, jobId: 'old' }))
    s.acquireLock('retry')()
    expect(s.readJob()).toMatchObject({ phase: 'failed', error: expect.stringContaining('上次更新进程') })
  })

  it('active仅允许隔离目录中的版本，clearActive可回到原始安装', () => {
    const s = store()
    const versions = { version: '0.4.0', launcherVersion: '0.3.0' }
    expect(() => s.writeActive({ packageRoot: join(s.root, '..', 'outside'), ...versions })).toThrow('超出')
    s.writeActive({
      packageRoot: join(s.root, 'releases', 'good', 'package'),
      ...versions,
      previousRoot: join(s.root, '..', 'original'),
    })
    expect(s.readActive()?.version).toBe('0.4.0')
    s.clearActive()
    expect(s.readActive()).toBeNull()
  })

  it('写入 active 需要明确的启动入口版本', () => {
    const s = store()
    const packageRoot = join(s.root, 'releases', 'good', 'package')
    expect(() => s.writeActive({ packageRoot, version: '0.4.0', launcherVersion: '' })).toThrow('启动入口版本')
    expect(s.readActive()).toBeNull()
  })

  it('隔离releases被替换为外部链接时拒绝写入active', () => {
    const s = store()
    const outside = store()
    symlinkSync(outside.root, join(s.root, 'releases'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(() =>
      s.writeActive({ packageRoot: join(s.root, 'releases', 'good', 'package'), version: '0.4.0', launcherVersion: '0.3.0' }),
    ).toThrow('符号链接')
    expect(existsSync(join(s.root, 'active.json'))).toBe(false)
  })
})