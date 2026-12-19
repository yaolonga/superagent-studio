import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateDeploymentIo } from '../../../src/server/services/updates/io.js'
import type { PrebuiltBundle } from '../../../src/server/services/updates/release/package.js'
import { stagePrebuiltBundle, verifyReleaseDependencies } from '../../../src/server/services/updates/release/staging.js'

const execute = promisify(execFile)
const script = '#!/usr/bin/env python3\nprint("profile control")\n'
const manifest = {
  name: 'dsh-superagent', version: '0.2.0', type: 'module', main: 'lib/index.js',
  exports: { '.': './lib/index.js' }, dsh: { manifestVersion: 1 },
  dependencies: { 'runtime-dep': '1.0.0' },
  peerDependencies: { 'required-peer': '^1.0.0', 'optional-peer': '^1.0.0' },
  peerDependenciesMeta: { 'optional-peer': { optional: true } },
}
const resources = {
  'prompts/master.md': '确认发布流程\r\n',
  'skills/release/SKILL.md': '执行版本发布\n',
  'locale/zh.json': '{"title":"插件"}\n',
  'cordis.patch.yml': 'name: dsh-superagent\n',
}

let root: string
let source: string
let release: PrebuiltBundle
let io: UpdateDeploymentIo

function write(name: string, data: string) {
  const file = join(source, name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
}

function changeArchive(name: string, data: string) {
  const file = release.files.find(file => file.path === name)
  if (!file) throw new Error(`测试资源不存在：${name}`)
  file.data = Buffer.from(data)
}

function install(name: string) {
  write(`node_modules/${name}/package.json`, JSON.stringify({ name, main: 'index.js' }))
  write(`node_modules/${name}/index.js`, 'module.exports = {};\n')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'prebuilt-release-stage-'))
  source = join(root, 'source').replaceAll('\\', '/')
  write('package.json', JSON.stringify(manifest, null, 2))
  write('scripts/dsh-superagent', script)
  for (const [name, data] of Object.entries(resources)) write(name, data)
  release = {
    repo: 'example/superagent', tag: 'v0.2.0', version: '0.2.0', sha256: 'a'.repeat(64),
    files: Object.entries({
      'package.json': JSON.stringify(manifest), ...resources,
      'lib/index.js': 'export const plugin = true;\n',
      'lib/chunk.js': 'export const chunk = "预构建";\n',
    }).map(([path, data]) => ({ path, data: Buffer.from(data), mode: 0o644 })),
  }
  io = {
    exists: existsSync,
    writeText: (path, text) => writeFileSync(path, text),
    pnpm: vi.fn(async () => { throw new Error('预构建准备步骤不得调用pnpm') }),
    run: vi.fn(async (command: string, args: string[], timeout?: number) => {
      if (command !== 'node') throw new Error(`测试禁止执行其他命令：${command}`)
      try {
        const result = await execute(process.execPath, args, { timeout, windowsHide: true })
        return { ok: true, code: 0, stdout: result.stdout, stderr: result.stderr }
      } catch (error: any) {
        return { ok: false, code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? error.message }
      }
    }),
  }
})

afterEach(() => {
  // root由mkdtemp直接创建，清理范围始终为本测试的系统TEMP独立目录。
  if (!root.startsWith(join(tmpdir(), 'prebuilt-release-stage-'))) throw new Error('测试清理目录越界')
  rmSync(root, { recursive: true, force: true })
})

