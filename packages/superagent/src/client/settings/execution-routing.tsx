import { useState } from 'react'
import type { ExecutorRouting } from '../../policy.ts'
import type { RouteExclusion } from '@superagent-studio/core/model'
import { Button, Icon, Input, Modal, SegmentedControl, Switch, Tag } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { Field, modelLabel, useSettings } from '../settings-kit.tsx'
import { Hint } from '../widgets.tsx'
import { CliIcon } from './cli-workers.tsx'
import { DispatchPreview } from './dispatch-preview.tsx'

type Target = ExecutorRouting['targets'][number]
type Rule = ExecutorRouting['rules'][number]

export type RoutingOption = {
  target: Target
  status: 'available' | 'checking' | RouteExclusion
  model?: string
  runningCount?: number
  maxConcurrentAttempts?: number
  hostname?: string
}

type AgentEntry = {
  key: string
  target: Target
  savedTarget?: Target
  option?: RoutingOption
}

function sameTarget(left: Target, right: Target): boolean {
  return left.kind === right.kind && (left.kind === 'embedded-dsh'
    || (right.kind === 'hosted-agent' && left.providerId === right.providerId && left.nodeId === right.nodeId))
}

export const DEFAULT_EXECUTOR_ROUTING: ExecutorRouting = {
  schemaVersion: 1,
  defaultTargetId: 'builtin-dsh',
  targets: [{ id: 'builtin-dsh', kind: 'embedded-dsh', strategy: { kind: 'fixed' } }],
  rules: [],
}

export function normalizeExecutorRouting(value?: Partial<ExecutorRouting> | null): ExecutorRouting {
  const rawTargets = Array.isArray(value?.targets) && value.targets.length > 0
    ? value.targets
    : DEFAULT_EXECUTOR_ROUTING.targets
  const targets = rawTargets.map(target => ({
    ...target,
    strategy: target.strategy ?? { kind: 'fixed' as const },
  }))
  const defaultTargetId = value?.defaultTargetId && targets.some(target => target.id === value.defaultTargetId)
    ? value.defaultTargetId
    : targets[0]!.id
  const rules = Array.isArray(value?.rules)
    ? [...value.rules].map(rule => ({ ...rule, match: rule.match ?? {} })).sort((left, right) => right.priority - left.priority)
    : []
  return { schemaVersion: 1, defaultTargetId, targets, rules }
}

function NodeLoad({ runningCount, maxConcurrentAttempts }: Pick<RoutingOption, 'runningCount' | 'maxConcurrentAttempts'>) {
  const { t } = usePanel()
  if (runningCount === undefined) return t('routingLoadUnknown')
  if (maxConcurrentAttempts === undefined) return t('routingLoad', { count: runningCount })
  return t(runningCount >= maxConcurrentAttempts ? 'routingLoadFull' : 'routingLoadLimit', { count: runningCount, max: maxConcurrentAttempts })
}

function RoutingModelHint() {
  const { t } = usePanel()
  const { blocks, dshDefaultModel } = useSettings().settings
  const configured = blocks.eval.value.model
  const model = configured ?? dshDefaultModel
  if (!model) return <p className="dt-banner">{t('executionRoutingModelMissing')}</p>
  return <span>{t(configured ? 'executionRoutingModelConfigured' : 'executionRoutingModelInherited', { model: modelLabel(model) })}</span>
}

