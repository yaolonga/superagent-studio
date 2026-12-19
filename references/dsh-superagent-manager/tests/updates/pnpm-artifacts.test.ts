import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { IS_WIN_HOST, WSL_INFO, rtExec, rtExists, rtRemoveTree, rtWriteText } from '../../src/server/infra/runtime.js'
import { recoverableBundleUpdate } from '../../src/server/services/updates/recovery.js'
import { BEFORE, TARGET, failure, success } from './fake-runtime.js'

describe.runIf(!IS_WIN_HOST || WSL_INFO.available)('TEMP 中真实 cp -a / rename 的 pnpm 恢复', () => {
  it('完整 .pnpm 被独立复制，失败后内部链接仍解析为旧依赖', async () => {
    const temporaryRoot = IS_WIN_HOST ? '/tmp' : tmpdir()
    const directory = posix.join(temporaryRoot, `dsh-sam-update-test-${randomUUID()}`)
    const bundle = posix.join(directory, 'bundles/dsh-superagent')
    const state = posix.join(directory, 'state/superagent-update.json')
    let head = BEFORE
    let attempted = false
    const command = async (bin: string, args: string[], timeout = 10_000) => {
      const result = await rtExec(bin, args, { timeout })
      if (!result.ok) throw new Error(`${bin}: ${result.stderr}`)
      return result
    }
    try {
      await command('mkdir', ['-p', '--', posix.join(bundle, 'node_modules/.pnpm/pkg/node_modules/pkg'),
        posix.join(bundle, 'lib'), posix.dirname(state)])
      rtWriteText(posix.join(bundle, 'lib/index.js'), 'old-build')
      rtWriteText(posix.join(bundle, 'node_modules/.pnpm/pkg/node_modules/pkg/index.js'), 'old-dependency')
      rtWriteText(state, '{ "old": true }\n')
      await command('ln', ['-s', '.pnpm/pkg/node_modules/pkg', posix.join(bundle, 'node_modules/pkg')])
      const result = await recoverableBundleUpdate(
        { bundleDir: bundle, stateFile: state, beforeCommit: BEFORE },
        {
          exists: rtExists,
          run: async (bin, args, timeout) => {
            if (bin !== 'git') return rtExec(bin, args, { timeout })
            if (args[2] === 'rev-parse') return success(head)
            if (args[2] === 'symbolic-ref') return success('deploy')
            if (args[2] === 'checkout') { head = args.at(-1)!; return success() }
            if (args[2] === 'status' || args[2] === 'diff') return success()
            return failure('不应执行其他 Git 命令')
          },
        },
        async () => {
          attempted = true
          head = TARGET
          await command('mv', ['--', posix.join(bundle, 'lib'), posix.join(directory, 'failed-lib')])
          await command('mkdir', ['--', posix.join(bundle, 'lib')])
          rtWriteText(posix.join(bundle, 'lib/index.js'), 'new-build')
          rtWriteText(posix.join(bundle, 'node_modules/.pnpm/pkg/node_modules/pkg/index.js'), 'new-dependency')
          rtWriteText(state, 'partial-state')
          throw new Error('TEMP 模拟推广失败')
        },
      )
      expect(result, !result.ok ? result.error : '').toMatchObject({ ok: false, restored: true })
      expect(attempted).toBe(true)
      expect(head).toBe(BEFORE)
      expect((await command('cat', [posix.join(bundle, 'lib/index.js')])).stdout).toBe('old-build')
      expect((await command('cat', [posix.join(bundle, 'node_modules/pkg/index.js')])).stdout).toBe('old-dependency')
      expect((await command('cat', [state])).stdout.trim()).toBe('{ "old": true }')
    } finally {
      // 核验最终绝对路径后，仅清理本测试创建的 TEMP 目录。
      if (posix.dirname(directory) !== temporaryRoot || !/^dsh-sam-update-test-[a-f\d-]{36}$/.test(posix.basename(directory)))
        throw new Error('测试清理目录越界')
      if (rtExists(directory)) {
        const rootReal = (await command('realpath', ['--', temporaryRoot])).stdout.trim()
        const actual = (await command('realpath', ['--', directory])).stdout.trim()
        if (posix.dirname(actual) !== rootReal) throw new Error('测试清理实际目录越界')
        await rtRemoveTree(directory)
      }
    }
  }, 30_000)
})
