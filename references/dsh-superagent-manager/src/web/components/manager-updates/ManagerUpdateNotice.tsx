import { useEffect, useRef } from 'react'
import { Icon } from '../Icons'
import { useManagerNotice } from './use-manager-notice'
import './notice.css'

const phaseLabels = {
  downloading: '正在下载新版本',
  verifying: '正在校验新版本',
  ready: '新版本已准备，等待应用',
  restarting: '正在重启并验证新版本',
  done: '更新已完成',
  failed: '更新失败',
  'rolled-back': '已恢复旧版本',
}

export function ManagerUpdateNotice({
  suspended,
  onOpen,
}: {
  suspended: boolean
  onOpen: () => void
}) {
  const { notice, dismiss } = useManagerNotice()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const laterRef = useRef<HTMLButtonElement>(null)
  const visible = Boolean(notice) && !suspended

  useEffect(() => {
    const dialog = dialogRef.current
    if (!visible || !dialog) return
    dialog.showModal()
    laterRef.current?.focus()
    return () => dialog.close()
  }, [visible])

  if (!notice || !visible) return null
  const release = notice.kind === 'release' ? notice.release : null

  return (
    <dialog
      ref={dialogRef}
      className="modal-card manager-update-notice"
      aria-labelledby="manager-update-notice-title"
      aria-describedby="manager-update-notice-description"
      onCancel={(event) => {
        event.preventDefault()
        dismiss()
      }}
    >
      <div className="modal-head">
        <span className="manager-update-notice-icon">
          <Icon name="refresh" size={20} />
        </span>
        <h2 id="manager-update-notice-title">
          {notice.kind === 'pending' ? '管理台有待完成的更新' : '发现管理台新版本'}
        </h2>
        <button type="button" className="icon-btn" aria-label="关闭更新提示" onClick={dismiss}>
          ✕
        </button>
      </div>
      <div className="modal-body">
        <p id="manager-update-notice-description" className="muted">
          {notice.kind === 'pending'
            ? `${phaseLabels[notice.job.phase]}，可以前往更新页查看进度和后续操作。`
            : '新版本已发布，可以前往更新页查看详情并升级。'}
        </p>
        <div className="manager-update-notice-versions">
          <div>
            <span className="muted">当前运行</span>
            <strong className="mono">v{notice.currentVersion.replace(/^v/, '')}</strong>
          </div>
          <span className="muted" aria-hidden="true">
            →
          </span>
          <div>
            <span className="muted">{notice.kind === 'pending' ? '更新目标' : '最新版本'}</span>
            <strong className="mono">v{notice.version.replace(/^v/, '')}</strong>
          </div>
        </div>
        {release ? (
          <section aria-label="本次更新说明" className="manager-update-notice-release">
            <div className="row">
              <strong>{release.name || release.tag}</strong>
              {release.publishedAt && Number.isFinite(Date.parse(release.publishedAt)) ? (
                <time className="muted" dateTime={release.publishedAt}>
                  {new Date(release.publishedAt).toLocaleDateString('zh-CN')}
                </time>
              ) : null}
            </div>
            <pre>{release.body || '该版本未填写更新说明，可在更新页查看发布详情。'}</pre>
          </section>
        ) : null}
        <p className="muted manager-update-notice-hint">稍后可从“环境 → 版本与更新”继续操作。</p>
      </div>
      <div className="modal-foot">
        <button ref={laterRef} type="button" onClick={dismiss}>
          稍后
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => {
            dismiss()
            onOpen()
          }}
        >
          {notice.kind === 'pending' ? '查看更新进度' : '前往更新'}
        </button>
      </div>
    </dialog>
  )
}
