import { describe, expect, it } from 'vitest'
import { deployBundle, type BundleDeploymentOptions, type UpdateStateRecord } from '../../../src/server/services/updates/deployment.js'
import type { PrebuiltBundle } from '../../../src/server/services/updates/release/package.js'
import { BEFORE, BUNDLE, FakeRuntime, OLD_STATE, STATE, TARGET, failure, success } from '../fake-runtime.js'

const release: PrebuiltBundle = {
  repo: 'example/plugin', tag: 'v2.0.0', version: '2.0.0', sha256: 'c'.repeat(64),
  files: [{ path: 'lib/index.js', data: Buffer.from('prebuilt-release'), mode: 0o644 }],
}
const options: BundleDeploymentOptions = {
  bundleDir: BUNDLE, stateFile: STATE, targetCommit: TARGET, targetLabel: release.tag, dshVersion: '0.2.1', release,
}

// 模拟 Node 写入已解析文件；真正运行物化脚本、比较资源及语法的测试在 staging.test.ts。
function runtime() {
  const io = new FakeRuntime()
  io.changed.push('pnpm-lock.yaml')
  io.intercept = call => {
    if (call.command !== 'node' || !call.args[1]?.includes('const archive = new Map')) return
    const files = JSON.parse(io.text(call.args.at(-2)!)!) as { path: string; data: string }[]
    for (const file of files.filter(file => file.path.startsWith('lib/')))
      io.put(`${call.args.at(-1)}/${file.path}`, Buffer.from(file.data, 'base64').toString())
    return success()
  }
  return io
}
function unchanged(io: FakeRuntime, state = OLD_STATE) {
  expect(io.heads.get(BUNDLE)).toBe(BEFORE)
  expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('old-build')
  expect(io.text(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`)).toBe('old-dependency')
  expect(io.text(STATE)).toBe(state)
}
const previousState = (currentCommit = BEFORE): UpdateStateRecord => ({
  previousCommit: null, previousTag: null, currentCommit, currentTag: 'v1.0.0', updatedAt: 'old',
  currentRelease: { repo: 'original/plugin', tag: 'v1.0.0', sha256: 'd'.repeat(64) },
})

describe('正式 Release 直接推广预构建产物', () => {
  it('有源码和依赖变化时只安装依赖，绝不运行 build；保存包来源供回滚', async () => {
    const io = runtime()
    const result = await deployBundle({ ...options, currentState: previousState() }, io)
    expect(result).toMatchObject({ ok: true, installed: true, built: false, needRestart: true })
    expect(io.pnpmCalls.map(call => call.args[0])).toEqual(['install'])
    expect(io.pnpmCalls[0].args).toEqual(expect.arrayContaining(['--prod=false', '--ignore-scripts', '--frozen-lockfile']))
    expect(io.pnpmCalls[0].cwd).not.toBe(BUNDLE)
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('prebuilt-release')
    expect(io.heads.get(BUNDLE)).toBe(TARGET)
    expect(JSON.parse(io.text(STATE)!)).toMatchObject({
      previousRelease: previousState().currentRelease,
      currentRelease: { repo: release.repo, tag: release.tag, sha256: release.sha256 },
    })
  })

  it('同一 commit 重新部署也使用发布包，不复用旧 lib，依赖无变化则不安装', async () => {
    const io = runtime()
    io.changed = []
    const result = await deployBundle({ ...options, targetCommit: BEFORE }, io)
    expect(result).toMatchObject({ ok: true, installed: false, built: false, needRestart: true })
    expect(io.pnpmCalls).toHaveLength(0)
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('prebuilt-release')
    expect(io.resolveLink(`${BUNDLE}/node_modules/pkg/index.js`)).toBe(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`)
  })

  it('首次没有 node_modules 时安装完整依赖，仍不编译', async () => {
    const io = runtime()
    io.remove(`${BUNDLE}/node_modules`)
    io.changed = []
    expect(await deployBundle(options, io)).toMatchObject({ ok: true, installed: true, built: false })
    expect(io.pnpmCalls.map(call => call.args[0])).toEqual(['install'])
  })

  it('只改插件版本和源码、运行依赖及锁未变化时复用完整依赖', async () => {
    const io = runtime()
    io.changed = ['package.json', 'src/index.ts']
    expect(await deployBundle(options, io)).toMatchObject({ ok: true, installed: false, built: false })
    expect(io.pnpmCalls).toHaveLength(0)
    expect(io.text(`${BUNDLE}/node_modules/.pnpm/pkg/node_modules/pkg/index.js`)).toBe('old-dependency')
  })

  it('安装重试使用全新副本，超时进程迟到不会改动共享版本', async () => {
    const io = runtime()
    let abandoned = ''
    io.onPnpm = (cwd, args) => {
      if (args[0] === 'install' && !abandoned) { abandoned = cwd; return failure('安装超时', 'ETIMEDOUT') }
    }
    expect(await deployBundle(options, io)).toMatchObject({ ok: true, built: false })
    expect(io.pnpmCalls).toHaveLength(2)
    expect(io.pnpmCalls[1].cwd).not.toBe(abandoned)
    expect(io.pnpmCalls[1].useProxy).toBe(true)
    io.put(`${abandoned}/lib/index.js`, 'late-output')
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('prebuilt-release')
  })

  it('安装连续失败不切换源码、产物或状态', async () => {
    const io = runtime()
    io.onPnpm = () => failure('依赖不可用')
    expect(await deployBundle(options, io)).toMatchObject({ ok: false, built: false })
    expect(io.pnpmCalls.map(call => call.args[0])).toEqual(['install', 'install'])
    unchanged(io)
  })

  it('状态落盘失败恢复旧源码、完整依赖、旧产物和原始记录', async () => {
    const io = runtime()
    io.writeText = (path, text) => {
      io.put(path, path === STATE ? 'partial-state' : text)
      if (path === STATE) throw new Error('写状态失败')
    }
    const result = await deployBundle(options, io)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('已恢复旧源码')
    unchanged(io)
  })

  it('版本墙不通过时不准备产物、不安装、不切换', async () => {
    const io = runtime()
    await expect(deployBundle({ ...options, dshVersion: '0.1.0' }, io)).rejects.toThrow('版本墙拦截')
    expect(io.pnpmCalls).toHaveLength(0)
    unchanged(io)
  })

  it('从 Release 切到同 commit 源码强制重建，旧状态仍兼容', async () => {
    const io = runtime()
    io.changed = []
    expect(await deployBundle({ ...options, release: undefined, targetCommit: BEFORE, currentState: previousState() }, io))
      .toMatchObject({ ok: true, built: true })
    expect(io.pnpmCalls.map(call => call.args[0])).toEqual(['build'])
    expect(io.text(`${BUNDLE}/lib/index.js`)).toBe('new-build')
    expect(JSON.parse(io.text(STATE)!)).toMatchObject({ currentRelease: null, previousRelease: previousState().currentRelease })
    const legacy = runtime()
    legacy.changed = ['README.md']
    expect(await deployBundle({ ...options, release: undefined }, legacy)).toMatchObject({ ok: true, built: false })
    expect(legacy.pnpmCalls).toHaveLength(0)
  })

  it('手工切换 commit 后不把旧 Release 来源写为上一版', async () => {
    const io = runtime()
    expect(await deployBundle({ ...options, currentState: previousState('e'.repeat(40)) }, io)).toMatchObject({ ok: true })
    expect(JSON.parse(io.text(STATE)!)).toMatchObject({ previousRelease: null })
  })
})
