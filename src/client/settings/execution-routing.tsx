import { useMemo } from 'react'
import { Field } from '../settings-kit.tsx'
import { usePanel } from '../provider.tsx'
import { Button, Input, SegmentedControl } from '../controls.tsx'

type Strategy = { kind: 'fixed' } | { kind: 'natural-language'; instruction: string }
type Target = { id: string; kind: 'embedded-dsh'; strategy?: Strategy }
  | { id: string; kind: 'hosted-agent'; providerId: string; nodeId: string; strategy?: Strategy }
type Rule = { id: string; priority: number; match: { sources?: string[]; mandateStrength?: 'explicit' | 'inferred' }; targetId: string }
type Routing = { schemaVersion: 1; targets: Target[]; defaultTargetId: string; rules: Rule[] }

function parse(value: string, seed: Target): Routing {
  if (!value.trim()) return { schemaVersion: 1, targets: [{ ...seed, strategy: { kind: 'fixed' } }], defaultTargetId: seed.id, rules: [] }
  try {
    const parsed = JSON.parse(value) as Routing
    return { ...parsed, targets: parsed.targets.map(target => ({ ...target, strategy: target.strategy ?? { kind: 'fixed' } })) }
  } catch {
    return { schemaVersion: 1, targets: [{ ...seed, strategy: { kind: 'fixed' } }], defaultTargetId: seed.id, rules: [] }
  }
}

function sameTarget(left: Target, right: Target): boolean {
  return left.kind === right.kind && (left.kind === 'embedded-dsh'
    || (right.kind === 'hosted-agent' && left.providerId === right.providerId && left.nodeId === right.nodeId))
}

