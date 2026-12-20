import { sameIdentity, type createProfileLifecycleStore } from './store.js'
import type { LifecycleIdentity, ProfileServiceOrigin, ProfileServiceResult, RecoveryServiceState } from './types.js'

export interface ProfileServiceOptions {
  origin?: ProfileServiceOrigin
  revision?: number
  signal?: AbortSignal
}

interface ControllerDependencies {
  store: ReturnType<typeof createProfileLifecycleStore>
  identity(name: string): LifecycleIdentity
  invoke(name: string, action: string, respectStop: boolean): Promise<ProfileServiceResult>
}

/** 同一项目的进程操作串行执行，用户意图在入队前持久化。 */
export function createProfileLifecycleController(deps: ControllerDependencies) {
  const pending = new Map<string, Promise<unknown>>()
  const removing = new Set<string>()
  const enqueue = <T>(name: string, action: () => Promise<T>): Promise<T> => {
    const task = (pending.get(name) ?? Promise.resolve()).catch(() => {}).then(action)
    pending.set(name, task)
    void task.finally(() => { if (pending.get(name) === task) pending.delete(name) }).catch(() => {})
    return task
  }
  const skipped = (action: string): ProfileServiceResult => ({
    action, ok: true, skipped: true, output: '项目运行意图已变化，跳过过期操作',
  })
  const isCurrent = (identity: LifecycleIdentity) => sameIdentity(deps.identity(identity.profile), identity)

  const execute = async (name: string, action: string, options: ProfileServiceOptions = {}) => {
    if (!['start', 'stop', 'restart', 'status'].includes(action)) throw new Error('unknown action')
    if (removing.has(name)) throw new Error('项目正在删除，请稍后重试')
    if (action === 'status') return enqueue(name, () => deps.invoke(name, action, false))
    const identity = deps.identity(name)
    const origin = options.origin ?? 'maintenance'
    const before = deps.store.read(identity)
    const operation = origin === 'user'
      ? deps.store.begin(identity, action === 'stop' ? 'stopped' : 'running')
      : before
    return enqueue(name, async () => {
      if (options.signal?.aborted) return skipped(action)
      if (!isCurrent(identity)) return skipped(action)
      const current = deps.store.read(identity)
      if (action !== 'stop') {
        if (origin === 'user' && current?.revision !== operation?.revision) return skipped(action)
        if (origin === 'recovery' && (
          current?.desired !== 'running' ||
          (options.revision !== undefined && current.revision !== options.revision)
        )) return skipped(action)
        if (origin === 'maintenance' && current?.desired === 'stopped') {
          return skipped(action)
        }
      }
      const revision = operation?.revision
      try {
        const result = await deps.invoke(name, action, origin === 'recovery')
        if (origin !== 'maintenance' && revision !== undefined && !result.skipped) {
          if (result.ok && result.verified !== false) {
            deps.store.complete(identity, revision, action === 'stop' ? 'stopped' : 'running')
          } else {
            deps.store.recordError(identity, revision, result.error || `${action} 执行失败`)
          }
        }
        return result
      } catch (error) {
        if (origin !== 'maintenance' && revision !== undefined) {
          deps.store.recordError(identity, revision, String((error as Error).message ?? error))
        }
        throw error
      }
    })
  }

  const remove = async <T>(name: string, action: () => Promise<T>, options?: { allowIncomplete?: boolean }): Promise<T> => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) throw new Error('非法的 Profile 名')
    if (removing.has(name)) throw new Error('项目正在删除，请稍后重试')
    let identity: LifecycleIdentity | null = null
    try { identity = deps.identity(name) }
    catch (error) { if (!options?.allowIncomplete) throw error }
    const previous = identity ?? deps.store.list().find(record => record.identity.profile === name)?.identity
    if (previous) deps.store.begin(previous, 'stopped')
    removing.add(name)
    try {
      return await enqueue(name, async () => {
        if (identity && !isCurrent(identity)) throw new Error('项目实例已变化，请重新确认删除')
        const result = await action()
        deps.store.remove(name)
        return result
      })
    } finally { removing.delete(name) }
  }

  const rememberRunning = (name: string) => {
    if (removing.has(name)) return
    const identity = deps.identity(name)
    // 创建完成时不能覆盖创建期间用户已经提交的停止请求。
    if (!deps.store.read(identity)) deps.store.begin(identity, 'running')
  }
  const isBusy = (name: string) => pending.has(name) || removing.has(name)
  // status 同样持有脚本的排他锁。仅让单次进程查询入队，释放后才允许后续恢复进入 execute。
  const inspect = async (identity: LifecycleIdentity, probe: () => Promise<RecoveryServiceState>) => {
    const name = identity.profile
    if (isBusy(name)) throw new Error('项目正在执行服务操作，暂缓检查')
    return enqueue(name, async () => {
      if (removing.has(name) || !isCurrent(identity)) throw new Error('项目实例已变化，取消检查')
      return probe()
    })
  }
  return { execute, remove, rememberRunning, isBusy, inspect }
}
