import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IS_WIN_HOST, rtExecSync, WSL_INFO } from '../../../src/server/infra/runtime.js'
import { parseStudioCliArguments } from '../../../src/server/cli-args.js'
import { runStudioCliUpdate } from '../../../src/server/commands/update.js'
import {
  readStudioContext,
  type StudioContext,
} from '../../../src/server/services/updates/studio/context.js'
import { createStudioStore, type InternalStudioJob } from '../../../src/server/services/updates/studio/store.js'
import { STUDIO_RELEASE_ASSET_PREFIX } from '../../../src/server/services/updates/studio/identity.js'

function tarGz(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = []
  for (const [filename, source] of Object.entries(files)) {
    const content = Buffer.isBuffer(source) ? source : Buffer.from(source)
    const header = Buffer.alloc(512)
    header.write(filename, 0, 100)
    header.write('0000600\0', 100, 8)
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12)
    header.fill(32, 148, 156)
    header[156] = 48
    header.write('ustar\0', 257, 6)
    header.write(
      `${header
        .reduce((sum, byte) => sum + byte, 0)
        .toString(8)
        .padStart(6, '0')}\0 `,
      148,
      8,
    )
    blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

function managerArchive(version: string, executionMarker: string): Buffer {
  const recordExecution = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(executionMarker)}, 'unexpected execution');`
  const files: Record<string, string | Buffer> = {
    'package/package.json': JSON.stringify({
      name: 'superagent-studio',
      version,
      type: 'module',
      studioUpdateProtocol: 2,
      engines: { node: '>=20.11' },
      scripts: {
        preinstall: `node -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(executionMarker)}, 'install')`)}`,
      },
    }),
    'package/dist/server/cli.mjs': `if (process.argv.includes('--help')) console.log('Studio CLI'); else { await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(executionMarker)}, 'service')); throw new Error('禁止启动服务'); }`,
    'package/dist/server/index.mjs': `${recordExecution}\nimport './chunk.mjs';`,
    'package/dist/server/chunk.mjs': 'export const value = 1;',
    'package/dist/web/index.html': '<script type="module" src="/assets/main.js"></script>',
    'package/dist/web/assets/main.js': 'console.log("isolated frontend");',
    'package/scripts/init.sh': '#!/bin/sh\nexit 1\n',
    'package/scripts/gen-shims.sh': '#!/bin/sh\nexit 1\n',
    'package/scripts/install-bundled-superagent.sh': '#!/bin/sh\nSCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec python3 "$SCRIPT_DIR/install-bundled-superagent.py" "$@"\n',
    'package/scripts/install-bundled-superagent.py': readFileSync(resolve('scripts/install-bundled-superagent.py'), 'utf8'),
    'package/templates/bin/dsh': '#!/bin/sh\nexit 1\n',
    'package/templates/bin/prepare-profile-workspace': '#!/bin/sh\nexit 1\n',
    'package/templates/bin/new-project': '#!/bin/sh\nexit 1\n',
    'package/templates/bin/configure-project.py': 'raise RuntimeError("禁止执行项目配置")\n',
  }
  const pluginVersion = '9.8.7'
  // The runtime archive is built from the SuperAgent bundle root, unlike the
  // outer npm package whose members are rooted at package/.
  const runtimeArchive = tarGz({
    'package.json': JSON.stringify({ name: 'dsh-superagent', version: pluginVersion }),
    'cordis.patch.yml': 'cordis: true\n',
    'lib/index.js': 'export const payload = true;\n',
    'lib/client.js': 'export const client = true;\n',
    'lib/github-watch.js': 'export const github = true;\n',
    'lib/feishu-watch.js': 'export const feishu = true;\n',
    'lib/dingtalk-watch.js': 'export const dingtalk = true;\n',
    'scripts/dsh-superagent': '#!/usr/bin/env python3\nprint("ok")\n',
    'agent-host/package.json': JSON.stringify({ name: '@superagent-studio/agent-host', version: '1.2.3' }),
    'agent-host/lib/cli.js': 'export const cli = true;\n',
    'agent-host/lib/agent-host.js': 'export const agentHost = true;\n',
  })
  files['package/runtime/dsh-superagent.tar.gz'] = runtimeArchive
  files['package/runtime/dsh-superagent.manifest.json'] = JSON.stringify({
    schema: 1,
    studioVersion: version,
    pluginName: 'dsh-superagent',
    pluginVersion,
    commit: null,
    archiveSha256: createHash('sha256').update(runtimeArchive).digest('hex'),
    archiveBytes: runtimeArchive.length,
    createdAt: '2026-12-19T12:34:56.789Z',
  })
  return tarGz(files)
}

