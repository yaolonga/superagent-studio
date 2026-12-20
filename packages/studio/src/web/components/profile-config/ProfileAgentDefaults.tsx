import type { AgentDefaultValue, ProfileAgentDefaultsPreview } from '@shared/agent-defaults'
import { useState } from 'react'
import { ApiError, client } from '../../api/client'

const showValue = (value: AgentDefaultValue | null) => value === null ? '未设置' : String(value)

export function ProfileAgentDefaults({ name, onToast }: { name: string; onToast: (message: string) => void }) {
  const [preview, setPreview] = useState<ProfileAgentDefaultsPreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const refresh = async () => {
    setBusy(true)
    setError('')
    try { setPreview(await client.previewProfileAgentDefaults(name)) }
    catch (failure) {
      setPreview(undefined)
      setError(failure instanceof Error ? failure.message : '读取执行默认值失败')
    } finally { setBusy(false) }
  }

  const sync = async () => {
    if (!preview) return
    setBusy(true)
    setError('')
    try {
      const result = await client.syncProfileAgentDefaults(name, preview.confirmation)
      setPreview({ ...preview, pending: false, changes: [], unsupported: result.unsupported })
      onToast(result.updated ? '已同步 SuperAgent Studio 的执行默认值' : '执行默认值已是最新')
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) setPreview(undefined)
      setError(failure instanceof Error ? failure.message : '同步执行默认值失败')
    } finally { setBusy(false) }
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>本机智能体执行默认值</h2>
        <span className="spacer" />
        <button type="button" className="sm" disabled={busy} onClick={() => void refresh()}>预览同步</button>
      </div>
      <p className="muted">同步后，实例会采用新的默认值。插件中已自定义的字段继续优先生效。</p>
      {error && <p className="hint" role="alert">{error}</p>}
      {preview && (
        <>
          {preview.unsupported.length > 0 && <p className="hint">当前插件版本暂不支持 {preview.unsupported.join('、')} 的默认配置。</p>}
          {preview.changes.length > 0 && (
            <ul>
              {preview.changes.map(change => <li key={`${change.agentId}.${change.field}`}>
                {change.agentName} · {change.label}　{showValue(change.before)} → {showValue(change.after)}
                {change.overridden && <span className="muted">（保留实例自定义）</span>}
              </li>)}
            </ul>
          )}
          {preview.pending ? (
            <button type="button" className="sm primary" disabled={busy} onClick={() => void sync()}>
              {busy ? '处理中…' : '同步到此实例'}
            </button>
          ) : !preview.unsupported.length && <p className="muted" role="status">默认值已同步。</p>}
        </>
      )}
    </section>
  )
}
