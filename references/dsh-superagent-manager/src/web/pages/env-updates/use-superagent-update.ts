import type { SuperagentApplyResult, SuperagentUpdateState, UpdatesResponse } from '@shared/types'
import { useRef, useState } from 'react'
import { client } from '../../api/client'

interface Options {
  superagent?: SuperagentUpdateState
  blocked: boolean
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
  onToast: (message: string, error?: boolean) => void
  onUpdatesLoaded: (updates: UpdatesResponse) => void
  onMarkPendingRestart: (names: string[], reason: string) => void
}

export function useSuperagentUpdate({
  superagent,
  blocked,
  onConfirm,
  onToast,
  onUpdatesLoaded,
  onMarkPendingRestart,
}: Options) {
  const [busy, setBusy] = useState(false)
  const claimed = useRef(false)
  const execute = async (
    title: string,
    message: string,
    confirmLabel: string,
    action: () => Promise<SuperagentApplyResult>,
    rollback = false,
  ) => {
    if (claimed.current || blocked) return
    claimed.current = true
    setBusy(true)
    try {
      if (!(await onConfirm({ title, message, confirmLabel, danger: rollback }))) return
      onToast(`${title}…`)
      const result = await action()
      if (!result.ok) {
        onToast(result.error || `${rollback ? '回滚' : '更新'}失败`, true)
        return
      }
      if (result.needRestart && result.runningProfiles.length) {
        onMarkPendingRestart(
          result.runningProfiles,
          `DSH SuperAgent 插件已${rollback ? '回滚' : '更新'}到 ${result.to}`,
        )
      }
      const successMessage =
        `DSH SuperAgent 插件已${rollback ? '回滚' : '更新'}到 ${result.to}` +
        (result.runningProfiles.length ? '，请按需手动重启相关 profile 生效' : '')
      onToast(result.error ? `${successMessage}；注意：${result.error}` : successMessage)
      try {
        onUpdatesLoaded(await client.updates(true))
      } catch (cause: any) {
        onToast(`操作已完成，重新检测版本失败：${cause.message}`, true)
      }
    } catch (cause: any) {
      onToast(cause.message, true)
    } finally {
      claimed.current = false
      setBusy(false)
    }
  }

  const apply = (tag?: string) => {
    const target = tag || superagent?.latest?.tag
    if (!target) return
    return execute(
      `更新 DSH SuperAgent 插件到 ${target}`,
      '将下载该 Release 的预构建包，校验 SHA256 和 DSH 版本兼容性，并按需准备依赖，无需在本机编译。更新失败会恢复旧版本，成功后请按需重启相关 profile。',
      '开始更新',
      () => client.applySuperagentUpdate(target),
    )
  }

  const pull = () => {
    const branch = superagent?.branch || 'master'
    return execute(
      `从源码分支 ${branch} 拉取并构建 DSH SuperAgent`,
      `将从 ${superagent?.repo || 'origin'} 的 ${branch} 分支拉取最新源码、校验 DSH 版本兼容性并按需安装依赖与构建。构建失败会自动回滚，完成后不会自动重启正在运行的 profile。`,
      '拉取并构建',
      () => client.pullSuperagentSource(branch),
    )
  }

  const rollback = () => {
    const previous = superagent?.previousTag || superagent?.previousCommit?.slice(0, 7)
    if (!previous) return
    return execute(
      `回滚 DSH SuperAgent 插件到 ${previous}`,
      '将把 bundles/dsh-superagent 恢复到更新前的版本，不会自动重启正在运行的 profile。',
      '回滚',
      () => client.rollbackSuperagent(),
      true,
    )
  }

  return { busy, apply, pull, rollback }
}
