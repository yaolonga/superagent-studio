import type { ManagerUpdateJob, ManagerUpdateStatus } from '@shared/updates/manager'
import { useCallback, useEffect, useRef, useState } from 'react'
import { client } from '../../api/client'

type Confirm = (opts: { title: string; message: string; confirmLabel?: string }) => Promise<boolean>
const active = (job: ManagerUpdateJob | null | undefined) =>
  Boolean(job && ['downloading', 'verifying', 'ready', 'restarting'].includes(job.phase))
const version = (value: string) => value.replace(/^v/i, '')
const RECONNECT_MS = 120_000

export function useManagerUpdate({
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
  const [status, setStatus] = useState<ManagerUpdateStatus | null>(null)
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
        const next = await client.managerUpdateStatus(controller.signal)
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
        keepPolling = active(job)
        if (job && active(job)) observed.current.add(job.id)
        if (job && !active(job) && observed.current.has(job.id) && !completed.current.has(job.id)) {
          completed.current.add(job.id)
          if (job.phase === 'done' && version(next.currentVersion) === version(job.to)) {
            callbacks.current.onToast(`管理台已更新到 ${job.to}，正在刷新页面`)
            timer = window.setTimeout(() => window.location.reload(), 1000)
            return
          }
          callbacks.current.onToast(
            job.phase === 'rolled-back'
              ? `新版启动失败，已恢复管理台 ${next.currentVersion}，请查看更新日志`
              : job.error ||
                  (job.phase === 'done'
                    ? '更新记录已完成，但运行版本不一致，请检查后重试'
                    : '管理台更新失败，请查看日志'),
            true,
          )
        }
      } catch (cause: any) {
        if (stopped || request !== sequence.current) return
        setLoading(false)
        if (active(current.current?.job) || pendingRequest.current) {
          disconnectedSince.current ??= Date.now()
          const expired = Date.now() - disconnectedSince.current >= RECONNECT_MS
          setDisconnected(true)
          setTimedOut(expired)
          setError(expired ? '两分钟内未能重新连接管理台，请检查进程或使用手动命令后重新连接。' : null)
          keepPolling = !expired
        } else {
          setError(cause.message || '读取管理台更新状态失败')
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
      const yes = await callbacks.current.onConfirm({
        title: `更新管理台到 ${tag}`,
        message: canRestart
          ? '将下载该正式 Release 的构建包并校验，完成后重启管理台。页面会短暂断开并自动恢复；新版启动失败时恢复旧版。运行中的项目保持当前状态。'
          : '将下载并校验该正式 Release 的构建包。当前启动方式无法自动重启，下载完成后请按页面命令重新启动管理台。运行中的项目保持当前状态。',
        confirmLabel: canRestart ? '更新并重启管理台' : '下载正式版本',
      })
      if (!yes || !alive.current) return
      sequence.current++
      setError(null)
      pendingRequest.current = { tag, previousJobId: current.current?.job?.id || null }
      setAwaitingAcceptance(true)
      const job = await client.applyManagerUpdate(tag)
      if (!alive.current) return
      sequence.current++
      pendingRequest.current = null
      setAwaitingAcceptance(false)
      observed.current.add(job.id)
      setStatus((previous) => (previous ? { ...previous, job } : previous))
      callbacks.current.onToast(`已开始更新管理台到 ${job.to}`)
      refresh()
    } catch (cause: any) {
      if (alive.current) {
        setError(cause.message || '启动管理台更新失败')
        callbacks.current.onToast(cause.message || '启动管理台更新失败', true)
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
      await client.restartManagerUpdate(latest.job.id)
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

  return {
    status,
    loading,
    busy: submitting || awaitingAcceptance || active(status?.job),
    submitting,
    error,
    disconnected,
    timedOut,
    refresh,
    apply,
    restart,
  }
}
