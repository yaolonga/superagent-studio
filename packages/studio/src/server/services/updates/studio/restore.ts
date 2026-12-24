import type { StudioUpdateRestoreFailure, StudioUpdateRestoreState } from '../../../../shared/updates/studio.js'
import type { LifecycleRecord } from '../../profile/lifecycle/types.js'
import type { InternalStudioJob } from './store.js'

export interface ProfileSnapshot {
  profilesToStop: string[]
  blockedStopped: string[]
}

export interface ProfileControlResult {
  ok: boolean
  verified?: boolean
  skipped?: boolean
  error?: string
}

/** 仅快照需要停服且更新后应恢复的运行中项目；原本已停止的项目绝不误启动。 */
export function snapshotRunningProfiles(
  records: readonly Pick<LifecycleRecord, 'identity' | 'desired' | 'lastError'>[],
  activeProfiles: Iterable<string> = [],
): ProfileSnapshot {
  const active = new Set(activeProfiles)
  const toStop = new Set<string>(active)
  const blocked = new Set<string>()
  for (const record of records) {
    const name = record.identity.profile
    if (record.desired === 'running' || active.has(name)) {
      toStop.add(name)
    } else if (record.lastError) {
      blocked.add(name)
    }
  }
  return {
    profilesToStop: [...toStop].sort(),
    blockedStopped: [...blocked].sort(),
  }
}

/** 顺序优雅停止项目；任意项目停服失败立刻中止，避免继续扩大中断范围。 */
export async function stopProfilesForUpdate(
  names: readonly string[],
  stopOne: (name: string) => Promise<ProfileControlResult>,
): Promise<
  | { ok: true; stopped: string[] }
  | { ok: false; stopped: string[]; failed: StudioUpdateRestoreFailure }
> {
  const stopped: string[] = []
  for (const name of names) {
    let result: ProfileControlResult
    try {
      result = await stopOne(name)
    } catch (error: any) {
      return { ok: false, stopped, failed: { name, error: String(error?.message ?? error) } }
    }
    if (!result.ok || result.verified === false) {
      return {
        ok: false,
        stopped,
        failed: { name, error: result.error || '未能确认项目已停止' },
      }
    }
    stopped.push(name)
  }
  return { ok: true, stopped }
}

/** 受控并发恢复此前暂停的项目，记录部分失败供界面一键重试。 */
export async function restoreProfilesAfterUpdate(
  names: readonly string[],
  startOne: (name: string) => Promise<ProfileControlResult>,
  concurrency = 2,
): Promise<{ state: Extract<StudioUpdateRestoreState, 'done' | 'partial'>; failures: StudioUpdateRestoreFailure[] }> {
  const unique = [...new Set(names)]
  const failures: StudioUpdateRestoreFailure[] = []
  let cursor = 0
  const workerCount = Math.max(1, Math.min(concurrency, unique.length))
  const runWorker = async () => {
    while (cursor < unique.length) {
      const name = unique[cursor++]!
      try {
        const result = await startOne(name)
        if (!result.ok || result.verified === false) {
          failures.push({ name, error: result.error || '未能确认项目已启动' })
        }
      } catch (error: any) {
        failures.push({ name, error: String(error?.message ?? error) })
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  failures.sort((left, right) => left.name.localeCompare(right.name))
  return { state: failures.length ? 'partial' : 'done', failures }
}

export function canRetryStudioRestore(job: InternalStudioJob | null): boolean {
  if (!job?.restoreProfiles?.length || job.restoreState !== 'partial') return false
  if (['downloading', 'verifying', 'ready', 'restarting'].includes(job.phase)) return false
  if (job.error?.includes('跨过提交点')) return false
  return true
}

export function classifyPendingRestore(
  job: InternalStudioJob | null,
  isAlive: (pid: number) => boolean,
): 'start' | 'stale' | 'none' {
  if (!job?.restoreProfiles?.length) return 'none'
  if (job.phase !== 'done' && job.phase !== 'rolled-back') return 'none'
  if (job.restoreState === 'pending') return 'start'
  if (job.restoreState === 'restoring' && !isAlive(job.restoreOwnerPid ?? 0)) return 'stale'
  return 'none'
}
