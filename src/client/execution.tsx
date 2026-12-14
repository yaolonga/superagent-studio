/** Execution status view (active Tickets and pause control) and Execution settings group (Executor capacity and workspace environment). */
import { useRef, useState, type ReactNode } from 'react'
import { TICKET_FILTERS, type ApiResponse, type TicketFilter } from '../app/api.ts'
import type { HubNodeInventoryItem } from '../execution/remote/hub-client.ts'
import { LIMITS } from '../limits.ts'
import { remoteConnectionFlags } from '../execution/remote/connection-config.ts'
import { usePoll, type SettingsView, type SourceView, type StateView } from './api.ts'
import { Button, DisclosureRow, Icon, InfoTip, Input, Pill, SegmentedControl, Switch, Tag } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { TicketLine } from './rows.tsx'
import { ConfigHistory, Field, Fields, ModelField, numberOf, useBlockDraft, useSettings } from './settings-kit.tsx'
import { ExecutionRoutingEditor } from './settings/execution-routing.tsx'
import { localized } from './text.ts'
import { ConfirmButton, Hint, KeyValues, LabelValue, LoadMore, LoadState, Section, StatusHead } from './widgets.tsx'

export function ExecutionStatus({ filter: current, state, reload }: {
  filter: TicketFilter; state: StateView; reload: () => Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(20)
  const { data, error, reload: reloadTickets } = usePoll(() => call('GET tickets', { query: { state: current, limit } }), [current, limit])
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
        onClick={() => { setLimit(20); navigate({ page: 'execution', query: value === 'open' ? {} : { filter: value } },
          true) }}>{t(`ticketFilter.${value}`)}</Pill>)}
    </div>
    {current === 'idle' && <Hint>{t('idleHint')}</Hint>}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(ticket => ticket.stage === 'person'
      ? <TicketLine key={ticket.id} ticket={ticket} question
        onChanged={reloadTickets} /> : <TicketLine key={ticket.id} ticket={ticket} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 20)} />}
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
type CodexFormConfig = { model: string; reasoningEffort: string; sandbox: 'workspace-write' | 'read-only' | 'danger-full-access' }
type ClaudeFormConfig = { model: string; effort: string; permissionMode: 'bypassPermissions' | 'acceptEdits' | 'dontAsk' }
const FALLBACK_CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
const FALLBACK_CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

interface CliRuntimeInfo {
  readonly state: 'available' | 'missing' | 'misconfigured'
  readonly source: 'env-override' | 'system-path' | 'default-install' | 'none'
  readonly binaryPath?: string
  readonly binaryVersion?: string
  readonly authentication: 'known-valid' | 'required' | 'unknown'
  readonly detail?: string
}

/** Consume the manual probe once, even if the request fails. Routine polls only read cached status. */
function useRuntimeProbe<T>(load: (options?: { query: { refresh: '1' } }) => Promise<T>) {
  const requested = useRef(false)
  const { data, error, reload } = usePoll(() => {
    const refresh = requested.current
    requested.current = false
    return load(refresh ? { query: { refresh: '1' } } : undefined)
  }, [])
  const recheck = () => {
    requested.current = true
    return reload()
  }
  return { data, error, recheck }
}

function CliRuntimeSection({
  title,
  hint,
  data,
  error,
  authText,
  onRecheck,
}: {
  title: string
  hint: string
  data: CliRuntimeInfo | undefined
  error: Error | undefined
  authText: string
  onRecheck: () => void
}) {
  const { t } = usePanel()
  const tone = data?.state === 'available' ? 'success' : data?.state === 'misconfigured' ? 'danger' : 'warning'
  return (
    <Section title={title} hint={hint}>
      <LoadState error={error} loading={!data} />
      {data && <div className="dt-kv-stack">
        <div className="dt-row-meta">
          <Tag tone={tone}>{t(`codexState.${data.state}`)}</Tag>
          <Button size="sm" variant="outline" onClick={onRecheck}>{t('codexRecheck')}</Button>
        </div>
        <KeyValues rows={[
          [t('codexSourceLabel'), t(`codexSource.${data.source}`)],
          ...data.binaryPath ? [[t('codexPathLabel'), <span className="dt-mono">{data.binaryPath}</span>] as [string, ReactNode]] : [],
          ...data.binaryVersion ? [[t('codexVersionLabel'), <span className="dt-mono">{data.binaryVersion}</span>] as [string, ReactNode]] : [],
          [t('codexAuthLabel'), authText],
        ]} />
        {data.detail && <Hint>{data.detail}</Hint>}
      </div>}
    </Section>
  )
}

