/** Connection settings and live provider inventory for direct and Hub-connected AgentHost nodes. */
import { useState, type ReactNode } from 'react'
import type { ApiResponse } from '../../app/api.ts'
import type { HubNodeInventoryItem } from '@superagent-studio/agent-host/remote/hub-client'
import type { AgentOptionChanges, AgentOptionValues } from '@superagent-studio/contracts/agent-defaults'
import type { ProviderRegistrationView } from '@superagent-studio/agent-host/providers/shared/registration'
import { cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
import { usePoll } from '../api.ts'
import { Button, DisclosureRow, Icon, InfoTip, Input, Switch, Tag } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { Field } from '../settings-kit.tsx'
import { translateKey } from '../text.ts'
import { Hint, KeyValues, LoadState, Section } from '../widgets.tsx'
import { CliIcon, CliSelector } from './cli-workers.tsx'
import { AgentOptionsFields } from './agent-options.tsx'
import { DirectClients, directClientsChanged, type DirectClientDraft, type SavedDirectClient } from './direct-clients.tsx'

export type RemoteServerFormConfig = {
  serverEnabled: boolean
  clientEnabled: boolean
  mode: 'server' | 'client'
  host: string
  port: string
  tokens: string
  clients: DirectClientDraft[]
  hubEnabled: boolean
  hubEndpointUrl: string
  hubToken: string
}

function NodePreviewButton({ node }: { node: ApiResponse<'GET execution/remote-nodes'>[number] }) {
  const { t } = usePanel()
  const connection = node.status === 'online' && node.previewConnectionId
  return <Button size="sm" variant="outline" icon={<Icon name="external" size={13} />} disabled={!connection}
    title={t(connection ? 'remoteNodeManagementHint' : node.status === 'online' ? 'remoteNodeManagementUnsupported' : 'remoteNodeOffline')}
    onClick={() => {
      if (!connection) return
      const prefix = window.location.pathname.match(/^\/panel\/[^/]+(?=\/|$)/)?.[0] ?? ''
      const query = new URLSearchParams({ nodeId: node.nodeId, connection })
      window.open(prefix + '/orchestrator/preview?' + query, '_blank', 'noopener,noreferrer')
    }}>{t('remoteNodeManagement')}</Button>
}

function generateRemoteToken(): string {
  const bytes = new Uint8Array(18)
  globalThis.crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `dshn_${hex}`
}

function ConnectionCard({ title, hint, enabled, summary, onToggle, children }: {
  title: string
  hint: string
  enabled: boolean
  summary: string
  onToggle: (next: boolean) => void
  children?: ReactNode
}) {
  return <div className="dt-conn-card" data-enabled={enabled || undefined}>
    <div className="dt-conn-head">
      <div className="dt-conn-meta">
        <span className="dt-conn-title">
          <strong>{title}</strong>
          <InfoTip text={hint} />
        </span>
        <span className="dt-conn-badge" data-enabled={enabled || undefined}>{summary}</span>
      </div>
      <Switch checked={enabled} label={title} onChange={onToggle} />
    </div>
    <p className="dt-hint">{hint}</p>
    {children && <div className="dt-conn-body">{children}</div>}
  </div>
}

export function RemoteNodesSection({
  nodes,
  nodesError,
  hubNodes,
  hubNodesError,
  refreshNodes,
  optionsFor,
  registrationOf,
  remoteServer,
  savedDirectClients,
  savedServerEnabled,
  savedClientEnabled,
  savedHubEnabled,
  disabled,
  onChangeAgentOptions,
  onChangeServer,
}: {
  nodes: ApiResponse<'GET execution/remote-nodes'> | undefined
  nodesError: Error | undefined
  hubNodes: readonly HubNodeInventoryItem[] | undefined
  hubNodesError: Error | undefined
  refreshNodes: () => Promise<void>
  optionsFor: (providerId: string) => AgentOptionValues | undefined
  registrationOf: (providerId: string) => ProviderRegistrationView | undefined
  remoteServer: RemoteServerFormConfig
  savedDirectClients: readonly SavedDirectClient[]
  savedServerEnabled: boolean
  savedClientEnabled: boolean
  savedHubEnabled: boolean
  disabled: boolean
  onChangeAgentOptions: (providerId: string, values: AgentOptionChanges) => void
  onChangeServer: (next: Partial<RemoteServerFormConfig>) => void
}) {
  const { t, call } = usePanel()
  const isRegistered = (id: string) => !!registrationOf(id)?.capabilities
  const providerTitle = (id: string) => registrationOf(id)?.title ?? cliTitle(id)
  const [guideOpen, setGuideOpen] = useState<'inbound' | 'outbound' | null>(null)
  const [preview, setPreview] = useState<{ nodeId: string; providerId?: string } | null>(null)
  const { data: nics } = usePoll(() => call('GET execution/network-interfaces'), [])
  const portText = remoteServer.port.trim() || '19830'
  const connectionsUnsaved = remoteServer.serverEnabled !== savedServerEnabled
    || remoteServer.clientEnabled !== savedClientEnabled || remoteServer.hubEnabled !== savedHubEnabled
    || directClientsChanged(remoteServer.clients, savedDirectClients)
  const nicOptions = nics ?? [
    { address: '0.0.0.0', label: '0.0.0.0 (All interfaces)', family: 'any' as const },
    { address: '127.0.0.1', label: '127.0.0.1 (Loopback)', family: 'IPv4' as const },
  ]
  const hasSavedHost = nicOptions.some(o => o.address === remoteServer.host)
  const hubById = new Map((hubNodes ?? []).filter(item => item.node).map(item => [item.nodeId, item]))
  const displayNodes = nodes ?? []
  const clientSummary = remoteServer.clientEnabled
    ? `${t('remoteChannelOn')} · ${remoteServer.clients.length}`
    : t('remoteChannelOff')
  return (
    <div className="dt-form">
      <Section title={t('remoteNodesTitle')} hint={t('remoteNodesHint')}>
        <div className="dt-conn-grid">
          <ConnectionCard
            title={t('remoteServerEnabled')}
            hint={t('remoteServerEnabledHint')}
            enabled={remoteServer.serverEnabled}
            summary={remoteServer.serverEnabled ? `${t('remoteChannelOn')} · :${portText}` : t('remoteChannelOff')}
            onToggle={serverEnabled => onChangeServer({ serverEnabled })}
          >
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
                <DisclosureRow icon={<Icon name="external" />} title={t('remoteNodesGuide')} open={guideOpen === 'inbound'}
                  onToggle={() => setGuideOpen(guideOpen === 'inbound' ? null : 'inbound')}>
                  <div className="dt-disclosure-body">
                    <pre className="dt-mono">node lib/agent-host.js start -d</pre>
                    <Hint>{t('remoteNodesGuideBody', { port: portText })}</Hint>
                  </div>
                </DisclosureRow>
              </>
            )}
          </ConnectionCard>

          <ConnectionCard
            title={t('remoteClientEnabled')}
            hint={t('remoteClientEnabledHint')}
            enabled={remoteServer.clientEnabled}
            summary={clientSummary}
            onToggle={clientEnabled => onChangeServer({ clientEnabled })}
          >
            <DirectClients clients={remoteServer.clients} saved={savedDirectClients} savedEnabled={savedClientEnabled}
              disabled={disabled} onChange={clients => onChangeServer({ clients })} />
            {remoteServer.clientEnabled && (
              <DisclosureRow icon={<Icon name="external" />} title={t('remoteDirectHostGuide')} open={guideOpen === 'outbound'}
                onToggle={() => setGuideOpen(guideOpen === 'outbound' ? null : 'outbound')}>
                <div className="dt-disclosure-body">
                  <pre className="dt-mono">node lib/agent-host.js start -d</pre>
                  <Hint>{t('remoteDirectHostGuideBody')}</Hint>
                </div>
              </DisclosureRow>
            )}
          </ConnectionCard>

          <ConnectionCard
            title={t('remoteHubEnabled')}
            hint={t('remoteHubEnabledHint')}
            enabled={remoteServer.hubEnabled}
            summary={remoteServer.hubEnabled ? t('remoteChannelOn') : t('remoteChannelOff')}
            onToggle={hubEnabled => onChangeServer({ hubEnabled })}
          >
            {remoteServer.hubEnabled && (
              <div className="dt-form">
                <div className="dt-grid2">
                  <Field label={t('remoteHubEndpoint')}>
                    <Input className="dt-mono" placeholder="ws://manager:3090/ws/execution-hub/controller"
                      value={remoteServer.hubEndpointUrl} onChange={event => onChangeServer({ hubEndpointUrl: event.target.value })} />
                  </Field>
                  <Field label={t('remoteHubToken')}>
                    <Input className="dt-mono" type="password" value={remoteServer.hubToken}
                      onChange={event => onChangeServer({ hubToken: event.target.value })} />
                  </Field>
                </div>
                <Hint>{t('remoteHubHint')}</Hint>
              </div>
            )}
          </ConnectionCard>
        </div>
      </Section>

      <div className="dt-section">
        <div className="dt-subhead">
          <span className="dt-section-title">
            <span>{t('remoteNodesListTitle')}</span>
            {nodes && <span className="dt-count">{displayNodes.filter(n => n.status === 'online').length} / {displayNodes.length}</span>}
          </span>
          <Button size="sm" variant="outline" icon={<Icon name="refresh" size={13} />} onClick={() => { void refreshNodes() }}>{t('codexRecheck')}</Button>
        </div>
        {connectionsUnsaved && <p className="dt-banner">{t('remoteConnectionsUnsavedHint')}</p>}
        <Hint>{t('remoteUsableNodesHint')}</Hint>
        <LoadState error={nodesError} loading={!nodes} compact />
        {displayNodes.length ? (
          <div className="dt-form">
            {displayNodes.map(node => {
              const hubItem = hubById.get(node.nodeId)
              const occupied = node.status !== 'online'
              const open = preview?.nodeId === node.nodeId
              const providers = node.providers
              const available = providers.filter(provider => isRegistered(provider.providerId) && provider.probe.state === 'available')
              const activeProviderId = open ? preview.providerId ?? available[0]?.providerId ?? '' : ''
              const activeProvider = providers.find(p => p.providerId === activeProviderId)
              const editor = registrationOf(activeProviderId)?.configuration?.editor
              const authLabel = editor?.runtimeSection?.authLabel
              const authText = activeProvider && authLabel ? translateKey(t, `${authLabel}.${activeProvider.probe.authentication}`) : undefined
              return (
                <div key={node.nodeId} className="dt-node-card" data-selected={open ? 'true' : 'false'} data-open={open ? 'true' : 'false'}>
                  <div className="dt-node-summary">
                  <button
                    type="button"
                    className="dt-node-head"
                    aria-expanded={open}
                    disabled={disabled}
                    onClick={() => setPreview(open ? null : { nodeId: node.nodeId })}
                  >
                    <span className="dt-row-meta">
                      <span className="dt-node-chevron"><Icon name={open ? 'chevron-up' : 'chevron-down'} /></span>
                      <strong className="dt-mono">{node.nodeId}</strong>
                      <Tag tone={node.status === 'online' ? 'success' : 'warning'}>
                        {t(node.status === 'online' ? 'remoteNodeOnline' : 'remoteNodeOffline')}
                      </Tag>
                      {hubItem?.status === 'connected-here' && <Tag tone="info">{t('remoteNodeViaHub')}</Tag>}
                      <span className="dt-hint">{node.ip || node.hostname} · {node.platform}/{node.arch}</span>
                    </span>
                    <span className="dt-row-meta dt-node-providers">
                      {available.map(p => (
                        <span key={p.providerId} className="dt-node-agent-pill" data-offline={occupied || undefined}>
                          <CliIcon id={p.providerId} size={15} />
                          <span>{providerTitle(p.providerId)}</span>
                        </span>
                      ))}
                      {!available.length && <Tag tone="warning">{t('acpCliUnavailable')}</Tag>}
                    </span>
                  </button>
                  <NodePreviewButton node={node} />
                  </div>
                  {open && (
                    <div className="dt-node-body">
                      <KeyValues rows={[
                        ...node.ip ? [['IP', <span className="dt-mono">{node.ip}</span>] as [string, ReactNode]] : [],
                        [t('remoteNodeHostLabel'), <span className="dt-mono">{node.hostname} ({node.platform}/{node.arch})</span>],
                        ...node.stateDir ? [[t('remoteNodeStateDirLabel'), <span className="dt-mono">{node.stateDir}</span>] as [string, ReactNode]] : [],
                        [t('remoteNodeVersionLabel'), <span className="dt-mono">v{node.agentHostVersion}</span>],
                        [t('remoteNodeIncarnationLabel'), <span className="dt-mono">{node.nodeIncarnation}</span>],
                      ]} />
                      <CliSelector selected={activeProviderId} disabled={disabled || occupied} onSelect={providerId => setPreview({ nodeId: node.nodeId, providerId })}
                        choices={providers.map(({ providerId, probe }) => ({ id: providerId, title: providerTitle(providerId), available: isRegistered(providerId) && probe.state === 'available',
                          version: probe.binaryVersion, error: isRegistered(providerId) ? probe.error?.message : t('acpCliUnknown') }))} />
                      {activeProvider && (
                        <div className="dt-cli-detail-card">
                          <KeyValues rows={[
                            [t('acpCliStatus'), <Tag tone={!occupied && available.includes(activeProvider) ? 'success' : 'warning'}>
                              {!occupied && available.includes(activeProvider) ? t('codexState.available') : t('acpCliUnavailable')}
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
                            ...(authText ? [[t('codexAuthLabel'), authText] as [string, string]] : []),
                            [t('remoteNodeCapsLabel'), <span className="dt-mono">
                              {[
                                `images:${activeProvider.probe.capabilities.images.join(',') || 'none'}`,
                                `subagents:${activeProvider.probe.capabilities.subagents}`,
                                `cancel:${activeProvider.probe.capabilities.cancellation}`,
                              ].join(' · ')}
                            </span>],
                          ]} />
                          <AgentOptionsFields editor={editor} values={optionsFor(activeProviderId)} metadata={activeProvider}
                            disabled={disabled || occupied || !available.includes(activeProvider)}
                            onChange={next => onChangeAgentOptions(activeProviderId, next)} />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
            {!displayNodes.some(n => n.nodeId === preview?.nodeId) && <Hint>{t('remoteNodePickHint')}</Hint>}
          </div>
        ) : (
          <Hint>{t('remoteNodesEmpty')}</Hint>
        )}
        {(savedHubEnabled || remoteServer.hubEnabled) && <Section title={t('remoteHubInventory')} hint={t('remoteHubInventoryHint')}>
          <LoadState error={hubNodesError} loading={!hubNodes} compact />
          {hubNodes?.length ? <div className="dt-kv-stack">{hubNodes.map(item => <div key={item.nodeId} className="dt-row-meta">
            <strong className="dt-mono">{item.nodeId}</strong>
            <Tag tone={item.status === 'connected-here' ? 'success' : 'warning'}>{t(`remoteHubNode.${item.status}`)}</Tag>
            {item.error && <span className="dt-hint" role="alert">{item.error}</span>}
            {item.node && <span className="dt-hint">{item.node.ip || item.node.hostname} · {item.node.platform}/{item.node.arch}</span>}
            {item.status === 'connected-here' && displayNodes.filter(node => node.nodeId === item.nodeId && node.status === 'online')
              .map(node => <NodePreviewButton key={node.nodeId} node={node} />)}
          </div>)}</div> : !hubNodesError && <Hint>{t('remoteHubInventoryEmpty')}</Hint>}
        </Section>}
      </div>
    </div>
  )
}
