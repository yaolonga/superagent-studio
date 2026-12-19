import { posix } from 'node:path'
import type { UpdateCommandResult, UpdateDeploymentIo } from '../../src/server/services/updates/io.js'

export const BUNDLE = '/test/runtime/bundles/dsh-superagent'
export const STATE = '/test/runtime/state/superagent-update.json'
export const BEFORE = 'a'.repeat(40)
export const TARGET = 'b'.repeat(40)
export const OLD_STATE = '{ "previousCommit": "untouched", "extra": true }\n'

type Entry = string | null | { link: string }
export interface Call { command: string; args: string[]; timeout?: number }
export const success = (stdout = ''): UpdateCommandResult => ({ ok: true, code: 0, stdout, stderr: '' })
export const failure = (stderr = '模拟失败', code: number | string = 1): UpdateCommandResult => ({ ok: false, code, stdout: '', stderr })

/** 只操作内存；命令记录用来检验所有安装和构建均发生在独立副本。 */
export class FakeRuntime implements UpdateDeploymentIo {
  entries = new Map<string, Entry>()
  heads = new Map([[BUNDLE, BEFORE]])
  branches = new Map<string, string | null>([[BUNDLE, 'previous-branch']])
  calls: Call[] = []
  pnpmCalls: { cwd: string; args: string[]; timeout: number; useProxy: boolean }[] = []
  changed = ['src/index.ts', 'package.json']
  dirty = false
  writeFailure = false
  intercept?: (call: Call) => UpdateCommandResult | undefined | Promise<UpdateCommandResult | undefined>
  onPnpm?: (cwd: string, args: string[]) => UpdateCommandResult | undefined | Promise<UpdateCommandResult | undefined>

  constructor() {
    this.put(`${BUNDLE}/src/index.ts`, BEFORE)
    this.put(`${BUNDLE}/package.json`, '{}')
    this.put(`${BUNDLE}/lib/index.js`, 'old-build')
    this.put(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`, 'old-dependency')
    this.entries.set(`${BUNDLE}/node_modules/pkg`, { link: '.pnpm/pkg/node_modules/pkg' })
    this.put(STATE, OLD_STATE)
  }

  put(path: string, value: Entry = null) {
    this.entries.set(path, value)
    let parent = posix.dirname(path)
    while (parent !== '/') {
      if (!this.entries.has(parent)) this.entries.set(parent, null)
      parent = posix.dirname(parent)
    }
  }

  exists = (path: string) => this.entries.has(path)
  text(path: string): string | undefined {
    const value = this.entries.get(path)
    return typeof value === 'string' ? value : undefined
  }
  remove(path: string) {
    for (const entry of this.entries.keys())
      if (entry === path || entry.startsWith(`${path}/`)) this.entries.delete(entry)
  }
  copy(source: string, destination: string) {
    if (!this.exists(source)) throw new Error(`源文件不存在：${source}`)
    const target = this.exists(destination) ? posix.join(destination, posix.basename(source)) : destination
    for (const [path, value] of [...this.entries]) {
      if (path === source || path.startsWith(`${source}/`))
        this.put(target + path.slice(source.length), typeof value === 'object' && value ? { ...value } : value)
    }
  }
  resolveLink(path: string, depth = 0): string {
    if (depth > 20) throw new Error('链接循环')
    const parts = path.split('/').filter(Boolean)
    let current = ''
    for (let index = 0; index < parts.length; index++) {
      current += `/${parts[index]}`
      const value = this.entries.get(current)
      if (typeof value === 'object' && value)
        return this.resolveLink(posix.resolve(posix.dirname(current), value.link, ...parts.slice(index + 1)), depth + 1)
    }
    if (!this.exists(current)) throw new Error(`链接目标缺失：${current}`)
    return current
  }

  run = async (command: string, args: string[], timeout?: number): Promise<UpdateCommandResult> => {
    const call = { command, args, timeout }
    this.calls.push(call)
    const intercepted = await this.intercept?.(call)
    if (intercepted) return intercepted
    if (command === 'test') {
      const entry = this.entries.get(args[1])
      return typeof entry === 'object' && entry ? success() : failure('', 1)
    }
    if (command === 'mkdir') { this.put(args.at(-1)!); return success() }
    if (command === 'cp' || command === 'mv') {
      this.copy(args.at(-2)!, args.at(-1)!)
      if (command === 'mv') this.remove(args.at(-2)!)
      return success()
    }
    if (command === 'rm') { this.remove(args.at(-1)!); return success() }
    if (command === 'realpath') return success(this.resolveLink(args.at(-1)!))
    if (command === 'node') {
      const root = args.at(-1)!
      for (const [path, value] of this.entries) {
        if (!path.startsWith(`${root}/`) || !value || typeof value !== 'object') continue
        const target = this.resolveLink(path)
        if (target !== root && !target.startsWith(`${root}/`)) return failure('产物链接越界')
      }
      return success()
    }
    if (command !== 'git') throw new Error(`未模拟命令：${command}`)
    if (args[0] === 'clone') {
      const source = args.at(-1)!
      this.put(source)
      this.heads.set(source, BEFORE)
      this.branches.set(source, null)
      return success()
    }
    const directory = args[1]
    if (args[2] === 'rev-parse') return success(this.heads.get(directory) || '')
    if (args[2] === 'describe') return directory === BUNDLE ? success('v1-before') : failure()
    if (args[2] === 'show') return success('{"engines":{"dsh":"^0.2.1"}}')
    if (args[2] === 'status') return success(this.dirty ? ' M src/index.ts\n' : '')
    if (args[2] === 'symbolic-ref') {
      const branch = this.branches.get(directory)
      return branch ? success(branch) : failure('', 1)
    }
    if (args[2] === 'diff') return success(args.includes('--name-only') ? this.changed.join('\0') : '')
    if (args[2] === 'checkout') {
      const commit = args.at(-1)!
      this.heads.set(directory, commit)
      this.put(`${directory}/src/index.ts`, commit)
      this.put(`${directory}/package.json`, '{}')
      const branchIndex = args.indexOf('-B')
      this.branches.set(directory, branchIndex >= 0 ? args[branchIndex + 1] : null)
      return success()
    }
    throw new Error(`未模拟 Git 命令：${args.join(' ')}`)
  }

  pnpm = async (cwd: string, args: string[], timeout: number, useProxy: boolean) => {
    this.pnpmCalls.push({ cwd, args, timeout, useProxy })
    const intercepted = await this.onPnpm?.(cwd, args)
    if (intercepted) return intercepted
    if (args[0] === 'install') this.put(`${cwd}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`, 'new-dependency')
    if (args[0] === 'build') {
      this.remove(`${cwd}/lib`)
      this.put(`${cwd}/lib/index.js`, 'new-build')
    }
    return success()
  }

  writeText = (path: string, text: string) => {
    this.put(path, this.writeFailure ? 'partial-write' : text)
    if (this.writeFailure) throw new Error('状态磁盘写入失败')
  }
}
