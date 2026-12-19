import { describe, expect, it } from 'vitest'
import { cleanupUpdatePath } from '../../src/server/services/updates/paths.js'
import { recoverableBundleUpdate } from '../../src/server/services/updates/recovery.js'
import { BEFORE, BUNDLE, FakeRuntime, OLD_STATE, STATE, TARGET, failure, success } from './fake-runtime.js'

const options = { bundleDir: BUNDLE, stateFile: STATE, beforeCommit: BEFORE }

describe('共享目录恢复边界', () => {
  it('备份失败不会切换源码或覆盖原运行产物', async () => {
    const io = new FakeRuntime()
    io.intercept = call => call.command === 'cp' && call.args.at(-2) === `${BUNDLE}/node_modules` ? failure('备份失败') : undefined
    let started = false
    const result = await recoverableBundleUpdate(options, io, async () => { started = true })
    expect(started).toBe(false)
    expect(result).toMatchObject({ ok: false, restored: true })
    expect(!result.ok && result.error).toContain('更新未开始')
    expect(io.heads.get(BUNDLE)).toBe(BEFORE)
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('old-build')
    expect(io.text(STATE)).toBe(OLD_STATE)
  })

  it('拒绝未提交改动，保留并发修改', async () => {
    const io = new FakeRuntime()
    io.dirty = true
    const result = await recoverableBundleUpdate(options, io, async () => { throw new Error('不应进入') })
    expect(!result.ok && result.error).toContain('未提交修改')
    expect(io.calls.some(call => call.command === 'cp' || call.command === 'mv')).toBe(false)
  })

  it('准备期间基线发生变化时安全停止，不回退其他进程的新提交', async () => {
    const io = new FakeRuntime()
    io.heads.set(BUNDLE, TARGET)
    const result = await recoverableBundleUpdate(options, io, async () => { throw new Error('不应进入') })
    expect(!result.ok && result.error).toContain('版本已变化')
    expect(io.heads.get(BUNDLE)).toBe(TARGET)
    expect(io.calls.some(call => call.command === 'git' && call.args[2] === 'checkout')).toBe(false)
  })

  it('恢复 detached HEAD，且保留 pnpm 内部相对链接', async () => {
    const io = new FakeRuntime()
    io.branches.set(BUNDLE, null)
    const result = await recoverableBundleUpdate(options, io, async () => {
      io.heads.set(BUNDLE, TARGET)
      io.remove(`${BUNDLE}/lib`)
      io.put(`${BUNDLE}/lib/index.js`, 'wrong-build')
      io.put(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`, 'wrong-dependency')
      throw new Error('失败')
    })
    expect(result).toMatchObject({ ok: false, restored: true })
    expect(io.heads.get(BUNDLE)).toBe(BEFORE)
    expect(io.branches.get(BUNDLE)).toBeNull()
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('old-build')
    expect(io.text(io.resolveLink(`${BUNDLE}/node_modules/pkg/index.js`))).toBe('old-dependency')
  })

  it('Git 回退命令谎报成功但 HEAD 错误时仍判定恢复失败', async () => {
    const io = new FakeRuntime()
    io.intercept = call => call.command === 'git' && call.args[2] === 'checkout' ? success() : undefined
    const result = await recoverableBundleUpdate(options, io, async () => {
      io.heads.set(BUNDLE, TARGET)
      throw new Error('触发恢复')
    })
    expect(result).toMatchObject({ ok: false, restored: false })
    expect(!result.ok && result.error).toContain('源码提交与旧版本不符')
  })

  it('拒绝越界状态路径且不执行任何外部操作', async () => {
    const io = new FakeRuntime()
    const result = await recoverableBundleUpdate({ ...options, stateFile: '/arbitrary/state.json' }, io, async () => {})
    expect(!result.ok && result.error).toContain('路径不符合')
    expect(io.calls).toHaveLength(0)
  })

  it('清理拒绝非本轮目录、符号链接以及真实路径越界', async () => {
    const io = new FakeRuntime()
    expect(await cleanupUpdatePath(io, BUNDLE, '/test/runtime')).toContain('越界')
    const temporary = '/test/runtime/bundles/.dsh-superagent-stage-11111111-1111-1111-1111-111111111111'
    io.entries.set(temporary, { link: BUNDLE })
    expect(await cleanupUpdatePath(io, BUNDLE, temporary)).toContain('符号链接')
    io.entries.set(temporary, null)
    io.intercept = call => call.command === 'realpath' && call.args.at(-1) === temporary ? success('/outside/target') : undefined
    expect(await cleanupUpdatePath(io, BUNDLE, temporary)).toContain('实际路径越界')
    expect(io.calls.some(call => call.command === 'rm')).toBe(false)
  })
})
