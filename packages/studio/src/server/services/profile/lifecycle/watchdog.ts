import { randomUUID } from 'node:crypto'
import { PROFILE_WATCHDOG_LABELS, type ProfileHealth, type ProfileWatchdogState } from '../../../../shared/types.js'
import type { LifecycleIdentity, LifecycleRecord, RecoveryServiceState } from './types.js'
import type { createWatchdogStore, Observation } from './watchdog-store.js'

const POLL_MS = 30_000
const FIRST_PASS_GRACE_MS = 120_000
const STALE_MS = 90_000
const PATROL_GRACE_MS = 90_000
const CLOCK_SKEW_TOLERANCE_MS = 5_000
const STABLE_MS = 10 * 60_000
const RETRY_MS = [30_000, 120_000]
// 覆盖脚本的 6 分钟上限、就绪检查和状态脚本。Manager 若中途退出，后继进程等待租约过期。
const START_LEASE_MS = 10 * 60_000

export interface WatchdogDependencies {
  now(): number
  signal: AbortSignal
  store: Pick<ReturnType<typeof createWatchdogStore>, 'read' | 'save'>
  current(record: LifecycleRecord): boolean
  markStopped(record: LifecycleRecord): void
  status(identity: LifecycleIdentity): Promise<RecoveryServiceState>
  health(port: number): Promise<ProfileHealth>
  occupied(port: number): boolean
  recover(record: LifecycleRecord): Promise<unknown>
  log(message: string): void
}

function initial(record: LifecycleRecord, now: number): Observation {
  return {
    identity: record.identity, revision: record.revision, generation: 0, pid: null, firstSeenAt: now,
    patrolEnabledAt: null, healthySince: null,
    status: {
      state: 'starting', checkedAt: now, lastPassAt: null, attempts: 0, nextAttemptAt: null,
      incident: null, lastRecovery: null,
    },
  }
}

/** 工单巡检比主循环慢。只有已启用且主循环仍有新鲜心跳时才判断巡检是否超期。 */
function patrolState(row: Observation, health: ProfileHealth, now: number): ProfileWatchdogState | undefined {
  const patrol = health.watchdog
  const incident = row.status.incident?.cause === 'patrolStalled' ? row.status.incident : null
  if (!patrol?.intervalMinutes) {
    row.patrolEnabledAt = null
    // 停用或切回旧插件后不再判断这类故障，也不能据此记为已恢复。
    if (incident) row.status.incident = null
    return
  }
  if (row.patrolEnabledAt === null || row.patrolEnabledAt > now) row.patrolEnabledAt = now
  const at = Date.parse(patrol.lastPatrolAt ?? '')
  const last = Number.isSafeInteger(at) && at > 0 && at <= now + CLOCK_SKEW_TOLERANCE_MS ? Math.min(at, now) : 0
  const since = Math.max(row.firstSeenAt, row.patrolEnabledAt, last)
  if (now - since >= patrol.intervalMinutes * 60_000 + PATROL_GRACE_MS) return 'patrolStalled'
  // 重启或恢复业务时的宽限期不代表已经巡检成功。插件只返回本进程的巡检记录。
  if (incident && last <= incident.openedAt) {
    row.healthySince = null
    return 'verifying'
  }
}

function liveState(row: Observation, health: ProfileHealth, now: number): ProfileWatchdogState {
  const status = row.status
  const pass = Date.parse(health.lastPassAt ?? '')
  const previous = status.lastPassAt
  const future = Number.isSafeInteger(pass) && pass > now + CLOCK_SKEW_TOLERANCE_MS
  const valid = Number.isSafeInteger(pass) && pass > 0 && pass <= now + CLOCK_SKEW_TOLERANCE_MS
  const effectivePass = valid ? Math.min(pass, now) : NaN
  const advanced = valid && (previous === null || effectivePass > previous)
  if (advanced) status.lastPassAt = effectivePass
  if (health.setup || health.paused || health.state === 'paused') {
    row.patrolEnabledAt = null
    return health.setup ? 'setup' : 'paused'
  }
  if (health.componentErrors?.length) {
    row.patrolEnabledAt = null
    return 'component'
  }
  if (health.state !== 'ready') return 'unavailable'
  if (future) return 'clockSkew'
  if (!valid) return now - row.firstSeenAt < FIRST_PASS_GRACE_MS ? 'starting' : 'missingHeartbeat'
  if (now - effectivePass >= STALE_MS) return 'stalled'
  const patrol = patrolState(row, health, now)
  if (patrol) return patrol
  // 回退或重复的时间不能充当下一次巡检的基准，避免历史心跳往返重放造成假恢复。
  if (!advanced) {
    row.healthySince = null
    return 'verifying'
  }
  // Manager 离线期间无法证明服务持续健康。长时间未检查或时钟回拨后重新计时。
  const gap = now - status.checkedAt
  if (row.healthySince === null || gap < 0 || gap >= STALE_MS) {
    row.healthySince = now
    if (status.incident) return 'verifying'
  }
  return 'healthy'
}

