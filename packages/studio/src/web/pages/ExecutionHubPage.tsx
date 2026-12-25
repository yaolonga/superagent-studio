import { formatServerAddress } from '@shared/server-address'
import type {
  ExecutionHubClient,
  ExecutionHubConnectionAddress,
  ExecutionHubNode,
  ExecutionHubNodeUpdateCheck,
  ExecutionHubNodeUpdateResult,
  StudioServerSettingsResponse,
} from '@shared/types'
import { type ComponentProps, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { client, copyToClipboard } from '../api/client'
import { type ExecutionPage, executionTabs } from '../app/navigation'
import { agentName } from '../components/agent-icons'
import { Dropdown } from '../components/Dropdown'
import { Icon } from '../components/Icons'
import { EnvLocalAgents } from './environment/EnvLocalAgents'
import { AgentModelTestDialog } from './execution-hub/AgentModelTestDialog'
import { AgentPreview, HubNode, nodeModelTestUnavailable } from './execution-hub/HubNode'
import { RemoteAgentConfig } from './execution-hub/RemoteAgentConfig'
import { LazyLocalAgentAuthTerminalDialog } from './environment/LazyLocalAgentAuthTerminalDialog'

type Props = ComponentProps<typeof EnvLocalAgents> & { page: ExecutionPage }
type HubProps = Pick<Props, 'onToast' | 'onConfirm'> & { page: Exclude<ExecutionPage, 'agents'> }
type ClientType = ExecutionHubClient['type']
function newToken() {
  // 局域网 HTTP 页面也支持 getRandomValues。
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `dsh_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}
const typeLabel = (type: ClientType) => (type === 'executor' ? '远程执行器' : '项目接入')

function ExecutionHeader({ page, children }: { page: ExecutionPage; children?: ReactNode }) {
  return (
    <>
      <div className="card-head">
        <h2>执行器</h2>
        <span className="spacer" />
        {children}
      </div>
      <div className="seg hub-tabs" role="tablist" aria-label="执行器分类">
        {executionTabs.map((tab) => (
          <button
            key={tab.page}
            id={`tab-${tab.page}`}
            type="button"
            className={page === tab.page ? 'active' : ''}
            role="tab"
            aria-selected={page === tab.page}
            aria-controls="execution-panel"
            onClick={() => {
              location.hash = `#/g/${tab.page}`
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>
    </>
  )
}

export function ExecutionHubPage({ page, ...actions }: Props) {
  if (page !== 'agents') {
    return <HubClients page={page} onToast={actions.onToast} onConfirm={actions.onConfirm} />
  }
  return (
    <div className="page-stack">
      <section className="card mgr-card hub-page-card">
        <ExecutionHeader page={page} />
        <div className="scroll-pane hub-local-list" id="execution-panel" role="tabpanel" aria-labelledby={`tab-${page}`}>
          <EnvLocalAgents {...actions} />
        </div>
      </section>
    </div>
  )
}

