import { posix } from 'node:path'
import { checked, errorMessage, isLink, type UpdateRecoveryIo } from './io.js'
import { cleanupUpdatePath, temporaryUpdatePath, validateUpdatePaths } from './paths.js'

export type { UpdateRecoveryIo } from './io.js'

interface RecoveryOptions {
  bundleDir: string
  stateFile: string
  beforeCommit: string
}

type RecoveryResult<T> =
  | { ok: true; value: T; warning?: string }
  | { ok: false; error: string; restored: boolean; backupDir?: string }

interface Snapshot {
  path: string
  name: string
  existed: boolean
}

/** 共享目录只执行本地短操作，禁用宿主超时，确保 WSL 中的写操作退出后才开始恢复。 */
export async function recoverableBundleUpdate<T>(
  options: RecoveryOptions,
  io: UpdateRecoveryIo,
  update: (backupDir: string) => Promise<T>,
): Promise<RecoveryResult<T>> {
  const bundle = options.bundleDir
  let backup: string
  try {
    validateUpdatePaths(bundle, options.stateFile)
    backup = temporaryUpdatePath(bundle, 'backup')
  } catch (error) {
    return { ok: false, restored: true, error: errorMessage(error) }
  }
  const cleanup = () => cleanupUpdatePath(io, bundle, backup)
  const snapshots: Snapshot[] = []
  let backupCreated = false
  let started = false
  let originalBranch: string | null = null
  try {
    if (await isLink(io, bundle)) throw new Error('插件目录是符号链接，无法安全更新')
    const status = await checked(io, 'git', ['-C', bundle, 'status', '--porcelain'], '检查插件工作区失败')
    if (status.stdout.trim()) throw new Error('插件目录存在未提交修改，请先保留这些修改再更新')
    const branch = await io.run('git', ['-C', bundle, 'symbolic-ref', '--quiet', '--short', 'HEAD'], 10_000)
    if (!branch.ok && branch.code !== 1) throw new Error(`读取插件分支失败：${branch.stderr}`)
    originalBranch = branch.ok ? branch.stdout.trim() : null
    await checked(io, 'mkdir', ['-m', '700', '--', backup], '创建更新备份目录失败', 0)
    backupCreated = true
    for (const candidate of [
      { name: 'lib', path: posix.join(bundle, 'lib') },
      { name: 'node_modules', path: posix.join(bundle, 'node_modules') },
      { name: 'update-state.json', path: options.stateFile },
    ]) {
      if (await isLink(io, candidate.path))
        throw new Error(`更新目标是符号链接，无法安全备份：${candidate.path}`)
      const existed = io.exists(candidate.path)
      if (existed)
        await checked(io, 'cp', ['-a', '--', candidate.path, posix.join(backup, candidate.name)], '备份旧版本失败', 0)
      snapshots.push({ ...candidate, existed })
    }
    const before = await checked(io, 'git', ['-C', bundle, 'rev-parse', 'HEAD'], '核对更新基线失败')
    if (before.stdout.trim() !== options.beforeCommit) throw new Error('准备期间插件版本已变化，已停止更新')
    started = true
    const value = await update(backup)
    return { ok: true, value, warning: await cleanup() }
  } catch (error) {
    const reason = errorMessage(error)
    if (!started) {
      const warning = backupCreated ? await cleanup() : undefined
      return { ok: false, restored: true, error: `更新未开始：${reason}${warning ? `；${warning}` : ''}` }
    }
    const failures: string[] = []
    try {
      await checked(
        io, 'git', originalBranch
          ? ['-C', bundle, 'checkout', '--quiet', '-f', '-B', originalBranch, options.beforeCommit]
          : ['-C', bundle, 'checkout', '--quiet', '--detach', '-f', options.beforeCommit],
        '回退插件源码失败', 0,
      )
      const head = await checked(io, 'git', ['-C', bundle, 'rev-parse', 'HEAD'], '验证回退版本失败')
      if (head.stdout.trim() !== options.beforeCommit) throw new Error('回退后的源码提交与旧版本不符')
      await checked(io, 'git', ['-C', bundle, 'diff', '--quiet', 'HEAD', '--'], '验证回退源码失败')
    } catch (restoreError) {
      failures.push(errorMessage(restoreError))
    }
    try {
      await checked(io, 'mkdir', ['--', posix.join(backup, 'failed')], '保留失败产物目录失败', 0)
      await checked(io, 'mkdir', ['--', posix.join(backup, 'restoring')], '创建恢复产物目录失败', 0)
    } catch (restoreError) {
      failures.push(errorMessage(restoreError))
    }
    for (const snapshot of snapshots) {
      try {
        if (snapshot.existed && !io.exists(posix.join(backup, snapshot.name)))
          throw new Error(`旧版本备份缺失：${snapshot.name}`)
        const restored = posix.join(backup, 'restoring', snapshot.name)
        if (snapshot.existed)
          await checked(io, 'cp', ['-a', '--', posix.join(backup, snapshot.name), restored], '准备旧版本恢复副本失败', 0)
        if (io.exists(snapshot.path) || await isLink(io, snapshot.path))
          await checked(io, 'mv', ['--', snapshot.path, posix.join(backup, 'failed', snapshot.name)], '保留失败产物失败', 0)
        if (snapshot.existed)
          await checked(io, 'mv', ['--', restored, snapshot.path], '恢复旧版本文件失败', 0)
        if (io.exists(snapshot.path) !== snapshot.existed) throw new Error(`恢复文件状态不符：${snapshot.name}`)
      } catch (restoreError) {
        failures.push(errorMessage(restoreError))
      }
    }
    if (failures.length)
      return {
        ok: false, restored: false, backupDir: backup,
        error: `${reason}；恢复未完成：${failures.join('；')}。请勿重启运行中的 profile，旧版本备份保留在 ${backup}`,
      }
    const warning = await cleanup()
    return {
      ok: false, restored: true,
      error: `${reason}；已恢复旧源码、构建产物、依赖及更新记录${warning ? `；${warning}` : ''}`,
    }
  }
}