function CodexOptionsFields({
  codex,
  disabled,
  models,
  defaultModel,
  onChange,
}: {
  codex: CodexFormConfig
  disabled: boolean
  models?: readonly { slug: string; displayName?: string; defaultReasoningLevel?: string; supportedReasoningLevels?: readonly string[] }[]
  defaultModel?: string
  onChange: (next: Partial<CodexFormConfig>) => void
}) {
  const { t } = usePanel()
  const modelList = models ?? []
  const activeModel = codex.model.trim() || defaultModel || ''
  const selectedModel = modelList.find(item => item.slug === activeModel)
  const effortOptions = selectedModel?.supportedReasoningLevels?.length
    ? selectedModel.supportedReasoningLevels
    : FALLBACK_CODEX_EFFORTS
  return <>
    <div className="dt-grid2">
      <Field label={t('codexModel')} hint={t('codexModelHint')} note={defaultModel ? t('codexDefaultModel', { model: defaultModel }) : undefined}>
        <Input className="dt-mono" list="dt-codex-models" value={codex.model}
          placeholder={defaultModel || 'o4-mini / gpt-5-codex'} spellCheck={false}
          onChange={event => onChange({ model: event.target.value })} />
      </Field>
      <Field label={t('codexReasoningEffort')} hint={t('codexReasoningEffortHint')}
        note={selectedModel?.defaultReasoningLevel ? t('codexDefaultEffort', { effort: selectedModel.defaultReasoningLevel }) : undefined}>
        <Input className="dt-mono" list="dt-codex-efforts" value={codex.reasoningEffort}
          placeholder={selectedModel?.defaultReasoningLevel || t('modelEffortDefault')} spellCheck={false}
          onChange={event => onChange({ reasoningEffort: event.target.value })} />
      </Field>
    </div>
    <datalist id="dt-codex-models">
      {modelList.map(item => <option key={item.slug} value={item.slug}>
        {item.displayName && item.displayName !== item.slug ? `${item.displayName} (${item.slug})` : item.slug}
      </option>)}
    </datalist>
    <datalist id="dt-codex-efforts">
      {effortOptions.map(effort => <option key={effort} value={effort}>{effort}</option>)}
    </datalist>
    <Field label={t('codexSandbox')} hint={t('codexSandboxHint')}>
      <SegmentedControl
        label={t('codexSandbox')}
        disabled={disabled}
        value={codex.sandbox}
        options={[
          { value: 'workspace-write', label: 'workspace-write' },
          { value: 'read-only', label: 'read-only' },
          { value: 'danger-full-access', label: 'danger-full-access' },
        ]}
        onChange={sandbox => onChange({ sandbox })}
      />
    </Field>
  </>
}

function CodexSettingsSection({
  runtime,
  codex,
  disabled,
  onChange,
}: {
  runtime: ReturnType<typeof useRuntimeProbe<ApiResponse<'GET execution/codex-runtime'>>>
  codex: CodexFormConfig
  disabled: boolean
  onChange: (next: Partial<CodexFormConfig>) => void
}) {
  const { t } = usePanel()
  const { data, error, recheck } = runtime
  return <>
    <CliRuntimeSection
      title={t('codexRuntime')}
      hint={t('codexRuntimeHint')}
      data={data}
      error={error}
      authText={data ? t(`codexAuth.${data.authentication}`) : ''}
      onRecheck={() => { void recheck() }}
    />
    <CodexOptionsFields codex={codex} disabled={disabled} models={data?.models} defaultModel={data?.defaultModel} onChange={onChange} />
  </>
}

function ClaudeOptionsFields({
  claude,
  disabled,
  models,
  defaultModel,
  defaultEffortFromRuntime,
  onChange,
}: {
  claude: ClaudeFormConfig
  disabled: boolean
  models?: readonly { slug: string; displayName?: string; defaultEffortLevel?: string; supportedEffortLevels?: readonly string[] }[]
  defaultModel?: string
  defaultEffortFromRuntime?: string
  onChange: (next: Partial<ClaudeFormConfig>) => void
}) {
  const { t } = usePanel()
  const modelList = models ?? []
  const activeModel = claude.model.trim() || defaultModel || ''
  const selectedModel = modelList.find(item => item.slug === activeModel)
  const effortOptions = selectedModel?.supportedEffortLevels?.length
    ? selectedModel.supportedEffortLevels
    : FALLBACK_CLAUDE_EFFORTS
  const defaultEffort = selectedModel?.defaultEffortLevel || defaultEffortFromRuntime
  return <>
    <div className="dt-grid2">
      <Field label={t('claudeModel')} hint={t('claudeModelHint')} note={defaultModel ? t('claudeDefaultModel', { model: defaultModel }) : undefined}>
        <Input className="dt-mono" list="dt-claude-models" value={claude.model}
          placeholder={defaultModel || 'sonnet / opus'} spellCheck={false}
          onChange={event => onChange({ model: event.target.value })} />
      </Field>
      <Field label={t('claudeEffort')} hint={t('claudeEffortHint')}
        note={defaultEffort ? t('claudeDefaultEffort', { effort: defaultEffort }) : undefined}>
        <Input className="dt-mono" list="dt-claude-efforts" value={claude.effort}
          placeholder={defaultEffort || t('modelEffortDefault')} spellCheck={false}
          onChange={event => onChange({ effort: event.target.value })} />
      </Field>
    </div>
    <datalist id="dt-claude-models">
      {modelList.map(item => <option key={item.slug} value={item.slug}>
        {item.displayName && item.displayName !== item.slug ? `${item.displayName} (${item.slug})` : item.slug}
      </option>)}
    </datalist>
    <datalist id="dt-claude-efforts">
      {effortOptions.map(effort => <option key={effort} value={effort}>{effort}</option>)}
    </datalist>
    <Field label={t('claudePermissionMode')} hint={t('claudePermissionModeHint')}>
      <SegmentedControl
        label={t('claudePermissionMode')}
        disabled={disabled}
        value={claude.permissionMode}
        options={[
          { value: 'bypassPermissions', label: 'bypassPermissions' },
          { value: 'acceptEdits', label: 'acceptEdits' },
          { value: 'dontAsk', label: 'dontAsk' },
        ]}
        onChange={permissionMode => onChange({ permissionMode })}
      />
    </Field>
  </>
}

