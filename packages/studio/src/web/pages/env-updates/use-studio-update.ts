import { isProfileUp } from '@shared/types'
import type { StudioUpdateJob, StudioUpdateStatus } from '@shared/updates/studio'
import { useCallback, useEffect, useRef, useState } from 'react'
import { formatStudioVersion, normalizeStudioVersion } from '../../studio-version'
import { client } from '../../api/client'

type Confirm = (opts: { title: string; message: string; confirmLabel?: string }) => Promise<boolean>
const active = (job: StudioUpdateJob | null | undefined) =>
  Boolean(job && ['downloading', 'verifying', 'ready', 'restarting'].includes(job.phase))
const polling = (job: StudioUpdateJob | null | undefined) =>
  Boolean(active(job) || job?.restoreState === 'pending' || job?.restoreState === 'restoring')
const version = normalizeStudioVersion
const RECONNECT_MS = 120_000

export function useStudioUpdate({
  sourceKey,
  onConfirm,
  onToast,
  onVersionLoaded,
}: {
  sourceKey: string
  onConfirm: Confirm
  onToast: (message: string, error?: boolean) => void
  onVersionLoaded: (version: string) => void
}) {
  const [status, setStatus] = useState<StudioUpdateStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [awaitingAcceptance, setAwaitingAcceptance] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [disconnected, setDisconnected] = useState(false)
  const [timedOut, setTimedOut] = useState(false)
  const [revision, setRevision] = useState(0)
  const current = useRef(status)
  const alive = useRef(false)
  const mutating = useRef(false)
  const sequence = useRef(0)
  const disconnectedSince = useRef<number | null>(null)
  const observed = useRef(new Set<string>())
  const completed = useRef(new Set<string>())
  const pendingRequest = useRef<{ tag: string; previousJobId: string | null } | null>(null)
  const callbacks = useRef({ onConfirm, onToast, onVersionLoaded })
  callbacks.current = { onConfirm, onToast, onVersionLoaded }
  current.current = status

  const refresh = useCallback(() => {
    sequence.current++
    disconnectedSince.current = null
    setLoading(true)
    setTimedOut(false)
    setRevision((value) => value + 1)
  }, [])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      sequence.current++
    }
  }, [])

  useEffect(() => {
    let stopped = false
    let timer: number | undefined
    let controller: AbortController | undefined
    let requestTimer: number | undefined
    const poll = async () => {
      const request = ++sequence.current
      controller = new AbortController()
      requestTimer = window.setTimeout(() => controller?.abort(), 8000)
      let keepPolling = false
      try {
        const next = await client.studioUpdateStatus(controller.signal)
        if (stopped || request !== sequence.current) return
        current.current = next
        setStatus(next)
        setLoading(false)
        setError(null)
        setDisconnected(false)
        setTimedOut(false)
        disconnectedSince.current = null
        callbacks.current.onVersionLoaded(next.currentVersion)
        const job = next.job
        const pending = pendingRequest.current
        if (pending) {
          // POST 可能已被接收却未返回；新任务甚至可能已经重启完成。
          if (
            job &&
            version(job.to) === version(pending.tag) &&
            (job.id !== pending.previousJobId || active(job))
          ) {
            observed.current.add(job.id)
          }
          pendingRequest.current = null
          setAwaitingAcceptance(false)
        }
        keepPolling = polling(job)
        if (job && active(job)) observed.current.add(job.id)
        if (job && !active(job) && observed.current.has(job.id) && !completed.current.has(job.id)) {
          if (job.restoreState === 'pending' || job.restoreState === 'restoring') {
            keepPolling = true
          } else {
            completed.current.add(job.id)
            if (job.phase === 'done' && version(next.currentVersion) === version(job.to)) {
              if (job.restoreState === 'partial') {
                callbacks.current.onToast(
                  `Studio已更新到 ${job.to}，但有 ${job.restoreFailures?.length ?? 0} 个项目未能自动恢复，请查看并重试`,
                  true,
                )
              } else {
                callbacks.current.onToast(`Studio已更新到 ${job.to}，正在刷新页面`)
                timer = window.setTimeout(() => window.location.reload(), 1000)
                return
              }
            } else {
              callbacks.current.onToast(
                job.phase === 'rolled-back'
                  ? `新版启动失败，已恢复Studio ${next.currentVersion}${job.restoreState === 'partial' ? '，部分项目需手动重试恢复' : '，请查看更新日志'}`
                  : job.error ||
                      (job.phase === 'done'
                        ? '更新记录已完成，但运行版本不一致，请检查后重试'
                        : 'Studio更新失败，请查看日志'),
                true,
              )
            }
          }
        }
      } catch (cause: any) {
        if (stopped || request !== sequence.current) return
        setLoading(false)
        if (active(current.current?.job) || pendingRequest.current) {
          disconnectedSince.current ??= Date.now()
          const expired = Date.now() - disconnectedSince.current >= RECONNECT_MS
          setDisconnected(true)
          setTimedOut(expired)
          setError(expired ? '两分钟内未能重新连接Studio，请检查进程或使用手动命令后重新连接。' : null)
          keepPolling = !expired
        } else {
          setError(cause.message || '读取Studio更新状态失败')
        }
      } finally {
        window.clearTimeout(requestTimer)
        if (!stopped && keepPolling) timer = window.setTimeout(poll, 1200)
      }
    }
    void poll()
    return () => {
      stopped = true
      sequence.current++
      controller?.abort()
      window.clearTimeout(timer)
      window.clearTimeout(requestTimer)
    }
  }, [revision, sourceKey])

  const apply = async (tag: string) => {
    if (mutating.current || active(current.current?.job) || !current.current?.installation.canUpdate) return
    mutating.current = true
    setSubmitting(true)
    try {
      const canRestart = current.current.installation.canRestart
      let runningNames: string[] = []
      try {
        const snapshot = await client.overview()
        runningNames = snapshot.profiles
          .filter((profile) => !profile.orphan && (profile.desired === 'running' || isProfileUp(profile.health.state)))
          .map((profile) => profile.alias || profile.name)
      } catch {
        // 无法预读项目列表时仍允许按严格模式提交，由服务端最终拦截或校验。
      }
      const stopAndRestore = runningNames.length > 0
      const listPreview =
        runningNames.length > 6
          ? `${runningNames.slice(0, 6).join('、')} 等 ${runningNames.length} 个项目`
          : runningNames.join('、')
      const message = stopAndRestore
        ? canRestart
          ? `将先下载并校验正式包，确认无误后自动暂停运行中的 ${runningNames.length} 个项目（${listPreview}），由启动器完成切换并自动恢复启动。失败并安全回滚时也会尝试恢复原项目。`
          : `将先下载并校验正式包，确认无误后自动暂停运行中的 ${runningNames.length} 个项目（${listPreview}）；当前启动方式需按页面命令手动安装并重启 Studio。`
        : canRestart
          ? '当前没有运行中的项目。将下载正式包、校验并由启动器重启 Studio；只有新版本启动验证通过后才会切换，失败时自动恢复旧版。'
          : '当前没有运行中的项目。将下载并校验正式包；当前启动方式需按页面命令手动安装并重启 Studio，新版本启动失败时恢复旧版。'
      const yes = await callbacks.current.onConfirm({
        title: `更新Studio到 ${formatStudioVersion(tag)}`,
        message,
        confirmLabel: stopAndRestore ? '暂停项目并更新' : canRestart ? '更新并重启Studio' : '下载正式版本',
      })
      if (!yes || !alive.current) return
      sequence.current++
      setError(null)
      pendingRequest.current = { tag, previousJobId: current.current?.job?.id || null }
      setAwaitingAcceptance(true)
      const job = await client.applyStudioUpdate(tag, stopAndRestore)
      if (!alive.current) return
      sequence.current++
      pendingRequest.current = null
      setAwaitingAcceptance(false)
      observed.current.add(job.id)
      setStatus((previous) => (previous ? { ...previous, job } : previous))
      callbacks.current.onToast(`已开始更新Studio到 ${job.to}`)
      refresh()
    } catch (cause: any) {
      if (alive.current) {
        setError(cause.message || '启动Studio更新失败')
        callbacks.current.onToast(cause.message || '启动Studio更新失败', true)
        // 请求断开不等于服务端未接受，先回读任务，再允许重试。
        refresh()
      }
    } finally {
      mutating.current = false
      if (alive.current) setSubmitting(false)
    }
  }

  const restart = async () => {
    const latest = current.current
    if (mutating.current || !latest?.installation.canRestart || latest.job?.phase !== 'ready') return
    mutating.current = true
    setSubmitting(true)
    try {
      sequence.current++
      observed.current.add(latest.job.id)
      await client.restartStudioUpdate(latest.job.id)
      if (alive.current) {
        setStatus((previous) =>
          previous?.job ? { ...previous, job: { ...previous.job, phase: 'restarting' } } : previous,
        )
      }
    } catch (cause: any) {
      // 重启期间连接可先于响应关闭，统一通过状态与运行版本确认结果。
      if (alive.current) callbacks.current.onToast(`重启请求尚未确认，正在回读状态：${cause.message}`, true)
    } finally {
      mutating.current = false
      if (alive.current) {
        setSubmitting(false)
        refresh()
      }
    }
  }

  const retryRestore = async () => {
    if (mutating.current || active(current.current?.job) || current.current?.job?.restoreState !== 'partial') return
    mutating.current = true
    setSubmitting(true)
    try {
      const job = await client.retryStudioRestore()
      if (!alive.current) return
      setStatus((previous) => (previous ? { ...previous, job } : previous))
      callbacks.current.onToast('已开始重新恢复暂停的项目')
      refresh()
    } catch (cause: any) {
      if (alive.current) callbacks.current.onToast(cause.message || '重试恢复项目失败', true)
    } finally {
      mutating.current = false
      if (alive.current) setSubmitting(false)
    }
  }

  return {
    status,
    loading,
    busy: submitting || awaitingAcceptance || polling(status?.job),
    submitting,
    error,
    disconnected,
    timedOut,
    refresh,
    apply,
    restart,
    retryRestore,
  }
}
