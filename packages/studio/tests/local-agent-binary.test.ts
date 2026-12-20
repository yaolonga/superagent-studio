import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { WSL_INFO, rtExec } from '../src/server/infra/runtime.js'
import { unpackBinary } from '../src/server/services/local-agents/distributions/binary-unpack.js'
import { installBinary } from '../src/server/services/local-agents/distributions/binary.js'
import * as releases from '../src/server/services/local-agents/adapters/releases.js'
import type { LocalAgentRuntimeDeps } from '../src/server/services/local-agents/types.js'

const python = process.platform === 'win32' ? 'python' : 'python3'
const hasPython = spawnSync(python, ['-I', '-V'], { timeout: 5000 }).status === 0
const dirs = new Set<string>()
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const success = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' })
const cursor = {
  archive: 'https://downloads.cursor.com/lab/2026.12.10-bbb5732/linux/x64/agent-cli-package.tar.gz',
  cmd: './dist-package/cursor-agent',
}

afterEach(() => {
  for (const dir of dirs) {
    if (dirname(dir) === tmpdir() && basename(dir).startsWith('sam-cli-test-')) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  dirs.clear()
})

function acp(id: string, version: string, target: string, binary: unknown) {
  return { agents: [{ id, version, distribution: { binary: { [target]: binary } } }] }
}

function fixture(manifest: unknown, files: Buffer[] = [], platform = 'Linux x86_64') {
  const staging = mkdtempSync(join(tmpdir(), 'sam-cli-test-'))
  dirs.add(staging)
  const downloads: string[] = []
  const deps = {
    proxyEnv: () => ({}),
    run: async (cmd: string, args: string[]) => {
      if (cmd === 'uname') return success(platform)
      if (cmd === 'curl') {
        if (!args.includes('--output')) return success(JSON.stringify(manifest))
        const file = args[args.indexOf('--output') + 1]
        expect(dirname(file)).toBe(staging)
        writeFileSync(file, files[downloads.length])
        downloads.push(args.at(-1)!)
        return success()
      }
      if (cmd !== 'python3') throw new Error(`意外的程序 ${cmd}`)
      const result = spawnSync(python, args, { encoding: 'utf8', timeout: 5000 })
      return {
        ok: result.status === 0,
        code: result.status ?? -1,
        stdout: result.stdout,
        stderr: result.stderr,
      }
    },
  } as LocalAgentRuntimeDeps
  return { deps, staging, downloads }
}

function archive(kind: 'zip' | 'tar', name: string, link = '') {
  const create = String.raw`
import io, sys, tarfile, zipfile
kind, name, link = sys.argv[1:]
result = io.BytesIO()
if kind == 'zip':
    with zipfile.ZipFile(result, 'w') as output:
        output.writestr(name, b'example')
else:
    with tarfile.open(fileobj=result, mode='w:gz') as output:
        item = tarfile.TarInfo(name)
        if link:
            item.type = tarfile.SYMTYPE
            item.linkname = link
        else:
            item.size = 7
        output.addfile(item, io.BytesIO(b'example'))
        item = tarfile.TarInfo('dist-package/runtime/data.txt')
        item.size = 4
        output.addfile(item, io.BytesIO(b'data'))
sys.stdout.buffer.write(result.getvalue())`
  return execFileSync(python, ['-I', '-c', create, kind, name, link])
}

describe('本机二进制发行清单', () => {
  it.each([
    { archive: cursor.archive.replace('downloads.cursor.com', 'untrusted.example') },
    { archive: cursor.archive.replace('linux/x64', 'linux/arm64') },
    { archive: `${cursor.archive}?proxy=1` },
    { cmd: '../cursor-agent' },
    { sha256: 'invalid' },
  ])('在下载前拒绝无效入口或来源 %j', async (overrides) => {
    const data = acp('cursor', '2026.12.10', 'linux-x86_64', { ...cursor, ...overrides })
    const { deps, staging, downloads } = fixture(data)
    await expect(installBinary(deps, releases.cursor, staging)).rejects.toThrow(/不匹配|SHA-256/)
    expect(downloads).toHaveLength(0)
  })

  it('已公布校验值的来源缺少 SHA 时拒绝安装', async () => {
    const data = acp('kiro', '3.10.2', 'darwin-aarch64', {
      archive: 'https://prod.download.cli.kiro.dev/stable/3.10.2/kirocli-universal-darwin.tar.gz',
      cmd: './kirocli/bin/kiro-cli',
    })
    const { deps, staging, downloads } = fixture(data, [], 'Darwin arm64')
    await expect(installBinary(deps, releases.kiro, staging)).rejects.toThrow('SHA-256')
    expect(downloads).toHaveLength(0)
  })
})

describe.skipIf(!hasPython)('本机二进制安装的独立暂存目录', () => {
  it('提取真实 tar 布局，保留启动器依赖且不执行发行清单的参数', async () => {
    const pkg = archive('tar', cursor.cmd)
    const data = acp('cursor', '2026.12.10', 'linux-x86_64', {
      ...cursor,
      sha256: digest(pkg),
      args: ['other'],
    })
    const { deps, staging, downloads } = fixture(data, [pkg])
    const result = await installBinary(deps, releases.cursor, staging)
    expect(result.bin).toBe('dist-package/cursor-agent')
    expect(downloads).toEqual([cursor.archive])
    expect(readdirSync(staging)).toEqual(['dist-package'])
    expect(readFileSync(join(staging, 'dist-package/runtime/data.txt'), 'utf8')).toBe('data')
  })

  it('macOS Apple Silicon 的 Junie 保留应用内可执行入口', async () => {
    const bin = 'Applications/junie.app/Contents/MacOS/junie'
    const data = acp('junie', '4289.5.0', 'darwin-aarch64', {
      archive:
        'https://github.com/JetBrains/junie-acp-release/releases/download/4289.5/junie-release-4289.5-macos-aarch64.zip',
      cmd: `./${bin}`,
    })
    const { deps, staging } = fixture(data, [archive('zip', bin)], 'Darwin arm64')
    await expect(installBinary(deps, releases.junie, staging)).resolves.toEqual({ bin, version: '4289.5.0' })
    expect(readFileSync(join(staging, bin), 'utf8')).toBe('example')
  })

  it('TRAE 同时校验并安装代码模式辅助程序', async () => {
    const parts = [gzipSync('cli'), gzipSync('helper')]
    const file = (name: string, index: number) => ({
      url: `https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/releases/0.221.0/${name}-linux-aarch64.gz`,
      sha256: digest(parts[index]),
      compression: 'gzip',
      size: parts[index].length,
    })
    const data = {
      channel: 'public',
      distribution: 'public',
      release_channel: 'stable',
      product: 'traecli',
      version: '0.221.0',
      artifacts: [
        {
          platform: 'linux-aarch64',
          ...file('traex', 0),
          sidecars: [{ name: 'code_mode_host', ...file('traex-code-mode-host', 1) }],
        },
      ],
    }
    const { deps, staging } = fixture(data, parts, 'Linux aarch64')
    await expect(installBinary(deps, releases.trae, staging)).resolves.toEqual({
      bin: 'traecli',
      version: '0.221.0',
    })
    expect(readFileSync(join(staging, 'traecli'), 'utf8')).toBe('cli')
    expect(readFileSync(join(staging, 'traex-code-mode-host'), 'utf8')).toBe('helper')
    expect(JSON.parse(readFileSync(join(staging, 'trae-installation.json'), 'utf8'))).toEqual({
      channel: 'public', release_channel: 'stable', auto_update: false,
    })
  })

  it('解压前校验文件摘要', async () => {
    const data = acp('cursor', '2026.12.10', 'linux-x86_64', { ...cursor, sha256: '0'.repeat(64) })
    const { deps, staging } = fixture(data, [Buffer.from('corrupt')])
    await expect(installBinary(deps, releases.cursor, staging)).rejects.toThrow('SHA-256')
    expect(existsSync(join(staging, cursor.cmd))).toBe(false)
  })

  it.each([
    ['../outside', ''],
    ['dist-package/link', '../../outside'],
    ['.manager-cli.json', ''],
  ])('拒绝越界路径或链接 %s', async (name, target) => {
    const data = acp('cursor', '2026.12.10', 'linux-x86_64', cursor)
    const { deps, staging } = fixture(data, [archive('tar', name, target)])
    await expect(installBinary(deps, releases.cursor, staging)).rejects.toThrow('不安全')
  })
})

describe.skipIf(process.platform !== 'win32' || !WSL_INFO.available)('WSL 命令参数传递', () => {
  it('解压脚本通过 WSL 进入 Python 时保留原始反斜线', async () => {
    const result = await rtExec(
      'python3',
      ['-I', '-c', 'import sys; compile(sys.argv[1], "binary-unpack", "exec")', unpackBinary],
      { timeout: 10_000 },
    )
    expect(result).toMatchObject({ ok: true, stdout: '' })
  })
})