/** 单个 Profile 的一次探测。只有明确退出可进入原有恢复流程，其他状态仅记录并继续复查。 */
export async function watchProfile(record: LifecycleRecord, deps: WatchdogDependencies) {
  const { identity } = record
  const current = () => !deps.signal.aborted && record.desired === 'running' && deps.current(record)
  if (!current()) return
  const row = deps.store.read(record) ?? initial(record, deps.now())
  const status = row.status
  if (status.state === 'recovering' && (status.nextAttemptAt ?? 0) > deps.now()) return

  const save = (state: ProfileWatchdogState) => {
    if (!current()) return false
    const now = deps.now()
    const changed = status.state !== state || !row.generation
    if (row.patrolEnabledAt !== null && row.patrolEnabledAt > now) row.patrolEnabledAt = null
    status.state = state
    status.checkedAt = now
    if (state !== 'healthy' && state !== 'verifying') row.healthySince = null
    if (state === 'healthy') {
      if (status.incident) status.lastRecovery = { ...status.incident, recoveredAt: now }
      status.incident = null
      // 故障恢复与重启次数复位独立，短暂上线的进程仍受原有退避和次数限制。
      if (row.healthySince !== null && now - row.healthySince >= STABLE_MS) {
        status.attempts = 0
        status.nextAttemptAt = null
      }
    } else if (!['starting', 'verifying', 'paused'].includes(state)) {
      status.incident ??= { id: randomUUID(), cause: state, openedAt: now }
    }
    if (!deps.store.save(row)) return false
    row.generation++
    if (changed) deps.log(`${identity.profile} ${PROFILE_WATCHDOG_LABELS[state]}${status.incident ? ` (${status.incident.id})` : ''}`)
    return true
  }

  const inspect = async (): Promise<ProfileWatchdogState | 'exited' | undefined> => {
    try {
      const service = await deps.status(identity)
      if (!current()) return
      if (service.manuallyStopped) {
        deps.markStopped(record)
        return
      }
      if (service.pids.length > 1) return 'conflict'
      const pid = service.pids[0] ?? null
      if (row.pid !== pid) {
        row.pid = pid
        row.firstSeenAt = deps.now()
        row.patrolEnabledAt = null
        // 退出后保留最近一次成功调度，切换 PID 则重新收集两次心跳才算恢复。
        row.healthySince = null
      }
      if (service.attention) {
        row.patrolEnabledAt = null
        return service.attention
      }
      if (pid === null) return deps.occupied(identity.port) ? 'conflict' : 'exited'
      const health = await deps.health(identity.port)
      return liveState(row, health, deps.now())
    } catch { return 'unavailable' }
  }

  const observation = await inspect()
  if (!observation || !current()) return
  if (observation !== 'exited') {
    save(observation)
    return
  }
  if (status.attempts > RETRY_MS.length) {
    status.nextAttemptAt = null
    save('exhausted')
    return
  }
  if ((status.nextAttemptAt ?? 0) > deps.now()) {
    save('backoff')
    return
  }
  // 先在持久化锁内争取启动权并扣减次数。即使进程此刻退出，另一 Manager 也不会立即重复启动。
  status.attempts++
  status.nextAttemptAt = deps.now() + START_LEASE_MS
  if (!save('recovering') || !current()) return
  try { await deps.recover(record) }
  catch { /* 脚本报错后仍可能有活进程，以复查证据为准。 */ }
  if (!current()) return
  const checked = await inspect()
  if (!checked || !current()) return
  const delay = RETRY_MS[status.attempts - 1]
  status.nextAttemptAt = delay !== undefined ? deps.now() + delay : null
  if (checked === 'exited') {
    save(delay !== undefined ? 'backoff' : 'exhausted')
  } else {
    save(checked)
  }
}

/** 每个 Profile 分别防重入。某个慢启动不延迟其他 Profile 的下一次探测。 */
export function startProfileWatchdog(records: () => LifecycleRecord[], deps: WatchdogDependencies) {
  const active = new Set<string>()
  const tick = () => {
    if (deps.signal.aborted) return
    try {
      for (const record of records()) {
        const name = record.identity.profile
        if (record.desired !== 'running' || active.has(name)) continue
        active.add(name)
        void watchProfile(record, deps).catch(() => deps.log(`${name} 无法完成巡检，请检查生命周期记录和守护状态文件`))
          .finally(() => active.delete(name))
      }
    } catch { deps.log('无法读取生命周期记录，已暂停自动恢复') }
  }
  if (deps.signal.aborted) return
  const timer = setInterval(tick, POLL_MS)
  timer.unref()
  deps.signal.addEventListener('abort', () => clearInterval(timer), { once: true })
  tick()
}
