import { useEffect, useState } from 'react'
import { Icon } from './Icons'

export interface DialogRequest {
  kind: 'confirm' | 'text'
  title: string
  message: string
  placeholder?: string
  confirmLabel?: string
  danger?: boolean
  resolve: (result: any) => void
}

export function DialogModal({
  dialog,
  onClose,
}: { dialog: DialogRequest | null; onClose: (result: any) => void }) {
  const [value, setValue] = useState('')

  useEffect(() => {
    setValue('')
  }, [dialog])

  useEffect(() => {
    if (!dialog) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose(dialog.kind === 'text' ? null : false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dialog, onClose])

  if (!dialog) return null

  const submit = () => {
    if (dialog.kind === 'text') {
      const trimmed = value.trim()
      if (!trimmed) return
      onClose(trimmed)
    } else {
      onClose(true)
    }
  }

  return (
    <div className="modal open" id="dialog">
      <div className="modal-card" style={{ width: 'min(460px, calc(100vw - 40px))' }}>
        <div className="modal-head">
          <h2>{dialog.title}</h2>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="icon-btn"
            title="关闭"
            aria-label="关闭"
            onClick={() => onClose(dialog.kind === 'text' ? null : false)}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="modal-body">
          <p className="muted" style={{ margin: 0, overflowWrap: 'anywhere' }}>
            {dialog.message}
          </p>
          {dialog.kind === 'text' ? (
            <input
              autoFocus
              value={value}
              placeholder={dialog.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submit()
              }}
            />
          ) : null}
        </div>
        <div className="modal-foot">
          <button type="button" onClick={() => onClose(dialog.kind === 'text' ? null : false)}>
            取消
          </button>
          <button type="button" className={dialog.danger ? 'danger' : 'primary'} onClick={submit}>
            {dialog.confirmLabel ?? '确认'}
          </button>
        </div>
      </div>
    </div>
  )
}
