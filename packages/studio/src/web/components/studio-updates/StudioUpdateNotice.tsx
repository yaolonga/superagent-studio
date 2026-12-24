import { useEffect, useMemo, useRef, useState } from 'react'
import {
  groupChangelogEntries,
  parseReleaseNotes,
  type ChangelogCategory,
} from '../../pages/env-updates/changelog-parser'
import { formatStudioVersion } from '../../studio-version'
import { Icon } from '../Icons'
import { useStudioNotice } from './use-studio-notice'
import './notice.css'

export function StudioUpdateNotice({
  suspended,
  onOpen,
}: {
  suspended: boolean
  onOpen: () => void
}) {
  const { studio, notice } = useStudioNotice()
  const visibleNotice = !suspended ? notice : null
  const [open, setOpen] = useState(false)
  const [activeCategory, setActiveCategory] = useState<'all' | ChangelogCategory>('all')
  const dialogRef = useRef<HTMLDialogElement>(null)

  const targetRelease = visibleNotice?.kind === 'release' ? visibleNotice.release : studio?.latest ?? null

  const parsed = useMemo(
    () => parseReleaseNotes(targetRelease?.body || '', targetRelease?.tag ? formatStudioVersion(targetRelease.tag) : undefined),
    [targetRelease?.body, targetRelease?.tag],
  )
  const groups = useMemo(() => groupChangelogEntries(parsed.entries), [parsed.entries])
  const totalCount = parsed.entries.length
  const visibleGroups = activeCategory === 'all' ? groups : groups.filter((group) => group.category === activeCategory)

  useEffect(() => {
    if (!visibleNotice && open) setOpen(false)
  }, [visibleNotice, open])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open && visibleNotice && !dialog.open) {
      setActiveCategory('all')
      dialog.showModal()
    } else if ((!open || !visibleNotice) && dialog.open) {
      dialog.close()
    }
  }, [open, visibleNotice])

  if (!visibleNotice) return null

  if (visibleNotice.kind === 'restore-needed') {
    const count = visibleNotice.job.restoreFailures?.length || visibleNotice.job.restoreProfiles?.length || 0
    return (
      <button
        type="button"
        className="studio-header-update has-update pending"
        aria-label={`有 ${count} 个项目在更新后待恢复，点击前往处理`}
        title={`有 ${count} 个项目待恢复`}
        onClick={onOpen}
      >
        <Icon name="refresh" size={14} />
        <span>恢复项目 {count}</span>
      </button>
    )
  }

  const isPending = visibleNotice.kind === 'pending'
  const targetVersion = formatStudioVersion(visibleNotice.version)
  const label = `更新 ${targetVersion}`

  return (
    <>
      <button
        type="button"
        className={`studio-header-update has-update${isPending ? ' pending' : ''}`}
        aria-label={
          isPending
            ? `有待完成的 Studio 更新，目标 ${targetVersion}`
            : `发现 Studio 新版本 ${targetVersion}，点击查看更新内容`
        }
        title={label}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Icon name="arrowUp" size={15} />
        <span>
          {isPending ? '应用更新' : '更新'}
          <span className="studio-header-update-version"> {targetVersion}</span>
        </span>
      </button>

      <dialog
        ref={dialogRef}
        className="modal-card studio-update-modal"
        aria-labelledby="studio-update-modal-title"
        onCancel={(event) => {
          event.preventDefault()
          setOpen(false)
        }}
        onClick={(event) => {
          if (event.target === dialogRef.current) setOpen(false)
        }}
      >
        <header className="studio-update-modal-head">
          <div>
            <h2 id="studio-update-modal-title">更新到 {targetVersion}</h2>
            <p>自 {formatStudioVersion(visibleNotice.currentVersion)} 以来的更新内容</p>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭更新说明" onClick={() => setOpen(false)}>
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="studio-update-modal-body">
          {groups.length > 0 ? (
            <>
              <nav className="studio-update-nav" aria-label="更新分类">
                <button
                  type="button"
                  aria-pressed={activeCategory === 'all'}
                  onClick={() => setActiveCategory('all')}
                >
                  <span>全部</span>
                  <b>{totalCount}</b>
                </button>
                {groups.map((group) => (
                  <button
                    key={group.category}
                    type="button"
                    aria-pressed={activeCategory === group.category}
                    onClick={() => setActiveCategory(group.category)}
                  >
                    <span>{group.label}</span>
                    <b>{group.count}</b>
                  </button>
                ))}
              </nav>
              <div className="studio-update-content">
                {visibleGroups.map((group) => (
                  <section key={group.category} className="studio-update-group">
                    <h3>{group.label}</h3>
                    {group.modules.map((mod) => (
                      <div key={mod.module} className="studio-update-module">
                        <h4>{mod.module}</h4>
                        <ul>
                          {mod.items.map((item, idx) => (
                            <li key={`${item.category}-${mod.module}-${idx}`}>
                              <span>{item.text}</span>
                              {item.version ? <small>{item.version}</small> : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </section>
                ))}
              </div>
            </>
          ) : (
            <div className="studio-update-empty">
              <p>
                {parsed.hasOnlyCompareLink
                  ? '该版本未附带具体文字说明，可前往 GitHub 查看变更对比。'
                  : studio?.error || '当前暂无可展示的更新说明。'}
              </p>
              {parsed.compareUrl || targetRelease?.url ? (
                <a
                  className="btn sm"
                  href={parsed.compareUrl || targetRelease?.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Icon name="external" size={14} />
                  在 GitHub 查看变更
                </a>
              ) : null}
            </div>
          )}
        </div>

        <footer className="studio-update-modal-foot">
          {targetRelease?.url ? (
            <a className="studio-update-link" href={targetRelease.url} target="_blank" rel="noreferrer">
              GitHub Release <Icon name="external" size={12} />
            </a>
          ) : <span />}
          <div className="row" style={{ gap: 8 }}>
            <button type="button" onClick={() => setOpen(false)}>
              稍后
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                setOpen(false)
                onOpen()
              }}
            >
              {isPending ? '查看更新进度' : '前往更新'}
            </button>
          </div>
        </footer>
      </dialog>
    </>
  )
}
