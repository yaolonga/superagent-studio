import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapNodeStatus, startBootstrapJob } from '../src/server/services/bootstrap.js'

const runtime = vi.hoisted(() => ({ exists: vi.fn(), run: vi.fn(), stream: vi.fn() }))
vi.mock('../src/server/infra/exec.js', () => ({
  PATHS: { root: '/test root', node: '/test root/toolchain/node' },
  proxyEnv: () => ({}),
  run: runtime.run,
  runStreaming: runtime.stream,
}))
vi.mock('../src/server/infra/runtime.js', () => ({
  IS_WIN_HOST: false,
  WSL_INFO: {},
  rtExists: runtime.exists,
}))

describe('内置 Node 运行时管理', () => {
  it('从运行根读取实际版本，宿主 Node 不参与升级判断', async () => {
    runtime.exists.mockReturnValue(false)
    await expect(bootstrapNodeStatus()).resolves.toMatchObject({
      installed: false,
      version: null,
      canUpgrade: false,
    })
    expect(runtime.run).not.toHaveBeenCalled()
    runtime.exists.mockReturnValue(true)
    runtime.run.mockResolvedValueOnce({ ok: true, stdout: 'v22.20.0\n' })
    const status = await bootstrapNodeStatus()
    expect(status).toEqual({ installed: true, version: 'v22.20.0', canUpgrade: true, target: 'v24.24.0' })
    expect(runtime.run).toHaveBeenCalledWith('/test root/toolchain/node/bin/node', ['--version'], 5000)
    runtime.run.mockResolvedValueOnce({ ok: true, stdout: 'v25.1.0' })
    await expect(bootstrapNodeStatus()).resolves.toMatchObject({ canUpgrade: false })
    expect(runtime.stream).not.toHaveBeenCalled()
  })

  it('升级和初始化互斥，升级时不安装其他软件并反馈脚本失败', async () => {
    runtime.stream.mockResolvedValueOnce({ ok: false, code: 1, stderr: 'SHA-256 校验失败' })
    const job = startBootstrapJob({ upgradeNode: true, withLark: true })
    expect(startBootstrapJob({ upgradeNode: true })).toBe(job)
    expect(() => startBootstrapJob()).toThrow('正在执行')
    expect(runtime.stream.mock.calls[0][1].slice(1)).toEqual(['--root', '/test root', '--upgrade-node'])
    await vi.waitFor(() =>
      expect(job).toMatchObject({ status: 'failed', withLark: false, upgradeNode: true }),
    )
    expect(job.log).toContain('SHA-256')
    runtime.stream.mockResolvedValueOnce({ ok: true, code: 0 })
    const init = startBootstrapJob({ withLark: true })
    expect(runtime.stream.mock.calls[1][1].slice(1)).toEqual(['--root', '/test root', '--with-lark'])
    await vi.waitFor(() => expect(init.status).toBe('done'))
  })
})

function findBash() {
  if (process.platform !== 'win32') return '/bin/bash'
  return spawnSync('where.exe', ['git'], { encoding: 'utf8' })
    .stdout?.trim()
    .split(/\r?\n/)
    .map((git) => resolve(dirname(git), '../usr/bin/bash.exe'))
    .find((file) => existsSync(file))
}

