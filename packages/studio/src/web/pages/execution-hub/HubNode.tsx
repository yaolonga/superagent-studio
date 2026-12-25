import type { ExecutionHubNode, ExecutionHubNodeUpdateCheck } from '@shared/types'
import { Fragment, useId, useState } from 'react'
import { Icon } from '../../components/Icons'
import { AgentStrategyIcon, agentName } from '../../components/agent-icons'
import { AgentDetails } from './AgentDetails'

const systems = new Map([['win32', 'Windows'], ['linux', 'Linux'], ['darwin', 'macOS']])
const actions = [['start', '启动'], ['restart', '重启'], ['stop', '停止']] as const
const states = {
  available: '可用', missing: '未安装', incompatible: '版本不匹配', misconfigured: '配置异常', unknown: '状态未知',
}

export function AgentPreview({ nodes }: { nodes: ExecutionHubNode[] }) {
  const ids = [...new Set(nodes.flatMap(({ node }) => node.providers.map((agent) => agent.providerId)))]
  if (!ids.length) return null
  return (
    <span className="hub-agent-preview">
      {ids.slice(0, 4).map((id) => (
        <span key={id} title={agentName(id)}>
          <AgentStrategyIcon id={id} />
          <span>{agentName(id)}</span>
        </span>
      ))}
      {ids.length > 4 && <span>+{ids.length - 4}</span>}
    </span>
  )
}

export function nodeModelTestUnavailable(node: ExecutionHubNode, providerId: string) {
  if (!node.nodeConnected) return '节点离线，可在重新连接后测试。'
  if (!node.node.agentModelTest) return '节点未开放模型测试。请检查 AgentHost 版本和节点设置。'
  if (!node.node.agentModelTest.providers.some(provider => provider.providerId === providerId)) {
    return '该节点上的智能体暂不支持模型测试。'
  }
}

function AgentList({ node, onConfigure, onTest, onLogin }: {
  node: ExecutionHubNode
  onLogin?: (providerId: string) => void
  onConfigure(providerId: string): void
  onTest(providerId: string): void
}) {
  const { providers, agentConfig } = node.node
  const [selectedId, setSelectedId] = useState<string>()
  const detailsId = useId()
  if (!providers.length) return <p className="hub-node-empty">节点暂未上报智能体</p>
  return (
    <div className="hub-agent-grid" style={{ gridTemplateColumns: `repeat(min(${providers.length}, var(--hub-columns)), minmax(0, 1fr))` }}>
      {providers.map((agent) => {
        const { providerId, defaultModel, probe } = agent
        const expanded = providerId === selectedId
        const ready = probe.state === 'available'
        const needsLogin = ready && probe.authentication === 'required'
        const label = needsLogin ? '需登录' : states[probe.state]
        const name = agentName(providerId)
        const model = agent.models?.find((item) => item.slug === defaultModel)?.displayName || defaultModel
        return (
          <Fragment key={providerId}>
            <button type="button" className="hub-agent-toggle"
              aria-expanded={expanded} aria-controls={expanded ? detailsId : undefined}
              onClick={() => setSelectedId(expanded ? undefined : providerId)}>
              <AgentStrategyIcon id={providerId} size={32} />
              <span className="hub-agent-title">
                <strong title={name}>{name}</strong>
                <span title={defaultModel}>{model || '沿用客户端模型'}</span>
              </span>
              <span className={`hub-agent-state${ready && !needsLogin ? '' : ' attention'}`}>{label}</span>
              <Icon name="caret" />
            </button>
            {expanded && <AgentDetails id={detailsId} agent={agent}
              onLogin={ready && node.nodeConnected && onLogin && node.node.agentAuthTerminal?.providers.some(item => item.providerId === providerId)
                ? () => onLogin(providerId) : undefined}
              onConfigure={agentConfig?.providers.includes(providerId) ? () => onConfigure(providerId) : undefined}
              onTest={() => onTest(providerId)} testUnavailable={nodeModelTestUnavailable(node, providerId)} />}
          </Fragment>
        )
      })}
    </div>
  )
}

