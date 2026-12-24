import { randomUUID } from 'node:crypto'
import type { StudioUpdateJob, StudioUpdateStatus } from '../../../../shared/updates/studio.js'
import { PATHS, getProxyConfig } from '../../../infra/exec.js'
import { studioUpdateSelection } from '../../updates.js'
import { compareSemver } from '../semver.js'
import { describeStudioInstallation, readStudioContext, type StudioCommandTarget } from './context.js'
import { installStudioRelease } from './install.js'
import { validateStudioTarget } from './download.js'
import {
  canRetryStudioRestore,
  classifyPendingRestore,
  restoreProfilesAfterUpdate,
  stopProfilesForUpdate,
  type ProfileControlResult,
  type ProfileSnapshot,
} from './restore.js'
import { createStudioStore, isStudioProcessAlive, type InternalStudioJob } from './store.js'

export interface StudioProfileHooks {
  listProfiles: () => Promise<ProfileSnapshot>
  stopProfile: (name: string) => Promise<ProfileControlResult>
  startProfile: (name: string) => Promise<ProfileControlResult>
}

let preparation: Promise<void> | null = null
let restoreTask: Promise<void> | null = null
let assertIdle: () => void = () => {}
let profileHooks: StudioProfileHooks | null = null

export function configureStudioUpdateGuard(guard: () => void) {
  assertIdle = guard
}

export function configureStudioProfileHooks(hooks: StudioProfileHooks) {
  profileHooks = hooks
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
    ...(job.stopAndRestore ? { stopAndRestore: true } : {}),
    ...(job.restoreProfiles?.length ? { restoreProfiles: [...job.restoreProfiles] } : {}),
    ...(job.restoreState ? { restoreState: job.restoreState } : {}),
    ...(job.restoreFailures?.length ? { restoreFailures: job.restoreFailures.map((item) => ({ ...item })) } : {}),
  }