const bash = findBash()
const fixtures: string[] = []
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// 使用本地生成的测试归档和伪 curl，走真实的校验、解压和切换流程，不接触用户的 WSL 和运行根。
function fixture(current = 'v22.20.0') {
  const dir = mkdtempSync(join(tmpdir(), 'sam-node-'))
  fixtures.push(dir)
  const path = (name: string) => join(dir, name)
  const write = (name: string, text: string) => {
    mkdirSync(dirname(path(name)), { recursive: true })
    writeFileSync(path(name), text, { mode: 0o700 })
  }
  const execute = (command: string, args: string[] = []) =>
    spawnSync(
      bash!,
      ['--noprofile', '--norc', '-c', `export PATH="$PWD/fake:/usr/bin:/bin"\n${command}`, 'test', ...args],
      {
        cwd: dir,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
        env: {
          ...process.env,
          BASH_ENV: '',
          HTTPS_PROXY: '',
          HTTP_PROXY: '',
          http_proxy: '',
          https_proxy: '',
        },
      },
    )
  write('scripts/init.sh', readFileSync('scripts/init.sh', 'utf8').replace(/\r\n/g, '\n'))
  // 该测试只覆盖 Node 引导流程；随包 SuperAgent 安装器使用受控替身。
  write('scripts/install-bundled-superagent.sh', '#!/bin/sh\nexit 0\n')
  write('scripts/gen-shims.sh', 'exit 0\n')
  write('fake/python3', '#!/bin/sh\nexit 0\n')
  write('fake/uname', '#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else echo x86_64; fi\n')
  write('fake/curl', '#!/bin/sh\necho "$6" >> downloads\ncp archive.tar.gz "$5"\n')
  write(
    'node/bin/node',
    `#!/bin/sh
if [ "$1" = --version ]; then echo v24.24.0; exit 0; fi
if [ -e invalid-npm ]; then exit 1; fi
case "$0" in */toolchain/node/bin/node) if [ -e invalid-final ]; then exit 1; fi ;; esac
echo 11.21.3
`,
  )
  write('node/lib/node_modules/npm/bin/npm-cli.js', 'test')
  const archive = execute('tar -czf archive.tar.gz node')
  expect(archive.status, archive.stderr).toBe(0)
  const hash = createHash('sha256')
    .update(readFileSync(path('archive.tar.gz')))
    .digest('hex')
  write('scripts/node-runtime.sha256', `${hash}  node-v24.24.0-linux-x64.tar.gz\n`)
  const executable = 'runtime dir/toolchain/node/bin/node'
  if (current) write(executable, `#!/bin/sh\necho ${current}\n`)
  const run = (mode = '--upgrade-node') =>
    execute('bash scripts/init.sh --root "runtime dir" "$@"', mode ? [mode] : [])
  return { path, write, run, version: () => readFileSync(path(executable), 'utf8') }
}

describe.runIf(bash)('init.sh 独立升级内置 Node', () => {
  it('升级旧版且保留旧版备份，重跑时不重新下载', () => {
    const env = fixture()
    const result = env.run()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(env.version()).toContain('v24.24.0')
    const [backup] = readdirSync(env.path('runtime dir/_archive'))
    expect(readFileSync(env.path(`runtime dir/_archive/${backup}/bin/node`), 'utf8')).toContain('v22.20.0')
    expect(readdirSync(env.path('runtime dir/toolchain'))).toEqual(['node'])
    expect(env.run().status).toBe(0)
    expect(readFileSync(env.path('downloads'), 'utf8').trim().split('\n')).toEqual([
      'https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz',
    ])
  })

  it.each(['archive.tar.gz', 'invalid-npm', 'invalid-final'])(
    '失败后保留原版本并清理临时文件 %s',
    (failure) => {
      const env = fixture()
      env.write(failure, 'bad')
      const result = env.run()
      expect(result.status, result.stdout + result.stderr).toBe(1)
      expect(env.version()).toContain('v22.20.0')
      expect(readdirSync(env.path('runtime dir/toolchain'))).toEqual(['node'])
      if (failure === 'invalid-final') expect(result.stdout).toContain('已恢复')
    },
  )

  it('首次安装切换后验证失败时清理损坏版本，允许重试', () => {
    const env = fixture('')
    env.write('invalid-final', 'bad')
    expect(env.run().status).toBe(1)
    expect(readdirSync(env.path('runtime dir/toolchain'))).toEqual([])
  })

  it('不降级高版本', () => {
    const env = fixture('v25.1.0')
    expect(env.run().status).toBe(0)
    expect(env.version()).toContain('v25.1.0')
    expect(existsSync(env.path('downloads'))).toBe(false)
  })

  it.each(['', 'v22.20.0'])('只检查不安装，普通初始化仅补缺失版本 %s', (current) => {
    const env = fixture(current)
    const check = env.run('--check')
    expect(check.status, check.stdout + check.stderr).toBe(0)
    expect(existsSync(env.path('downloads'))).toBe(false)
    for (const bin of ['dsh/bin/dsh', 'dsh/bin/pnpm', 'gh/bin/gh']) {
      env.write(`runtime dir/toolchain/${bin}`, '#!/bin/sh\necho test\n')
    }
    env.write('runtime dir/bundles/dsh-superagent/.git/placeholder', '')
    env.write('runtime dir/bundles/dsh-superagent/lib/placeholder', '')
    const result = env.run('')
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(env.version()).toContain(current || 'v24.24.0')
    expect(existsSync(env.path('downloads'))).toBe(!current)
  })
})
