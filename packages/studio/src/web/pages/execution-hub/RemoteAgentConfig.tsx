import type { AgentDefaultValue, AgentDefaultValues } from '@shared/agent-defaults'
import type { NodeAgentConfigApply, NodeAgentConfigForm } from '@shared/node-agent-config'
import type { ExecutionHubNode } from '@shared/types'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ApiError, client } from '../../api/client'
import { AgentStrategyIcon, agentName } from '../../components/agent-icons'
import { DefaultField } from './AgentExecutionDefaults'

type PendingOperation = { command: NodeAgentConfigApply; sentAt: number }
const receiptLifetimeMs = 7 * 24 * 60 * 60 * 1000
const authLabels = { 'known-valid': '已检测到本机认证', required: '需在执行机登录', unknown: '认证状态未知' }
const failureMessage = (error: unknown) => error instanceof Error ? error.message : '节点配置暂不可用。'

function readPending(key: string): PendingOperation | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (typeof value?.command?.operationId === 'string' && typeof value.command.baseRevision === 'string'
      && typeof value.command.patch?.set === 'object' && Array.isArray(value.command.patch?.unset)
      && Number.isSafeInteger(value.sentAt)) return value
  } catch { /* The dialog also holds the operation in memory. */ }
}

function writePending(key: string, pending?: PendingOperation) {
  try {
    if (pending) sessionStorage.setItem(key, JSON.stringify(pending))
    else sessionStorage.removeItem(key)
  } catch { /* Browsers may disable storage. */ }
}

function operationId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function patchFor(form: NodeAgentConfigForm, values: AgentDefaultValues): NodeAgentConfigApply['patch'] {
  const set: AgentDefaultValues = {}
  const unset: string[] = []
  for (const { key } of form.schema.fields) {
    if (values[key] === form.snapshot.values[key]) continue
    if (values[key] === undefined) unset.push(key)
    else set[key] = values[key]
  }
  return { set, unset }
}

function applyDraft(form: NodeAgentConfigForm, patch?: NodeAgentConfigApply['patch']): AgentDefaultValues {
  const values = { ...form.snapshot.values }
  for (const { key } of form.schema.fields) {
    if (patch?.unset.includes(key)) delete values[key]
    else if (patch && Object.hasOwn(patch.set, key)) values[key] = patch.set[key]!
  }
  return values
}

function retained(operation: PendingOperation) {
  const age = Date.now() - operation.sentAt
  return age >= 0 && age < receiptLifetimeMs
}

