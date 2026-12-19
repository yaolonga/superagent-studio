import { describe, expect, it } from 'vitest'
import { deployBundle, type BundleDeploymentOptions } from '../../src/server/services/updates/deployment.js'
import { BEFORE, BUNDLE, FakeRuntime, OLD_STATE, STATE, TARGET, failure, success } from './fake-runtime.js'

const options: BundleDeploymentOptions = {
  bundleDir: BUNDLE, stateFile: STATE, targetCommit: TARGET, targetLabel: 'v2-target', dshVersion: '0.2.1',
}

function unchanged(io: FakeRuntime) {
  expect(io.heads.get(BUNDLE)).toBe(BEFORE)
  expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('old-build')
  expect(io.text(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`)).toBe('old-dependency')
  expect(io.text(STATE)).toBe(OLD_STATE)
}

describe('插件更新的隔离构建与完整恢复', () => {
  it('在独立副本完成安装构建，再推广源码、完整 pnpm 目录及状态', async () => {
    const io = new FakeRuntime()
    const result = await deployBundle(options, io)
    expect(result).toMatchObject({ ok: true, installed: true, built: true, needRestart: true })
    expect(io.pnpmCalls).toHaveLength(2)
    expect(io.pnpmCalls.every(call => call.cwd !== BUNDLE && call.cwd.includes('.dsh-superagent-stage-'))).toBe(true)
    expect(io.heads.get(BUNDLE)).toBe(TARGET)
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('new-build')
    expect(io.text(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`)).toBe('new-dependency')
    expect(io.resolveLink(`${BUNDLE}/node_modules/pkg/index.js`)).toBe(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`)
    expect(JSON.parse(io.text(STATE)!)).toMatchObject({ previousCommit: BEFORE, currentCommit: TARGET, currentTag: 'v2-target' })
    const sharedMutations = io.calls.filter(call => ['cp', 'mv'].includes(call.command) ||
      (call.command === 'git' && call.args[1] === BUNDLE && call.args[2] === 'checkout'))
    expect(sharedMutations.every(call => call.timeout === 0)).toBe(true)
  })

  it.each(['返回失败', '抛出异常'])('构建%s、清空暂存 lib 后，共享运行版本完全不受影响', async mode => {
    const io = new FakeRuntime()
    io.onPnpm = (cwd, args) => {
      if (args[0] !== 'build') return undefined
      io.remove(`${cwd}/lib`)
      if (mode === '抛出异常') throw new Error('构建抛错')
      return failure('构建超时', 'ETIMEDOUT')
    }
    const result = await deployBundle(options, io)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('隔离目录保留在')
    unchanged(io)
    expect(io.calls.some(call => call.command === 'git' && call.args[1] === BUNDLE && call.args[2] === 'checkout')).toBe(false)
  })

  it('安装超时重试使用新目录，旧进程迟到写入不会污染推广的依赖或产物', async () => {
    const io = new FakeRuntime()
    let failedDirectory = ''
    io.onPnpm = (cwd, args) => {
      if (args[0] === 'install' && !failedDirectory) {
        failedDirectory = cwd
        return failure('第一次安装超时', 'ETIMEDOUT')
      }
    }
    const result = await deployBundle(options, io)
    const installs = io.pnpmCalls.filter(call => call.args[0] === 'install')
    expect(installs).toHaveLength(2)
    expect(installs[0].cwd).not.toBe(installs[1].cwd)
    expect(installs[1].useProxy).toBe(true)
    io.put(`${failedDirectory}/lib/index.js`, 'late-stale-build')
    io.put(`${failedDirectory}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`, 'late-stale-dependency')
    expect(result.ok).toBe(true)
    expect(result.error).toContain(failedDirectory.replace('/source', ''))
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('new-build')
    expect(io.text(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`)).toBe('new-dependency')
    expect(io.exists(failedDirectory)).toBe(true)
  })

  it('Git 差异读取失败即停止，不把错误当作无变更', async () => {
    const io = new FakeRuntime()
    io.intercept = call => call.command === 'git' && call.args.includes('--name-only') ? failure('diff error') : undefined
    await expect(deployBundle(options, io)).rejects.toThrow('读取版本差异失败')
    expect(io.pnpmCalls).toHaveLength(0)
    unchanged(io)
  })

  it('只有文档变化但旧 lib 缺失时也强制构建', async () => {
    const io = new FakeRuntime()
    io.changed = ['README.md']
    io.remove(`${BUNDLE}/lib`)
    const result = await deployBundle(options, io)
    expect(result).toMatchObject({ ok: true, built: true, installed: false, needRestart: true })
    expect(io.pnpmCalls.map(call => call.args[0])).toEqual(['build'])
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('new-build')
  })

  it('构建返回成功但入口缺失时不会推广', async () => {
    const io = new FakeRuntime()
    io.onPnpm = (cwd, args) => {
      if (args[0] === 'build') { io.remove(`${cwd}/lib`); io.put(`${cwd}/lib`); return success() }
    }
    const result = await deployBundle(options, io)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('lib/index.js 缺失')
    unchanged(io)
  })

  it('状态写入抛错恢复原分支、构建产物、依赖和原始状态字节', async () => {
    const io = new FakeRuntime()
    io.writeFailure = true
    const result = await deployBundle(options, io)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('已恢复旧源码、构建产物、依赖及更新记录')
    unchanged(io)
    expect(io.branches.get(BUNDLE)).toBe('previous-branch')
  })

  it('旧状态原来不存在时，写入失败恢复为不存在', async () => {
    const io = new FakeRuntime()
    io.remove(STATE)
    io.writeFailure = true
    const result = await deployBundle(options, io)
    expect(result.ok).toBe(false)
    expect(io.exists(STATE)).toBe(false)
    expect(io.heads.get(BUNDLE)).toBe(BEFORE)
  })

  it('共享 checkout 部分失败也进入完整恢复', async () => {
    const io = new FakeRuntime()
    io.intercept = call => {
      if (call.command === 'git' && call.args[1] === BUNDLE && call.args[2] === 'checkout' && call.args.at(-1) === TARGET) {
        io.heads.set(BUNDLE, TARGET)
        io.put(`${BUNDLE}/src/index.ts`, TARGET)
        return failure('checkout 部分失败')
      }
    }
    const result = await deployBundle(options, io)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('已恢复旧源码')
    unchanged(io)
  })

  it('恢复 Git 失败会保留备份并明确报告恢复未完成', async () => {
    const io = new FakeRuntime()
    io.writeFailure = true
    io.intercept = call => call.command === 'git' && call.args[1] === BUNDLE && call.args[2] === 'checkout' && call.args.at(-1) === BEFORE
      ? failure('git restore failed') : undefined
    const result = await deployBundle(options, io)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('恢复未完成')
    expect(result.error).not.toContain('已恢复旧源码')
    const backup = [...io.entries.keys()].find(path => path.includes('.dsh-superagent-backup-') && path.endsWith('/lib/index.js'))
    expect(backup).toBeTruthy()
    expect(io.text(backup!)).toBe('old-build')
  })

  it('恢复产物复制失败也不会谎报恢复成功', async () => {
    const io = new FakeRuntime()
    io.writeFailure = true
    io.intercept = call => call.command === 'cp' && call.args.at(-2)?.includes('.dsh-superagent-backup-') && call.args.at(-1)?.endsWith('/restoring/lib')
      ? failure('restore copy failed') : undefined
    const result = await deployBundle(options, io)
    expect(result.error).toContain('恢复未完成')
    expect(result.error).toContain('备份保留在')
    expect(result.error).not.toContain('已恢复旧源码')
  })

  it('显式回滚使用同一部署边界并交换历史版本，失败仍恢复当前版本', async () => {
    const io = new FakeRuntime()
    const result = await deployBundle({ ...options, forceRestart: true, currentTag: 'branch@before', targetStateTag: null }, io)
    expect(result).toMatchObject({ ok: true, from: 'branch@before', needRestart: true })
    expect(JSON.parse(io.text(STATE)!)).toMatchObject({ previousCommit: BEFORE, previousTag: 'branch@before', currentCommit: TARGET, currentTag: null })
    const broken = new FakeRuntime()
    broken.onPnpm = (_cwd, args) => args[0] === 'build' ? failure('回滚构建失败') : undefined
    expect((await deployBundle({ ...options, forceRestart: true }, broken)).ok).toBe(false)
    unchanged(broken)
  })

  it('外部虚拟依赖仓库链接会在 staging 安装前被拦截', async () => {
    const io = new FakeRuntime()
    io.put('/outside/dependency', 'shared')
    io.entries.set(`${BUNDLE}/node_modules/.pnpm/external`, { link: '/outside/dependency' })
    const result = await deployBundle(options, io)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('链接越界')
    expect(io.pnpmCalls).toHaveLength(0)
    unchanged(io)
  })
})