describe('真实Node校验和准备插件预构建产物', () => {
  it('正常写入lib字节，不修改tag清单和运行资源，旧包沿用tag控制脚本', async () => {
    const originalManifest = readFileSync(join(source, 'package.json'))
    await stagePrebuiltBundle(release, source, io)
    for (const file of release.files.filter(file => file.path.startsWith('lib/')))
      expect(readFileSync(join(source, file.path)).equals(file.data)).toBe(true)
    expect(readFileSync(join(source, 'package.json')).equals(originalManifest)).toBe(true)
    expect(readFileSync(join(source, 'scripts/dsh-superagent'), 'utf8')).toBe(script)
    for (const [name, data] of Object.entries(resources))
      expect(readFileSync(join(source, name), 'utf8')).toBe(data)
    expect(io.pnpm).not.toHaveBeenCalled()
    expect(io.run).toHaveBeenCalledTimes(2)
    expect(vi.mocked(io.run).mock.calls[1].slice(0, 2)).toEqual(['node', ['--check', `${source}/lib/index.js`]])
  })

  it('清单仅格式或键顺序不同允许通过，依赖、peer、engines与tag不一致拒绝', async () => {
    changeArchive('package.json', JSON.stringify({ ...manifest, dependencies: { 'runtime-dep': '2.0.0' } }))
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow('清单不一致: dependencies')
    expect(existsSync(join(source, 'lib'))).toBe(false)
    changeArchive('package.json', JSON.stringify({ ...manifest, peerDependencies: {} }))
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow('清单不一致: peerDependencies')
    changeArchive('package.json', JSON.stringify({ ...manifest, engines: { dsh: '^9.0.0' } }))
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow('清单不一致: engines')
    changeArchive('package.json', JSON.stringify(Object.fromEntries(Object.entries(manifest).reverse())))
    await stagePrebuiltBundle(release, source, io)
  })

  it.each(Object.keys(resources))('运行资源逐字节不同必须拒绝：%s', async name => {
    changeArchive(name, resources[name as keyof typeof resources].replace(/\r?\n/g, '') + ' ')
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow(`运行资源不一致或缺失: ${name}`)
    expect(existsSync(join(source, 'lib'))).toBe(false)
  })

  it('拒绝包遗漏tag资源，也拒绝包带入tag不存在的运行资源', async () => {
    release.files = release.files.filter(file => file.path !== 'skills/release/SKILL.md')
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow('运行资源不一致或缺失: skills/release/SKILL.md')
    release.files.push({ path: 'skills/release/SKILL.md', data: Buffer.from(resources['skills/release/SKILL.md']), mode: 0o644 })
    release.files.push({ path: 'prompts/extra.md', data: Buffer.from('extra'), mode: 0o644 })
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow(/ENOENT|tag 运行资源不是普通文件/)
    expect(existsSync(join(source, 'lib'))).toBe(false)
  })

  it('新版包带控制脚本时必须与tag一致', async () => {
    release.files.push({ path: 'scripts/dsh-superagent', data: Buffer.from('another script'), mode: 0o755 })
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow('运行资源不一致或缺失: scripts/dsh-superagent')
    changeArchive('scripts/dsh-superagent', script)
    await stagePrebuiltBundle(release, source, io)
    expect(readFileSync(join(source, 'scripts/dsh-superagent'), 'utf8')).toBe(script)
  })

  it('Windows发布包与Linux tag仅CRLF/LF差异时通过，保留tag原文', async () => {
    for (const [name, data] of Object.entries(resources)) changeArchive(name, data.replace(/\r?\n/g, '\r\n'))
    release.files.push({ path: 'scripts/dsh-superagent', data: Buffer.from(script.replace(/\n/g, '\r\n')), mode: 0o755 })
    await stagePrebuiltBundle(release, source, io)
    for (const [name, data] of Object.entries(resources)) expect(readFileSync(join(source, name), 'utf8')).toBe(data)
    expect(readFileSync(join(source, 'scripts/dsh-superagent'), 'utf8')).toBe(script)
  })

  it('隔离源码副本带旧lib时拒绝覆盖，保留原产物', async () => {
    write('lib/index.js', 'old-build')
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow('不应携带旧 lib')
    expect(readFileSync(join(source, 'lib/index.js'), 'utf8')).toBe('old-build')
  })

  it('预构建入口语法错误必须失败，不调用本地build兜底', async () => {
    changeArchive('lib/index.js', 'export const = ;')
    await expect(stagePrebuiltBundle(release, source, io)).rejects.toThrow('插件入口语法检查失败')
    expect(io.pnpm).not.toHaveBeenCalled()
  })
})

describe('真实Node验证发布包运行依赖', () => {
  it('运行dependencies和必需peer均能解析时通过，允许缺少可选peer', async () => {
    install('runtime-dep')
    install('required-peer')
    await verifyReleaseDependencies(io, source)
  })

  it('必需peer丢失时拒绝将进程或产物准备成功当作运行可用', async () => {
    install('runtime-dep')
    await expect(verifyReleaseDependencies(io, source)).rejects.toThrow('Release 运行依赖不完整')
    await expect(verifyReleaseDependencies(io, source)).rejects.toThrow('required-peer')
  })

  it('普通运行依赖丢失时也必须拒绝', async () => {
    install('required-peer')
    await expect(verifyReleaseDependencies(io, source)).rejects.toThrow('runtime-dep')
  })
})
