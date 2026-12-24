import type { ProviderConfig, ProviderModelTestResult } from '@shared/types'
import { useEffect, useId, useRef, useState } from 'react'
import { client } from '../api/client'
import { Dropdown } from '../components/Dropdown'
import { Icon } from '../components/Icons'

export function ProviderModelTestDialog({ provider, initialModel, onClose }: {
  provider: ProviderConfig
  initialModel: string
  onClose: () => void
}) {
  const [model, setModel] = useState(initialModel)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ProviderModelTestResult | null>(null)
  const request = useRef(0)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  const test = async () => {
    const currentRequest = ++request.current
    setBusy(true)
    setResult(null)
    try {
      const response = await client.testProviderModel(provider.name, model)
      if (request.current === currentRequest) setResult(response)
    } catch (error) {
      if (request.current === currentRequest) {
        setResult({
          ok: false,
          model: model.trim(),
          durationMs: 0,
          keySource: provider.keyConfigured ? 'env.local' : 'none',
          message: error instanceof Error ? error.message : '模型测试请求失败。',
        })
      }
    } finally {
      if (request.current === currentRequest) setBusy(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="modal-card studio-model-test-dialog"
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
    >
      <header className="modal-head">
        <div>
          <h2 id={`${id}-title`}>测试模型可用性</h2>
          <small className="muted">{provider.displayName || provider.name}</small>
        </div>
        <span className="spacer" />
        <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </header>
      <div className="modal-body">
        <div className="field">
          <label htmlFor={`${id}-model`}>模型 ID</label>
          <Dropdown
            editable
            id={`${id}-model`}
            value={model}
            maxLength={200}
            disabled={busy}
            options={provider.models.map((value) => ({ value, label: value }))}
            placeholder="输入要测试的模型 ID"
            onChange={(value) => {
              setModel(value)
              setResult(null)
            }}
          />
        </div>
        <p className="muted" style={{ margin: 0, lineHeight: 1.55 }}>
          会向该模型提供商发送一条简短请求以验证生成能力，可能产生少量 API 费用。测试使用已保存的模型提供商密钥。
        </p>
        {result ? (
          <section className={`studio-model-test-result${result.ok ? ' ok' : ' fail'}`} role="status">
            <div className="row" style={{ gap: 8 }}>
              <span className={`tag ${result.ok ? 'ok' : 'fail'}`}>
                {result.ok ? '模型可用' : '测试未通过'}
              </span>
              {result.durationMs ? <span className="muted mono">{result.durationMs} ms</span> : null}
            </div>
            <p className="muted" style={{ margin: '8px 0 0', lineHeight: 1.55 }}>
              {result.message} · 密钥来源：{result.keySource === 'env.local' ? '已保存密钥' : '无可用密钥'}
            </p>
          </section>
        ) : null}
      </div>
      <footer className="modal-foot">
        <button type="button" disabled={busy} onClick={onClose}>
          关闭
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || !model.trim()}
          onClick={() => void test()}
        >
          {busy ? <span className="spinner" /> : <Icon name="activity" size={14} />}
          {busy ? '测试中…' : result ? '重新测试' : '测试模型'}
        </button>
      </footer>
    </dialog>
  )
}
