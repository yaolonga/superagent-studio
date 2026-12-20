import { useEffect, useRef } from 'react'
import { formatStudioVersion } from '../../studio-version'
import { Icon } from '../Icons'
import { useStudioNotice } from './use-studio-notice'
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

export function StudioUpdateNotice({
  suspended,
  onOpen,
}: {
  suspended: boolean
  onOpen: () => void
}) {
  const { notice, dismiss } = useStudioNotice()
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
      className="modal-card studio-update-notice"
      aria-labelledby="studio-update-notice-title"
      aria-describedby="studio-update-notice-description"
      onCancel={(event) => {
        event.preventDefault()
        dismiss()
      }}
    >
      <div className="modal-head">
        <span className="studio-update-notice-icon">
          <Icon name="refresh" size={20} />
        </span>
        <h2 id="studio-update-notice-title">
          {notice.kind === 'pending' ? 'Studio有待完成的更新' : '发现Studio新版本'}
        </h2>
        <button type="button" className="icon-btn" aria-label="关闭更新提示" onClick={dismiss}>
          ✕
        </button>
      </div>
      <div className="modal-body">
        <p id="studio-update-notice-description" className="muted">
          {notice.kind === 'pending'
            ? `${phaseLabels[notice.job.phase]}，可以前往更新页查看进度和后续操作。`
            : '新版本已发布，可以前往更新页查看详情并升级。'}
        </p>
        <div className="studio-update-notice-versions">
          <div>
            <span className="muted">当前运行</span>
            <strong className="mono">{formatStudioVersion(notice.currentVersion)}</strong>
          </div>
          <span className="muted" aria-hidden="true">
            →
          </span>
          <div>
            <span className="muted">{notice.kind === 'pending' ? '更新目标' : '最新版本'}</span>
            <strong className="mono">{formatStudioVersion(notice.version)}</strong>
          </div>
        </div>
        {release ? (
          <section aria-label="本次更新说明" className="studio-update-notice-release">
            <div className="row">
              <strong>{release.name || formatStudioVersion(release.tag)}</strong>
              {release.publishedAt && Number.isFinite(Date.parse(release.publishedAt)) ? (
                <time className="muted" dateTime={release.publishedAt}>
                  {new Date(release.publishedAt).toLocaleDateString('zh-CN')}
                </time>
              ) : null}
            </div>
            <pre>{release.body || '该版本未填写更新说明，可在更新页查看发布详情。'}</pre>
          </section>
        ) : null}
        <p className="muted studio-update-notice-hint">稍后可从“环境 → 版本与更新”继续操作。</p>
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