function ClaudeSettingsSection({
  runtime,
  claude,
  disabled,
  onChange,
}: {
  runtime: ReturnType<typeof useRuntimeProbe<ApiResponse<'GET execution/claude-runtime'>>>
  claude: ClaudeFormConfig
  disabled: boolean
  onChange: (next: Partial<ClaudeFormConfig>) => void
}) {
  const { t } = usePanel()
  const { data, error, recheck } = runtime
  return <>
    <CliRuntimeSection
      title={t('claudeRuntime')}
      hint={t('claudeRuntimeHint')}
      data={data}
      error={error}
      authText={data ? t(`claudeAuth.${data.authentication}`) : ''}
      onRecheck={() => { void recheck() }}
    />
    <ClaudeOptionsFields
      claude={claude}
      disabled={disabled}
      models={data?.models}
      defaultModel={data?.defaultModel}
      defaultEffortFromRuntime={data?.defaultEffort}
      onChange={onChange}
    />
  </>
}

type RemoteServerFormConfig = {
  serverEnabled: boolean
  clientEnabled: boolean
  mode: 'server' | 'client'
  host: string
  port: string
  tokens: string
  endpointUrl: string
  clientToken: string
  hubEnabled: boolean
  hubEndpointUrl: string
  hubToken: string
}

