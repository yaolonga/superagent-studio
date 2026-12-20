import type { AgentDefaultField, AgentDefaultsForm, AgentDefaultValues, AgentDefaultValue } from '@shared/agent-defaults'
import type { LocalAgentProbeOutcome } from '@shared/types'
import { useCallback, useEffect, useId, useState } from 'react'
import { client } from '../../api/client'
import { Dropdown } from '../../components/Dropdown'

const selectOptions = [{ value: '', label: '沿用执行环境默认值' }]

export function DefaultField({ field, value, models, disabled, onChange, inheritedLabel }: {
  field: AgentDefaultField
  value: AgentDefaultValue | undefined
  models: string[]
  disabled: boolean
  onChange: (value: AgentDefaultValue | undefined) => void
  inheritedLabel?: string
}) {
  const id = useId()
  const formatted = value === undefined ? '' : String(value)
  const options = field.kind === 'select' ? field.options : [{ value: 'true', label: '开启' }, { value: 'false', label: '关闭' }]
  const isSegmented = field.kind === 'select' && field.control === 'segmented'
  return (
    <div className={`field${isSegmented ? ' span-2' : ''}`} role="group" aria-labelledby={`${id}-label`}>
      <label id={`${id}-label`} htmlFor={field.kind === 'integer' || field.kind === 'model' ? id : undefined}>{field.label}</label>
      {isSegmented ? (
        <div className="seg agent-seg-switch" role="radiogroup" aria-labelledby={`${id}-label`}>
          {[{ value: '', label: '沿用默认' }, ...options].map((option) => {
            const active = formatted === option.value
            return (
              <button
                key={option.value || '__default__'}
                type="button"
                role="radio"
                aria-checked={active}
                className={active ? 'active' : ''}
                disabled={disabled}
                title={option.value ? `${option.label} (${option.value})` : '沿用执行环境默认值'}
                onClick={() => onChange(option.value === '' ? undefined : option.value)}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      ) : field.kind === 'select' || field.kind === 'boolean' ? (
        <Dropdown value={formatted} disabled={disabled} searchable={options.length > 8}
          placeholder={formatted ? `${formatted}（已不可选）` : undefined} options={[
          ...(inheritedLabel ? [{ value: '', label: inheritedLabel }] : selectOptions), ...options,
        ]}
          onChange={next => onChange(next === '' ? undefined : field.kind === 'boolean' ? next === 'true' : next)} />
      ) : field.kind === 'model' ? (
        <>
          <input id={id} list={`${id}-models`} placeholder={inheritedLabel ?? '沿用执行环境默认值'} value={formatted} disabled={disabled} maxLength={200}
            onChange={event => onChange(event.target.value || undefined)} />
          <datalist id={`${id}-models`}>{models.map(model => <option key={model} value={model} />)}</datalist>
        </>
      ) : (
        <input id={id} type="number" min={field.min} max={field.max} step={1} placeholder={inheritedLabel ?? '沿用执行环境默认值'}
          value={formatted} disabled={disabled} onChange={event => onChange(event.target.value === '' ? undefined : event.target.valueAsNumber)} />
      )}
      {field.hint && <small className="muted">{field.hint}</small>}
    </div>
  )
}

export function AgentExecutionDefaults({ agent, disabled, onToast }: {
  agent: LocalAgentProbeOutcome
  disabled: boolean
  onToast: (message: string, error?: boolean) => void
}) {
  const [form, setForm] = useState<AgentDefaultsForm>()
  const [values, setValues] = useState<AgentDefaultValues>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const load = useCallback(async () => {
    setError('')
    setBusy(true)
    try {
      const next = await client.agentExecutionDefaults(agent.id)
      setForm(next)
      setValues(next.snapshot.values)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '读取失败')
      setForm(undefined)
    } finally { setBusy(false) }
  }, [agent.id])
  useEffect(() => { void load() }, [load])

  const save = async () => {
    if (!form) return
    setError('')
    setBusy(true)
    try {
      const snapshot = await client.saveAgentExecutionDefaults(agent.id, form.snapshot.revision, values)
      setForm({ ...form, snapshot })
      setValues(snapshot.values)
      onToast(`已保存 ${agent.name} 执行默认值`)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败')
    } finally { setBusy(false) }
  }
  const models = [...new Set([agent.modelConfig.model, ...(agent.modelConfig.catalogModels ?? [])].filter((model): model is string => !!model))]
  const dirty = form?.schema.fields.some(field => values[field.key] !== form.snapshot.values[field.key])
  return (
    <section className="agent-execution-defaults">
      <h3>执行默认值</h3>
      <p className="muted">用于新建实例的本机执行器。已有实例可在实例设置中手动同步。</p>
      {error && <p className="hint" role="alert">{error}</p>}
      {form && (
        <div className="form-2col">
          {form.schema.fields.map(field => <DefaultField key={field.key} field={field} value={values[field.key]}
            models={models} disabled={busy || disabled} onChange={next => setValues(previous => {
              const copy = { ...previous }
              if (next === undefined) delete copy[field.key]
              else copy[field.key] = next
              return copy
            })} />)}
        </div>
      )}
      <div className="row">
        <span className="spacer" />
        {error && <button className="sm" type="button" disabled={busy} onClick={() => void load()}>重新读取</button>}
        {form && <button className="sm primary" type="button" disabled={!dirty || busy || disabled} onClick={() => void save()}>
          {busy ? '保存中…' : '保存执行默认值'}
        </button>}
        {!form && busy && <span className="muted" role="status">正在读取执行默认值…</span>}
      </div>
    </section>
  )
}
