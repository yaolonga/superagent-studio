import type { UpdateTargetState } from '@shared/types'
import type { StudioUpdateStatus } from '@shared/updates/studio'
import { useEffect, useState } from 'react'
import { client } from '../../api/client'
import { selectStudioUpdateNotice } from './update-notice'

export function useStudioNotice() {
  const [studio, setStudio] = useState<UpdateTargetState | null>(null)
  const [status, setStatus] = useState<StudioUpdateStatus | null>(null)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    let stopped = false
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 30_000)
    // 两个请求独立返回，已有更新任务无需等待远程版本检测。
    void client
      .studioUpdateStatus(controller.signal)
      .then((next) => {
        if (!stopped) setStatus(next)
      })
      .catch(() => {})
    void client
      .studioUpdateCheck(false, controller.signal)
      .then((next) => {
        if (!stopped) setStudio(next)
      })
      .catch(() => {})
    return () => {
      stopped = true
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [])

  return {
    notice: dismissed ? null : selectStudioUpdateNotice(studio, status),
    dismiss: () => setDismissed(true),
  }
}