export function ExecutionRoutingEditor({ value, disabled, dirty, discoveredTargets, providerTitle, onChange: update, onInspectNodes }: {
  value?: ExecutorRouting | null
  dirty: boolean
  disabled: boolean
  discoveredTargets: RoutingOption[]
  providerTitle: (id: string) => string
  onChange: (value: ExecutorRouting) => void
  onInspectNodes?: (placement: 'local' | 'remote') => void
}) {
  const { t } = usePanel()
  const [pendingDisable, setPendingDisable] = useState<{ id: string; name: string } | null>(null)
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(() => new Set())
  const routing = normalizeExecutorRouting(value)
  const targets = routing.targets

  const nodeNames = new Map<string, string>()
  for (const { target, hostname } of discoveredTargets) {
    if (target.kind === 'hosted-agent' && hostname) nodeNames.set(target.nodeId, hostname)
  }
  const nodeLabel = (item: Target) => {
    if (item.kind === 'embedded-dsh') return ''
    const name = nodeNames.get(item.nodeId)
    const duplicate = name && [...nodeNames].some(([id, other]) => id !== item.nodeId && other === name)
    return item.nodeId === 'self' ? t('executionRoutingLocal') : duplicate ? `${name} (${item.nodeId})` : name || item.nodeId
  }
  const agentName = (item: Target) => item.kind === 'embedded-dsh' ? t('executionRoutingBuiltin') : providerTitle(item.providerId)
  const label = (item: Target) => item.kind === 'embedded-dsh' ? t('executionRoutingBuiltin') : `${agentName(item)} · ${nodeLabel(item)}`

  const enableTarget = (candidate: Target) => {
    if (targets.some(target => sameTarget(target, candidate))) return
    update({ ...routing, targets: [...targets, candidate] })
  }

  const removeTargetById = (id: string) => {
    update({ ...routing, targets: targets.filter(item => item.id !== id) })
  }

  const requestDisable = (target: Target) => {
    if (target.strategy.kind === 'natural-language' && target.strategy.instruction.trim().length > 0) {
      setPendingDisable({ id: target.id, name: label(target) })
      return
    }
    removeTargetById(target.id)
  }

  const updateStrategy = (targetId: string, strategy: Target['strategy']) => {
    update({ ...routing, targets: targets.map(item => item.id === targetId ? { ...item, strategy } : item) })
  }

  // Merge discovered candidates with saved targets so offline/unknown saved entries stay visible and toggleable.
  const embeddedOption = discoveredTargets.find(item => item.target.kind === 'embedded-dsh')
  const embeddedSaved = targets.find(item => item.kind === 'embedded-dsh')
  const embeddedEntry: AgentEntry = {
    key: 'embedded-dsh',
    target: embeddedSaved ?? embeddedOption?.target ?? DEFAULT_EXECUTOR_ROUTING.targets[0]!,
    ...(embeddedSaved ? { savedTarget: embeddedSaved } : {}),
    ...(embeddedOption ? { option: embeddedOption } : {}),
  }

  const buildNodeEntries = (nodeId: string): AgentEntry[] => {
    const entries: AgentEntry[] = []
    const options = discoveredTargets.filter(item => item.target.kind === 'hosted-agent' && item.target.nodeId === nodeId)
    for (const option of options) {
      const savedTarget = targets.find(item => sameTarget(item, option.target))
      entries.push({
        key: savedTarget?.id ?? option.target.id,
        target: savedTarget ?? option.target,
        ...(savedTarget ? { savedTarget } : {}),
        option,
      })
    }
    for (const savedTarget of targets) {
      if (savedTarget.kind !== 'hosted-agent' || savedTarget.nodeId !== nodeId) continue
      if (entries.some(entry => sameTarget(entry.target, savedTarget))) continue
      entries.push({ key: savedTarget.id, target: savedTarget, savedTarget })
    }
    return entries
  }

  const localEntries = buildNodeEntries('self')
  const remoteNodeIds: string[] = []
  const seenRemote = new Set<string>()
  for (const item of discoveredTargets) {
    if (item.target.kind === 'hosted-agent' && item.target.nodeId !== 'self' && !seenRemote.has(item.target.nodeId)) {
      seenRemote.add(item.target.nodeId)
      remoteNodeIds.push(item.target.nodeId)
    }
  }
  for (const target of targets) {
    if (target.kind === 'hosted-agent' && target.nodeId !== 'self' && !seenRemote.has(target.nodeId)) {
      seenRemote.add(target.nodeId)
      remoteNodeIds.push(target.nodeId)
    }
  }
  const remoteGroups = remoteNodeIds.map(nodeId => {
    const entries = buildNodeEntries(nodeId)
    const sample = entries.find(entry => entry.option)?.option
    const online = entries.some(entry => entry.option && entry.option.status !== 'offline')
    const enabledCount = entries.filter(entry => entry.savedTarget).length
    const hostname = sample?.hostname || nodeId
    const duplicateName = sample?.hostname && [...nodeNames].some(([id, other]) => id !== nodeId && other === sample.hostname)
    return {
      nodeId,
      title: duplicateName || hostname !== nodeId ? `${hostname} (${nodeId})` : hostname,
      online,
      runningCount: online ? sample?.runningCount : undefined,
      maxConcurrentAttempts: online ? sample?.maxConcurrentAttempts : undefined,
      enabledCount,
      entries,
    }
  })

  const toggleNodeOpen = (nodeId: string) => {
    setCollapsedNodes(previous => {
      const next = new Set(previous)
      if (next.has(nodeId)) next.delete(nodeId)
      else next.add(nodeId)
      return next
    })
  }

  const renderEntry = ({ key, target, savedTarget, option }: AgentEntry) => {
    const enabled = Boolean(savedTarget)
    const status = option?.status ?? 'unavailable'
    const isDefault = enabled && routing.defaultTargetId === target.id
    const inUse = enabled && routing.rules.some(rule => rule.targetId === target.id)
    const remote = target.kind === 'hosted-agent' && target.nodeId !== 'self'
    const location = nodeLabel(target)
    const canEnable = status === 'available'
    const canDisable = !isDefault && !inUse
    const statusTone = status === 'available' ? 'success' : status === 'checking' ? 'quiet' : 'warning'
    const modelText = option?.model
      ? t('routingModel', { model: option.model })
      : t(target.kind === 'embedded-dsh' ? 'routingDshDefault' : 'routingCliDefault')
    const switchLabel = enabled
      ? t('executionRoutingDisableAgent', { name: label(target) })
      : t('executionRoutingEnableAgent', { name: label(target) })

    if (!enabled) {
      return <div className="dt-routing-agent-off" key={key}>
        <div className="dt-routing-identity">
          <CliIcon id={target.kind === 'embedded-dsh' ? 'dsh' : target.providerId} size={20} />
          <span className="dt-routing-name-group">
            <strong>{agentName(target)}</strong>
          </span>
          <Tag tone={statusTone}>{t(`routingStatus.${status}`)}</Tag>
          <span className="dt-hint">{modelText}</span>
        </div>
        <Switch checked={false} disabled={disabled || !canEnable} label={switchLabel} onChange={() => enableTarget(target)} />
      </div>
    }

    const strategy = target.strategy
    return <section className="dt-routing-target" data-default={isDefault || undefined} key={key}>
      <header>
        <div className="dt-routing-identity">
          <CliIcon id={target.kind === 'embedded-dsh' ? 'dsh' : target.providerId} size={24} />
          <div className="dt-routing-name-group">
            <strong>{agentName(target)}</strong>
            {location && <span className="dt-routing-location"> · {location}</span>}
          </div>
        </div>
        <div className="dt-routing-header-actions">
          <label className="dt-routing-default">
            <input type="radio" name="routing-default" checked={isDefault} disabled={disabled}
              onChange={() => update({ ...routing, defaultTargetId: target.id })} />
            <span>{t(isDefault ? 'executionRoutingDefaultCurrent' : 'executionRoutingDefault')}</span>
          </label>
          <Switch checked={true} disabled={disabled || !canDisable} label={switchLabel}
            onChange={() => { if (canDisable) requestDisable(target) }} />
        </div>
      </header>
      <div className="dt-row-meta dt-routing-meta">
        <Tag tone={statusTone}>{t(`routingStatus.${status}`)}</Tag>
        <span>{modelText}</span>
        {remote && <span><NodeLoad runningCount={option?.runningCount} maxConcurrentAttempts={option?.maxConcurrentAttempts} /></span>}
        {!canDisable && <span className="dt-routing-target-actions">
          <span className="dt-hint">{t(isDefault ? 'routingDefaultLockedHint' : 'routingTargetInUse')}</span>
        </span>}
      </div>
      <div className="dt-routing-strategy-row">
        <span className="dt-routing-strategy-label">{t('executionRoutingStrategy')}</span>
        <SegmentedControl label={t('executionRoutingStrategy')} value={strategy.kind}
          options={[{ value: 'fixed', label: t('executionRoutingFixed') }, { value: 'natural-language', label: t('executionRoutingNatural') }]}
          disabled={disabled} onChange={kind => updateStrategy(target.id,
            kind === 'fixed' ? { kind } : { kind, instruction: strategy.kind === 'natural-language' ? strategy.instruction : '' })} />
      </div>
      {strategy.kind === 'natural-language' && <Field label={t('executionRoutingInstruction')} hint={t('executionRoutingInstructionHint')}>
        <textarea className="dt-textarea" rows={3} maxLength={1000} disabled={disabled} value={strategy.instruction}
          placeholder={t('executionRoutingInstructionPlaceholder')}
          onChange={event => updateStrategy(target.id, { kind: 'natural-language', instruction: event.target.value })} />
      </Field>}
    </section>
  }

  const renderTierEntries = (entries: AgentEntry[]) => {
    const primary = entries.filter(entry => entry.savedTarget || entry.option?.status === 'available' || entry.option?.status === 'checking')
    const inactive = entries.filter(entry => !entry.savedTarget && entry.option?.status !== 'available' && entry.option?.status !== 'checking')
    return <>
      {primary.map(renderEntry)}
      {inactive.length > 0 && <details className="dt-routing-unavailable">
        <summary>{t('executionRoutingUnavailableAgents', { count: inactive.length })}</summary>
        <div className="dt-routing-tier-list">{inactive.map(renderEntry)}</div>
      </details>}
    </>
  }

  const addRule = () => {
    const rules = routing.rules[0]?.priority === 10_000
      ? routing.rules.map((rule, index) => ({ ...rule, priority: routing.rules.length - index - 1 })) : routing.rules
    const priority = (rules[0]?.priority ?? 99) + 1
    const rule: Rule = { id: `route-${Date.now()}-${priority}`, priority,
      match: { mandateStrength: 'explicit' }, targetId: routing.defaultTargetId }
    update({ ...routing, rules: [rule, ...rules] })
  }

  return <div className="dt-form dt-routing-editor">
    <div className="dt-routing-flow" aria-label={t('executionRoutingFlow')}>
      <div className="dt-routing-heading"><strong>{t('executionRoutingFlow')}</strong>
        <DispatchPreview disabled={disabled || dirty} />
      </div>
      {dirty && <span>{t('dispatchUnsaved')}</span>}
      <span>{t('executionRoutingHint')}</span>
      {targets.some(target => target.strategy.kind === 'natural-language') && <RoutingModelHint />}
    </div>

    <div className="dt-routing-heading">
      <h3>{t('executionRoutingAgents')} <span className="dt-count">{targets.length}</span></h3>
      {onInspectNodes && <button type="button" className="dt-routing-inspect-link" onClick={() => onInspectNodes('remote')}>{t('executionPlacement')} →</button>}
    </div>

    <p className="dt-routing-caption">{t('dispatchEligibilityHint')}</p>
    <div className="dt-routing-tiers">
      <div className="dt-routing-tier">
        <div className="dt-routing-tier-head">
          <span className="dt-section-title">{t('executionRoutingTierEmbedded')}</span>
          <span className="dt-count">{t('executionRoutingEnabledCount', { enabled: embeddedEntry.savedTarget ? 1 : 0, total: 1 })}</span>
        </div>
        <div className="dt-routing-tier-list">{renderEntry(embeddedEntry)}</div>
      </div>

      <div className="dt-routing-tier">
        <div className="dt-routing-tier-head">
          <span className="dt-section-title">{t('executionRoutingTierLocal')}</span>
          <span className="dt-count">{t('executionRoutingEnabledCount', {
            enabled: localEntries.filter(entry => entry.savedTarget).length,
            total: localEntries.length,
          })}</span>
        </div>
        <div className="dt-routing-tier-list">
          {localEntries.length ? renderTierEntries(localEntries) : <Hint>{t('acpCliEmpty')}</Hint>}
        </div>
      </div>

      <div className="dt-routing-tier">
        <div className="dt-routing-tier-head">
          <span className="dt-section-title">{t('executionRoutingTierRemote')}</span>
          <span className="dt-count">{remoteGroups.filter(group => group.online).length} / {remoteGroups.length}</span>
        </div>
        {remoteGroups.length ? <div className="dt-routing-nodes">
          {remoteGroups.map(group => {
            const expanded = !collapsedNodes.has(group.nodeId)
            return <div key={group.nodeId} className="dt-routing-node" data-open={expanded || undefined}>
              <button type="button" className="dt-routing-node-head" aria-expanded={expanded} onClick={() => toggleNodeOpen(group.nodeId)}>
                <span className="dt-row-meta">
                  <span className="dt-node-chevron"><Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={14} /></span>
                  <strong>{group.title}</strong>
                  <span className="dt-routing-node-badge" data-online={group.online || undefined}>
                    {t(group.online ? 'remoteNodeOnline' : 'remoteNodeOffline')}
                  </span>
                  {group.online && <span className="dt-hint"><NodeLoad {...group} /></span>}
                </span>
                <span className="dt-count">{t('executionRoutingEnabledCount', {
                  enabled: group.enabledCount,
                  total: group.entries.length,
                })}</span>
              </button>
              {expanded && <div className="dt-routing-node-body">
                {group.entries.length ? renderTierEntries(group.entries) : <Hint>{t('acpCliEmpty')}</Hint>}
              </div>}
            </div>
          })}
        </div> : <Hint>{t('executionRoutingNoRemoteNodes')}</Hint>}
      </div>
    </div>

    <div className="dt-routing-rules-section">
      <div className="dt-routing-heading">
        <h3>{t('executionRoutingRules')}</h3>
        <Button size="sm" variant="outline" disabled={disabled || targets.length < 2 || routing.rules.length >= 10_001}
          icon={<Icon name="plus" size={13} />} onClick={addRule}>{t('executionRoutingAddRule')}</Button>
      </div>
      <p className="dt-routing-caption">{t('executionRoutingRulesHint')}</p>
      {targets.length < 2 && routing.rules.length === 0 && <Hint>{t('executionRoutingRulesNeedTwo')}</Hint>}
      {routing.rules.length > 0 && <div className="dt-routing-rules">
        {routing.rules.map((rule, index) => <div className="dt-routing-rule" key={rule.id}>
          <span className="dt-routing-rule-order" aria-hidden="true">#{index + 1}</span>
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
            {targets.map(item => <option key={item.id} value={item.id}>{label(item)}</option>)}
          </select></Field>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => update({ ...routing, rules: routing.rules.filter((_, i) => i !== index) })}>{t('executionRoutingRemove')}</Button>
        </div>)}
      </div>}
    </div>

    <Modal
      open={pendingDisable !== null}
      onClose={() => setPendingDisable(null)}
      title={t('routingRemoveConfirmTitle')}
      closeLabel={t('close')}
      description={pendingDisable ? t('routingRemoveConfirmMessage', { name: pendingDisable.name }) : undefined}
      footer={<>
        <Button variant="ghost" onClick={() => setPendingDisable(null)}>{t('cancel')}</Button>
        <Button variant="primary" onClick={() => {
          if (pendingDisable) removeTargetById(pendingDisable.id)
          setPendingDisable(null)
        }}>{t('confirm')}</Button>
      </>}
    />
  </div>
}