function HubClients({ page, onToast, onConfirm }: HubProps) {
  const [nodes, setNodes] = useState<ExecutionHubNode[]>([])
  const [clients, setClients] = useState<ExecutionHubClient[]>([])
  const [connectionAddresses, setConnectionAddresses] = useState<ExecutionHubConnectionAddress[]>([])
  const [settings, setSettings] = useState<StudioServerSettingsResponse | null>(null)
  const tab: ClientType = page === 'execution-hub' ? 'executor' : 'superagent'
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState({ name: '', type: 'executor' as ClientType, token: '' })
  const [viewing, setViewing] = useState<ExecutionHubClient | null>(null)
  const [selectedAddress, setSelectedAddress] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [nodeUpdates, setNodeUpdates] = useState<Record<string, ExecutionHubNodeUpdateCheck>>({})
  const [checkingNodes, setCheckingNodes] = useState<Record<string, boolean>>({})
  const [agentConfig, setAgentConfig] = useState<{ node: ExecutionHubNode; providerId: string }>()
  const [agentTest, setAgentTest] = useState<{ node: ExecutionHubNode; providerId: string }>()
  const [agentLogin, setAgentLogin] = useState<{ node: ExecutionHubNode; providerId: string }>()
  const configNode = agentConfig && (nodes.find(node => node.nodeId === agentConfig.node.nodeId
    && node.executorClientId === agentConfig.node.executorClientId) ?? { ...agentConfig.node, nodeConnected: false })
  const currentTestNode = agentTest && nodes.find(node => node.nodeId === agentTest.node.nodeId)
  const testNodeReplaced = !!(agentTest && currentTestNode && (
    currentTestNode.executorClientId !== agentTest.node.executorClientId
    || currentTestNode.node.nodeIncarnation !== agentTest.node.node.nodeIncarnation
  ))
  const testNode = agentTest && (currentTestNode && !testNodeReplaced
    ? currentTestNode : { ...agentTest.node, nodeConnected: false })
  const testProvider = agentTest && testNode?.node.providers.find(provider => provider.providerId === agentTest.providerId)
  const testCapability = agentTest && testNode?.node.agentModelTest?.providers.find(provider => provider.providerId === agentTest.providerId)
  const openLogin = (node: ExecutionHubNode, providerId: string) => {
    const capability = node.node.agentAuthTerminal?.providers.find(item => item.providerId === providerId)
    if (!node.nodeConnected || !capability) return
    if (capability.credentialCompatibility === 'conflicts'
      && !window.confirm('该智能体已知会把 CLI 登录凭据与 Provider 凭据保存在同一位置。继续后，CLI 可能替换现有 Provider 凭据。是否仍要继续？')) return
    if (capability.credentialCompatibility === 'unknown'
      && !window.confirm('SuperAgent Studio 尚未确认该智能体的 CLI 登录凭据与 Provider 凭据是否独立。继续登录可能改变当前 Provider 认证。是否仍要继续？')) return
    setAgentLogin({ node, providerId })
    setAgentTest(undefined)
  }

  const load = useCallback(async () => {
    try {
      const [hub, server] = await Promise.all([client.executionHub(), client.studioServerSettings()])
      setNodes(hub.nodes)
      setClients(hub.clients)
      setConnectionAddresses(hub.connectionAddresses)
      setSettings(server)
    } catch (error) {
      onToast(String(error), true)
    }
  }, [onToast])
  useEffect(() => {
    void load()
    const timer = window.setInterval(() => void load(), 5000)
    return () => clearInterval(timer)
  }, [load])

  useEffect(() => {
    setCreating(false)
    setViewing(null)
    setDraft((current) => ({ ...current, type: tab }))
  }, [tab])

  const clientsByType = useMemo(() => clients.filter((item) => item.type === tab), [clients, tab])
  const activeAddress = useMemo(
    () => connectionAddresses.find((item) => item.url === selectedAddress) ?? connectionAddresses[0] ?? null,
    [connectionAddresses, selectedAddress],
  )
  const configOf = (item: ExecutionHubClient, address: string) =>
    item.type === 'executor'
      ? {
          stateDir: '~/.superagent-studio/agent-host',
          servers: [],
          hub: { endpointUrl: `${address}/ws/execution-hub/node`, token: item.token },
        }
      : {
          remoteServer: {
            enabled: true,
            serverEnabled: false,
            clientEnabled: false,
            hub: { enabled: true, endpointUrl: `${address}/ws/execution-hub/controller`, token: item.token },
          },
        }
  const configsOf = (item: ExecutionHubClient) =>
    connectionAddresses.map((endpoint) => ({
      ...endpoint,
      config: configOf(item, endpoint.url),
    }))

  const submit = async () => {
    if (!draft.name.trim()) return onToast('请填写客户端名称', true)
    setBusy(true)
    try {
      const result = await client.createExecutionHubClient({
        ...draft,
        token: draft.token.trim() || undefined,
      })
      setCreating(false)
      setDraft({ name: '', type: tab, token: '' })
      setViewing(result.client)
      onToast('客户端已创建')
      await load()
    } catch (error) {
      onToast(String(error), true)
    } finally {
      setBusy(false)
    }
  }
  const revoke = async (item: ExecutionHubClient) => {
    if (
      !(await onConfirm({
        title: '撤销客户端',
        message: `撤销“${item.name}”的连接授权？该客户端将立即断开。`,
        danger: true,
        confirmLabel: '撤销',
      }))
    )
      return
    setBusy(true)
    try {
      await client.revokeExecutionHubClient(item.id)
      onToast('客户端已撤销')
      if (viewing?.id === item.id) setViewing(null)
      await load()
    } catch (error) {
      onToast(String(error), true)
    } finally {
      setBusy(false)
    }
  }
  const checkNodeUpdate = async (node: ExecutionHubNode) => {
    setCheckingNodes(prev => ({ ...prev, [node.nodeId]: true }))
    try {
      const response = await client.executionHubNodeSelfUpdate(node.nodeId, { action: 'check', refresh: true })
      if (!response.ok || !response.result) throw new Error(response.error || '检查更新失败')
      const info = response.result as ExecutionHubNodeUpdateCheck
      setNodeUpdates(prev => ({ ...prev, [node.nodeId]: info }))
      if (info.status === 'update-available' && info.latest) {
        onToast(`发现新版本 ${info.packageName} v${info.latest}`)
      } else if (info.status === 'unpublished') {
        onToast(`${info.packageName} 尚未发布到该节点配置的 npm 源`)
      } else if (info.status === 'unavailable') {
        onToast(`检查更新失败：${info.error || '网络不可用'}`, true)
      } else {
        onToast(`节点 ${node.node.ip || node.node.hostname} 已是最新版本 v${info.current}`)
      }
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), true)
    } finally {
      setCheckingNodes(prev => ({ ...prev, [node.nodeId]: false }))
    }
  }

  const applyNodeUpdate = async (node: ExecutionHubNode, version: string) => {
    const label = node.node.ip || node.node.hostname
    const ok = await onConfirm({
      title: '更新远程 AgentHost',
      message: `确认将节点「${label}」的 agent-host 从 v${node.node.agentHostVersion} 更新到 v${version}？运行中有任务时节点会拒绝强杀。`,
      confirmLabel: '立即更新',
    })
    if (!ok) return
    setBusy(true)
    try {
      const response = await client.executionHubNodeSelfUpdate(node.nodeId, { action: 'apply', version })
      if (!response.ok || !response.result) throw new Error(response.error || '更新失败')
      const result = response.result as ExecutionHubNodeUpdateResult
      onToast(result.message || `已触发更新到 v${version}`)
      setNodeUpdates(prev => {
        const next = { ...prev }
        delete next[node.nodeId]
        return next
      })
      await load()
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), true)
    } finally {
      setBusy(false)
    }
  }

  const action = async (node: ExecutionHubNode, operation: 'start' | 'restart' | 'stop') => {
    setBusy(true)
    try {
      const result = await client.executionHubNodeAction(node.nodeId, operation)
      if (!result.ok) throw new Error(result.error || '操作失败')
      onToast(`已发送 ${operation} 指令`)
      await load()
    } catch (error) {
      onToast(String(error), true)
    } finally {
      setBusy(false)
    }
  }
  const copy = async (text: string) => {
    const ok = await copyToClipboard(text).catch(() => false)
    onToast(ok ? '已复制到剪贴板' : '复制失败，请手动复制', !ok)
  }

  return (
    <div className="page-stack">
      <section className="card mgr-card hub-page-card">
        <ExecutionHeader page={page}>
          <a className="btn" href="#/g/server-settings">服务器配置</a>
          <button
            type="button"
            className="primary"
            onClick={() => {
              setDraft({ name: '', type: tab, token: newToken() })
              setCreating(true)
            }}
          >
            {tab === 'executor' ? '新增节点' : '新增接入'}
          </button>
        </ExecutionHeader>
        {settings && (
          <div className="hub-addresses" title={`监听 ${formatServerAddress(settings.active)}`}>
            <span className="hub-address-label">连接地址</span>
            {connectionAddresses.length && activeAddress ? (
              <>
                <Dropdown
                  aria-label="连接地址"
                  className="hub-address-select"
                  value={activeAddress.url}
                  searchable={connectionAddresses.length > 8}
                  searchPlaceholder="搜索网卡或地址…"
                  options={connectionAddresses.map((endpoint) => ({
                    value: endpoint.url,
                    label: endpoint.url,
                    sub: endpoint.interfaceName,
                  }))}
                  onChange={setSelectedAddress}
                />
                {connectionAddresses.length > 1 && (
                  <span className="tag">共 {connectionAddresses.length} 个网卡</span>
                )}
                <button
                  type="button"
                  className="sm"
                  onClick={() => void copy(activeAddress.url)}
                >
                  复制地址
                </button>
              </>
            ) : (
              <span className="muted">未发现可用网卡 IP</span>
            )}
            {settings.pendingRestart && (
              <a className="tag warn" href="#/g/server-settings">重启 SuperAgent Studio 后切换地址</a>
            )}
          </div>
        )}
        <div className="scroll-pane hub-client-list" id="execution-panel" role="tabpanel" aria-labelledby={`tab-${page}`}>
          {!clientsByType.length ? (
            <p className="muted hub-empty">{tab === 'executor' ? '暂无远程执行器节点' : '暂无项目接入凭据'}</p>
          ) : (
            <>
              {clientsByType.map((item) => {
                const displayedNodes = nodes.filter((node) => item.nodeIds.includes(node.nodeId))
                return (
                  <article className="hub-client" key={item.id}>
                    <div className="hub-client-main">
                      <button
                        type="button"
                        className="hub-expand"
                        onClick={() =>
                          setExpanded((current) => ({ ...current, [item.id]: !current[item.id] }))
                        }
                        aria-expanded={!!expanded[item.id]}
                      >
                        <Icon name="caret" />
                        <strong>{item.name}</strong>
                        <span className={`tag ${item.connected && !item.revokedAt ? 'ok' : 'warn'}`}>
                          {item.revokedAt ? '已撤销' : item.connected ? '已连接' : '未连接'}
                        </span>
                        <span className="hub-client-count">{displayedNodes.length} 个节点</span>
                        {!expanded[item.id] && item.type === 'executor' && <AgentPreview nodes={displayedNodes} />}
                        {!expanded[item.id] && item.type === 'superagent' && item.projects && item.projects.length > 0 && (
                          <span className="hub-project-preview">
                            接入项目：{item.projects.map((p) => p.name || p.profileId).join('、')}
                          </span>
                        )}
                      </button>
                      <div className="actions">
                        <button type="button" onClick={() => setViewing(item)}>查看连接配置</button>
                        <button type="button" disabled={busy || !!item.revokedAt} onClick={() => void revoke(item)}>
                          撤销
                        </button>
                      </div>
                    </div>
                    {expanded[item.id] && (
                      <div className="hub-client-details">
                        {item.type === 'executor' ? (
                          displayedNodes.length ? (
                            displayedNodes.map((node) => (
                              <HubNode key={node.nodeId} node={node} busy={busy} onAction={action}
                                updateInfo={nodeUpdates[node.nodeId]}
                                checkingUpdate={checkingNodes[node.nodeId]}
                                onCheckUpdate={checkNodeUpdate}
                                onApplyUpdate={applyNodeUpdate}
                                onLogin={openLogin}
                                onConfigure={(target, providerId) => setAgentConfig({ node: target, providerId })}
                                onTest={(target, providerId) => setAgentTest({ node: target, providerId })} />
                            ))
                          ) : (
                            <p className="hub-node-empty">等待节点连接</p>
                          )
                        ) : (
                          <div className="hub-linked-sections">
                            <div className="hub-linked-section">
                              <span className="hub-linked-label">接入的项目</span>
                              <div className="hub-linked-nodes">
                                {item.projects?.length ? (
                                  item.projects.map((proj) => (
                                    <span className="hub-linked-node" key={proj.profileId} title={proj.profileId}>
                                      <Icon name="folder" size={13} />
                                      <span>{proj.name || proj.profileId}</span>
                                    </span>
                                  ))
                                ) : (
                                  <span className="muted">
                                    {item.connected ? '暂未上报项目名称（重启项目加载新版后自动显示）' : '暂无在线项目'}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="hub-linked-section">
                              <span className="hub-linked-label">已连接的远程执行器节点</span>
                              <div className="hub-linked-nodes">
                                {displayedNodes.length ? (
                                  displayedNodes.map((node) => (
                                    <span className="hub-linked-node" key={node.nodeId}>
                                      <i className={`hub-node-indicator ${node.nodeConnected ? 'online' : ''}`} />
                                      <span>{node.node.ip || node.node.hostname}</span>
                                      <code>{node.nodeId}</code>
                                    </span>
                                  ))
                                ) : (
                                  <span className="muted">暂无连接节点</span>
                                )}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                )
              })}
            </>
          )}
        </div>
      </section>

      {creating && (
        <div className="modal open">
          <div className="modal-card">
            <div className="modal-head">
              <h2>{draft.type === 'executor' ? '新增节点' : '新增项目接入'}</h2>
              <span className="spacer" />
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => setCreating(false)}
              >
                ✕
              </button>
            </div>
            <div className="modal-body-scroll hub-modal-body">
              {draft.type === 'superagent' && (
                <p className="muted" style={{ margin: '0 0 12px', fontSize: 12.5 }}>
                  为 SuperAgent 项目生成连接凭据，用于通过 Hub 调用远程执行器；可按项目独立创建，也可多项目共用。
                </p>
              )}
              <div className="form-2col">
                <div className="field">
                  <label htmlFor="hub-client-name">{draft.type === 'executor' ? '节点凭据名称' : '项目接入名称'}</label>
                  <input
                    id="hub-client-name"
                    value={draft.name}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    placeholder={draft.type === 'executor' ? '例如：WSL 远程执行器' : '例如：剧本人生项目'}
                  />
                </div>
                <div className="field">
                  <label htmlFor="hub-client-type">接入类型</label>
                  <Dropdown
                    id="hub-client-type"
                    value={draft.type}
                    options={[
                      { value: 'executor', label: '远程执行器' },
                      { value: 'superagent', label: '项目接入（SuperAgent）' },
                    ]}
                    onChange={(value) => setDraft({ ...draft, type: value as ClientType })}
                  />
                </div>
                <div className="field span-2">
                  <label htmlFor="hub-client-token">Token</label>
                  <div className="hub-token-input">
                    <input
                      id="hub-client-token"
                      value={draft.token}
                      onChange={(event) => setDraft({ ...draft, token: event.target.value })}
                      placeholder="填写自定义 Token，或随机生成"
                    />
                    <button type="button" onClick={() => setDraft({ ...draft, token: newToken() })}>
                      随机生成
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" onClick={() => setCreating(false)}>取消</button>
              <button type="button" className="primary" disabled={busy || !draft.name.trim()} onClick={() => void submit()}>
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {viewing && (
        <div className="modal open">
          <div className="modal-card wide">
            <div className="modal-head">
              <div>
                <h2>{viewing.name} 连接配置</h2>
                <p>
                  {typeLabel(viewing.type)} · {viewing.connected ? '已连接' : '未连接'}
                </p>
              </div>
              <span className="spacer" />
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => setViewing(null)}
              >
                ✕
              </button>
            </div>
            <div className="modal-body-scroll hub-modal-body">
              {viewing.type === 'superagent' && (
                <div className="hub-client-id-row">
                  <span>客户端 ID</span>
                  <code>{viewing.id}</code>
                  <button type="button" onClick={() => void copy(viewing.id)}>复制 ID</button>
                </div>
              )}
              {(() => {
                const allConfigs = configsOf(viewing)
                const activeConfig =
                  allConfigs.find((item) => item.url === activeAddress?.url) ?? allConfigs[0] ?? null
                if (!activeConfig) {
                  return <p className="muted">未发现可用连接地址</p>
                }
                return (
                  <section className="hub-address-config">
                    <div className="card-head hub-config-head">
                      <Dropdown
                        aria-label="节点连接地址"
                        className="hub-address-select"
                        value={activeConfig.url}
                        searchable={allConfigs.length > 8}
                        options={allConfigs.map((item) => ({
                          value: item.url,
                          label: `${item.interfaceName} · ${item.address}`,
                          sub: item.url,
                        }))}
                        onChange={setSelectedAddress}
                      />
                      <button
                        type="button"
                        onClick={() => void copy(JSON.stringify(activeConfig.config, null, 2))}
                      >
                        复制此地址配置
                      </button>
                    </div>
                    <p className="muted mono">{activeConfig.url}</p>
                    <pre className="code-block">{JSON.stringify(activeConfig.config, null, 2)}</pre>
                  </section>
                )
              })()}
              <div className="actions">
                <button
                  type="button"
                  onClick={() =>
                    void copy(
                      JSON.stringify(
                        configsOf(viewing).map(({ interfaceName, address, url, config }) => ({
                          interfaceName,
                          address,
                          url,
                          ...config,
                        })),
                        null,
                        2,
                      ),
                    )
                  }
                >
                  复制全部配置
                </button>
                <button type="button" onClick={() => void copy(viewing.token)}>复制 Token</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {agentConfig && configNode && <RemoteAgentConfig node={configNode} providerId={agentConfig.providerId}
        onClose={() => setAgentConfig(undefined)} onSaved={() => void load()} />}
      {agentTest && testNode && (
        <AgentModelTestDialog
          agentId={agentTest.providerId} agentName={agentName(agentTest.providerId)} location={testNode.node.ip || testNode.node.hostname}
          defaultLabel="沿用节点默认模型"
          modelOverride={testCapability?.modelOverride === true}
          models={[
            ...(testProvider?.defaultModel ? [testProvider.defaultModel] : []),
            ...(testProvider?.models?.map(model => model.slug) ?? []),
          ]}
          unavailableReason={testNodeReplaced ? '节点连接已更换，请关闭弹窗并重新选择智能体。'
            : nodeModelTestUnavailable(testNode, agentTest.providerId)}
          onRun={(input, signal) => client.testNodeAgentModel(
            agentTest.node.nodeId, agentTest.node.executorClientId, agentTest.node.node.nodeIncarnation,
            agentTest.providerId, input, signal,
          )}
          onLogin={testNode.nodeConnected && testNode.node.agentAuthTerminal?.providers.some(item => item.providerId === agentTest.providerId)
            ? () => openLogin(testNode, agentTest.providerId) : undefined}
          onClose={() => setAgentTest(undefined)}
        />
      )}
      {agentLogin && (
        <LazyLocalAgentAuthTerminalDialog
          agentId={agentLogin.providerId}
          agentName={agentName(agentLogin.providerId)}
          location={`远程执行器 · ${agentLogin.node.node.ip || agentLogin.node.node.hostname}`}
          credentialLocation="该 AgentHost 节点"
          socketUrl={remoteAuthTerminalUrl(agentLogin.node, agentLogin.providerId)}
          onClose={() => { setAgentLogin(undefined); void load() }}
        />
      )}
    </div>
  )
}

function remoteAuthTerminalUrl(node: ExecutionHubNode, providerId: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const url = new URL(`${scheme}//${window.location.host}/ws/remote-agent-auth/${encodeURIComponent(node.nodeId)}/${encodeURIComponent(providerId)}`)
  url.searchParams.set('executorClientId', node.executorClientId)
  url.searchParams.set('nodeIncarnation', node.node.nodeIncarnation)
  return url.toString()
}
