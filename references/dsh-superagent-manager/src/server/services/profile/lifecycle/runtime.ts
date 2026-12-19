import { posix } from 'node:path'
import { health, listDir, readOverlay, readProject } from '../../../infra/dsh-client.js'
import { PATHS, PROFILES, PROJECTS, isPortListening } from '../../../infra/exec.js'
import { rtChmod, rtExists, rtMkdir, rtReadText, rtWriteText, toHostPath } from '../../../infra/runtime.js'
import { createProfileLifecycleController } from './controller.js'
import { profileServiceState } from './control.js'
import { recoverProfilesOnStartup } from './recovery.js'
import { createProfileLifecycleStore, sameIdentity, type ProfileLifecycleStoreOptions } from './store.js'
import type { LifecycleIdentity, LifecycleRecord, RecoveryServiceState } from './types.js'
import { createWatchdogStore } from './watchdog-store.js'
import { startProfileWatchdog } from './watchdog.js'

export { profileServiceState }

const creatingProfiles = new Set<string>()
export const isProfileCreationPending = (name: string) => creatingProfiles.has(name)

/** 创建脚本直接启停服务，创建期间暂缓用户启停，避免中间身份覆盖停止意图。 */
export async function withProfileCreation<T>(name: string, action: () => Promise<T>): Promise<T> {
  if (creatingProfiles.has(name)) throw new Error('项目正在创建，请完成后再操作')
  creatingProfiles.add(name)
  try { return await action() }
  finally { creatingProfiles.delete(name) }
}

export function profileLifecycleIdentity(name: string): LifecycleIdentity {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) throw new Error('非法的 Profile 名')
  const overlay = readOverlay(name)
  if (!overlay.port) throw new Error('这台设备的 machine 覆盖层里没有端口')
  const projectFile = posix.join(PROJECTS, name, 'project.json')
  // 损坏的元数据不能降级成空身份，防止误恢复另一个同名实例。
  const project = rtExists(projectFile) ? JSON.parse(rtReadText(projectFile)) : readProject(name)
  const stateDir = overlay.stateDir || posix.join(PROJECTS, name, 'state')
  return {
    profile: name,
    runtimeRoot: posix.resolve(PATHS.root),
    projectCreatedAt: typeof project.createdAt === 'string' ? project.createdAt : null,
    stateDir: posix.isAbsolute(stateDir) ? posix.normalize(stateDir)
      : posix.resolve(PATHS.root, 'bundles', 'dsh-superagent', stateDir),
    port: overlay.port,
  }
}

const fileOptions: ProfileLifecycleStoreOptions = {
  toHostPath,
  ensureDir: rtMkdir,
  writeText: (path, text) => rtWriteText(path, text, 0o600),
  applyPermissions: rtChmod,
}
let store: ReturnType<typeof createProfileLifecycleStore> | undefined
export function profileLifecycleStore() {
  return store ??= createProfileLifecycleStore(PATHS.lifecycleFile, fileOptions)
}

let watchdog: ReturnType<typeof createWatchdogStore> | undefined
function watchdogStore() {
  return watchdog ??= createWatchdogStore(posix.join(PATHS.root, 'state', 'profile-watchdog.json'),
    fileOptions, profileLifecycleStore())
}

export function profileWatchdogView(name: string) {
  try {
    const record = profileLifecycleStore().read(profileLifecycleIdentity(name))
    if (!record) return {}
    if (record.desired === 'stopped') return { desired: record.desired, stopUnconfirmed: Boolean(record.lastError) }
    try { return { desired: record.desired, watchdog: watchdogStore().read(record)?.status } }
    catch { return { desired: record.desired, watchdogUnavailable: true } }
  } catch { return { watchdogUnavailable: true } }
}

export function profileLifecycleController(
  invoke: Parameters<typeof createProfileLifecycleController>[0]['invoke'],
) {
  return createProfileLifecycleController({ store: profileLifecycleStore(), identity: profileLifecycleIdentity, invoke })
}

