import { randomUUID } from 'node:crypto'
import type { StudioUpdateJob, StudioUpdateStatus } from '../../../../shared/updates/studio.js'
import { PATHS, getProxyConfig } from '../../../infra/exec.js'
import { studioUpdateSelection } from '../../updates.js'
import { compareSemver } from '../semver.js'
import { describeStudioInstallation, readStudioContext, type StudioCommandTarget } from './context.js'
import { installStudioRelease } from './install.js'
import { validateStudioTarget } from './download.js'
import { createStudioStore, isStudioProcessAlive, type InternalStudioJob } from './store.js'

let preparation: Promise<void> | null = null
let assertIdle: () => void = () => {}

export function configureStudioUpdateGuard(guard: () => void) {
  assertIdle = guard
}
const context = () => readStudioContext({ runtimeRoot: PATHS.root })
const publicJob = (job: InternalStudioJob | null): StudioUpdateJob | null =>
  job && {
    id: job.id,
    phase: job.phase,
    from: job.from,
    to: job.to,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    log: job.log,
    error: job.error,
  }

function recoverInterruptedJob() {
  const store = createStudioStore(context().storeDir)
  const job = store.readJob()
  if (
    job &&
    ['downloading', 'verifying', 'restarting'].includes(job.phase) &&
    !isStudioProcessAlive(job.ownerPid)
  ) {
    const unlock = store.acquireLock(job.id)
    try {
      const latest = store.readJob()
      if (latest?.id === job.id && latest.phase !== 'ready') {
        store.writeJob({
          ...latest,
          phase: 'failed',
          endedAt: new Date().toISOString(),
          error: '上次更新进程已退出，可重新更新',
        })
      }
    } finally {
      unlock()
    }
  }
  return store.readJob()
}

export function studioUpdateInProgress(): boolean {
  if (preparation) return true
  const job = recoverInterruptedJob()
  return Boolean(
    job &&
      (['downloading', 'verifying', 'restarting'].includes(job.phase) ||
        (job.phase === 'ready' && context().supervised)),
  )
}

export function readStudioUpdateStatus(): StudioUpdateStatus {
  const ctx = context()
  const selection = studioUpdateSelection()
  const job = recoverInterruptedJob()
  const pendingTarget: StudioCommandTarget | null = job?.tag
    ? job.source === 'npm' && job.registry
      ? { source: 'npm', registry: job.registry, tag: job.tag }
      : { repo: job.repo, tag: job.tag }
    : null
  const target =
    job && ['downloading', 'verifying', 'ready', 'restarting'].includes(job.phase)
      ? pendingTarget
      : selection.tag
        ? { repo: selection.repo, tag: selection.tag }
        : pendingTarget
  return {
    currentVersion: ctx.version,
    installation: describeStudioInstallation(ctx, target ?? undefined),
    job: publicJob(job),
  }
}

export function requestStudioRestart(id: string): void {
  const ctx = context()
  const installation = describeStudioInstallation(ctx)
  if (installation.kind === 'source') throw new Error(installation.reason ?? '源码安装不支持Studio正式自更新')
  assertIdle()
  if (!ctx.supervised || !process.send)
    throw new Error('当前启动方式不支持自动重启，请用原 CLI 启动命令重启Studio')
  const store = createStudioStore(ctx.storeDir)
  const job = store.readJob()
  if (!job || job.id !== id || job.phase !== 'ready' || !job.candidateRoot)
    throw new Error('没有可重启应用的Studio更新')
  process.send({ type: 'studio-update-restart', id }, (error) => {
    if (error)
      store.writeJob({
        ...job,
        phase: 'failed',
        endedAt: new Date().toISOString(),
        error: 'Studio启动器连接已断开',
      })
  })
}

export function startStudioUpdate(requestedTag?: string): StudioUpdateJob {
  const ctx = context()
  const installation = describeStudioInstallation(ctx)
  if (!installation.canUpdate) throw new Error(installation.reason ?? '当前安装缺少完整Studio CLI')
  const selection = studioUpdateSelection()
  const tag = (requestedTag ?? selection.tag ?? '').trim()
  if (!tag) throw new Error('请选择可用的正式 Release 版本')
  const version = validateStudioTarget(selection.repo, tag)
  if (compareSemver(version, ctx.version) < 0) throw new Error('Studio更新不支持降级，请选择当前或较新的正式版本')
  const store = createStudioStore(ctx.storeDir)
  const existing = recoverInterruptedJob()
  if (
    preparation ||
    (existing && ['downloading', 'verifying', 'ready', 'restarting'].includes(existing.phase))
  ) {
    if (
      existing &&
      existing.source !== 'npm' &&
      existing.to.replace(/^v/, '') === tag.replace(/^v/, '') &&
      existing.repo === selection.repo
    ) {
      return publicJob(existing)!
    }
    throw new Error('Studio已有待完成的更新，请先完成当前任务')
  }
  assertIdle()
  const initial: InternalStudioJob = {
    id: randomUUID(),
    phase: 'downloading',
    from: ctx.version,
    to: tag,
    repo: selection.repo,
    tag,
    startedAt: new Date().toISOString(),
    endedAt: null,
    log: '正在读取正式 Release 构建包。',
    error: null,
    ownerPid: process.pid,
  }
  const installing = installStudioRelease({
    repo: selection.repo,
    tag,
    currentVersion: ctx.version,
    storeDir: ctx.storeDir,
    proxy: getProxyConfig().effective ?? undefined,
    jobId: initial.id,
    bundleContext: ctx,
  })
  // 安装器在首个 await 前原子取得锁并落任务。锁冲突不能覆盖其他进程的任务记录。
  const started = store.readJob()
  if (!started || started.id !== initial.id) {
    void installing.catch(() => {})
    throw new Error('另一个Studio进程正在更新，请等待当前任务完成')
  }
  preparation = installing
    .then((job) => {
      if (job.phase === 'ready' && ctx.supervised) {
        try {
          requestStudioRestart(job.id)
        } catch (error: any) {
          store.writeJob({ ...job, log: `${job.log}\n${error.message}`, error: error.message })
        }
      }
    })
    .catch((error: any) => {
      if (store.readJob()?.id === initial.id) {
        store.writeJob({
          ...initial,
          phase: 'failed',
          endedAt: new Date().toISOString(),
          error: String(error?.message ?? error),
        })
      }
    })
    .finally(() => {
      preparation = null
    })
  return publicJob(started)!
}
