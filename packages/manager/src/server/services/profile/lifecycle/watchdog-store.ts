import { PROFILE_WATCHDOG_LABELS, type ProfileWatchdogStatus } from '../../../../shared/types.js'
import { assertIdentity, createAtomicProfileFile, sameIdentity, type ProfileLifecycleStoreOptions } from './store.js'
import type { LifecycleIdentity, LifecycleRecord } from './types.js'

export interface Observation {
  identity: LifecycleIdentity
  revision: number
  generation: number
  pid: number | null
  firstSeenAt: number
  patrolEnabledAt: number | null
  healthySince: number | null
  status: ProfileWatchdogStatus
}

interface WatchdogFile {
  version: 1
  profiles: Record<string, Observation>
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const integer = (v: unknown, min = 0) => Number.isSafeInteger(v) && Number(v) >= min
const state = (v: unknown) => typeof v === 'string' && Object.hasOwn(PROFILE_WATCHDOG_LABELS, v)
const incident = (v: unknown, recovered: boolean) => v === null || (object(v) &&
  typeof v.id === 'string' && /^[a-f0-9-]{36}$/.test(v.id) && state(v.cause) && integer(v.openedAt) &&
  (!recovered || integer(v.recoveredAt)) && Object.keys(v).length === (recovered ? 4 : 3))

function validate(value: unknown): WatchdogFile {
  const invalid = () => new Error('守护状态格式不合法，暂停自动恢复')
  if (!object(value) || Object.keys(value).length !== 2 || value.version !== 1 || !object(value.profiles)) throw invalid()
  for (const [name, row] of Object.entries(value.profiles)) {
    if (!object(row) || Object.keys(row).length !== 8) throw invalid()
    assertIdentity(row.identity)
    const v = row.status
    if (row.identity.profile !== name || !integer(row.revision, 1) || !integer(row.generation, 1) ||
      (row.pid !== null && !integer(row.pid, 1)) || !integer(row.firstSeenAt) || !object(v) ||
      Object.keys(v).length !== 7 || !state(v.state) || !integer(v.checkedAt) ||
      (row.patrolEnabledAt !== null && (!integer(row.patrolEnabledAt) || Number(row.patrolEnabledAt) > Number(v.checkedAt))) ||
      (row.healthySince !== null && (!integer(row.healthySince) || Number(row.healthySince) > Number(v.checkedAt))) ||
      (v.lastPassAt !== null && !integer(v.lastPassAt)) || !integer(v.attempts) ||
      (v.nextAttemptAt !== null && !integer(v.nextAttemptAt)) ||
      (v.state === 'recovering' && (v.nextAttemptAt === null || v.attempts === 0)) ||
      !incident(v.incident, false) || !incident(v.lastRecovery, true)) throw invalid()
  }
  return value as unknown as WatchdogFile
}

/** 用户意图 revision 与巡检 generation 分离。写入成功才能启动，不能因 Manager 重启重置预算。 */
export function createWatchdogStore(
  path: string, options: ProfileLifecycleStoreOptions,
  lifecycle: { read(identity: LifecycleIdentity): LifecycleRecord | null },
) {
  const file = createAtomicProfileFile<WatchdogFile>(path, options, validate,
    () => ({ version: 1, profiles: Object.create(null) }))
  const matching = (doc: WatchdogFile, record: LifecycleRecord) => {
    const row = doc.profiles[record.identity.profile]
    return row?.revision === record.revision && sameIdentity(row.identity, record.identity) ? row : undefined
  }
  const read = (record: LifecycleRecord) => matching(file.readDocument(), record)
  const save = (row: Observation): boolean => file.mutate(doc => {
    const current = lifecycle.read(row.identity)
    if (current?.desired !== 'running' || current.revision !== row.revision ||
      (matching(doc, current)?.generation ?? 0) !== row.generation) return { result: false, changed: false }
    const next = { ...row, generation: row.generation + 1 }
    doc.profiles[row.identity.profile] = next
    validate(doc)
    return { result: true, changed: true }
  })
  return { read, save }
}
