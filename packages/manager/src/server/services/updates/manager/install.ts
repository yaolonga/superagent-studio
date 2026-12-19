import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { downloadManagerRelease, validateManagerTarget } from './download.js'
import type { ManagerReleaseArchive } from './download.js'
import { compareSemver } from '../semver.js'
import { downloadManagerNpm, resolveManagerNpmTarget } from './sources/npm.js'
import { createManagerStore, isManagerProcessAlive, type InternalManagerJob } from './store.js'
import { verifyManagerArchive } from './verify.js'

export interface ManagerReleaseInstallOptions {
  repo: string
  tag: string
  currentVersion: string
  storeDir: string
  proxy?: string
  jobId?: string
}

export interface ManagerNpmInstallOptions {
  version?: string
  registry?: string
  currentVersion: string
  storeDir: string
  proxy?: string
  jobId?: string
}

interface PreparedInstall extends ManagerReleaseInstallOptions {
  version: string
  source: 'release' | 'npm'
  registry?: string
  download: () => Promise<ManagerReleaseArchive>
}

export async function installManagerRelease(
  options: ManagerReleaseInstallOptions,
  onChange?: (job: InternalManagerJob) => void,
): Promise<InternalManagerJob> {
  const version = validateManagerTarget(options.repo, options.tag)
  return installManagerPackage(
    {
      ...options,
      version,
      source: 'release',
      download: () => downloadManagerRelease(options.repo, options.tag, options.proxy),
    },
    onChange,
  )
}

export async function installManagerNpm(
  options: ManagerNpmInstallOptions,
  onChange?: (job: InternalManagerJob) => void,
): Promise<InternalManagerJob> {
  const target = await resolveManagerNpmTarget(options.version, options.registry, options.proxy)
  return installManagerPackage(
    {
      ...options,
      version: target.version,
      tag: target.version,
      source: 'npm',
      repo: 'npm:dsh-superagent-manager',
      registry: target.registry,
      download: () => downloadManagerNpm(target, options.proxy),
    },
    onChange,
  )
}

async function installManagerPackage(
  options: PreparedInstall,
  onChange?: (job: InternalManagerJob) => void,
): Promise<InternalManagerJob> {
  const { version } = options
  if (compareSemver(version, options.currentVersion) < 0)
    throw new Error('管理台更新不支持降级，请选择当前或较新的正式版本')
  const store = createManagerStore(options.storeDir)
  const id = options.jobId ?? randomUUID()
  const releaseLock = store.acquireLock(id)
  try {
    const existing = store.readJob()
    if (existing && existing.id !== id) {
      if (existing.phase === 'ready') throw new Error('请先应用已有更新，再安装其他管理台版本')
      if (
        ['downloading', 'verifying', 'restarting'].includes(existing.phase) &&
        isManagerProcessAlive(existing.ownerPid)
      ) {
        throw new Error('管理台已有下载、验证或重启任务，请稍候')
      }
    }
  } catch (error) {
    releaseLock()
    throw error
  }
  const job: InternalManagerJob = {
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
    job.candidateRoot = await verifyManagerArchive(archive.bytes, destination, version)
    job.phase = 'ready'
    update(`正式版本 ${version} 已准备完成，等待重启管理台生效`)
    return { ...job }
  } catch (error: any) {
    job.phase = 'failed'
    job.endedAt = new Date().toISOString()
    job.error = String(error?.message ?? '管理台更新失败')
    update(`更新失败：${job.error}`)
    return { ...job }
  } finally {
    releaseLock()
  }
}
