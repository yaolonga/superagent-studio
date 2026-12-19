import { posix } from 'node:path'
import { checked, errorMessage, isLink, type UpdateDeploymentIo } from './io.js'
import { temporaryUpdatePath } from './paths.js'
import type { PrebuiltBundle } from './release/package.js'
import { stagePrebuiltBundle, verifyReleaseDependencies } from './release/staging.js'

// pnpm 的链接及 .pnpm 必须作为完整目录移动；拒绝指回共享 bundle 或暂存区外的链接。
const VERIFY_ARTIFACT = `
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[1]);
function contained(p) { return p === root || p.startsWith(root + path.sep); }
function visit(p) {
  const stat = fs.lstatSync(p);
  if (stat.isSymbolicLink()) {
    const target = fs.realpathSync(p);
    if (!contained(target)) throw new Error('产物链接越界: ' + p);
  } else if (stat.isDirectory()) {
    for (const name of fs.readdirSync(p)) visit(path.join(p, name));
  }
}
visit(root);
`

export async function verifyArtifact(io: UpdateDeploymentIo, directory: string): Promise<void> {
  if (await isLink(io, directory)) throw new Error(`更新产物目录是符号链接：${directory}`)
  if (!io.exists(directory)) throw new Error(`更新产物目录缺失：${directory}`)
  await checked(io, 'node', ['-e', VERIFY_ARTIFACT, directory], '核验完整产物及依赖链接失败', 0)
}

export interface StagingPlan {
  bundleDir: string
  targetCommit: string
  needInstall: boolean
  needBuild: boolean
  release?: PrebuiltBundle
}

export interface PreparedBundle {
  directory: string
  source: string
  artifacts: string
  retained: string[]
}

/** 每次安装重试使用新副本；超时后的进程仍只能写入其原暂存区。 */
export async function prepareBundle(
  plan: StagingPlan,
  io: UpdateDeploymentIo,
): Promise<PreparedBundle> {
  const retained: string[] = []
  for (let attempt = 0; attempt < (plan.needInstall ? 2 : 1); attempt++) {
    const directory = temporaryUpdatePath(plan.bundleDir, 'stage')
    const source = posix.join(directory, 'source')
    let installing = false
    try {
      await checked(io, 'mkdir', ['-m', '700', '--', directory], '创建隔离更新目录失败')
      await checked(
        io, 'git', ['clone', '--shared', '--no-hardlinks', '--no-checkout', '--', plan.bundleDir, source],
        '创建隔离源码副本失败', 60_000,
      )
      await checked(
        io, 'git', ['-C', source, 'checkout', '--quiet', '--detach', '-f', plan.targetCommit],
        '隔离目录切换版本失败', 30_000,
      )
      if (plan.release) await stagePrebuiltBundle(plan.release, source, io)
      for (const name of plan.release ? (plan.needInstall ? [] : ['node_modules']) : ['node_modules', 'lib']) {
        const original = posix.join(plan.bundleDir, name)
        if (await isLink(io, original)) throw new Error(`共享产物目录是符号链接，已停止更新：${original}`)
        if (io.exists(original) && !io.exists(posix.join(source, name))) {
          await checked(io, 'cp', ['-a', '--', original, posix.join(source, name)], '复制旧产物到隔离目录失败', 0)
          await verifyArtifact(io, posix.join(source, name))
        }
      }
      if (plan.needInstall) {
        installing = true
        const result = await io.pnpm(
          source, ['install', ...(plan.release ? ['--prod=false', '--ignore-scripts', '--frozen-lockfile'] : []),
            ...(attempt === 0 ? ['--prefer-offline'] : []), '--package-import-method=copy'],
          300_000, attempt > 0,
        )
        if (!result.ok) throw new Error(`依赖安装失败：${result.stderr || result.stdout || result.code}`)
        installing = false
      }
      if (plan.needBuild && !plan.release) {
        const result = await io.pnpm(source, ['build'], 180_000, false)
        if (!result.ok) throw new Error(`构建失败：${result.stderr || result.stdout || result.code}`)
      }
      if (plan.release) await verifyReleaseDependencies(io, source)
      for (const name of ['node_modules', 'lib']) await verifyArtifact(io, posix.join(source, name))
      if (!io.exists(posix.join(source, 'lib', 'index.js'))) throw new Error('构建结束但插件入口 lib/index.js 缺失')
      // 独立文件副本不再与构建进程共享 inode，可用短 rename 推广到公共路径。
      const artifacts = posix.join(directory, 'ready')
      await checked(io, 'mkdir', ['--', artifacts], '创建待推广产物目录失败', 0)
      for (const name of ['node_modules', 'lib']) {
        const destination = posix.join(artifacts, name)
        await checked(io, 'cp', ['-a', '--', posix.join(source, name), destination], '封存待推广产物失败', 0)
        await verifyArtifact(io, destination)
      }
      return { directory, source, artifacts, retained }
    } catch (error) {
      retained.push(directory)
      if (installing && attempt === 0) continue
      throw new Error(`${errorMessage(error)}；共享版本未切换，隔离目录保留在 ${retained.join('、')}`)
    }
  }
  throw new Error('无法准备更新产物')
}