export function ExecutionRoutingEditor({ value, disabled, seedTarget, discoveredTargets = [], onChange }: {
  value: string
  disabled: boolean
  seedTarget: Target
  discoveredTargets?: Target[]
  onChange: (value: string) => void
}) {
  const { t } = usePanel()
  const routing = useMemo(() => parse(value, seedTarget), [value, seedTarget])
  const update = (next: Routing) => onChange(JSON.stringify(next))
  const targets = routing.targets
  const addTarget = (candidate: Target) => {
    if (targets.some(target => sameTarget(target, candidate))) return
    update({ ...routing, targets: [...targets, { ...candidate, strategy: { kind: 'fixed' } }] })
  }
  const candidates = [seedTarget, ...discoveredTargets].filter((candidate, index, all) => all.findIndex(item => sameTarget(item, candidate)) === index)
  const addRule = () => {
    const rule: Rule = { id: `route-${Date.now()}`, priority: (routing.rules[0]?.priority ?? 100) + 100,
      match: { mandateStrength: 'explicit' }, targetId: targets[0]?.id ?? routing.defaultTargetId }
    update({ ...routing, rules: [...routing.rules, rule] })
  }
  return <div className="dt-form dt-routing-editor">
    <div className="dt-routing-flow" aria-label={t('executionRoutingFlow')}>
      <strong>{t('executionRoutingFlow')}</strong><span>{t('executionRoutingHint')}</span>
    </div>
    <div className="dt-routing-heading"><h3>{t('executionRoutingAgents')}</h3>
      <div className="dt-routing-add-targets">{candidates.filter(candidate => !targets.some(target => sameTarget(target, candidate))).map(candidate =>
        <Button key={candidate.id} size="sm" disabled={disabled} onClick={() => addTarget(candidate)}>
          {candidate.kind === 'embedded-dsh' ? t('executionRoutingAddCurrent') : `${t('executionRoutingAddCurrent')}: ${candidate.providerId} · ${candidate.nodeId}`}
        </Button>)}</div>
    </div>
    <div className="dt-routing-targets">
      {targets.map((target, index) => {
        const strategy = target.strategy ?? { kind: 'fixed' as const }
        return <section className="dt-routing-target" key={target.id}>
          <header><strong>{target.kind === 'embedded-dsh' ? t('executionRoutingBuiltin') : `${target.providerId} · ${target.nodeId === 'self' ? t('executionRoutingLocal') : target.nodeId}`}</strong>
            <label className="dt-routing-default"><input type="radio" name="routing-default" checked={routing.defaultTargetId === target.id} disabled={disabled}
              onChange={() => update({ ...routing, defaultTargetId: target.id })} />{t('executionRoutingDefault')}</label>
          </header>
          <SegmentedControl label={t('executionRoutingStrategy')} value={strategy.kind}
            options={[{ value: 'fixed', label: t('executionRoutingFixed') }, { value: 'natural-language', label: t('executionRoutingNatural') }]}
            disabled={disabled} onChange={kind => update({ ...routing, targets: targets.map((item, itemIndex) => itemIndex === index
              ? { ...item, strategy: kind === 'fixed' ? { kind } : { kind, instruction: strategy.kind === 'natural-language' ? strategy.instruction : '' } } : item) })} />
          {strategy.kind === 'natural-language' && <Field label={t('executionRoutingInstruction')} hint={t('executionRoutingInstructionHint')}>
            <textarea className="dt-textarea" rows={3} maxLength={1000} disabled={disabled} value={strategy.instruction}
              placeholder={t('executionRoutingInstructionPlaceholder')} onChange={event => update({ ...routing, targets: targets.map((item, itemIndex) => itemIndex === index
                ? { ...item, strategy: { kind: 'natural-language', instruction: event.target.value } } : item) })} />
          </Field>}
        </section>
      })}
    </div>
    <div className="dt-routing-heading"><h3>{t('executionRoutingRules')}</h3>
      <Button size="sm" disabled={disabled || targets.length < 2} onClick={addRule}>{t('executionRoutingAddRule')}</Button>
    </div>
    <p className="dt-routing-caption">{t('executionRoutingRulesHint')}</p>
    {routing.rules.length > 0 && <div className="dt-routing-rules">
      {routing.rules.map((rule, index) => <div className="dt-routing-rule" key={rule.id}>
        <Field label={t('executionRoutingSource')}><Input disabled={disabled} value={(rule.match.sources ?? []).join(', ')} placeholder="github, feishu"
          onChange={event => update({ ...routing, rules: routing.rules.map((item, i) => i === index ? { ...item, match: { ...item.match,
            ...(event.target.value.trim() ? { sources: event.target.value.split(',').map(source => source.trim()).filter(Boolean) } : { sources: undefined }) } } : item) })} /></Field>
        <Field label={t('executionRoutingStrength')}><select className="dt-select" value={rule.match.mandateStrength ?? ''} disabled={disabled}
          onChange={event => update({ ...routing, rules: routing.rules.map((item, i) => i === index ? { ...item, match: { ...item.match,
            ...(event.target.value ? { mandateStrength: event.target.value as 'explicit' | 'inferred' } : { mandateStrength: undefined }) } } : item) })}>
          <option value="">{t('executionRoutingAny')}</option><option value="explicit">{t('executionRoutingExplicit')}</option><option value="inferred">{t('executionRoutingInferred')}</option>
        </select></Field>
        <Field label={t('executionRoutingSendTo')}><select className="dt-select" value={rule.targetId} disabled={disabled}
          onChange={event => update({ ...routing, rules: routing.rules.map((item, i) => i === index ? { ...item, targetId: event.target.value } : item) })}>
          {targets.map(item => <option key={item.id} value={item.id}>{item.kind === 'embedded-dsh' ? t('executionRoutingBuiltin') : `${item.providerId} · ${item.nodeId}`}</option>)}
        </select></Field>
        <Button size="sm" disabled={disabled} onClick={() => update({ ...routing, rules: routing.rules.filter((_, i) => i !== index) })}>{t('executionRoutingRemove')}</Button>
      </div>)}
    </div>}
  </div>
}