describe('Studio CLI 到真实隔离安装器的集成', () => {
  const packageName = 'superagent-studio'
  const repo = 'example/manager'
  let temporaryRoot: string
  let launcherRoot: string
  let context: StudioContext
  let executionMarker: string
  let runtimeRoot: string
  let registry: string
  let archive: Buffer
  let metadata: any
  let originalLauncher: { manifest: string; cli: string }
  const tarball = 'https://cdn.example.test/npm/superagent-studio.tgz'

  const configureNpmVersion = (version: string) => {
    archive = managerArchive(version, executionMarker)
    metadata = {
      name: packageName,
      'dist-tags': { latest: version },
      versions: {
        [version]: {
          name: packageName,
          version,
          dist: { tarball, integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}` },
        },
      },
    }
  }
  const store = () => createStudioStore(context.storeDir)
  const update = (argv: string[], selectedContext = context) =>
    runStudioCliUpdate(parseStudioCliArguments(argv), selectedContext)
  const expectLauncherUntouched = () => {
    expect(readFileSync(join(launcherRoot, 'package.json'), 'utf8')).toBe(originalLauncher.manifest)
    expect(readFileSync(join(launcherRoot, 'dist', 'server', 'cli.mjs'), 'utf8')).toBe(originalLauncher.cli)
    expect(existsSync(executionMarker)).toBe(false)
    expect(existsSync(join(context.storeDir, 'install.lock'))).toBe(false)
  }

  beforeEach(() => {
    temporaryRoot = mkdtempSync(join(tmpdir(), 'manager-cli-integration-'))
    launcherRoot = join(temporaryRoot, "launcher with space's copy")
    mkdirSync(join(launcherRoot, 'dist', 'server'), { recursive: true })
    originalLauncher = {
      manifest: JSON.stringify({ name: packageName, version: '0.3.0' }),
      cli: 'throw new Error("launcher不得在安装时运行")',
    }
    writeFileSync(join(launcherRoot, 'package.json'), originalLauncher.manifest)
    writeFileSync(join(launcherRoot, 'dist', 'server', 'cli.mjs'), originalLauncher.cli)
    runtimeRoot = IS_WIN_HOST && WSL_INFO.available
      ? posix.join(WSL_INFO.home, '.cache', 'superagent-studio-tests', randomUUID())
      : join(temporaryRoot, 'runtime')
    context = readStudioContext({
      packageRoot: launcherRoot,
      launcherRoot,
      storeDir: join(temporaryRoot, 'updates'),
      runtimeRoot,
      port: 4193,
      host: '127.0.0.1',
      wslDistro: '',
      supervised: false,
    })
    executionMarker = join(temporaryRoot, 'unexpected-execution.txt')
    registry = 'https://registry.npmjs.org'
    vi.stubEnv('npm_config_registry', registry)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    configureNpmVersion('0.4.0')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url === `${registry}/${encodeURIComponent(packageName)}`) return new Response(JSON.stringify(metadata))
        if (url === tarball) return new Response(new Uint8Array(archive))
        return new Response('禁止真实网络访问', { status: 403 })
      }),
    )
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    const resolved = resolve(temporaryRoot)
    if (!resolved.startsWith(resolve(tmpdir(), 'manager-cli-integration-')))
      throw new Error('拒绝清理测试目录以外的路径')
    if (IS_WIN_HOST && WSL_INFO.available) {
      const testRuntimeRoot = posix.join(WSL_INFO.home, '.cache', 'superagent-studio-tests')
      if (!runtimeRoot.startsWith(`${testRuntimeRoot}/`)) throw new Error('拒绝清理测试目录以外的 WSL 运行路径')
      rtExecSync('rm', ['-rf', '--', runtimeRoot])
    }
    rmSync(resolved, { recursive: true, force: true })
  })

  it('源码安装即使存在构建CLI和可复用ready任务也明确拒绝更新', async () => {
    mkdirSync(join(launcherRoot, 'src', 'server'), { recursive: true })
    writeFileSync(join(launcherRoot, 'src', 'server', 'cli.ts'), '// source CLI fixture')
    expect(existsSync(join(launcherRoot, 'dist', 'server', 'cli.mjs'))).toBe(true)

    const ready: InternalStudioJob = {
      id: 'source-ready-task',
      phase: 'ready',
      from: '0.3.0',
      to: '0.4.0',
      repo,
      tag: 'superagent-studio@v0.4.0',
      startedAt: new Date().toISOString(),
      endedAt: null,
      log: 'ready fixture',
      error: null,
      ownerPid: process.pid,
      candidateRoot: join(context.storeDir, 'releases', 'source-ready-task', 'package'),
    }
    store().writeJob(ready)
    const before = readFileSync(join(context.storeDir, 'job.json'), 'utf8')

    await expect(update(['update', '--source', 'npm'])).rejects.toThrow('源码安装不支持')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(readFileSync(join(context.storeDir, 'job.json'), 'utf8')).toBe(before)
    expect(store().readActive()).toBeNull()
    expect(existsSync(join(context.storeDir, 'install.lock'))).toBe(false)
    expectLauncherUntouched()
  })

  it('update --source npm解析latest并真实校验包、持久化ready与active，不执行脚本或覆盖launcher', async () => {
    await update(['update', '--source', 'npm'])
    const job = store().readJob()
    expect(job).toMatchObject({
      phase: 'ready',
      source: 'npm',
      repo: `npm:${packageName}`,
      registry,
      from: '0.3.0',
      to: '0.4.0',
      tag: '0.4.0',
      ownerPid: process.pid,
    })
    expect(store().readActive()).toMatchObject({
      packageRoot: job!.candidateRoot,
      version: '0.4.0',
      launcherVersion: '0.3.0',
      previousRoot: launcherRoot,
      previousVersion: '0.3.0',
    })
    const manifest = JSON.parse(readFileSync(join(job!.candidateRoot!, 'package.json'), 'utf8'))
    expect(manifest.version).toBe('0.4.0')
    expect(manifest.scripts.preinstall).toContain('node -e')
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      `${registry}/${encodeURIComponent(packageName)}`,
      tarball,
    ])
    expectLauncherUntouched()
  })

  it('相同CLI参数复用ready包，不重复下载或丢失原始回滚信息', async () => {
    const argv = ['update', '--source', 'npm']
    await update(argv)
    const jobBefore = readFileSync(join(context.storeDir, 'job.json'), 'utf8')
    const activeBefore = readFileSync(join(context.storeDir, 'active.json'), 'utf8')
    vi.mocked(fetch).mockClear()
    await update(argv)
    expect(fetch).not.toHaveBeenCalled()
    expect(readFileSync(join(context.storeDir, 'job.json'), 'utf8')).toBe(jobBefore)
    expect(readFileSync(join(context.storeDir, 'active.json'), 'utf8')).toBe(activeBefore)
    expectLauncherUntouched()
  })

  it('显式--version与自定义registry选择指定稳定版，不被latest覆盖', async () => {
    registry = 'https://mirror.example.test/npm'
    metadata['dist-tags'].latest = '0.5.0'
    await update(['update', '--source', 'npm', '--version', 'v0.4.0', '--registry', `${registry}/`])
    expect(store().readJob()).toMatchObject({
      phase: 'ready',
      source: 'npm',
      registry,
      tag: '0.4.0',
      to: '0.4.0',
    })
    expect(store().readActive()).toMatchObject({ version: '0.4.0', launcherVersion: '0.3.0' })
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe(`${registry}/${encodeURIComponent(packageName)}`)
    expectLauncherUntouched()
  })

  it('SRI摘要不匹配会失败并保留已有active和原始launcher', async () => {
    const previous = {
      packageRoot: join(context.storeDir, 'releases', 'old', 'package'),
      version: '0.3.1',
      launcherVersion: '0.3.0',
      previousRoot: launcherRoot,
      previousVersion: '0.3.0',
    }
    store().writeActive(previous)
    const activeBefore = readFileSync(join(context.storeDir, 'active.json'), 'utf8')
    metadata.versions['0.4.0'].dist.integrity = `sha512-${Buffer.alloc(64).toString('base64')}`
    await expect(update(['update', '--source', 'npm'])).rejects.toThrow('SRI 完整性校验失败')
    expect(store().readJob()).toMatchObject({ phase: 'failed', source: 'npm', from: '0.3.1', to: '0.4.0' })
    expect(readFileSync(join(context.storeDir, 'active.json'), 'utf8')).toBe(activeBefore)
    expect(store().readJob()!.candidateRoot).toBeUndefined()
    expectLauncherUntouched()
  })

  it('摘要正确但包内版本不符仍拒绝应用', async () => {
    archive = managerArchive('0.5.0', executionMarker)
    metadata.versions['0.4.0'].dist.integrity =
      `sha512-${createHash('sha512').update(archive).digest('base64')}`
    await expect(update(['update', '--source', 'npm'])).rejects.toThrow('名称或版本')
    expect(store().readJob()).toMatchObject({ phase: 'failed', to: '0.4.0' })
    expect(store().readActive()).toBeNull()
    expectLauncherUntouched()
  })

  it('低于当前版本的npm目标在元数据解析后、归档下载和落任务前拒绝', async () => {
    configureNpmVersion('0.2.0')
    await expect(update(['update', '--source', 'npm', '--version', '0.2.0'])).rejects.toThrow('不支持降级')
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([`${registry}/${encodeURIComponent(packageName)}`])
    expect(store().readJob()).toBeNull()
    expect(store().readActive()).toBeNull()
    expectLauncherUntouched()
  })

  it('外部npm升级launcher后，旧ready任务不能绕过降级保护重新激活旧版', async () => {
    await update(['update', '--source', 'npm', '--version', '0.4.0'])
    writeFileSync(join(launcherRoot, 'package.json'), JSON.stringify({ name: packageName, version: '0.5.0' }))
    const updatedContext = readStudioContext({ ...context, launcherVersion: '0.5.0' })
    const activeBefore = readFileSync(join(context.storeDir, 'active.json'), 'utf8')
    vi.mocked(fetch).mockClear()
    await expect(update(['update', '--source', 'npm', '--version', '0.4.0'], updatedContext)).rejects.toThrow(
      '不支持降级',
    )
    expect(readFileSync(join(context.storeDir, 'active.json'), 'utf8')).toBe(activeBefore)
    expect(existsSync(executionMarker)).toBe(false)
  })

  it.each([
    ['指定Release', ['update', '--tag', 'superagent-studio@v0.4.0', '--repo', repo], 2],
    ['最新Release', ['update', '--repo', repo], 3],
  ])('%s沿用同一隔离安装和active协议', async (_label, argv, requests) => {
    const releaseTag = 'superagent-studio@v0.4.0'
    const filename = `${STUDIO_RELEASE_ASSET_PREFIX}-0.4.0.tgz`
    const assetUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(releaseTag)}/${filename}`
    const release = {
      tag_name: releaseTag,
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
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url === `https://api.github.com/repos/${repo}/releases?per_page=100`)
        return new Response(JSON.stringify([release]))
      if (url === `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(releaseTag)}`)
        return new Response(JSON.stringify(release))
      if (url === assetUrl) return new Response(new Uint8Array(archive))
      return new Response('禁止真实网络访问', { status: 403 })
    })
    await update(argv as string[])
    expect(store().readJob()).toMatchObject({
      phase: 'ready',
      source: 'release',
      repo,
      tag: releaseTag,
      to: '0.4.0',
    })
    expect(store().readActive()).toMatchObject({
      version: '0.4.0',
      launcherVersion: '0.3.0',
      previousRoot: launcherRoot,
    })
    expect(fetch).toHaveBeenCalledTimes(requests as number)
    expectLauncherUntouched()
  })
})
