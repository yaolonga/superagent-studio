import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseStudioCliArguments } from '../../../src/server/cli-args.js'
import {
  describeStudioInstallation,
  locateStudioPackage,
  studioCommand,
  portableStartCommand,
  readStudioContext,
  selectStudioActive,
} from '../../../src/server/services/updates/studio/context.js'

describe('Manager 宿主安装上下文与正式版本命令', () => {
  let root: string
  let installation: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'manager-context-'))
    installation = join(root, "manager installation's copy")
    mkdirSync(join(installation, 'dist', 'server'), { recursive: true })
    writeFileSync(
      join(installation, 'package.json'),
      JSON.stringify({ name: '@superagent-studio/studio', version: '0.3.1' }),
    )
    writeFileSync(
      join(installation, 'dist', 'server', 'cli.mjs'),
      'console.log(JSON.stringify(process.argv.slice(2)))',
    )
    vi.stubEnv('SUPERAGENT_MANAGER_PACKAGE_ROOT', installation)
    vi.stubEnv('SUPERAGENT_MANAGER_LAUNCH_PACKAGE', installation)
    vi.stubEnv('SUPERAGENT_STUDIO_HOME', "/home/test/project's runtime")
    vi.stubEnv('HOST', '0.0.0.0')
    vi.stubEnv('PORT', '4190')
    vi.stubEnv('SUPERAGENT_MANAGER_WSL_DISTRO', 'Ubuntu-22.04')
    vi.stubEnv('SUPERAGENT_MANAGER_MANAGER_STORE', join(root, 'host-update-store'))
    vi.stubEnv('SUPERAGENT_MANAGER_SUPERVISED', '')
    vi.stubEnv('PM_TOKEN', 'must-not-appear-in-shell-command')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  it('从模块路径定位包而非cwd，更新存储属于宿主并保留实例边界', () => {
    expect(locateStudioPackage(pathToFileURL(join(installation, 'dist', 'server', 'index.mjs')).href)).toBe(
      installation,
    )
    const context = readStudioContext()
    expect(context).toMatchObject({
      packageRoot: installation,
      launcherRoot: installation,
      version: '0.3.1',
      launcherVersion: '0.3.1',
      runtimeRoot: "/home/test/project's runtime",
      host: '0.0.0.0',
      port: 4190,
      wslDistro: 'Ubuntu-22.04',
      storeDir: join(root, 'host-update-store'),
      supervised: false,
    })
  })

  it('不同运行根、端口、宿主绑定或WSL发行版不会共享自动计算的更新状态', () => {
    vi.unstubAllEnvs()
    const base = {
      packageRoot: installation,
      launcherRoot: installation,
      runtimeRoot: '/isolated/one',
      host: '127.0.0.1',
      port: 4190,
      wslDistro: 'Ubuntu',
    }
    const values = [
      readStudioContext(base).storeDir,
      readStudioContext({ ...base, runtimeRoot: '/isolated/two' }).storeDir,
      readStudioContext({ ...base, port: 4191 }).storeDir,
      readStudioContext({ ...base, host: '0.0.0.0' }).storeDir,
      readStudioContext({ ...base, wslDistro: 'Debian' }).storeDir,
    ]
    expect(new Set(values).size).toBe(values.length)
    // 只计算宿主路径；没有创建任何真实运行根或状态文件。
  })

  it('升级与启动命令都保留自定义实例参数，不含凭据或源码构建命令', () => {
    const context = readStudioContext()
    const update = studioCommand(context, { repo: 'example/manager', tag: 'v0.4.0' })
    const startup = studioCommand(context)
    for (const command of [update, startup]) {
      expect(command).toContain('--root')
      expect(command).toContain('--port')
      expect(command).toContain('4190')
      expect(command).toContain('--host')
      expect(command).toContain('0.0.0.0')
      expect(command).toContain('--wsl-distro')
      expect(command).toContain('Ubuntu-22.04')
      expect(command).not.toContain('must-not-appear-in-shell-command')
      expect(command).not.toMatch(/git pull|npm install|npm run build|npm start/)
    }
    expect(update).toContain("'update'")
    expect(update).toContain("'--source' 'release'")
    expect(update).toContain('v0.4.0')
    expect(update).toContain('example/manager')
    expect(startup).toContain("'start'")
    expect(startup).not.toContain('--version')
  })

  it.each(['v0.4.0', '0.4.0'])('Windows或POSIX真实shell保留精确标签%s以及带空格和单引号的参数', (tag) => {
    const context = readStudioContext()
    const command = studioCommand(context, { repo: 'example/manager', tag })
    const result =
      process.platform === 'win32'
        ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 15_000,
          })
        : spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 15_000 })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    const argv = JSON.parse(result.stdout.trim())
    expect(argv).toEqual([
      'update',
      '--source',
      'release',
      '--tag',
      tag,
      '--repo',
      'example/manager',
      '--root',
      "/home/test/project's runtime",
      '--port',
      '4190',
      '--host',
      '0.0.0.0',
      '--wsl-distro',
      'Ubuntu-22.04',
    ])
    expect(parseStudioCliArguments(argv)).toMatchObject({
      command: 'update',
      source: 'release',
      tag,
      repo: 'example/manager',
    })
    expect(readFileSync(join(installation, 'dist', 'server', 'cli.mjs'), 'utf8')).toContain('JSON.stringify')
  })

  it('npm 更新命令保留源、版本和 registry，真实 shell 参数不丢失', () => {
    const context = readStudioContext()
    const registry = 'https://registry.example.test/custom/'
    const command = studioCommand(context, { source: 'npm', tag: '0.4.0', registry })
    const result =
      process.platform === 'win32'
        ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 15_000,
          })
        : spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 15_000 })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual([
      'update',
      '--source',
      'npm',
      '--version',
      '0.4.0',
      '--registry',
      registry,
      '--root',
      "/home/test/project's runtime",
      '--port',
      '4190',
      '--host',
      '0.0.0.0',
      '--wsl-distro',
      'Ubuntu-22.04',
    ])
  })

  it.each([
    ['npm', ['global', 'lib', 'node_modules', '@superagent-studio', 'studio']],
    ['npm', ['AppData', 'Roaming', 'npm', 'node_modules', '@superagent-studio', 'studio']],
    ['npx', ['npm-cache', '_npx', 'temporary-id', 'node_modules', '@superagent-studio', 'studio']],
  ] as const)('根据稳定启动入口识别%s安装，隔离更新包不改变安装类型', (kind, components) => {
    const launcherRoot = join(root, ...components)
    mkdirSync(join(launcherRoot, 'dist', 'server'), { recursive: true })
    writeFileSync(
      join(launcherRoot, 'package.json'),
      JSON.stringify({ name: '@superagent-studio/studio', version: '0.4.0' }),
    )
    writeFileSync(join(launcherRoot, 'dist', 'server', 'cli.mjs'), 'fixture')
    const context = readStudioContext({ launcherRoot })
    expect(context).toMatchObject({ version: '0.3.1', launcherVersion: '0.4.0' })
    expect(describeStudioInstallation(context)).toMatchObject({ kind, canUpdate: true })
  })

  it('入口升级后拒绝有版本归属的旧active，保持同版本入口所选版本', () => {
    const context = readStudioContext()
    const active = { packageRoot: join(root, 'selected'), version: '0.4.0', launcherVersion: '0.3.1' }
    expect(selectStudioActive(context, active)).toBe(active)
    expect(selectStudioActive({ ...context, launcherVersion: '0.5.0' }, active)).toBeNull()
    expect(selectStudioActive({ ...context, launcherVersion: '0.3.0' }, active)).toBeNull()
    expect(selectStudioActive(context, null)).toBeNull()
  })

  it.each(['0.3.1', '0.4.0', '0.5.0'])('缺少启动入口版本时忽略 active，即使候选版本为 %s', version => {
    const context = readStudioContext({ launcherVersion: '0.4.0' })
    const active = { packageRoot: join(root, 'selected'), version }
    // @ts-expect-error 模拟磁盘上缺少必填 launcherVersion 的记录。
    expect(selectStudioActive(context, active)).toBeNull()
  })

  it('源码安装即使同时存在源码与构建CLI也禁止正式更新，并忽略既有active', () => {
    const context = readStudioContext()
    expect(describeStudioInstallation(context).kind).toBe('release')
    mkdirSync(join(installation, 'src', 'server'), { recursive: true })
    writeFileSync(join(installation, 'src', 'server', 'cli.ts'), '// fixture source')
    expect(existsSync(join(installation, 'dist', 'server', 'cli.mjs'))).toBe(true)
    expect(describeStudioInstallation(context, { repo: 'example/manager', tag: 'v0.4.0' })).toMatchObject({
      kind: 'source',
      canUpdate: false,
      manualCommand: null,
      reason: expect.stringContaining('源码安装不支持'),
    })
    expect(
      selectStudioActive(context, {
        packageRoot: join(root, 'selected'),
        version: '0.4.0',
        launcherVersion: context.launcherVersion,
      }),
    ).toBeNull()

    rmSync(join(installation, 'src'), { recursive: true })
    rmSync(join(installation, 'dist', 'server', 'cli.mjs'))
    expect(describeStudioInstallation(context, { repo: 'example/manager', tag: 'v0.4.0' })).toMatchObject({
      canUpdate: false,
      manualCommand: null,
      reason: expect.stringContaining('缺少Studio CLI'),
    })
    expect(context.runtimeRoot).toBe("/home/test/project's runtime")
  })

  it('通用启动命令不暴露宿主机绝对路径，仅在非默认参数时附加标志', () => {
    const npmRoot = join(root, 'global', 'node_modules', '@superagent-studio', 'studio')
    const npxRoot = join(root, 'cache', '_npx', '123', 'node_modules', '@superagent-studio', 'studio')
    for (const targetRoot of [npmRoot, npxRoot]) {
      mkdirSync(join(targetRoot, 'dist', 'server'), { recursive: true })
      writeFileSync(join(targetRoot, 'package.json'), JSON.stringify({ name: '@superagent-studio/studio', version: '0.4.0' }))
      writeFileSync(join(targetRoot, 'dist', 'server', 'cli.mjs'), 'fixture')
    }
    const defaultRoot = '/home/test/.superagent-studio'
    const npmCtx = readStudioContext({ launcherRoot: npmRoot, runtimeRoot: defaultRoot, wslDistro: 'Ubuntu-22.04' })
    expect(portableStartCommand(npmCtx, { defaultRoot })).toBe('superagent-studio start')

    const npxCtx = readStudioContext({ launcherRoot: npxRoot, runtimeRoot: defaultRoot, wslDistro: 'Ubuntu-22.04' })
    expect(portableStartCommand(npxCtx, { defaultRoot })).toBe('npx --package @superagent-studio/studio -- superagent-studio start')

    const customCtx = readStudioContext({
      launcherRoot: npmRoot,
      runtimeRoot: '/custom/manager root',
      wslDistro: 'Debian',
    })
    expect(portableStartCommand(customCtx, { defaultRoot, explicitWslDistro: true })).toContain(
      'superagent-studio start --root',
    )
    expect(portableStartCommand(customCtx, { defaultRoot, explicitWslDistro: true })).toContain('--wsl-distro Debian')

    const sourceCtx = readStudioContext({ runtimeRoot: defaultRoot })
    expect(portableStartCommand(sourceCtx, { defaultRoot })).toBe('node dist/server/cli.mjs start')
  })
})