export function RemoteAgentConfig({ node, providerId, onClose, onSaved }: {
  node: ExecutionHubNode
  providerId: string
  onClose(): void
  onSaved(): void
}) {
  const { nodeId, executorClientId, nodeConnected, nodeSeenAt } = node
  const key = `hub-node-config:${JSON.stringify([executorClientId, nodeId, providerId])}`
  const [pending, setPending] = useState(() => readPending(key))
  const pendingRef = useRef(pending)
  const [form, setForm] = useState<NodeAgentConfigForm>()
  const [values, setValues] = useState<AgentDefaultValues>({})
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [needsReload, setNeedsReload] = useState(false)
  const [canRetry, setCanRetry] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const online = nodeConnected && node.node.agentConfig?.providers.includes(providerId) === true
  const writable = online && node.node.agentConfig?.access === 'manage'
  const advertisedRevision = node.node.agentConfigRevisions?.[providerId]
  const dirty = form?.schema.fields.some(({ key }) => values[key] !== form.snapshot.values[key])
  const model = typeof values.model === 'string' && values.model.trim() ? values.model.trim() : form?.nativeDefaultModel
  const choices = form?.modelChoices?.find(item => item.model === model)?.fields

  const remember = useCallback((operation?: PendingOperation) => {
    pendingRef.current = operation
    setPending(operation)
    writePending(key, operation)
  }, [key])

  const refresh = useCallback(async (draft?: NodeAgentConfigApply['patch']) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setNotice(undefined)
    setCanRetry(false)
    let outcome: typeof notice
    try {
      const operation = pendingRef.current
      let missingReceipt = false
      if (operation) {
        const { operationId, baseRevision } = operation.command
        try {
          const receipt = await client.nodeAgentConfigOperation(nodeId, executorClientId, providerId, operationId, baseRevision)
          missingReceipt = receipt.status === 'unknown'
          outcome = receipt.status === 'applied' ? { text: '已确认保存，新会话生效。' }
            : receipt.status === 'rejected' ? { text: receipt.error.message, error: true }
              : undefined
        } catch (error) {
          if (!(error instanceof ApiError) || !['storeChanged', 'forbidden', 'nodeChanged', 'unsupportedProvider'].includes(error.code ?? '')) throw error
          outcome = { text: error.message, error: true }
        }
        if (!missingReceipt) remember()
      }
      const next = await client.nodeAgentConfig(nodeId, executorClientId, providerId)
      const retry = !!(operation && missingReceipt && writable && retained(operation)
        && next.snapshot.schemaVersion === operation.command.schemaVersion && next.snapshot.revision === operation.command.baseRevision)
      if (missingReceipt && !retry) remember()
      setForm(next)
      setValues(applyDraft(next, retry ? operation.command.patch : draft))
      setCanRetry(retry)
      setNeedsReload(false)
      setNotice(outcome ?? (retry ? { text: '节点还没有这次操作的回执，可用原操作编号重试。' }
        : missingReceipt ? { text: '已读取节点当前配置，请核对后再保存。' }
          : draft ? { text: '已读取节点最新配置。请核对保留的草稿后再保存。' } : undefined))
    } catch (error) { setNotice({ text: failureMessage(error), error: true }) }
    finally { busyRef.current = false; setBusy(false) }
  }, [executorClientId, nodeId, providerId, remember, writable])

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  useEffect(() => { if (online) void refresh() }, [node.createdAt, online, refresh])

  const save = async (retry?: PendingOperation) => {
    if (!form || !writable || needsReload || busyRef.current) return
    if (retry ? (!canRetry || retry !== pendingRef.current || !retained(retry)) : (!dirty || pendingRef.current)) return
    const { set, unset } = patchFor(form, values)
    if (Object.values(set).some(value => typeof value === 'number' && !Number.isSafeInteger(value))) {
      setNotice({ text: '请输入有效的整数。', error: true })
      return
    }
    const operation = retry ?? { sentAt: Date.now(), command: {
      operationId: operationId(), baseRevision: form.snapshot.revision, schemaVersion: form.snapshot.schemaVersion, patch: { set, unset },
    } }
    remember(operation)
    busyRef.current = true
    setCanRetry(false)
    setBusy(true)
    setNotice(undefined)
    try {
      const receipt = await client.saveNodeAgentConfig(nodeId, executorClientId, providerId, operation.command)
      remember()
      if (receipt.status === 'rejected') {
        setNeedsReload(['storeChanged', 'schemaMismatch', 'revisionConflict'].includes(receipt.error.code))
        setNotice({ text: receipt.error.message, error: true })
      } else {
        setForm({ ...form, snapshot: receipt.snapshot })
        setValues(receipt.snapshot.values)
        setNotice({ text: '已保存，新会话生效。' })
        onSaved()
        const latest = await client.nodeAgentConfig(nodeId, executorClientId, providerId).catch(() => undefined)
        if (latest) { setForm(latest); setValues(latest.snapshot.values) }
      }
    } catch (error) {
      const definite = error instanceof ApiError && error.status < 500
      if (definite) {
        remember()
        setNeedsReload(['storeChanged', 'nodeChanged'].includes(error.code ?? ''))
      }
      setNotice({ text: definite ? failureMessage(error) : '节点尚未确认保存，请先查询这次操作的结果。', error: true })
    } finally { busyRef.current = false; setBusy(false) }
  }

  const change = (field: string, value: AgentDefaultValue | undefined) => setValues(previous => {
    const next = { ...previous }
    if (value === undefined) delete next[field]
    else next[field] = value
    return next
  })
  return (
    <dialog ref={dialogRef} className="modal-card remote-agent-config" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onClose() }}>
      <div className="modal-head">
        <AgentStrategyIcon id={providerId} size={24} />
        <h2 id={titleId}>{agentName(providerId)} · 执行默认值</h2>
        <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>✕</button>
      </div>
      <div className="modal-body-scroll remote-agent-config-body">
        <p className="muted">{node.node.ip || node.node.hostname} · 新建会话时，支持节点默认值的插件会使用这里的配置。</p>
        {!online && <p className="hint" role="status">{nodeConnected ? '此连接未开放该智能体的配置。' : `节点离线 · 最后在线 ${new Date(nodeSeenAt).toLocaleString('zh-CN')}`}</p>}
        {online && !writable && <p className="hint">此节点只允许 SuperAgent Studio 查看配置。</p>}
        {pending && <p className="hint" role="status">有一笔保存待确认。</p>}
        {notice && <p className={notice.error ? 'hint' : 'muted'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
        {form ? (
          <>
            <p className="muted" title={form.snapshot.revision}>{authLabels[form.authentication]}{form.snapshot.updatedAt && ` · 最近保存 ${new Date(form.snapshot.updatedAt).toLocaleString('zh-CN')}`}</p>
            {advertisedRevision && advertisedRevision !== form.snapshot.revision && <p className="muted">节点上报了另一版配置，可重新读取查看。</p>}
            <div className="form-2col">
              {form.schema.fields.map(base => {
                const allowed = choices?.[base.key]
                const field = base.kind === 'select' && allowed ? { ...base, options: base.options.filter(option => allowed.includes(option.value)) } : base
                const effective = field.key === 'model' && values.model === undefined ? form.nativeDefaultModel ?? form.effective.model : form.effective[field.key]
                const inherited = effective !== undefined && !Object.hasOwn(form.snapshot.values, field.key)
                  ? base.kind === 'select' ? base.options.find(option => option.value === effective)?.label ?? String(effective) : String(effective)
                  : undefined
                return <DefaultField key={field.key} field={field} value={values[field.key]} models={form.models}
                  inheritedLabel={inherited ? `沿用默认 · ${inherited}` : '沿用默认'} disabled={!writable || busy || !!pending}
                  onChange={value => change(field.key, value)} />
              })}
            </div>
          </>
        ) : busy && <p className="muted" role="status">正在读取节点配置…</p>}
      </div>
      <div className="modal-foot">
        <button type="button" disabled={!online || busy}
          onClick={() => void refresh(dirty && form && !pending ? patchFor(form, values) : undefined)}>{pending ? '查询保存结果' : '重新读取'}</button>
        {writable && canRetry && pending && <button type="button" disabled={busy} onClick={() => { remember(); setCanRetry(false) }}>继续编辑</button>}
        {writable && <button type="button" className="primary" disabled={busy || needsReload || (pending ? !canRetry : !dirty)}
          onClick={() => void save(pending)}>{canRetry && pending ? '重试这次保存' : '保存默认值'}</button>}
      </div>
    </dialog>
  )
}
