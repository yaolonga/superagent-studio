/** Execution status view (active Tickets and pause control) and Execution settings group (Executor capacity and workspace environment). */
import { useEffect, useRef, useState } from 'react'
import { TICKET_FILTERS, type TicketFilter } from '../app/api.ts'
import { LIMITS } from '../limits.ts'
import { remoteClientEndpoints, remoteConnectionFlags } from '@superagent-studio/contracts/connection-config'
import { routeEligibility } from '@superagent-studio/contracts/eligibility'
import { profileOverrideValues, resolveAgentOptions, type AgentOptionChanges, type AgentPlacement } from '@superagent-studio/contracts/agent-defaults'
import { usePoll, type SettingsView, type SourceView, type StateView } from './api.ts'
import { DisclosureRow, Icon, InfoTip, Input, Pill, SegmentedControl, Switch, Tag } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { settingsRoute, type ExecutionTab } from './route.ts'
import { TicketLine } from './rows.tsx'
import { ConfigHistory, Field, Fields, ModelField, numberOf, useBlockDraft, useSettings } from './settings-kit.tsx'
import { RemoteNodesSection, type RemoteServerFormConfig } from './settings/remote-nodes.tsx'
import { CliSelector, LocalProviderDetails, useRuntimeProbe } from './settings/cli-workers.tsx'
import { AgentOptionsFields } from './settings/agent-options.tsx'
import { ExecutionRoutingEditor, normalizeExecutorRouting, type RoutingOption } from './settings/execution-routing.tsx'
import { CiTrialFields } from './settings/ci-trial.tsx'
import { directClientDrafts, directClientValues, persistDirectClients } from './settings/direct-clients.tsx'
import { localized, translateKey } from './text.ts'
import { ConfirmButton, Hint, LabelValue, LoadState, Section, StatusHead } from './widgets.tsx'
import { PageButtons } from './page-buttons.tsx'

