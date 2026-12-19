import { posix } from 'node:path'
import type { run } from '../../infra/exec.js'
import { checked, isLink } from './io.js'
import { validateUpdatePaths } from './paths.js'

export interface BundleRepositoryIo {
  exists(path: string): boolean
  run: typeof run
  repairOwnership(runtimeRoot: string, repositoryDir: string): Promise<void>
}

/** 只信任当前 bundle；不写 Git 配置，也不扩大到暂存目录或其他仓库。 */
export function createBundleRunner(bundleDir: string, command: typeof run): typeof run {
  validateUpdatePaths(bundleDir)
  return (...parameters: Parameters<typeof run>) => {
    const [binary, args, ...options] = parameters
    return command(binary, binary === 'git' ? ['-c', `safe.directory=${bundleDir}`, ...args] : args, ...options)
  }
}

/** 权限修复前先确认真实路径，防止 root 操作越过当前 Manager 的 bundle。 */
export async function ensureBundleWritable(bundleDir: string, io: BundleRepositoryIo): Promise<void> {
  validateUpdatePaths(bundleDir)
  const runtimeRoot = posix.dirname(posix.dirname(bundleDir))
  const parent = posix.dirname(bundleDir)
  const stateDir = posix.join(runtimeRoot, 'state')
  const stateFile = posix.join(stateDir, 'superagent-update.json')
  const gitDir = posix.join(bundleDir, '.git')
  if (!io.exists(bundleDir)) throw new Error(`找不到 DSH SuperAgent 插件目录：${bundleDir}`)
  const root = await checked(io, 'realpath', ['--', runtimeRoot], `核验 Manager 运行根失败：${runtimeRoot}`)
  const bundle = await checked(io, 'realpath', ['--', bundleDir], `核验插件仓库路径失败：${bundleDir}`)
  if (bundle.stdout.trim() !== posix.join(root.stdout.trim(), 'bundles', 'dsh-superagent')) {
    throw new Error(`插件仓库实际路径越过 Manager 运行根，已停止更新：${bundleDir}`)
  }
  const directories = [bundleDir, gitDir, posix.join(gitDir, 'objects'), posix.join(gitDir, 'refs'), parent]
  const requireDirectory = async (path: string) => {
    if (await isLink(io, path)) throw new Error(`插件更新目录不能是符号链接：${path}`)
    const result = await io.run('test', ['-d', path], 10_000)
    if (!result.ok) throw new Error(`插件更新目录必须是普通目录：${path}`)
  }
  for (const path of [bundleDir, gitDir, parent]) await requireDirectory(path)
  const statePaths = [stateDir, stateFile].filter(path => io.exists(path))
  for (const path of statePaths) {
    if (await isLink(io, path)) throw new Error(`插件更新状态路径不能是符号链接：${path}`)
  }
  await io.repairOwnership(runtimeRoot, bundleDir)
  // 子目录可能原本不可遍历；确认 Git 入口后先修复，再检查 objects/refs。
  for (const path of [...directories, ...statePaths]) {
    if (directories.includes(path)) await requireDirectory(path)
    const result = await io.run('test', ['-w', path], 10_000)
    if (!result.ok) throw new Error(`插件更新路径不可写，请检查所属用户和权限：${path}`)
  }
}