function routingTargetId(nodeId: string, providerId: string): string {
  let hash = 0xcbf29ce484222325n
  for (const char of `${nodeId}\0${providerId}`) {
    hash ^= BigInt(char.codePointAt(0)!)
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return `remote-${hash.toString(16).padStart(16, '0')}`
}

function generateRemoteToken(): string {
  const bytes = new Uint8Array(18)
  globalThis.crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `dshn_${hex}`
}

function RemoteNodesSection({
  nodes,
  nodesError,
  hubNodes,
  hubNodesError,
  refreshNodes,
  selectedNodeId,
  selectedDriver,
  codex,
  claude,
  remoteServer,
  savedServerEnabled,
  savedClientEnabled,
  savedHubEnabled,
  disabled,
  onSelectNode,
  onSelectDriver,
  onChangeCodex,
  onChangeClaude,
  onChangeServer,
}: {
  nodes: readonly {
    nodeId: string
    nodeIncarnation: string
    hostname: string
    platform: string
    arch: string
    agentHostVersion: string
    stateDir?: string
    status: 'online' | 'offline'
    lastSeenAt: string
    providers: readonly {
      providerId: string
      adapterVersion: string
      binaryPath?: string
      source?: 'env-override' | 'system-path' | 'default-install' | 'none'
      homeDir?: string
      defaultModel?: string
      defaultEffort?: string
      models?: readonly {
        slug: string
        displayName?: string
        defaultReasoningLevel?: string
        supportedReasoningLevels?: readonly string[]
        defaultEffortLevel?: string
        supportedEffortLevels?: readonly string[]
      }[]
      probe: {
        runtimeId: string
        state: 'available' | 'missing' | 'incompatible' | 'misconfigured' | 'unknown'
        binaryVersion?: string
        authentication: 'known-valid' | 'required' | 'unknown'
        capabilities: {
          images: readonly string[]
          subagents: string
          cancellation: string
        }
        checkedAt: string
      }
    }[]
  }[] | undefined
  nodesError: Error | undefined
  hubNodes: readonly HubNodeInventoryItem[] | undefined
  hubNodesError: Error | undefined
  refreshNodes: () => Promise<void>
  selectedNodeId: string
  selectedDriver: string
  codex: CodexFormConfig
  claude: ClaudeFormConfig
  remoteServer: RemoteServerFormConfig
  savedServerEnabled: boolean
  savedClientEnabled: boolean
  savedHubEnabled: boolean
  disabled: boolean
  onSelectNode: (nodeId: string, defaultProvider?: string) => void
  onSelectDriver: (driver: 'codex' | 'claude-code') => void
  onChangeCodex: (next: Partial<CodexFormConfig>) => void
  onChangeClaude: (next: Partial<ClaudeFormConfig>) => void
  onChangeServer: (next: Partial<RemoteServerFormConfig>) => void
}) {
  const { t, call } = usePanel()
  const [guideOpen, setGuideOpen] = useState(false)
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({})
  const { data: nics } = usePoll(() => call('GET execution/network-interfaces'), [])
  const firstToken = remoteServer.tokens.split(/[\s,]+/).find(Boolean) || '<token>'
  const portText = remoteServer.port.trim() || '19830'
  const connectionsUnsaved = remoteServer.serverEnabled !== savedServerEnabled
    || remoteServer.clientEnabled !== savedClientEnabled || remoteServer.hubEnabled !== savedHubEnabled
  const nicOptions = nics ?? [
    { address: '0.0.0.0', label: '0.0.0.0 (All interfaces)', family: 'any' as const },
    { address: '127.0.0.1', label: '127.0.0.1 (Loopback)', family: 'IPv4' as const },
  ]
  const hasSavedHost = nicOptions.some(o => o.address === remoteServer.host)
  const isExpanded = (nodeId: string) => expandedNodes[nodeId] ?? (selectedNodeId === nodeId)
  const toggleNode = (nodeId: string, defaultProvider?: string, canSelect = true) => {
    const nextOpen = !isExpanded(nodeId)
    setExpandedNodes(prev => ({ ...prev, [nodeId]: nextOpen }))
    if (canSelect && (nextOpen || selectedNodeId !== nodeId)) onSelectNode(nodeId, defaultProvider)
  }
  const hubById = new Map((hubNodes ?? []).filter(item => item.node).map(item => [item.nodeId, item]))
  const displayNodes = nodes ?? []
  return (
    <div className="dt-form">
      <div className="dt-form dt-block">
        <Section title={t('remoteNodesTitle')} hint={t('remoteNodesHint')}>
          <Field label={t('remoteServerEnabled')} hint={t('remoteServerEnabledHint')}>
            <Switch checked={remoteServer.serverEnabled} label={t('remoteServerEnabled')}
              onChange={serverEnabled => onChangeServer({ serverEnabled })} />
          </Field>
          {remoteServer.serverEnabled && (
            <>
              <div className="dt-grid2">
                <Field label={t('remoteServerHost')} hint={t('remoteServerHostHint')}>
                  <select className="dt-select dt-mono" aria-label={t('remoteServerHost')} disabled={disabled}
                    value={remoteServer.host} onChange={event => onChangeServer({ host: event.target.value })}>
                    {!hasSavedHost && remoteServer.host && <option value={remoteServer.host}>{remoteServer.host}</option>}
                    {nicOptions.map(nic => <option key={nic.address} value={nic.address}>{nic.label}</option>)}
                  </select>
                </Field>
                <Field label={t('remoteServerPort')} hint={t('remoteServerPortHint')}>
                  <Input type="number" min={1} max={65535} value={remoteServer.port} placeholder="19830"
                    onChange={event => onChangeServer({ port: event.target.value })} />
                </Field>
              </div>
              <Field label={t('remoteServerTokens')} hint={t('remoteServerTokensHint')}>
                <Input className="dt-mono" value={remoteServer.tokens} placeholder="my-secret-token" spellCheck={false}
                  onChange={event => onChangeServer({ tokens: event.target.value })}
                  suffix={<button type="button" className="dt-input-action" disabled={disabled}
                    onClick={() => onChangeServer({ tokens: generateRemoteToken() })}>{t('remoteGenerateToken')}</button>} />
              </Field>
              <DisclosureRow icon={<Icon name="external" />} title={t('remoteNodesGuide')} open={guideOpen}
                onToggle={() => setGuideOpen(!guideOpen)}>
                <div className="dt-disclosure-body"><pre className="dt-mono">
                  {`node lib/agent-host.js --server ws://127.0.0.1:${portText}/ws/nodes --node-id win-dev-01 --token ${firstToken}`}
                </pre></div>
              </DisclosureRow>
            </>
          )}
          <Field label={t('remoteClientEnabled')} hint={t('remoteClientEnabledHint')}>
            <Switch checked={remoteServer.clientEnabled} label={t('remoteClientEnabled')}
              onChange={clientEnabled => onChangeServer({ clientEnabled })} />
          </Field>
          {remoteServer.clientEnabled && (
            <>
              <div className="dt-grid2">
                <Field label={t('remoteClientEndpoint')} hint={t('remoteClientEndpointHint')}>
                  <Input className="dt-mono" value={remoteServer.endpointUrl} placeholder="ws://127.0.0.1:19840/ws/nodes"
                    spellCheck={false} onChange={event => onChangeServer({ endpointUrl: event.target.value })} />
                </Field>
                <Field label={t('remoteClientToken')} hint={t('remoteClientTokenHint')}>
                  <Input className="dt-mono" value={remoteServer.clientToken} placeholder="optional-token"
                    spellCheck={false} onChange={event => onChangeServer({ clientToken: event.target.value })} />
                </Field>
              </div>
              <Hint>{t('remoteDirectHostGuideBody')}</Hint>
              <DisclosureRow icon={<Icon name="external" />} title={t('remoteDirectHostGuide')} open={guideOpen}
                onToggle={() => setGuideOpen(!guideOpen)}>
                <div className="dt-disclosure-body"><pre className="dt-mono">{`node lib/agent-host.js ui
# 在管理页设置 listen.host、listen.port 和上方相同的 Token
node lib/agent-host.js start -d`}</pre></div>
              </DisclosureRow>
            </>
          )}
          <Field label={t('remoteHubEnabled')} hint={t('remoteHubEnabledHint')}>
            <Switch checked={remoteServer.hubEnabled} label={t('remoteHubEnabled')}
              onChange={hubEnabled => onChangeServer({ hubEnabled })} />
          </Field>
          {remoteServer.hubEnabled && (
            <div className="dt-form">
              <Field label={t('remoteHubEndpoint')}>
                <Input className="dt-mono" placeholder="ws://manager:3090/ws/execution-hub/controller"
                  value={remoteServer.hubEndpointUrl} onChange={event => onChangeServer({ hubEndpointUrl: event.target.value })} />
              </Field>
              <Field label={t('remoteHubToken')}>
                <Input className="dt-mono" type="password" value={remoteServer.hubToken}
                  onChange={event => onChangeServer({ hubToken: event.target.value })} />
              </Field>
              <Hint>{t('remoteHubHint')}</Hint>
            </div>
          )}
        </Section>
      </div>

      <div className="dt-form dt-block">
        <div className="dt-subhead">
          <span className="dt-section-title">{t('remoteNodesListTitle')}</span>
          <Button size="sm" variant="outline" onClick={() => { void refreshNodes() }}>{t('codexRecheck')}</Button>
        </div>
        {connectionsUnsaved && <Hint>{t('remoteConnectionsUnsavedHint')}</Hint>}
        <div className="dt-subhead"><span className="dt-section-title">{t('remoteUsableNodes')}</span><span className="dt-hint">{t('remoteUsableNodesHint')}</span></div>
        <LoadState error={nodesError} loading={!nodes} />
        {displayNodes.length ? (
          <div className="dt-form">
            {displayNodes.map(node => {
              const hubItem = hubById.get(node.nodeId)
              const occupied = node.status !== 'online'
              const selected = selectedNodeId === node.nodeId && !occupied
              const open = isExpanded(node.nodeId)
              const providers = node.providers.filter(p => p.providerId === 'codex' || p.providerId === 'claude-code')
              const activeProviderId = providers.some(p => p.providerId === selectedDriver)
                ? (selectedDriver as 'codex' | 'claude-code')
                : ((providers[0]?.providerId as 'codex' | 'claude-code' | undefined) ?? (selectedDriver === 'claude-code' ? 'claude-code' : 'codex'))
              const activeProvider = providers.find(p => p.providerId === activeProviderId)
              const authText = activeProvider
                ? t(`${activeProviderId === 'claude-code' ? 'claudeAuth' : 'codexAuth'}.${activeProvider.probe.authentication}`)
                : ''
              return (
                <div key={node.nodeId} className="dt-node-card" data-selected={selected ? 'true' : 'false'} data-open={open ? 'true' : 'false'}>
                  <button
                    type="button"
                    className="dt-node-head"
                    aria-expanded={open}
                    disabled={disabled}
                    onClick={() => toggleNode(node.nodeId, node.providers[0]?.providerId, !occupied)}
                  >
                    <span className="dt-row-meta">
                      <span className="dt-node-chevron"><Icon name={open ? 'chevron-up' : 'chevron-down'} /></span>
                      <strong className="dt-mono">{node.nodeId}</strong>
                      <Tag tone={node.status === 'online' ? 'success' : 'warning'}>
                        {t(node.status === 'online' ? 'remoteNodeOnline' : 'remoteNodeOffline')}
                      </Tag>
                      {hubItem?.status === 'connected-here' && <Tag tone="success">{t('remoteNodeViaHub')}</Tag>}
                      <span className="dt-hint">{node.hostname} · {node.platform}/{node.arch}</span>
                    </span>
                    <span className="dt-row-meta">
                      {node.providers.map(p => (
                        <Tag key={p.providerId} tone={p.probe.state === 'available' ? 'success' : 'warning'}>
                          {p.providerId}
                        </Tag>
                      ))}
                    </span>
                  </button>
                  {open && (
                    <div className="dt-node-body">
                      <KeyValues rows={[
                        [t('remoteNodeHostLabel'), <span className="dt-mono">{node.hostname} ({node.platform}/{node.arch})</span>],
                        ...node.stateDir ? [[t('remoteNodeStateDirLabel'), <span className="dt-mono">{node.stateDir}</span>] as [string, ReactNode]] : [],
                        [t('remoteNodeVersionLabel'), <span className="dt-mono">v{node.agentHostVersion}</span>],
                        [t('remoteNodeIncarnationLabel'), <span className="dt-mono">{node.nodeIncarnation}</span>],
                      ]} />
                      {providers.length > 0 && (
                        <Field label={t('nodeExecutor')} hint={t('nodeExecutorHint')}>
                          <SegmentedControl
                            label={t('nodeExecutor')}
                            disabled={disabled || occupied}
                            value={activeProviderId}
                            options={providers.map(p => ({
                              value: p.providerId as 'codex' | 'claude-code',
                              label: p.providerId === 'claude-code' ? 'Claude Code' : 'Codex',
                            }))}
                            onChange={nextDriver => {
                              onSelectNode(node.nodeId, nextDriver)
                              onSelectDriver(nextDriver)
                            }}
                          />
                        </Field>
                      )}
                      {activeProvider && (
                        <KeyValues rows={[
                          [t('codexState.available'), <Tag tone={activeProvider.probe.state === 'available' ? 'success' : 'warning'}>
                            {activeProvider.probe.state === 'available' ? t('codexState.available') : activeProvider.probe.state}
                          </Tag>],
                          ...activeProvider.source
                            ? [[t('codexSourceLabel'), t(`codexSource.${activeProvider.source}`)] as [string, ReactNode]]
                            : [],
                          ...activeProvider.binaryPath
                            ? [[t('codexPathLabel'), <span className="dt-mono">{activeProvider.binaryPath}</span>] as [string, ReactNode]]
                            : [],
                          ...activeProvider.homeDir
                            ? [[t('remoteNodeHomeLabel'), <span className="dt-mono">{activeProvider.homeDir}</span>] as [string, ReactNode]]
                            : [],
                          ...activeProvider.probe.binaryVersion
                            ? [[t('codexVersionLabel'), <span className="dt-mono">{activeProvider.probe.binaryVersion}</span>] as [string, ReactNode]]
                            : [],
                          [t('codexAuthLabel'), authText],
                          [t('remoteNodeCapsLabel'), <span className="dt-mono">
                            {[
                              `images:${activeProvider.probe.capabilities.images.join(',') || 'none'}`,
                              `subagents:${activeProvider.probe.capabilities.subagents}`,
                              `cancel:${activeProvider.probe.capabilities.cancellation}`,
                            ].join(' · ')}
                          </span>],
                        ]} />
                      )}
                      {activeProviderId === 'claude-code'
                        ? (
                          <ClaudeOptionsFields
                            claude={claude}
                            disabled={disabled || occupied}
                            models={activeProvider?.models}
                            defaultModel={activeProvider?.defaultModel}
                            defaultEffortFromRuntime={activeProvider?.defaultEffort}
                            onChange={onChangeClaude}
                          />
                        )
                        : (
                          <CodexOptionsFields
                            codex={codex}
                            disabled={disabled || occupied}
                            models={activeProvider?.models}
                            defaultModel={activeProvider?.defaultModel}
                            onChange={onChangeCodex}
                          />
                        )}
                    </div>
                  )}
                </div>
              )
            })}
            {!displayNodes.some(n => n.nodeId === selectedNodeId) && <Hint>{t('remoteNodePickHint')}</Hint>}
          </div>
        ) : (
          <Hint>{t('remoteNodesEmpty')}</Hint>
        )}
        {(savedHubEnabled || remoteServer.hubEnabled) && <Section title={t('remoteHubInventory')} hint={t('remoteHubInventoryHint')}>
          <LoadState error={hubNodesError} loading={!hubNodes} />
          {hubNodes?.length ? <div className="dt-kv-stack">{hubNodes.map(item => <div key={item.nodeId} className="dt-row-meta">
            <strong className="dt-mono">{item.nodeId}</strong>
            <Tag tone={item.status === 'connected-here' ? 'success' : 'warning'}>{t(`remoteHubNode.${item.status}`)}</Tag>
            {item.error && <span className="dt-hint" role="alert">{item.error}</span>}
            {item.node && <span className="dt-hint">{item.node.hostname} · {item.node.platform}/{item.node.arch}</span>}
          </div>)}</div> : !hubNodesError && <Hint>{t('remoteHubInventoryEmpty')}</Hint>}
        </Section>}
      </div>
    </div>
  )
}

export function ExecutionSettings() {
  const { t, call } = usePanel()
  const { blocks, environment, sources } = useSettings().settings
  const localCodex = useRuntimeProbe(options => call('GET execution/codex-runtime', options))
  const localClaude = useRuntimeProbe(options => call('GET execution/claude-runtime', options))
  const localRoutingTargets = [
    ...(localCodex.data?.state === 'available' ? [{ id: 'local-codex', kind: 'hosted-agent' as const, providerId: 'codex', nodeId: 'self' }] : []),
    ...(localClaude.data?.state === 'available' ? [{ id: 'local-claude-code', kind: 'hosted-agent' as const, providerId: 'claude-code', nodeId: 'self' }] : []),
  ]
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
  const saved = {
    ...executor,
    driver: executor.driver ?? 'embedded-dsh',
    nodeId: executor.nodeId ?? 'self',
    allowInternalSubagents: executor.allowInternalSubagents ?? true,
    codex: {
      model: executor.codex?.model ?? '',
      reasoningEffort: executor.codex?.reasoningEffort ?? '',
      sandbox: executor.codex?.sandbox ?? 'workspace-write',
    },
    claude: {
      model: executor.claude?.model ?? '',
      effort: executor.claude?.effort ?? '',
      permissionMode: executor.claude?.permissionMode ?? 'bypassPermissions',
    },
    routingJson: executor.routing ? JSON.stringify(executor.routing, null, 2) : '',
    remoteServer: {
      serverEnabled: connectionFlags.server,
      clientEnabled: connectionFlags.client,
      mode: executor.remoteServer?.mode ?? 'server',
      host: executor.remoteServer?.host ?? '0.0.0.0',
      port: String(executor.remoteServer?.port ?? 19830),
      tokens: (executor.remoteServer?.tokens ?? []).join(' '),
      endpointUrl: executor.remoteServer?.endpointUrl ?? '',
      clientToken: executor.remoteServer?.clientToken ?? '',
      hubEnabled: connectionFlags.hub,
      hubEndpointUrl: executor.remoteServer?.hub?.endpointUrl ?? '',
      hubToken: executor.remoteServer?.hub?.token ?? '',
    },
    maxWorkers: String(executor.maxWorkers),
    worktreeTtlDays: String(executor.worktreeTtlDays),
    watchdogMinutes: String(executor.watchdogMinutes),
    turnTimeoutMinutes: String(executor.turnTimeoutMinutes ?? 60),
    blockedCommands: executor.blockedCommands.join(' '),
  }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision,
    value => {
      const base = {
        model: value.model,
        maxWorkers: numberOf(value.maxWorkers),
        directory: value.directory,
        prepare: value.prepare,
        blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean),
        reviewGate: value.reviewGate,
        ...(executor.routing ? { routing: executor.routing } : {}),
        ...(value.allowInternalSubagents === false || executor.allowInternalSubagents !== undefined
          ? { allowInternalSubagents: value.allowInternalSubagents }
          : {}),
        ...(value.nodeId && value.nodeId !== 'self' ? { nodeId: value.nodeId } : {}),
        ...(value.remoteServer.serverEnabled || value.remoteServer.clientEnabled || value.remoteServer.hubEnabled || executor.remoteServer !== undefined
          ? {
              remoteServer: {
                ...executor.remoteServer,
                enabled: value.remoteServer.serverEnabled || value.remoteServer.clientEnabled || value.remoteServer.hubEnabled,
                serverEnabled: value.remoteServer.serverEnabled,
                clientEnabled: value.remoteServer.clientEnabled,
                mode: value.remoteServer.mode,
                host: value.remoteServer.host.trim() || '0.0.0.0',
                port: numberOf(value.remoteServer.port),
                tokens: value.remoteServer.tokens.split(/[\s,]+/).map(t => t.trim()).filter(Boolean),
                endpointUrl: value.remoteServer.endpointUrl.trim(),
                clientToken: value.remoteServer.clientToken.trim(),
                hub: {
                  enabled: value.remoteServer.hubEnabled,
                  endpointUrl: value.remoteServer.hubEndpointUrl.trim(),
                  token: value.remoteServer.hubToken.trim(),
                },
              },
            }
          : {}),
        watchdogMinutes: numberOf(value.watchdogMinutes),
        ...(numberOf(value.turnTimeoutMinutes) !== 60 || executor.turnTimeoutMinutes !== undefined
          ? { turnTimeoutMinutes: numberOf(value.turnTimeoutMinutes) }
          : {}),
        worktreeTtlDays: numberOf(value.worktreeTtlDays),
      }
      const routingText = value.routingJson.trim()
      const routing = routingText ? JSON.parse(routingText) : undefined
      if (routing) base.routing = routing
      else delete base.routing
      if (value.driver === 'codex') {
        return { ...base, driver: 'codex' as const, codex: value.codex, ...(executor.claude ? { claude: value.claude } : {}) }
      }
      if (value.driver === 'claude-code') {
        return { ...base, driver: 'claude-code' as const, claude: value.claude, ...(executor.codex ? { codex: value.codex } : {}) }
      }
      return {
        ...base,
        ...(executor.driver ? { driver: value.driver } : {}),
        ...(executor.codex ? { codex: value.codex } : {}),
        ...(executor.claude ? { claude: value.claude } : {}),
      }
    })
  const value = draft.value
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  const editCodex = (next: Partial<typeof value.codex>) => edit({ codex: { ...value.codex, ...next } })
  const editClaude = (next: Partial<typeof value.claude>) => edit({ claude: { ...value.claude, ...next } })
  const editRemoteServer = (next: Partial<RemoteServerFormConfig>) => edit({ remoteServer: { ...value.remoteServer, ...next } })
  const [placementTab, setPlacementTab] = useState<'embedded' | 'local' | 'remote'>(
    () => saved.driver === 'embedded-dsh' ? 'embedded' : saved.nodeId !== 'self' ? 'remote' : 'local',
  )
  const [lastLocalDriver, setLastLocalDriver] = useState<'codex' | 'claude-code'>(
    () => saved.driver === 'claude-code' ? 'claude-code' : 'codex',
  )
  const [lastRemoteNodeId, setLastRemoteNodeId] = useState<string>(
    () => saved.nodeId !== 'self' ? saved.nodeId : '',
  )
  const activePlacement = placementTab === 'remote'
    ? 'remote'
    : value.driver === 'embedded-dsh'
      ? 'embedded'
      : 'local'
  const selectPlacement = (next: 'embedded' | 'local' | 'remote') => {
    setPlacementTab(next)
    if (next === 'embedded') {
      edit({ driver: 'embedded-dsh', nodeId: 'self' })
    } else if (next === 'local') {
      edit({ driver: value.driver === 'embedded-dsh' ? lastLocalDriver : value.driver, nodeId: 'self' })
    } else {
      const candidateNodeId = lastRemoteNodeId || remoteNodes?.find(n => n.status === 'online')?.nodeId || remoteNodes?.[0]?.nodeId || ''
      if (candidateNodeId) {
        setLastRemoteNodeId(candidateNodeId)
        const node = remoteNodes?.find(n => n.nodeId === candidateNodeId)
        const firstProvider = node?.providers[0]?.providerId
        edit({
          nodeId: candidateNodeId,
          ...(value.driver === 'embedded-dsh'
            ? { driver: firstProvider === 'claude-code' ? 'claude-code' : 'codex' }
            : {}),
        })
      }
    }
  }
  const selectLocalDriver = (next: 'codex' | 'claude-code') => {
    setLastLocalDriver(next)
    setPlacementTab('local')
    edit({ driver: next, nodeId: 'self' })
  }
  const selectRemoteNode = (nodeId: string, defaultProvider?: string) => {
    setLastRemoteNodeId(nodeId)
    setPlacementTab('remote')
    const nextDriver = defaultProvider === 'claude-code' ? 'claude-code' : 'codex'
    edit({ nodeId, driver: value.driver === 'embedded-dsh' ? nextDriver : value.driver })
  }
  const selectRemoteDriver = (next: 'codex' | 'claude-code') => {
    setPlacementTab('remote')
    edit({ driver: next })
  }
  const prepare = useRef<HTMLTextAreaElement>(null)
  const insert = (key: string) => {
    const field = prepare.current
    const at = field?.selectionStart ?? value.prepare.length, to = field?.selectionEnd ?? at
    edit({ prepare: `${value.prepare.slice(0, at)}"$${key}"${value.prepare.slice(to)}` })
    requestAnimationFrame(() => { field?.focus(); const caret = at + key.length + 3; field?.setSelectionRange(caret, caret) })
  }
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.executor')}<InfoTip text={t('executorIntro')} /></h2>
          <Field label={t('executionPlacement')} hint={t('executionPlacementHint')}>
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
          </Field>
          {activePlacement === 'embedded' && (
            <Section title={t('executorModel')} hint={t('executorModelHint')}>
              <ModelField id="dt-worker-model" value={value.model} onChange={model => edit({ model })} />
            </Section>
          )}
          {activePlacement === 'local' && (
            <>
              <Field label={t('nodeExecutor')} hint={t('nodeExecutorHint')}>
                <SegmentedControl
                  label={t('nodeExecutor')}
                  disabled={draft.busy}
                  value={value.driver === 'claude-code' ? 'claude-code' : 'codex'}
                  options={[
                    { value: 'codex', label: t('driverCodex') },
                    { value: 'claude-code', label: t('driverClaude') },
                  ]}
                  onChange={selectLocalDriver}
                />
              </Field>
              {value.driver === 'claude-code'
                ? <ClaudeSettingsSection runtime={localClaude} claude={value.claude} disabled={draft.busy} onChange={editClaude} />
                : <CodexSettingsSection runtime={localCodex} codex={value.codex} disabled={draft.busy} onChange={editCodex} />}
            </>
          )}
          {activePlacement === 'remote' && (
            <RemoteNodesSection
              nodes={remoteNodes}
              nodesError={remoteNodesError}
              hubNodes={hubNodes}
              hubNodesError={hubNodesError}
              refreshNodes={refreshRemoteNodes}
              selectedNodeId={value.nodeId}
              selectedDriver={value.driver}
              codex={value.codex}
              claude={value.claude}
              remoteServer={value.remoteServer}
              savedServerEnabled={saved.remoteServer.serverEnabled}
              savedClientEnabled={saved.remoteServer.clientEnabled}
              savedHubEnabled={saved.remoteServer.hubEnabled}
              disabled={draft.busy}
              onSelectNode={selectRemoteNode}
              onSelectDriver={selectRemoteDriver}
              onChangeCodex={editCodex}
              onChangeClaude={editClaude}
              onChangeServer={editRemoteServer}
            />
          )}
          <ExecutionRoutingEditor value={value.routingJson} disabled={draft.busy}
            seedTarget={value.driver === 'embedded-dsh' ? { id: 'builtin-dsh', kind: 'embedded-dsh' }
              : { id: `${value.nodeId === 'self' ? 'local' : 'remote'}-${value.driver}`, kind: 'hosted-agent', providerId: value.driver, nodeId: value.nodeId }}
            discoveredTargets={[
              { id: 'builtin-dsh', kind: 'embedded-dsh' },
              ...localRoutingTargets,
              ...(remoteNodes ?? []).filter(node => node.status === 'online').flatMap(({ providers, nodeId }) =>
                providers.filter(provider => (provider.providerId === 'codex' || provider.providerId === 'claude-code') && provider.probe.state === 'available')
                  .map(provider => ({ id: routingTargetId(nodeId, provider.providerId), kind: 'hosted-agent' as const, providerId: provider.providerId, nodeId }))),
            ]}
            onChange={routingJson => edit({ routingJson })} />
          <Field label={t('maxWorkers')} hint={t('maxWorkersHint')}>
            <Input type="number" min={LIMITS.maxWorkers.min} max={LIMITS.maxWorkers.max} required value={value.maxWorkers}
              onChange={event => edit({ maxWorkers: event.target.value })} />
          </Field>
          <Field label={t('reviewGate')} hint={t('reviewGateHint')}>
            <Switch checked={value.reviewGate} onChange={reviewGate => edit({ reviewGate })} label={t('reviewGate')} />
          </Field>
          <Field label={t('allowInternalSubagents')} hint={t('allowInternalSubagentsHint')}>
            <Switch checked={value.allowInternalSubagents} onChange={allowInternalSubagents => edit({ allowInternalSubagents })} label={t('allowInternalSubagents')} />
          </Field>
          <Field label={t('watchdogMinutes')} hint={t('watchdogMinutesHint')}>
            <Input type="number" min={0} max={1440} required value={value.watchdogMinutes}
              onChange={event => edit({ watchdogMinutes: event.target.value })} />
          </Field>
          <Field label={t('turnTimeoutMinutes')} hint={t('turnTimeoutMinutesHint')}>
            <Input type="number" min={0} max={1440} required value={value.turnTimeoutMinutes}
              onChange={event => edit({ turnTimeoutMinutes: event.target.value })} />
          </Field>
          <Field label={t('worktreeTtlDays')} hint={t('worktreeTtlDaysHint')}>
            <Input type="number" min={0} max={365} required value={value.worktreeTtlDays}
              onChange={event => edit({ worktreeTtlDays: event.target.value })} />
          </Field>
        </div>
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
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <ConfigHistory blocks={['executor', 'pause']} />
  </div>
}
