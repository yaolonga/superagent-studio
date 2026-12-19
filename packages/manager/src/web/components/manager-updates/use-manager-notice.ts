import type { UpdateTargetState } from '@shared/types'
import type { ManagerUpdateStatus } from '@shared/updates/manager'
import { useEffect, useState } from 'react'
import { client } from '../../api/client'
import { selectManagerUpdateNotice } from './update-notice'

export function useManagerNotice() {
  const [manager, setManager] = useState<UpdateTargetState | null>(null)
  const [status, setStatus] = useState<ManagerUpdateStatus | null>(null)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    let stopped = false
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 30_000)
    // 两个请求独立返回，已有更新任务无需等待远程版本检测。
    void client
      .managerUpdateStatus(controller.signal)
      .then((next) => {
        if (!stopped) setStatus(next)
      })
      .catch(() => {})
    void client
      .managerUpdateCheck(false, controller.signal)
      .then((next) => {
        if (!stopped) setManager(next)
      })
      .catch(() => {})
    return () => {
      stopped = true
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [])

  return {
    notice: dismissed ? null : selectManagerUpdateNotice(manager, status),
    dismiss: () => setDismissed(true),
  }
}
