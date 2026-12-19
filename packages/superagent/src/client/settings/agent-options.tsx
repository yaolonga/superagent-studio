import { Fragment, useId } from 'react'
import type { RemoteModelOption } from '../../execution/contracts/remote-protocol.ts'
import type { AgentOptionChanges, AgentOptionEditor, AgentOptionField, AgentOptionValues, CliConfigurationCapabilities } from '../../execution/providers/shared/agent-defaults.ts'
import { Input, SegmentedControl } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { Field } from '../settings-kit.tsx'
import { translateKey } from '../text.ts'
import { Hint } from '../widgets.tsx'

export interface AgentOptionMetadata {
  readonly models?: readonly RemoteModelOption[]
  readonly defaultModel?: string
  readonly defaultEffort?: string
  readonly configuration?: CliConfigurationCapabilities
}

function OptionInput({ field, value: rawValue, model, metadata, disabled, onChange }: {
  field: AgentOptionField
  value: AgentOptionValues[string] | undefined
  model?: RemoteModelOption
  metadata?: AgentOptionMetadata
  disabled: boolean
  onChange: (next: AgentOptionValues[string] | undefined) => void
}) {
  const { t } = usePanel()
  const listId = useId()
  const label = translateKey(t, field.label)
  const hint = field.hint ? translateKey(t, field.hint) : undefined
  const { models = [], defaultModel, configuration } = metadata ?? {}
  const value = String(rawValue ?? '')

  if (field.kind === 'text') return <Field label={label} hint={hint}>
    <Input value={value} placeholder={field.placeholder} disabled={disabled}
      onChange={event => onChange(event.target.value)} />
  </Field>

  if (field.kind === 'number') return <Field label={label} hint={hint}>
    <Input type="number" value={value} min={field.min} max={field.max} step={field.step ?? 'any'} disabled={disabled}
      onChange={event => {
        const number = event.currentTarget.valueAsNumber
        if (!event.currentTarget.validity.badInput) onChange(Number.isFinite(number) ? number : undefined)
      }} />
  </Field>

  if (field.kind === 'boolean') return <Field label={label} hint={hint}>
    <select className="dt-select" value={value} disabled={disabled}
      onChange={event => onChange(event.target.value === 'true')}>
      {rawValue === undefined && <option value="" disabled>—</option>}
      <option value="true">{t('yes')}</option>
      <option value="false">{t('no')}</option>
    </select>
  </Field>

  if (field.kind === 'model-text' || field.kind === 'effort') {
    const isModel = field.kind === 'model-text'
    const initial = isModel ? defaultModel : (model?.[field.modelDefault] || (field.useRuntimeDefault ? metadata?.defaultEffort : undefined))
    const efforts = field.kind === 'effort' ? model?.[field.suggestions] : undefined
    const options = isModel ? models.map(({ slug, displayName }) => ({ value: slug, label: displayName && displayName !== slug ? `${displayName} (${slug})` : slug }))
      : (efforts?.length ? efforts : field.defaults).map(effort => ({ value: effort, label: effort }))
    const note = initial ? translateKey(t, field.defaultNote, isModel ? { model: initial } : { effort: initial }) : undefined
    return <>
      <Field label={label} hint={hint} note={note}>
        <Input className="dt-mono" list={listId} value={value} disabled={disabled}
          placeholder={initial || (isModel ? field.placeholder : t('modelEffortDefault'))} spellCheck={false}
          onChange={event => onChange(event.target.value)} />
      </Field>
      <datalist id={listId}>{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</datalist>
    </>
  }

  if (field.kind === 'model-select') {
    const fixed = new Set(field.choices.map(choice => choice.value))
    const options = field.choices.filter(choice => choice.always || configuration?.model || choice.value === value)
    const dynamic = configuration?.model ? models.filter(item => !fixed.has(item.slug)) : []
    return <Field label={label} hint={hint} note={defaultModel ? translateKey(t, field.defaultNote, { model: defaultModel }) : undefined}>
      <select className="dt-select dt-mono" aria-label={label} disabled={disabled || !configuration?.model}
        value={value} onChange={event => onChange(event.target.value)}>
        {options.map(choice => <option key={choice.value} value={choice.value}>{choice.label ? translateKey(t, choice.label) : choice.value}</option>)}
        {value && !fixed.has(value) && !dynamic.some(item => item.slug === value) && <option value={value}>{value}</option>}
        {dynamic.map(item => <option key={item.slug} value={item.slug}>{item.displayName || item.slug}</option>)}
      </select>
    </Field>
  }

  const advertised = field.advertised && configuration?.[field.advertised]
  const choices = field.choices.filter(choice => !field.advertised || choice.always || advertised?.includes(choice.value))
    .map(choice => ({ value: choice.value, label: choice.label ? translateKey(t, choice.label) : choice.value }))
  const retained = !choices.some(choice => choice.value === value)
  return <Field label={label} hint={hint}>
    {field.kind === 'segments'
      ? <SegmentedControl label={label} disabled={disabled || choices.length < 2} value={value} options={choices} onChange={onChange} />
      : <select className="dt-select" aria-label={label} disabled={disabled || choices.length < 2}
          value={value} onChange={event => onChange(event.target.value)}>
          {retained && <option disabled value={value}>{value}</option>}
          {choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>}
  </Field>
}

export function AgentOptionsFields({ editor, values, metadata, disabled, onChange }: {
  editor?: AgentOptionEditor
  values?: AgentOptionValues
  metadata?: AgentOptionMetadata
  disabled: boolean
  onChange: (next: AgentOptionChanges) => void
}) {
  const { t } = usePanel()
  if (!editor || !values) return <Hint>{t('acpCliDefaultOptions')}</Hint>

  const model = metadata?.models?.find(item => item.slug === (String(values.model ?? '').trim() || metadata.defaultModel))
  return <>
    {!metadata?.configuration && editor.missingConfigurationHint && <Hint>{translateKey(t, editor.missingConfigurationHint)}</Hint>}
    {editor.rows.map(row => {
      if (!row.length) return null
      const fields = row.map(field => <OptionInput key={field.key} field={field} value={values[field.key]}
        model={model} metadata={metadata} disabled={disabled} onChange={value => onChange({ [field.key]: value })} />)
      return row.length === 1 ? <Fragment key={row[0]!.key}>{fields}</Fragment> : <div key={row[0]!.key} className="dt-grid2">{fields}</div>
    })}
    {metadata?.configuration?.model && !metadata.models?.length && editor.missingModelsHint && <Hint>{translateKey(t, editor.missingModelsHint)}</Hint>}
  </>
}
