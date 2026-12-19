import { posix } from 'node:path'
import { PATHS, run } from '../../../infra/exec.js'
import type { LifecycleIdentity, ProfileServiceResult, RecoveryServiceState } from './types.js'

type Target = Pick<LifecycleIdentity, 'profile' | 'port'>
const controlEnv = {
  HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '', ALL_PROXY: '', all_proxy: '',
  NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
}
const controlBusy = 'Another dsh-superagent control operation is in progress.'

// 其他 Manager 或 CLI 仍可能持有脚本锁。只有明确未取得锁时才能重试，避免对同一进程重复发送 SIGINT。
async function control(target: Target, action: 'stop' | 'status', timeout: number, retryLock: boolean) {
  const script = posix.join(PATHS.root, 'bundles', 'dsh-superagent', 'scripts', 'dsh-superagent')
  const args = [script, '--profile', target.profile, '--url', `http://127.0.0.1:${target.port}`, action]
  const invoke = () => run('python3', args, timeout, controlEnv)
  const deadline = Date.now() + 3_000
  let result = await invoke()
  if (retryLock) {
    for (const delay of [250, 500, 750, 1_000]) {
      if (result.code !== 1 || result.stderr.trim() !== controlBusy || Date.now() + delay > deadline) break
      await new Promise(resolve => setTimeout(resolve, delay))
      result = await invoke()
    }
  }
  return result
}

export async function profileServiceState(identity: Target, timeout = 15_000, retryLock = false): Promise<RecoveryServiceState> {
  const result = await control(identity, 'status', timeout, retryLock)
  // status 的 1/2/3 分别可以表示停止、组件异常、等待配置，都仍返回有效进程信息。
  let value: unknown
  try { value = JSON.parse(result.stdout) }
  catch { throw new Error(`读取 ${identity.profile} 服务状态失败，控制脚本忙或返回格式不正确`) }
  const state = value as { pids?: unknown; manually_stopped?: unknown; url?: unknown; setup?: unknown }
  if (typeof result.code !== 'number' || ![0, 1, 2, 3].includes(result.code) ||
    !Array.isArray(state?.pids) || state.pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0) ||
    (state.pids.length === 0 && result.code !== 1) ||
    (state.url !== undefined && state.url !== `http://127.0.0.1:${identity.port}`) ||
    typeof state.manually_stopped !== 'boolean') throw new Error('服务状态缺少有效进程信息')
  const service: RecoveryServiceState = { pids: state.pids as number[], manuallyStopped: state.manually_stopped }
  if (state.setup || result.code === 3) service.attention = 'setup'
  else if (result.code === 2) service.attention = 'component'
  return service
}

/** 当前已在此 Profile 的停止或删除队列中，直接复查脚本，不能向同一队列再次提交。 */
export async function stopProfileService(target: Target): Promise<ProfileServiceResult> {
  const result = await control(target, 'stop', 6 * 60_000, true)
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').slice(-4000)
  const failed = (reason: string): ProfileServiceResult => ({
    action: 'stop', ok: false, verified: false, output,
    error: `停止 ${target.profile} 未确认，${reason}${!result.ok && output ? `。${output.trim()}` : ''}`,
  })
  try {
    const state = await profileServiceState(target, 5_000, true)
    if (state.pids.length) return failed(`服务进程仍存活（PID ${state.pids.join(', ')}）`)
    if (!state.manuallyStopped) return failed('服务进程已退出，但未检测到手动停止标记，请重试停止')
    return { action: 'stop', ok: true, verified: true, state: 'stopped', output }
  } catch (error) {
    return failed(error instanceof Error ? error.message : '无法读取服务进程状态')
  }
}
