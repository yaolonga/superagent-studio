import type { AgentModelTestRequest, AgentModelTestResult } from '@shared/agent-model-test'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { AgentStrategyIcon } from '../../components/agent-icons'
import '../../styles/agent-model-test.css'

const samples = [
  { value: 'reply', label: '短回复', expected: 'MODEL_OK' },
  { value: 'reasoning', label: '简单推理', expected: '42' },
] as const
const outcomes = {
  passed: { text: '测试通过', style: 'ok' },
  unexpectedReply: { text: '回复不符合预期', style: 'warn' },
  failed: { text: '执行失败', style: 'fail' },
  timedOut: { text: '执行超时', style: 'warn' },
}
const sources = { override: '本次指定', 'execution-default': '执行默认值', 'cli-default': 'CLI 默认值' }
const duration = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

type TestState = { kind: 'ready' | 'running' | 'cancelled' }
  | { kind: 'result'; result: AgentModelTestResult }
  | { kind: 'error'; message: string; code?: string }

interface Props {
  agentId: string
  agentName: string
  location: string
  defaultLabel: string
  modelOverride: boolean
  models: readonly string[]
  unavailableReason?: string
  onRun(input: AgentModelTestRequest, signal: AbortSignal): Promise<AgentModelTestResult>
  onLogin?(): void
  onClose(): void
}

export function AgentModelTestDialog({
  agentId, agentName, location, defaultLabel, modelOverride, models, unavailableReason, onRun, onLogin, onClose,
}: Props) {
  const [sample, setSample] = useState<NonNullable<AgentModelTestRequest['sample']>>('reply')
  const [model, setModel] = useState('')
  const [state, setState] = useState<TestState>({ kind: 'ready' })
  const dialogRef = useRef<HTMLDialogElement>(null)
  const pending = useRef<AbortController | null>(null)
  const id = useId()
  const busy = state.kind === 'running'
  const modelOptions = [...new Set(models.map(value => value.trim()).filter(Boolean))]

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => {
      const request = pending.current
      pending.current = null
      request?.abort()
      dialog?.close()
    }
  }, [])

  const cancel = () => {
    const request = pending.current
    if (!request) return
    pending.current = null
    request.abort()
    setState({ kind: 'cancelled' })
  }
  const close = () => {
    cancel()
    dialogRef.current?.close()
    onClose()
  }
  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (pending.current || unavailableReason) return
    const request = new AbortController()
    pending.current = request
    const modelId = modelOverride ? model.trim() : ''
    setState({ kind: 'running' })
    try {
      const result = await onRun({ sample, ...(modelId ? { model: modelId } : {}) }, request.signal)
      if (pending.current === request) setState({ kind: 'result', result })
    } catch (error) {
      if (pending.current === request) {
        const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined
        setState({ kind: 'error', message: error instanceof Error ? error.message : '模型测试请求失败。', code })
      }
    } finally {
      if (pending.current === request) pending.current = null
    }
  }

  return (
    <dialog ref={dialogRef} className="modal-card agent-model-test" aria-labelledby={`${id}-title`}
      onCancel={event => { event.preventDefault(); close() }}>
      <header className="modal-head">
        <AgentStrategyIcon id={agentId} size={26} />
        <div>
          <h2 id={`${id}-title`}>{agentName} · 模型测试</h2>
          <small className="muted">{location}</small>
        </div>
        <button type="button" className="icon-btn" aria-label="关闭模型测试" onClick={close}>✕</button>
      </header>
      <form className="modal-body-scroll agent-model-test-body" id={`${id}-form`} onSubmit={start}>
        {modelOverride ? (
          <div className="field">
            <label htmlFor={`${id}-model`}>测试模型</label>
            <input id={`${id}-model`} value={model} placeholder={defaultLabel} maxLength={200} disabled={busy}
              list={modelOptions.length ? `${id}-models` : undefined} autoComplete="off" spellCheck={false}
              onChange={event => { setModel(event.target.value); setState({ kind: 'ready' }) }} />
            {!!modelOptions.length && (
              <datalist id={`${id}-models`}>
                {modelOptions.map(value => <option key={value} value={value} />)}
              </datalist>
            )}
            <small className="muted">可选择推荐模型或输入模型 ID，仅用于本次测试。</small>
          </div>
        ) : <p className="muted">{defaultLabel}</p>}
        <fieldset className="agent-model-test-samples" disabled={busy}>
          <legend>测试题目</legend>
          {samples.map(option => (
            <label key={option.value} className={sample === option.value ? 'selected' : undefined}>
              <input type="radio" name={`${id}-sample`} value={option.value} checked={sample === option.value}
                onChange={() => { setSample(option.value); setState({ kind: 'ready' }) }} />
              <span><strong>{option.label}</strong><small>预期回复 <code>{option.expected}</code></small></span>
            </label>
          ))}
        </fieldset>
        {unavailableReason && <p className="hint" role="status">{unavailableReason}</p>}
        {busy && <p className="hint" role="status">正在等待模型回复…</p>}
        {state.kind === 'cancelled' && <p className="muted" role="status">已请求取消测试。</p>}
        {state.kind === 'error' && <p className="hint" role="alert">{state.message}</p>}
        {state.kind === 'result' && <TestResult result={state.result} />}
        {onLogin && ((state.kind === 'error' && state.code === 'authenticationRequired')
          || (state.kind === 'result' && state.result.error?.code === 'authenticationRequired')) ? (
            <div className="agent-model-test-auth-action">
              <p className="muted">该智能体需要先完成自己的 CLI 账号登录。Provider 密钥只负责模型服务配置，不能代替 CLI 登录。</p>
              <button type="button" className="primary" onClick={onLogin}>在 SuperAgent Studio 中登录</button>
            </div>
          ) : null}
      </form>
      <footer className="modal-foot">
        <button type="button" onClick={busy ? cancel : close}>{busy ? '取消测试' : '关闭'}</button>
        <button type="submit" form={`${id}-form`} className="primary" disabled={busy || !!unavailableReason}>
          {busy ? '测试中…' : state.kind === 'result' ? '再测一次' : '开始测试'}
        </button>
      </footer>
    </dialog>
  )
}

function TestResult({ result }: { result: AgentModelTestResult }) {
  const outcome = outcomes[result.status]
  const elapsed = result.durationMs < 1000 ? `${result.durationMs} ms` : `${duration.format(result.durationMs / 1000)} 秒`
  return (
    <section className="agent-model-test-result" aria-label="测试结果" role="status">
      <div className="row">
        <span className={`tag ${outcome.style}`}>{outcome.text}</span>
        <span className="muted">耗时 {elapsed}</span>
      </div>
      <p className="muted">{sources[result.modelSource]}{result.model && <> · <code>{result.model}</code></>}</p>
      {result.error && <p className="hint">{result.error.message}</p>}
      {result.output && <><strong>模型回复</strong><pre className="code-block">{result.output}</pre></>}
    </section>
  )
}