export async function rememberCreatedProfile(name: string, controller: ReturnType<typeof profileLifecycleController>) {
  const identity = profileLifecycleIdentity(name)
  const state = await controller.inspect(identity, () => profileServiceState(identity))
  if (state.pids.length !== 1 || state.manuallyStopped) throw new Error('项目已创建，但服务未运行，未登记自动恢复')
  controller.rememberRunning(name)
}

export async function recoverRuntimeProfiles(
  start: (identity: LifecycleIdentity, revision: number) => ReturnType<ReturnType<typeof profileLifecycleController>['execute']>,
  signal: AbortSignal,
  target?: LifecycleRecord,
  status: (identity: LifecycleIdentity) => Promise<RecoveryServiceState> = profileServiceState,
) {
  const lifecycle = profileLifecycleStore()
  return recoverProfilesOnStartup({
    identities: () => target ? [target.identity] : listDir(PROFILES).filter(entry => entry.isDirectory()).flatMap(entry => {
      try { return [profileLifecycleIdentity(entry.name)] }
      catch (error) {
        console.warn(`[profile-recovery] 跳过无法识别的 Profile ${entry.name}：${error instanceof Error ? error.message : error}`)
        return []
      }
    }),
    store: target ? {
      ...lifecycle,
      read(identity) {
        const row = lifecycle.read(identity)
        return row?.revision === target.revision ? row : null
      },
    } : lifecycle,
    status,
    isPortListening: port => isPortListening(port, true),
    start: async identity => {
      if (!rtExists(posix.join(PROJECTS, identity.profile, 'machine.patch.yml'))) {
        return { action: 'start', ok: true, skipped: true, output: '项目已删除，跳过恢复' }
      }
      const record = profileLifecycleStore().read(identity)
      if (!record || signal.aborted || (target && (target.revision !== record.revision ||
        !sameIdentity(profileLifecycleIdentity(identity.profile), identity)))) {
        return { action: 'start', ok: true, skipped: true }
      }
      const result = await start(identity, record.revision)
      if (!result.ok || result.skipped) return result
      const state = await status(identity)
      if (state.manuallyStopped) return { ...result, skipped: true }
      return state.pids.length === 1 ? { ...result, verified: true } : {
        ...result, ok: false, verified: false, error: '恢复启动后未找到唯一的服务进程',
      }
    },
    signal,
    log: target ? undefined : message => console.log(`[profile-recovery] ${message}`),
  })
}

/** 启动和定时恢复走同一条预算与复核路径，不通过 Hub 进行服务生命周期决策。 */
export function superviseRuntimeProfiles(controller: ReturnType<typeof profileLifecycleController>, signal: AbortSignal) {
  const lifecycle = profileLifecycleStore()
  const status = (identity: LifecycleIdentity) => controller.inspect(identity, () => profileServiceState(identity, 5_000))
  const current = (record: LifecycleRecord) => {
    const name = record.identity.profile
    if (isProfileCreationPending(name) || controller.isBusy(name)) return false
    const latest = lifecycle.read(record.identity)
    return latest?.desired === 'running' && latest.revision === record.revision &&
      rtExists(posix.join(PROFILES, name)) && rtExists(posix.join(PROJECTS, name, 'project.json')) &&
      sameIdentity(record.identity, profileLifecycleIdentity(name))
  }
  return startProfileWatchdog(lifecycle.list, {
    now: Date.now, signal, store: watchdogStore(), current,
    status, health,
    occupied: port => isPortListening(port, true),
    markStopped: record => lifecycle.complete(record.identity, record.revision, 'stopped'),
    recover: record => recoverRuntimeProfiles((identity, revision) =>
      controller.execute(identity.profile, 'start', { origin: 'recovery', revision, signal }), signal, record, status),
    log: message => console.log(`[profile-watchdog] ${message}`),
  })
}