function recoverInterruptedJob() {
  const store = createStudioStore(context().storeDir)
  const job = store.readJob()
  const interruptedPhase =
    job &&
    ['downloading', 'verifying', 'restarting'].includes(job.phase) &&
    !isStudioProcessAlive(job.ownerPid)
  const staleRestore = !restoreTask && classifyPendingRestore(job, isStudioProcessAlive) === 'stale'
  if (job && (interruptedPhase || staleRestore)) {
    const unlock = store.acquireLock(job.id)
    try {
      const latest = store.readJob()
      if (latest?.id === job.id) {
        if (interruptedPhase && latest.phase !== 'ready') {
          store.writeJob({
            ...latest,
            phase: 'failed',
            endedAt: new Date().toISOString(),
            error: '上次更新进程已退出，可重新更新',
          })
        } else if (staleRestore && latest.restoreState === 'restoring') {
          const fallbackFailures = latest.restoreFailures?.length
            ? latest.restoreFailures
            : (latest.restoreProfiles ?? []).map((name) => ({ name, error: '自动恢复过程被中断，请重试' }))
          store.writeJob({
            ...latest,
            restoreState: 'partial',
            restoreFailures: fallbackFailures,
          })
        }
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

async function executeRestore(jobId: string, targets: string[], logPrefix: string) {
  const hooks = profileHooks
  if (!hooks) return
  const store = createStudioStore(context().storeDir)
  const outcome = await restoreProfilesAfterUpdate(targets, hooks.startProfile)
  const latest = store.readJob()
  if (!latest || latest.id !== jobId) return
  const summary = outcome.failures.length
    ? `${logPrefix}完成，但有 ${outcome.failures.length} 个项目未启动：${outcome.failures.map((item) => item.name).join('、')}`
    : `${logPrefix}完成，已启动 ${targets.length} 个项目`
  store.writeJob({
    ...latest,
    restoreState: outcome.state,
    restoreFailures: outcome.failures.length ? outcome.failures : undefined,
    log: `${latest.log}\n${summary}`.slice(-30_000),
  })
}

/** Studio 重启就绪后调用；短暂等待 supervisor 落盘 done/rolled-back 终态再恢复项目。 */
export async function runPendingStudioRestore(options: { waitTimeoutMs?: number; pollMs?: number } = {}): Promise<void> {
  if (!profileHooks || restoreTask) return
  const store = createStudioStore(context().storeDir)
  const waitTimeoutMs = options.waitTimeoutMs ?? 15_000
  const pollMs = options.pollMs ?? 300
  const deadline = Date.now() + waitTimeoutMs
  let job = store.readJob()
  while (job?.restoreState === 'pending' && job.restoreProfiles?.length && job.phase === 'restarting') {
    if (Date.now() >= deadline) return
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    job = store.readJob()
  }
  if (!job || classifyPendingRestore(job, isStudioProcessAlive) !== 'start') return
  const targets = [...(job.restoreProfiles ?? [])]
  if (!targets.length) return
  const claimed: InternalStudioJob = {
    ...job,
    restoreState: 'restoring',
    restoreOwnerPid: process.pid,
    restoreFailures: undefined,
    log: `${job.log}\n正在自动恢复更新前暂停的 ${targets.length} 个项目：${targets.join('、')}`.slice(-30_000),
  }
  store.writeJob(claimed)
  const task = executeRestore(job.id, targets, '自动恢复项目')
    .catch((error: any) => {
      const latest = store.readJob()
      if (latest?.id === job.id) {
        store.writeJob({
          ...latest,
          restoreState: 'partial',
          restoreFailures: targets.map((name) => ({ name, error: String(error?.message ?? error) })),
        })
      }
    })
    .finally(() => {
      restoreTask = null
    })
  restoreTask = task
  await task
}

export function retryStudioRestore(): StudioUpdateJob {
  if (studioUpdateInProgress() || restoreTask) throw new Error('Studio 正在执行更新或恢复任务，请稍候')
  if (!profileHooks) throw new Error('当前环境不支持自动恢复项目')
  const store = createStudioStore(context().storeDir)
  const job = recoverInterruptedJob()
  if (!canRetryStudioRestore(job) || !job) throw new Error('当前没有可重试恢复的项目')
  const targets = job.restoreFailures?.length
    ? job.restoreFailures.map((item) => item.name)
    : [...(job.restoreProfiles ?? [])]
  const claimed: InternalStudioJob = {
    ...job,
    restoreState: 'restoring',
    restoreOwnerPid: process.pid,
    restoreFailures: undefined,
    log: `${job.log}\n正在重试恢复 ${targets.length} 个项目：${targets.join('、')}`.slice(-30_000),
  }
  store.writeJob(claimed)
  restoreTask = executeRestore(job.id, targets, '重试恢复项目')
    .catch((error: any) => {
      const latest = store.readJob()
      if (latest?.id === job.id) {
        store.writeJob({
          ...latest,
          restoreState: 'partial',
          restoreFailures: targets.map((name) => ({ name, error: String(error?.message ?? error) })),
        })
      }
    })
    .finally(() => {
      restoreTask = null
    })
  return publicJob(claimed)!
}

export function startStudioUpdate(
  requestedTag?: string,
  options?: { stopAndRestore?: boolean },
): StudioUpdateJob {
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
  const stopAndRestore = Boolean(options?.stopAndRestore)
  if (stopAndRestore && !profileHooks) throw new Error('当前环境不支持自动停止和恢复项目')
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
    ...(stopAndRestore ? { stopAndRestore: true } : {}),
    ownerPid: process.pid,
  }
  const beforePrepare = stopAndRestore
    ? async (job: InternalStudioJob) => {
        const hooks = profileHooks!
        const snapshot = await hooks.listProfiles()
        if (snapshot.blockedStopped.length) {
          throw new Error(
            `以下已停止项目仍带有异常状态记录，请先检查并清理后再更新：${snapshot.blockedStopped.join('、')}`,
          )
        }
        if (!snapshot.profilesToStop.length) {
          job.log = `${job.log}没有检测到运行中的项目，直接准备更新。\n`.slice(-30_000)
          store.writeJob(job)
          return
        }
        job.stopAndRestore = true
        job.restoreProfiles = snapshot.profilesToStop
        job.restoreState = 'pending'
        job.restoreFailures = undefined
        job.log = `${job.log}正在暂停 ${snapshot.profilesToStop.length} 个运行中项目：${snapshot.profilesToStop.join('、')}\n`.slice(-30_000)
        store.writeJob(job)
        const stopped = await stopProfilesForUpdate(snapshot.profilesToStop, hooks.stopProfile)
        if (!stopped.ok) {
          job.restoreProfiles = stopped.stopped
          job.restoreState = stopped.stopped.length ? 'partial' : undefined
          job.restoreFailures = stopped.stopped.length
            ? stopped.stopped.map((name) => ({ name, error: '因更新中止尚未自动恢复' }))
            : undefined
          store.writeJob(job)
          throw new Error(
            `停止项目 ${stopped.failed.name} 失败，已中止更新：${stopped.failed.error}` +
              (stopped.stopped.length ? `；已暂停项目：${stopped.stopped.join('、')}（可在界面一键恢复）` : ''),
          )
        }
        job.log = `${job.log}已确认暂停 ${stopped.stopped.length} 个项目，开始准备切换运行包。\n`.slice(-30_000)
        store.writeJob(job)
      }
    : undefined
  const installing = installStudioRelease({
    repo: selection.repo,
    tag,
    currentVersion: ctx.version,
    storeDir: ctx.storeDir,
    proxy: getProxyConfig().effective ?? undefined,
    jobId: initial.id,
    bundleContext: ctx,
    beforePrepare,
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