interface NodeProps {
  node: ExecutionHubNode
  busy: boolean
  updateInfo?: ExecutionHubNodeUpdateCheck
  checkingUpdate?: boolean
  onCheckUpdate?(node: ExecutionHubNode): void
  onApplyUpdate?(node: ExecutionHubNode, version: string): void
  onAction(node: ExecutionHubNode, operation: (typeof actions)[number][0]): void
  onConfigure(node: ExecutionHubNode, providerId: string): void
  onLogin?(node: ExecutionHubNode, providerId: string): void
  onTest(node: ExecutionHubNode, providerId: string): void
}

export function HubNode({ node, busy, updateInfo, checkingUpdate, onCheckUpdate, onApplyUpdate, onAction, onConfigure, onTest, onLogin }: NodeProps) {
  const { hostname, ip, platform, arch, agentHostVersion, providers, runningCount, maxConcurrentAttempts } = node.node
  const displayName = ip || hostname
  const preview = node.nodeConnected && node.node.previewConnectionId
    ? new URLSearchParams({ nodeId: node.nodeId, connection: node.node.previewConnectionId }) : null
  return (
    <section className="hub-node-card" aria-label={displayName}>
      <header className="hub-node-head">
        <Icon name="server" size={19} />
        <strong title={ip && hostname && ip !== hostname ? `${ip} (${hostname})` : displayName}>{displayName}</strong>
        <code>{node.nodeId}</code>
        <span className="hub-node-state">
          <i className={`hub-node-indicator ${node.nodeConnected ? 'online' : ''}`} />
          {node.nodeConnected ? '在线' : '离线'}
        </span>
        <span>{systems.get(platform) ?? platform} · {arch}</span>
        <span>AgentHost {agentHostVersion}</span>
        <span>{providers.length} 个智能体</span>
        {node.nodeConnected && <span title="所有项目共用的执行名额，数据来自节点上次心跳">
          并发 {runningCount ?? '未知'} / {maxConcurrentAttempts ?? '上限未知'}
          {runningCount !== undefined && maxConcurrentAttempts !== undefined && runningCount >= maxConcurrentAttempts && ' · 已满'}
        </span>}
        {!node.nodeConnected && <span>最近在线 {new Date(node.nodeSeenAt).toLocaleString('zh-CN')}</span>}
        <div className="hub-node-actions">
          <button type="button" disabled={!preview}
            title={preview ? '通过当前 Hub 连接访问 AgentHost，操作范围由节点授权' : node.nodeConnected ? '请检查 AgentHost 版本和 Studio 管理页权限' : '节点离线'}
            onClick={() => window.open('/api/execution-hub/preview?' + preview, '_blank', 'noopener,noreferrer')}>
            访问管理页
          </button>
          {node.node.selfUpdate && onCheckUpdate && onApplyUpdate && (
            updateInfo?.updateAvailable && updateInfo.latest ? (
              <button type="button" className="btn-primary" disabled={busy || checkingUpdate || !node.nodeConnected}
                onClick={() => onApplyUpdate(node, updateInfo.latest!)}>
                更新到 {updateInfo.latest}
              </button>
            ) : (
              <button type="button" disabled={busy || checkingUpdate || !node.nodeConnected}
                onClick={() => onCheckUpdate(node)}>
                {checkingUpdate ? '检查中…' : '检查更新'}
              </button>
            )
          )}
          {actions.map(([operation, label]) => (
            <button type="button" key={operation} disabled={busy || !node.nodeConnected} onClick={() => onAction(node, operation)}>
              {label}
            </button>
          ))}
        </div>
      </header>
      <AgentList node={node} onConfigure={providerId => onConfigure(node, providerId)}
        onLogin={onLogin && (providerId => onLogin(node, providerId))}
        onTest={providerId => onTest(node, providerId)} />
    </section>
  )
}
