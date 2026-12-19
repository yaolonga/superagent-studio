import { describe, expect, it, vi } from 'vitest'
import type { run } from '../../src/server/infra/exec.js'
import { createBundleRunner, ensureBundleWritable } from '../../src/server/services/updates/repository.js'

const ROOT = '/isolated/runtime'
const BUNDLE = `${ROOT}/bundles/dsh-superagent`
const GIT = `${BUNDLE}/.git`
const STATE = `${ROOT}/state`
const STATE_FILE = `${STATE}/superagent-update.json`
const success = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' })
const failure = () => ({ ok: false, code: 1, stdout: '', stderr: '' })

function fixture() {
  const directories = new Set([ROOT, `${ROOT}/bundles`, BUNDLE, GIT, `${GIT}/objects`, `${GIT}/refs`])
  const files = new Set<string>()
  const links = new Set<string>()
  const writable = new Set(directories)
  const realpaths = new Map([[ROOT, ROOT], [BUNDLE, BUNDLE]])
  const command = vi.fn<typeof run>(async (binary, args) => {
    const path = args.at(-1)!
    if (binary === 'realpath') return realpaths.has(path) ? success(realpaths.get(path)) : failure()
    if (binary === 'test') {
      if (args[0] === '-L') return links.has(path) ? success() : failure()
      if (args[0] === '-d') return directories.has(path) ? success() : failure()
      if (args[0] === '-w') return writable.has(path) ? success() : failure()
    }
    throw new Error(`测试未模拟命令：${binary} ${args.join(' ')}`)
  })
  const repairOwnership = vi.fn(async (_root: string, _bundle: string) => {})
  return {
    directories, files, links, writable, realpaths, command, repairOwnership,
    io: {
      exists: (path: string) => directories.has(path) || files.has(path) || links.has(path),
      run: command, repairOwnership,
    },
  }
}

describe('bundle Git 命令作用域', () => {
  it('只添加当前 bundle 的单次信任参数，保留命令参数、超时、环境、工作目录和缓冲区', async () => {
    const result = success('commit')
    const command = vi.fn<typeof run>().mockResolvedValue(result)
    const execute = createBundleRunner(BUNDLE, command)
    const args = ['-C', BUNDLE, 'fetch', '--force', 'https://example.test/repo.git', 'refs/tags/v1']
    const original = [...args]
    const env = { HTTPS_PROXY: 'http://127.0.0.1:1234', NO_PROXY: 'localhost' }
    await expect(execute('git', args, 60_000, env, BUNDLE, 1024)).resolves.toBe(result)
    expect(command).toHaveBeenCalledTimes(1)
    expect(command).toHaveBeenCalledWith('git', ['-c', `safe.directory=${BUNDLE}`, ...args],
      60_000, env, BUNDLE, 1024)
    expect(args).toEqual(original)
    expect(command.mock.calls[0][3]).toBe(env)
  })

  it('默认参数及零超时不被包装器替换', async () => {
    const command = vi.fn<typeof run>().mockResolvedValue(success())
    const execute = createBundleRunner(BUNDLE, command)
    await execute('git', ['status'])
    await execute('git', ['checkout'], 0)
    expect(command.mock.calls[0]).toEqual(['git', ['-c', `safe.directory=${BUNDLE}`, 'status']])
    expect(command.mock.calls[1]).toEqual(['git', ['-c', `safe.directory=${BUNDLE}`, 'checkout'], 0])
  })

  it.each(['node', 'realpath', 'test', 'curl', '/isolated/bin/git-helper'])('非 git 命令原样传递：%s', async binary => {
    const command = vi.fn<typeof run>().mockResolvedValue(success())
    const args = ['--version']
    await createBundleRunner(BUNDLE, command)(binary, args, 10_000, {}, '/tmp')
    expect(command).toHaveBeenCalledTimes(1)
    expect(command).toHaveBeenCalledWith(binary, args, 10_000, {}, '/tmp')
    expect(command.mock.calls[0][1]).toBe(args)
  })

  it('暂存仓库不获得额外信任，仍只有原 bundle 的精确值', async () => {
    const command = vi.fn<typeof run>().mockResolvedValue(success())
    await createBundleRunner(BUNDLE, command)('git', ['-C', `${ROOT}/bundles/stage/source`, 'checkout', 'HEAD'])
    expect(command.mock.calls[0][1]).toEqual(['-c', `safe.directory=${BUNDLE}`, '-C',
      `${ROOT}/bundles/stage/source`, 'checkout', 'HEAD'])
    expect(command.mock.calls[0][1]).not.toContain('safe.directory=*')
  })

  it('拒绝布局外的信任路径，错误不会触发命令', () => {
    const command = vi.fn<typeof run>()
    expect(() => createBundleRunner('/outside/repository', command)).toThrow(/Manager 布局/)
    expect(command).not.toHaveBeenCalled()
  })
})

