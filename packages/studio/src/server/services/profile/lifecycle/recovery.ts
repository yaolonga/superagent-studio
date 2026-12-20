import type { createProfileLifecycleStore } from './store.js'
import type {
  LifecycleIdentity,
  LifecycleRecord,
  ProfileServiceResult,
  RecoveryServiceState,
} from './types.js'

export interface ProfileRecoveryDependencies {
  identities(): LifecycleIdentity[]
  store: Pick<ReturnType<typeof createProfileLifecycleStore>, 'read' | 'complete' | 'recordError'>
  status(identity: LifecycleIdentity): Promise<RecoveryServiceState>
  isPortListening(port: number): boolean
  start(identity: LifecycleIdentity): Promise<ProfileServiceResult>
  signal?: AbortSignal
  log?(message: string): void
}

export interface ProfileRecoverySummary {
  started: string[]
  alreadyRunning: string[]
  skipped: { name: string; reason: string }[]
  failed: { name: string; error: string }[]
}

function sameIdentity(left: LifecycleIdentity, right: LifecycleIdentity): boolean {
  return left.profile === right.profile
    && left.runtimeRoot === right.runtimeRoot
    && left.projectCreatedAt === right.projectCreatedAt
    && left.stateDir === right.stateDir
    && left.port === right.port
}

function isCurrentRunning(
  record: LifecycleRecord | null | undefined,
  identity: LifecycleIdentity,
  revision: number,
): boolean {
  return Boolean(record && sameIdentity(record.identity, identity)
    && record.desired === 'running' && record.revision === revision)
}

function readableState(state: RecoveryServiceState): boolean {
  return Boolean(state && Array.isArray(state.pids)
    && state.pids.every((pid) => Number.isSafeInteger(pid) && pid > 0)
    && typeof state.manuallyStopped === 'boolean')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 只恢复明确记录为 running 的当前身份，不从旧进程或管理 API 推断启动意图。 */
export async function recoverProfilesOnStartup(
  deps: ProfileRecoveryDependencies,
): Promise<ProfileRecoverySummary> {
  const summary: ProfileRecoverySummary = {
    started: [], alreadyRunning: [], skipped: [], failed: [],
  }
  const log = (message: string) => {
    try { deps.log?.(message) } catch { /* 日志异常不改变恢复结果。 */ }
  }
  const skip = (name: string, reason: string) => {
    summary.skipped.push({ name, reason })
    log(`[Profile 恢复] ${name}：${reason}`)
  }
  const fail = (name: string, error: unknown) => {
    const message = errorMessage(error)
    summary.failed.push({ name, error: message })
    log(`[Profile 恢复] ${name}：${message}`)
  }

  for (const identity of deps.identities()) {
    const name = identity.profile
    if (deps.signal?.aborted) {
      skip(name, 'SuperAgent Studio 正在关闭，已取消恢复')
      continue
    }

    let record: LifecycleRecord | null | undefined
    try {
      record = deps.store.read(identity)
      if (!record || !sameIdentity(record.identity, identity)) {
        skip(name, '当前 Profile 没有明确的运行意图，保持原状态')
        continue
      }
      if (record.desired !== 'running') {
        skip(name, 'Profile 已明确停止')
        continue
      }
    } catch (error) {
      fail(name, `无法读取运行意图，已跳过恢复：${errorMessage(error)}`)
      continue
    }

    let state: RecoveryServiceState
    try {
      state = await deps.status(identity)
      if (!readableState(state)) throw new Error('服务状态格式无效')
    } catch (error) {
      fail(name, `无法确认进程状态，已跳过恢复：${errorMessage(error)}`)
      continue
    }
    if (deps.signal?.aborted) {
      skip(name, 'SuperAgent Studio 正在关闭，已取消恢复')
      continue
    }

    try {
      // status 可能等待脚本；其间的停止、删除或重建必须使本次恢复失效。
      if (!isCurrentRunning(deps.store.read(identity), identity, record.revision)) {
        skip(name, 'Profile 运行意图已变化，已跳过恢复')
        continue
      }
      if (state.manuallyStopped) {
        deps.store.complete(identity, record.revision, 'stopped')
        skip(name, '检测到手动停止标记，保持停止')
        continue
      }
      if (state.pids.length > 0) {
        summary.alreadyRunning.push(name)
        log(`[Profile 恢复] ${name}：进程仍在运行，无需重新启动`)
        continue
      }
      if (state.attention) {
        skip(name, '服务报告配置或组件异常，等待人工处理')
        continue
      }
      if (deps.isPortListening(identity.port)) {
        skip(name, `端口 ${identity.port} 已被占用，未启动 Profile`)
        continue
      }
      if (deps.signal?.aborted) {
        skip(name, 'SuperAgent Studio 正在关闭，已取消恢复')
        continue
      }
      // 同步端口探测也可能触发新操作；调用排队启动前最后一次校验 revision。
      if (!isCurrentRunning(deps.store.read(identity), identity, record.revision)) {
        skip(name, 'Profile 运行意图已变化，已跳过恢复')
        continue
      }
    } catch (error) {
      fail(name, `恢复前检查失败，已跳过恢复：${errorMessage(error)}`)
      continue
    }

    try {
      const result = await deps.start(identity)
      if (result.skipped) {
        skip(name, result.output || result.error || '启动被当前生命周期状态拦截')
        continue
      }
      if (!result.ok || result.verified === false) {
        throw new Error(result.error || result.output || 'Profile 启动失败')
      }
      // complete 是 CAS；排队启动若已创建新 revision，不覆盖它的结果。
      deps.store.complete(identity, record.revision, 'running')
      summary.started.push(name)
      log(`[Profile 恢复] ${name}：已恢复启动`)
    } catch (error) {
      let message = errorMessage(error)
      try {
        deps.store.recordError(identity, record.revision, message)
      } catch (storeError) {
        message += `；保存恢复错误失败：${errorMessage(storeError)}`
      }
      fail(name, message)
    }
  }
  return summary
}