export function ExecutionStatus({ filter: current, state, reload }: {
  filter: TicketFilter; state: StateView; reload: () => Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const limit = 20
  const [page, setPage] = useState({ filter: current, offset: 0 })
  const offset = page.filter === current ? page.offset : 0
  const { data: response, error, reload: reloadTickets } = usePoll(async signal => ({ filter: current, offset,
    data: await call('GET tickets', { signal, query: { state: current, limit, offset: offset || undefined } }),
  }), [current, offset])
  const data = response?.filter === current && response.offset === offset ? response.data : undefined
  useEffect(() => {
    // Other operators may have moved the last item off the page.
    if (data && offset > 0 && offset >= data.total) setPage({ filter: current, offset: Math.max(0, Math.floor((data.total - 1) / limit) * limit) })
  }, [data, current, offset])
  const { paused, load: { maxWorkers } } = state
  // Pausing uses its own block revision so toggling pause does not invalidate an open Execution settings draft.
  const pause = async () => { await call('POST executor/pause', { body: { paused: !paused } }); await reload() }
  const status = state.setup.problem ? { tone: 'warning', label: t('executorWaitingSetup') } : paused ? { tone: 'warning',
    label: t('processingPaused') }
    : { tone: 'ongoing', label: t('executorRunning') }
  const action = paused ? 'resumeProcessing' : 'pauseProcessing'
  return <>
    <StatusHead hint={t('executionStatusIntro')} settings="execution" />
    <div className="dt-row-meta dt-status-line">
      <span className="dt-status-text" data-state={status.tone}>{status.label}</span>
      {!state.setup.problem && <>
        <LabelValue label={t('executingLabel')}
          value={`${state.load.running} / ${maxWorkers}`} /><LabelValue label={t('queuedLabel')} value={state.load.queued} />
      </>}
      <ConfirmButton variant="outline" icon={paused ? 'play' : 'pause'} label={t(action)} title={t(action)} message={t(paused
        ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')}
        onConfirm={pause} />
    </div>
    <div className="dt-filters">
      {TICKET_FILTERS.map(value => <Pill key={value} active={current === value}
        onClick={() => { setPage({ filter: value, offset: 0 }); navigate({ page: 'execution', query: value === 'open' ? {} : { filter: value } },
          true) }}>{t(`ticketFilter.${value}`)}</Pill>)}
    </div>
    {current === 'idle' && <Hint>{t('idleHint')}</Hint>}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(ticket => ticket.stage === 'person'
      ? <TicketLine key={ticket.id} ticket={ticket} question
        onChanged={reloadTickets} /> : <TicketLine key={ticket.id} ticket={ticket} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data && <PageButtons offset={offset} limit={limit} total={data.total} onPage={offset => setPage({ filter: current, offset })} />}
  </>
}

const firstSentence = (text: string): string => /^[^。；;.]*(?:[。；;]|\.(?=\s|$))?/.exec(text)?.[0] ?? text
function EnvironmentVariables({ groups, sources,
  onPick }: { groups: SettingsView['environment']['variables']; sources: SourceView[]; onPick: (key: string) => void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const owner = (id: string) => id === 'executor' ? t('term.executor') : localized(t, sources.find(source => source.id === id)?.title ?? id)
  const count = groups.reduce((sum, group) => sum + group.variables.length, 0)
  return <DisclosureRow icon={<Icon name="hash" />} title={<>{t('environmentVariables')} <span className="dt-count">{count}</span></>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('environmentPick')}</Hint>
      <table className="dt-table">
        <thead><tr><th>{t('environmentKey')}</th><th>{t('environmentDescription')}</th><th>{t('environmentOwner')}</th></tr></thead>
        <tbody>{groups.flatMap(group => group.variables.map(variable => <tr key={variable.key}>
          <td><button type="button" className="dt-textlink dt-mono" onClick={() => onPick(variable.key)}>{variable.key}</button></td>
          <td title={localized(t, variable.description)}>{firstSentence(localized(t, variable.description))}</td>
          <td>{owner(group.owner)}{!group.enabled && <span className="dt-hint"> · {t('sourceOff')}</span>}</td>
        </tr>))}</tbody>
      </table>
    </div>
  </DisclosureRow>
}
function routingTargetId(nodeId: string, providerId: string): string {
  let hash = 0xcbf29ce484222325n
  for (const char of `${nodeId}\0${providerId}`) {
    hash ^= BigInt(char.codePointAt(0)!)
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return `remote-${hash.toString(16).padStart(16, '0')}`
}

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

export function ExecutionSettings({ tab = 'routing' }: { tab?: ExecutionTab }) {
  const { t, call, navigate } = usePanel()
  const { blocks, environment, sources, executionProviders } = useSettings().settings
  const registrations = new Map(executionProviders.map(provider => [provider.id, provider]))
  const definitions = executionProviders.flatMap(provider => provider.configuration ? [provider.configuration] : [])
  const local = useRuntimeProbe(options => call('GET execution/provider-runtimes', options))
  const runtimeById = new Map((local.data?.providers ?? []).map(provider => [provider.id, provider]))
  const localChoices = executionProviders.map(provider => {
    const choiceLabel = provider.configuration?.editor?.runtimeSection?.choiceLabel
    const status = runtimeById.get(provider.id)
    return { id: provider.id, title: choiceLabel ? translateKey(t, choiceLabel) : provider.title, available: status?.state === 'available',
      version: choiceLabel ? undefined : status?.binaryVersion, error: status?.detail }
  })
  const availableLocal = localChoices.filter(item => item.available)
  const { data: remoteNodes, error: remoteNodesError, recheck: recheckRemoteNodes } = useRuntimeProbe(
    options => call('GET execution/remote-nodes', options),
  )
  const { data: hubNodes, error: hubNodesError, reload: reloadHubNodes } = usePoll(
    () => call('GET execution/hub-nodes'),
    [blocks.executor.revision],
  )
  const refreshRemoteNodes = async () => {
    await Promise.all([recheckRemoteNodes(), reloadHubNodes()])
  }
  // Keep raw user text (such as separators between blocked commands) in the draft and parse only on save.
  const executor = blocks.executor.value
  const connectionFlags = remoteConnectionFlags(executor.remoteServer)
  const directTokenIndices = new Set(blocks.executor.directTokenIndices)
  const savedDirectClients = remoteClientEndpoints(executor.remoteServer).map(({ url, enabled }, index) =>
    ({ url, enabled, hasToken: directTokenIndices.has(index) }))
  const saved = {
    ...executor,
    routing: normalizeExecutorRouting(executor.routing),
    manualReviewOnly: executor.manualReviewOnly ?? false,
    allowInternalSubagents: executor.allowInternalSubagents ?? true,
    ...profileOverrideValues(definitions, executor, true),
    remoteServer: {
      serverEnabled: connectionFlags.server,
      clientEnabled: connectionFlags.client,
      mode: executor.remoteServer?.mode ?? 'server',
      host: executor.remoteServer?.host ?? '0.0.0.0',
      port: String(executor.remoteServer?.port ?? 19830),
      tokens: (executor.remoteServer?.tokens ?? []).join(' '),
      clients: directClientDrafts(savedDirectClients),
      hubEnabled: connectionFlags.hub,
      hubEndpointUrl: executor.remoteServer?.hub?.endpointUrl ?? '',
      hubToken: executor.remoteServer?.hub?.token ?? '',
    },
    maxWorkers: String(executor.maxWorkers),
    worktreeTtlDays: String(executor.worktreeTtlDays),
    watchdogMinutes: String(executor.watchdogMinutes),
    diagnosticEnabled: executor.semanticWatchdog?.enabled ?? false,
    diagnosticModel: executor.semanticWatchdog?.model ?? null,
    diagnosticLimit: String(executor.semanticWatchdog?.dailyLimit ?? 12),
    turnTimeoutMinutes: String(executor.turnTimeoutMinutes ?? 60),
    blockedCommands: executor.blockedCommands.join(' '),
  }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision,
    value => {
      const { endpointUrl: _endpointUrl, ...savedConnection } = executor.remoteServer ?? {}
      const base = {
        model: value.model,
        maxWorkers: numberOf(value.maxWorkers),
        directory: value.directory,
        prepare: value.prepare,
        blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean),
        reviewGate: value.reviewGate,
        ...(value.manualReviewOnly || executor.manualReviewOnly !== undefined ? { manualReviewOnly: value.manualReviewOnly } : {}),
        routing: normalizeExecutorRouting(value.routing),
        ...(value.allowInternalSubagents === false || executor.allowInternalSubagents !== undefined
          ? { allowInternalSubagents: value.allowInternalSubagents }
          : {}),
        ...(value.remoteServer.serverEnabled || value.remoteServer.clientEnabled || value.remoteServer.hubEnabled
          || value.remoteServer.clients.length > 0 || executor.remoteServer !== undefined
          ? {
              remoteServer: {
                ...savedConnection,
                enabled: value.remoteServer.serverEnabled || value.remoteServer.clientEnabled || value.remoteServer.hubEnabled,
                serverEnabled: value.remoteServer.serverEnabled,
                clientEnabled: value.remoteServer.clientEnabled,
                mode: value.remoteServer.mode,
                host: value.remoteServer.host.trim() || '0.0.0.0',
                port: numberOf(value.remoteServer.port),
                tokens: value.remoteServer.tokens.split(/[\s,]+/).map(t => t.trim()).filter(Boolean),
                clients: directClientValues(t, value.remoteServer.clients, savedDirectClients),
                hub: {
                  enabled: value.remoteServer.hubEnabled,
                  endpointUrl: value.remoteServer.hubEndpointUrl.trim(),
                  token: value.remoteServer.hubToken.trim(),
                },
              },
            }
          : {}),
        watchdogMinutes: numberOf(value.watchdogMinutes),
        ...(value.diagnosticEnabled ? { semanticWatchdog: {
          enabled: true, model: value.diagnosticModel, dailyLimit: numberOf(value.diagnosticLimit),
        } } : executor.semanticWatchdog?.enabled ? { semanticWatchdog: null } : {}),
        ...(value.ciTrial || executor.ciTrial ? { ciTrial: value.ciTrial ?? null } : {}),
        ...(numberOf(value.turnTimeoutMinutes) !== 60 || executor.turnTimeoutMinutes !== undefined
          ? { turnTimeoutMinutes: numberOf(value.turnTimeoutMinutes) }
          : {}),
        worktreeTtlDays: numberOf(value.worktreeTtlDays),
      }
      return { ...base, ...profileOverrideValues(definitions, { ...saved, ...value }) }
    }, persistDirectClients, 'executor-routing-v2')
  const value = {
    ...saved,
    ...draft.value,
    routing: normalizeExecutorRouting(draft.value.routing),
  }
  const optionOverrides = profileOverrideValues(definitions, value)
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  const editAgentOptions = (id: string, next: AgentOptionChanges) => {
    const key = registrations.get(id)?.configuration?.settingsKey
    if (!key) return
    const values = { ...optionOverrides[key] }
    for (const [field, option] of Object.entries(next)) {
      if (option === undefined) delete values[field]
      else values[field] = option
    }
    edit({ [key]: values })
  }
  const editRemoteServer = (next: Partial<RemoteServerFormConfig>) => edit({ remoteServer: { ...value.remoteServer, ...next } })
  // Browsing the inventory never changes the routing draft.
  const [activeTab, selectTab] = useState<ExecutionTab>(tab)
  useEffect(() => selectTab(tab), [tab])
  const setActiveTab = (next: ExecutionTab) => {
    selectTab(next)
    navigate(settingsRoute('execution', { tab: next }), true)
  }
  const [activePlacement, selectPlacement] = useState<'embedded' | 'local' | 'remote'>('embedded')
  const [localPreview, setLocalPreview] = useState<string>()
  const localProvider = localPreview ?? availableLocal[0]?.id ?? ''
  const localStatus = runtimeById.get(localProvider)
  const localConfig = registrations.get(localProvider)?.configuration
  const optionSettings = { ...optionOverrides, managerAgentDefaults: blocks.executor.managerAgentDefaults }
  const optionsFor = (id: string, placement: AgentPlacement) => {
    const configuration = registrations.get(id)?.configuration
    return configuration && resolveAgentOptions(configuration, optionSettings, placement)
  }
  const providerField = localConfig?.settingsKey
  const hasOverrides = providerField && Object.keys(optionOverrides[providerField] ?? {}).length > 0
  const hasManagerDefaults = blocks.executor.managerAgentDefaults?.some(entry => entry.agentId === localProvider)
  const remoteOnlineCount = (remoteNodes ?? []).filter(node => node.status === 'online').length
  const remoteTotalCount = (remoteNodes ?? []).length
  const configuredModel = (id: string, placement: AgentPlacement = 'local') => {
    const model = optionsFor(id, placement)?.model
    return typeof model === 'string' ? model.trim() : ''
  }
  const routingOptions: RoutingOption[] = [
    { target: { id: 'builtin-dsh', kind: 'embedded-dsh', strategy: { kind: 'fixed' } }, status: 'available', model: value.model?.model.trim() },
    ...executionProviders.map(({ id, capabilities }): RoutingOption => {
      const status = runtimeById.get(id)
      return { target: { id: `local-${id}`, kind: 'hosted-agent', providerId: id, nodeId: 'self', strategy: { kind: 'fixed' } },
        model: configuredModel(id) || status?.defaultModel,
        status: !local.data && !local.error ? 'checking' : routeEligibility(capabilities, capabilities, status, value.allowInternalSubagents) }
    }),
    ...(remoteNodes ?? []).flatMap(node => node.providers.map(({ providerId, defaultModel, probe }): RoutingOption => ({
      target: { id: routingTargetId(node.nodeId, providerId), kind: 'hosted-agent', providerId, nodeId: node.nodeId, strategy: { kind: 'fixed' } },
      model: configuredModel(providerId, 'remote') || defaultModel, hostname: node.ip || node.hostname,
      runningCount: node.status === 'online' ? node.runningCount : undefined,
      maxConcurrentAttempts: node.status === 'online' ? node.maxConcurrentAttempts : undefined,
      status: node.status !== 'online' ? 'offline' : routeEligibility(registrations.get(providerId)?.capabilities, probe.capabilities,
        probe, value.allowInternalSubagents),
    }))),
  ]
  const prepare = useRef<HTMLTextAreaElement>(null)
  const insert = (key: string) => {
    const field = prepare.current
    const at = field?.selectionStart ?? value.prepare.length, to = field?.selectionEnd ?? at
    edit({ prepare: `${value.prepare.slice(0, at)}"$${key}"${value.prepare.slice(to)}` })
    requestAnimationFrame(() => { field?.focus(); const caret = at + key.length + 3; field?.setSelectionRange(caret, caret) })
  }
  const revealInvalidTab = (target: EventTarget) => {
    if (!(target instanceof Element)) return
    const panel = target.closest<HTMLElement>('[data-exec-tab]')
    const tab = panel?.dataset.execTab as ExecutionTab | undefined
    if (tab && tab !== activeTab) {
      setActiveTab(tab)
      requestAnimationFrame(() => {
        if (target instanceof HTMLElement) target.focus()
        if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
          target.reportValidity?.()
        }
      })
    }
  }
  const tabDirty: Record<ExecutionTab, boolean> = {
    routing: !sameJson(value.routing, saved.routing),
    nodes: !sameJson(value.model, saved.model) || !sameJson(optionOverrides, profileOverrideValues(definitions, saved)) || !sameJson(value.remoteServer, saved.remoteServer),
    governance: value.maxWorkers !== saved.maxWorkers || value.turnTimeoutMinutes !== saved.turnTimeoutMinutes
      || value.watchdogMinutes !== saved.watchdogMinutes || value.worktreeTtlDays !== saved.worktreeTtlDays
      || value.reviewGate !== saved.reviewGate || value.manualReviewOnly !== saved.manualReviewOnly
      || value.allowInternalSubagents !== saved.allowInternalSubagents
      || value.diagnosticEnabled !== saved.diagnosticEnabled || !sameJson(value.diagnosticModel, saved.diagnosticModel)
      || value.diagnosticLimit !== saved.diagnosticLimit || !sameJson(value.ciTrial, saved.ciTrial),
    environment: value.directory !== saved.directory || value.prepare !== saved.prepare
      || value.blockedCommands !== saved.blockedCommands,
  }
  const execTabs: { id: ExecutionTab; label: string }[] = [
    { id: 'routing', label: t('executionTabRouting') },
    { id: 'nodes', label: t('executionTabNodes') },
    { id: 'governance', label: t('executionTabGovernance') },
    { id: 'environment', label: t('executionTabEnvironment') },
  ]
  return <div className="dt-form dt-exec-shell">
    <form className="dt-form dt-exec-form" onSubmit={event => { void draft.submit(event) }} onInvalidCapture={event => revealInvalidTab(event.target)}>
      <div className="dt-subtabs dt-exec-tabs" role="tablist" aria-label={t('executionTabsLabel')}>
        {execTabs.map(tab => <button key={tab.id} type="button" role="tab" id={`dt-exec-tab-${tab.id}`}
          aria-controls={`dt-exec-panel-${tab.id}`} aria-selected={activeTab === tab.id} className="dt-subtab"
          onClick={() => setActiveTab(tab.id)}>
          <span>{tab.label}</span>
          {tabDirty[tab.id] && <span className="dt-changed-dot" aria-hidden="true" />}
        </button>)}
      </div>
      <div className="dt-exec-scroll">
      <Fields disabled={draft.busy}>
        <div role="tabpanel" id="dt-exec-panel-routing" aria-labelledby="dt-exec-tab-routing" data-exec-tab="routing"
          className="dt-exec-tabpanel" hidden={activeTab !== 'routing'}>
          <div className="dt-form dt-block">
            <h2 className="dt-block-title">{t('executionRoutingTitle')}<InfoTip text={t('executorIntro')} /></h2>
            <ExecutionRoutingEditor
              value={value.routing}
              dirty={draft.dirty}
              disabled={draft.busy}
              discoveredTargets={routingOptions}
              providerTitle={id => registrations.get(id)?.title ?? id}
              onChange={routing => edit({ routing })}
              onInspectNodes={placement => {
                setActiveTab('nodes')
                selectPlacement(placement)
              }}
            />
          </div>
        </div>

        <div role="tabpanel" id="dt-exec-panel-nodes" aria-labelledby="dt-exec-tab-nodes" data-exec-tab="nodes"
          className="dt-exec-tabpanel" hidden={activeTab !== 'nodes'}>
          <div className="dt-form dt-block">
            <div className="dt-subhead">
              <h2 className="dt-block-title">{t('executionPlacement')}<InfoTip text={t('executionPlacementHint')} /></h2>
              <span className="dt-row-meta">
                <Tag tone={availableLocal.length ? 'success' : 'neutral'}>
                  {t('placementLocal')} {availableLocal.length}
                </Tag>
                <Tag tone={remoteOnlineCount ? 'success' : 'neutral'}>
                  {t('placementRemote')} {remoteOnlineCount}/{remoteTotalCount}
                </Tag>
              </span>
            </div>
            <Hint>{t('executionPlacementHint')}</Hint>
            <SegmentedControl
              label={t('executionPlacement')}
              disabled={draft.busy}
              value={activePlacement}
              options={[
                { value: 'embedded', label: t('placementEmbedded') },
                { value: 'local', label: t('placementLocal') },
                { value: 'remote', label: t('placementRemote') },
              ]}
              onChange={selectPlacement}
            />
            {activePlacement === 'embedded' && (
              <Section title={t('executorModel')} hint={t('executorModelHint')}>
                <ModelField id="dt-worker-model" value={value.model} onChange={model => edit({ model })} />
              </Section>
            )}
            {activePlacement === 'local' && (
              <>
                <CliSelector selected={localProvider} disabled={draft.busy} choices={localChoices} onSelect={setLocalPreview}
                  loading={!local.data && !local.error} error={local.error} refresh={() => { void local.recheck() }} />
                <div className="dt-cli-detail-card">
                  {localStatus && <LocalProviderDetails provider={localStatus} section={localConfig?.editor?.runtimeSection} recheck={() => { void local.recheck() }} />}
                  {localProvider && <AgentOptionsFields editor={localConfig?.editor} values={optionsFor(localProvider, 'local')}
                    metadata={localStatus} disabled={draft.busy || !localStatus} onChange={next => editAgentOptions(localProvider, next)} />}
                  {hasManagerDefaults && <Hint>{t('managerAgentDefaultsHint')}</Hint>}
                  {providerField && hasOverrides && <div>
                    <button type="button" className="dt-textlink" onClick={() => edit({ [providerField]: {} })}>
                      {t('resetAgentOverrides')}
                    </button>
                  </div>}
                </div>
              </>
            )}
            {activePlacement === 'remote' && (
              <RemoteNodesSection
                nodes={remoteNodes}
                nodesError={remoteNodesError}
                hubNodes={hubNodes}
                hubNodesError={hubNodesError}
                refreshNodes={refreshRemoteNodes}
                optionsFor={id => optionsFor(id, 'remote')}
                registrationOf={id => registrations.get(id)}
                remoteServer={value.remoteServer}
                savedDirectClients={savedDirectClients}
                savedServerEnabled={saved.remoteServer.serverEnabled}
                savedClientEnabled={saved.remoteServer.clientEnabled}
                savedHubEnabled={saved.remoteServer.hubEnabled}
                disabled={draft.busy}
                onChangeAgentOptions={editAgentOptions}
                onChangeServer={editRemoteServer}
              />
            )}
          </div>
        </div>

        <div role="tabpanel" id="dt-exec-panel-governance" aria-labelledby="dt-exec-tab-governance" data-exec-tab="governance"
          className="dt-exec-tabpanel" hidden={activeTab !== 'governance'}>
          <div className="dt-form dt-block">
            <h2 className="dt-block-title">{t('executionRuntimeGovernanceTitle')}<InfoTip text={t('executionRuntimeGovernanceHint')} /></h2>
            <div className="dt-grid2">
              <Field label={t('maxWorkers')} hint={t('maxWorkersHint')}>
                <Input type="number" min={LIMITS.maxWorkers.min} max={LIMITS.maxWorkers.max} required value={value.maxWorkers}
                  onChange={event => edit({ maxWorkers: event.target.value })} />
              </Field>
              <Field label={t('turnTimeoutMinutes')} hint={t('turnTimeoutMinutesHint')}>
                <Input type="number" min={0} max={1440} required value={value.turnTimeoutMinutes}
                  onChange={event => edit({ turnTimeoutMinutes: event.target.value })} />
              </Field>
              <Field label={t('watchdogMinutes')} hint={t('watchdogMinutesHint')}>
                <Input type="number" min={0} max={1440} required value={value.watchdogMinutes}
                  onChange={event => edit({ watchdogMinutes: event.target.value })} />
              </Field>
              <Field label={t('worktreeTtlDays')} hint={t('worktreeTtlDaysHint')}>
                <Input type="number" min={0} max={365} required value={value.worktreeTtlDays}
                  onChange={event => edit({ worktreeTtlDays: event.target.value })} />
              </Field>
            </div>
            <div className="dt-grid2">
              <Field label={t('reviewGate')} hint={t('reviewGateHint')}>
                <Switch checked={value.reviewGate} disabled={value.manualReviewOnly} onChange={reviewGate => edit({ reviewGate })} label={t('reviewGate')} />
              </Field>
              <Field label={t('manualReviewOnly')} hint={t('manualReviewOnlyHint')}>
                <Switch checked={value.manualReviewOnly} label={t('manualReviewOnly')}
                  onChange={manualReviewOnly => edit({ manualReviewOnly, reviewGate: manualReviewOnly || value.reviewGate })} />
              </Field>
              <Field label={t('allowInternalSubagents')} hint={t('allowInternalSubagentsHint')}>
                <Switch checked={value.allowInternalSubagents} onChange={allowInternalSubagents => edit({ allowInternalSubagents })} label={t('allowInternalSubagents')} />
              </Field>
            </div>
            <Field label={t('diagnosticEnabled')} hint={t('diagnosticHint')}>
              <Switch checked={value.diagnosticEnabled} onChange={diagnosticEnabled => edit({ diagnosticEnabled })} label={t('diagnosticEnabled')} />
            </Field>
            {value.diagnosticEnabled && <div className="dt-cli-detail-card">
              <Hint>{t('diagnosticModelHint')}</Hint>
              <ModelField id="dt-watchdog-model" required value={value.diagnosticModel} onChange={diagnosticModel => edit({ diagnosticModel })} />
              <Field label={t('diagnosticLimit')}>
                <Input type="number" min={1} max={96} required value={value.diagnosticLimit} onChange={event => edit({ diagnosticLimit: event.target.value })} />
              </Field>
            </div>}
          </div>

          <div className="dt-form dt-block">
            <CiTrialFields value={value.ciTrial} onChange={ciTrial => edit({ ciTrial })} />
          </div>
        </div>

        <div role="tabpanel" id="dt-exec-panel-environment" aria-labelledby="dt-exec-tab-environment" data-exec-tab="environment"
          className="dt-exec-tabpanel" hidden={activeTab !== 'environment'}>
          <div className="dt-form dt-block">
            <h2 className="dt-block-title">{t('term.environment')}<InfoTip text={t('environmentIntro')} /></h2>
            <Field label={t('executionDirectory')} hint={t('executionDirectoryHint')} note={value.directory ? undefined
              : t('executionDirectoryDefault', { root: environment.root })}>
              <Input className="dt-mono" value={value.directory} placeholder={t('executionDirectoryEmpty')} spellCheck={false} pattern="/.*"
                onChange={event => edit({ directory: event.target.value })} />
            </Field>
            <Field label={t('prepareCommand')} hint={t('prepareCommandHint')}>
              <textarea ref={prepare} className="dt-textarea dt-mono" rows={3} maxLength={LIMITS.prepareCommand} spellCheck={false}
                placeholder={t('prepareCommandEmpty')} value={value.prepare}
                onChange={event => edit({ prepare: event.target.value })} />
            </Field>
            <EnvironmentVariables groups={environment.variables} sources={sources} onPick={insert} />
            <Field label={t('blockedCommands')} hint={t('blockedCommandsHint')}>
              <Input className="dt-mono" value={value.blockedCommands} placeholder={t('blockedCommandsNone')} spellCheck={false}
                onChange={event => edit({ blockedCommands: event.target.value })} />
            </Field>
          </div>
        </div>
      </Fields>
      <ConfigHistory blocks={['executor', 'pause']} />
      </div>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
  </div>
}