describe('更新前的仓库权限边界', () => {
  it('先核验真实路径和普通 Git 目录，再修复精确仓库并确认可写', async () => {
    const io = fixture()
    await ensureBundleWritable(BUNDLE, io.io)
    expect(io.repairOwnership).toHaveBeenCalledTimes(1)
    expect(io.repairOwnership).toHaveBeenCalledWith(ROOT, BUNDLE)
    const firstWriteCheck = io.command.mock.calls.findIndex(([binary, args]) => binary === 'test' && args[0] === '-w')
    expect(firstWriteCheck).toBeGreaterThan(0)
    expect(io.command.mock.invocationCallOrder[firstWriteCheck]).toBeGreaterThan(io.repairOwnership.mock.invocationCallOrder[0])
    expect(io.command.mock.calls.filter(([binary, args]) => binary === 'test' && args[0] === '-w')
      .map(([, args]) => args[1])).toEqual([BUNDLE, GIT, `${GIT}/objects`, `${GIT}/refs`, `${ROOT}/bundles`])
  })

  it('权限修复完成后使用最新权限，而非修复前失败状态', async () => {
    const io = fixture()
    io.writable.delete(`${GIT}/objects`)
    io.repairOwnership.mockImplementation(async () => { io.writable.add(`${GIT}/objects`) })
    await expect(ensureBundleWritable(BUNDLE, io.io)).resolves.toBeUndefined()
  })

  it('运行根自身有合法路径别名时，仍按解析后的运行根约束 bundle', async () => {
    const io = fixture()
    io.realpaths.set(ROOT, '/actual/runtime')
    io.realpaths.set(BUNDLE, '/actual/runtime/bundles/dsh-superagent')
    await expect(ensureBundleWritable(BUNDLE, io.io)).resolves.toBeUndefined()
    expect(io.repairOwnership).toHaveBeenCalledTimes(1)
    expect(io.repairOwnership).toHaveBeenCalledWith(ROOT, BUNDLE)
  })

  it.each(['/outside/runtime/bundles/dsh-superagent', '/isolated/runtime-other/bundles/dsh-superagent',
    '/isolated/runtime/bundles/other', '/isolated/runtime/bundles/nested/dsh-superagent']) (
    '中间符号链接或仓库别名使实际路径越界时，修复前中止：%s', async actual => {
      const io = fixture()
      io.realpaths.set(BUNDLE, actual)
      await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(/实际路径越过/)
      expect(io.repairOwnership).not.toHaveBeenCalled()
    },
  )

  it.each(['relative/bundles/dsh-superagent', '/isolated/../runtime/bundles/dsh-superagent',
    '/isolated/runtime/other/dsh-superagent', '/isolated/runtime/bundles/other']) (
    '布局不合法时不调用修复或任何检查命令：%s', async path => {
      const io = fixture()
      await expect(ensureBundleWritable(path, io.io)).rejects.toThrow(/Manager 布局/)
      expect(io.command).not.toHaveBeenCalled()
      expect(io.repairOwnership).not.toHaveBeenCalled()
    },
  )

  it('仓库不存在时给出精确路径，不调用 root 修复', async () => {
    const io = fixture()
    io.directories.delete(BUNDLE)
    await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(BUNDLE)
    expect(io.repairOwnership).not.toHaveBeenCalled()
  })

  it.each([ROOT, BUNDLE])('realpath 失败时包含失败路径且不调用修复：%s', async path => {
    const io = fixture()
    io.realpaths.delete(path)
    await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(path)
    expect(io.repairOwnership).not.toHaveBeenCalled()
  })

  it.each([BUNDLE, GIT, `${ROOT}/bundles`]) (
    '拒绝符号链接目录，不扩大 root 修复作用域：%s', async path => {
      const io = fixture()
      io.links.add(path)
      await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(path)
      expect(io.repairOwnership).not.toHaveBeenCalled()
    },
  )

  it.each([`${GIT}/objects`, `${GIT}/refs`])('子目录符号链接在修复后仍阻止更新：%s', async path => {
    const io = fixture()
    io.links.add(path)
    await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(path)
    expect(io.repairOwnership).toHaveBeenCalledTimes(1)
  })

  it('子目录在修复前不可遍历时，允许所有权修复后再检查', async () => {
    const io = fixture()
    io.directories.delete(`${GIT}/objects`)
    io.repairOwnership.mockImplementation(async () => { io.directories.add(`${GIT}/objects`) })
    await expect(ensureBundleWritable(BUNDLE, io.io)).resolves.toBeUndefined()
  })

  it('拒绝 .git 指针文件或普通文件，不读取其内容', async () => {
    const io = fixture()
    io.directories.delete(GIT)
    io.files.add(GIT)
    await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(`普通目录：${GIT}`)
    expect(io.repairOwnership).not.toHaveBeenCalled()
  })

  it.each([BUNDLE, GIT, `${GIT}/objects`, `${GIT}/refs`, `${ROOT}/bundles`]) (
    '修复后目录仍不可写时返回精确中文错误：%s', async path => {
      const io = fixture()
      io.writable.delete(path)
      await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(`不可写，请检查所属用户和权限：${path}`)
      expect(io.repairOwnership).toHaveBeenCalledTimes(1)
    },
  )

  it('存在的状态目录和更新记录都必须可写，未知状态文件不创建', async () => {
    const io = fixture()
    io.directories.add(STATE)
    io.files.add(STATE_FILE)
    io.writable.add(STATE)
    await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(STATE_FILE)
    io.writable.add(STATE_FILE)
    await expect(ensureBundleWritable(BUNDLE, io.io)).resolves.toBeUndefined()
    expect(io.command.mock.calls.some(([binary]) => binary === 'mkdir' || binary === 'touch')).toBe(false)
  })

  it('已有状态目录不可写时中止，防止部署成功后才发现记录无法落盘', async () => {
    const io = fixture()
    io.directories.add(STATE)
    await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(STATE)
  })

  it.each([STATE, STATE_FILE])('不对链接状态路径执行修复或更新：%s', async path => {
    const io = fixture()
    io.links.add(path)
    await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow(`状态路径不能是符号链接：${path}`)
    expect(io.repairOwnership).not.toHaveBeenCalled()
  })

  it('所有权修复失败时保留原因，不继续进入可写性检查', async () => {
    const io = fixture()
    io.repairOwnership.mockRejectedValue(new Error('精确仓库修复失败'))
    await expect(ensureBundleWritable(BUNDLE, io.io)).rejects.toThrow('精确仓库修复失败')
    expect(io.command.mock.calls.some(([binary, args]) => binary === 'test' && args[0] === '-w')).toBe(false)
  })
})
