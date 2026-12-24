import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { downloadStudioRelease, validateStudioTarget } from './download.js'
import type { StudioReleaseArchive } from './download.js'
import { compareSemver } from '../semver.js'
import { downloadStudioNpm, resolveStudioNpmTarget } from './sources/npm.js'
import { createStudioStore, isStudioProcessAlive, type InternalStudioJob } from './store.js'
import { verifyStudioArchive } from './verify.js'
import { STUDIO_PACKAGE_NAME } from './identity.js'
import {
  readBundleTransaction,
  recoverBundleTransaction,
  runBundleOperation,
  type BundleContext,
} from './bundle.js'

export interface StudioReleaseInstallOptions {
  repo: string
  tag: string
  currentVersion: string
  storeDir: string
  proxy?: string
  jobId?: string
  bundleContext?: BundleContext
  beforePrepare?: (job: InternalStudioJob) => Promise<void>
}

export interface StudioNpmInstallOptions {
  version?: string
  registry?: string
  currentVersion: string
  storeDir: string
  proxy?: string
  jobId?: string
  bundleContext?: BundleContext
  beforePrepare?: (job: InternalStudioJob) => Promise<void>
}

interface PreparedInstall extends StudioReleaseInstallOptions {
  version: string
  source: 'release' | 'npm'
  registry?: string
  download: () => Promise<StudioReleaseArchive>
}

export async function installStudioRelease(
  options: StudioReleaseInstallOptions,
  onChange?: (job: InternalStudioJob) => void,
): Promise<InternalStudioJob> {
  const version = validateStudioTarget(options.repo, options.tag)
  return installStudioPackage(
    {
      ...options,
      version,
      source: 'release',
      download: () => downloadStudioRelease(options.repo, options.tag, options.proxy),
    },
    onChange,
  )
}

export async function installStudioNpm(
  options: StudioNpmInstallOptions,
  onChange?: (job: InternalStudioJob) => void,
): Promise<InternalStudioJob> {
  const target = await resolveStudioNpmTarget(options.version, options.registry, options.proxy)
  return installStudioPackage(
    {
      ...options,
      version: target.version,
      tag: target.version,
      source: 'npm',
      repo: `npm:${STUDIO_PACKAGE_NAME}`,
      registry: target.registry,
      download: () => downloadStudioNpm(target, options.proxy),
    },
    onChange,
  )
}

function errorMessage(error: unknown, fallback = 'Studio更新失败'): string {
  return String((error as any)?.message ?? error ?? fallback)
}

function cleanupBundleTransaction(options: PreparedInstall, job: InternalStudioJob): void {
  const context = options.bundleContext
  if (!context) return
  const journal = readBundleTransaction(context)
  if (!journal || journal.id !== job.id || journal.phase === 'committing') return
  const toolRoot = job.candidateRoot ?? context.packageRoot
  recoverBundleTransaction(context, job.candidateRoot, job.id, false, toolRoot)
}

async function installStudioPackage(
  options: PreparedInstall,
  onChange?: (job: InternalStudioJob) => void,
): Promise<InternalStudioJob> {
  const { version } = options
  if (compareSemver(version, options.currentVersion) < 0)
    throw new Error('Studio更新不支持降级，请选择当前或较新的正式版本')
  const store = createStudioStore(options.storeDir)
  const id = options.jobId ?? randomUUID()
  const releaseLock = store.acquireLock(id)
  try {
    const existing = store.readJob()
    if (existing && existing.id !== id) {
      if (existing.phase === 'ready') throw new Error('请先应用已有更新，再安装其他Studio版本')
      if (
        ['downloading', 'verifying', 'restarting'].includes(existing.phase) &&
        isStudioProcessAlive(existing.ownerPid)
      ) {
        throw new Error('Studio已有下载、验证或重启任务，请稍候')
      }
    }
  } catch (error) {
    releaseLock()
    throw error
  }
  const job: InternalStudioJob = {
    id,
    phase: 'downloading',
    from: options.currentVersion,
    to: version,
    startedAt: new Date().toISOString(),
    endedAt: null,
    log: '',
    error: null,
    repo: options.repo,
    tag: options.tag,
    source: options.source,
    registry: options.registry,
    ownerPid: process.pid,
  }
  const update = (message: string) => {
    job.log = `${job.log}${message}\n`.slice(-30_000)
    store.writeJob(job)
    onChange?.({ ...job })
  }
  try {
    update(
      `正在从 ${options.source === 'npm' ? 'npm registry' : 'GitHub Release'} 下载 ${options.tag} 的正式构建包`,
    )
    const archive = await options.download()
    job.phase = 'verifying'
    update('软件包完整性校验通过，正在验证包内版本、资源和启动入口')
    const destination = join(store.root, 'releases', id)
    store.assertCandidate(join(destination, 'package'))
    job.candidateRoot = await verifyStudioArchive(archive.bytes, destination, version)
    if (!options.bundleContext) throw new Error('缺少 Studio 运行根，不能准备 SuperAgent 随包事务')
    // 下载并完整校验新包之后再执行停服回调，避免网络或校验失败时误停运行中项目。
    if (options.beforePrepare) await options.beforePrepare(job)
    runBundleOperation(options.bundleContext, job.candidateRoot, id, 'prepare', job.candidateRoot)
    job.phase = 'ready'
    update(`正式版本 ${version} 与内置 SuperAgent 已完成校验和预备，等待重启Studio生效`)
    return { ...job }
  } catch (error: any) {
    let failure = error
    try {
      cleanupBundleTransaction(options, job)
    } catch (rollbackError: any) {
      failure = new Error(`${errorMessage(error)}；SuperAgent 随包事务恢复失败：${errorMessage(rollbackError)}`)
    }
    job.phase = 'failed'
    job.endedAt = new Date().toISOString()
    job.error = errorMessage(failure)
    try {
      update(`更新失败：${job.error}`)
    } catch {
      // 失败记录或通知回调再次失败时，保留原始失败并仍返回失败任务。
    }
    return { ...job }
  } finally {
    releaseLock()
  }
}
