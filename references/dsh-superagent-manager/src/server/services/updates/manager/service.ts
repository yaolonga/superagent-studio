import { randomUUID } from 'node:crypto'
import type { ManagerUpdateJob, ManagerUpdateStatus } from '../../../../shared/updates/manager.js'
import { PATHS, getProxyConfig } from '../../../infra/exec.js'
import { managerUpdateSelection } from '../../updates.js'
import { compareSemver } from '../semver.js'
import { describeManagerInstallation, readManagerContext, type ManagerCommandTarget } from './context.js'
import { installManagerRelease } from './install.js'
import { createManagerStore, isManagerProcessAlive, type InternalManagerJob } from './store.js'

let preparation: Promise<void> | null = null
let assertIdle: () => void = () => {}

export function configureManagerUpdateGuard(guard: () => void) {
  assertIdle = guard
}
const context = () => readManagerContext({ runtimeRoot: PATHS.root })
const publicJob = (job: InternalManagerJob | null): ManagerUpdateJob | null =>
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
  const store = createManagerStore(context().storeDir)
  const job = store.readJob()
  if (
    job &&
    ['downloading', 'verifying', 'restarting'].includes(job.phase) &&
    !isManagerProcessAlive(job.ownerPid)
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

export function managerUpdateInProgress(): boolean {
  if (preparation) return true
  const job = recoverInterruptedJob()
  return Boolean(
    job &&
      (['downloading', 'verifying', 'restarting'].includes(job.phase) ||
        (job.phase === 'ready' && context().supervised)),
  )
}

export function readManagerUpdateStatus(): ManagerUpdateStatus {
  const ctx = context()
  const selection = managerUpdateSelection()
  const job = recoverInterruptedJob()
  const pendingTarget: ManagerCommandTarget | null = job?.tag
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
    installation: describeManagerInstallation(ctx, target ?? undefined),
    job: publicJob(job),
  }
}

export function requestManagerRestart(id: string): void {
  assertIdle()
  const ctx = context()
  if (!ctx.supervised || !process.send)
    throw new Error('当前启动方式不支持自动重启，请用原 CLI 启动命令重启管理台')
  const store = createManagerStore(ctx.storeDir)
  const job = store.readJob()
  if (!job || job.id !== id || job.phase !== 'ready' || !job.candidateRoot)
    throw new Error('没有可重启应用的管理台更新')
  process.send({ type: 'manager-update-restart', id }, (error) => {
    if (error)
      store.writeJob({
        ...job,
        phase: 'failed',
        endedAt: new Date().toISOString(),
        error: '管理台启动器连接已断开',
      })
  })
}

export function startManagerUpdate(requestedTag?: string): ManagerUpdateJob {
  const ctx = context()
  const selection = managerUpdateSelection()
  const tag = (requestedTag ?? selection.tag ?? '').trim()
  if (!/^v?\d+\.\d+\.\d+$/.test(tag)) throw new Error('请选择可用的正式 Release 版本')
  if (compareSemver(tag, ctx.version) < 0) throw new Error('管理台更新不支持降级，请选择当前或较新的正式版本')
  const store = createManagerStore(ctx.storeDir)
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
    throw new Error('管理台已有待完成的更新，请先完成当前任务')
  }
  assertIdle()
  if (!describeManagerInstallation(ctx).canUpdate) throw new Error('当前安装缺少完整管理台 CLI')
  const initial: InternalManagerJob = {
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
  const installing = installManagerRelease({
    repo: selection.repo,
    tag,
    currentVersion: ctx.version,
    storeDir: ctx.storeDir,
    proxy: getProxyConfig().effective ?? undefined,
    jobId: initial.id,
  })
  // 安装器在首个 await 前原子取得锁并落任务。锁冲突不能覆盖其他进程的任务记录。
  const started = store.readJob()
  if (!started || started.id !== initial.id) {
    void installing.catch(() => {})
    throw new Error('另一个管理台进程正在更新，请等待当前任务完成')
  }
  preparation = installing
    .then((job) => {
      if (job.phase === 'ready' && ctx.supervised) {
        try {
          requestManagerRestart(job.id)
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
