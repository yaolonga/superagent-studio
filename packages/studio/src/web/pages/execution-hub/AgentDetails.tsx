import type { ExecutionHubCapabilities, ExecutionHubProvider } from '@shared/types'
import { Icon } from '../../components/Icons'
import { agentName } from '../../components/agent-icons'

const auth = { 'known-valid': '已验证', required: '需要登录', unknown: '未确认' }
const sources = { 'env-override': '环境变量', 'system-path': '系统 PATH', 'default-install': '默认安装目录', none: '未发现' }
const effort = new Map([['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高'], ['max', '最高']])

function capabilityLabels(caps: ExecutionHubCapabilities) {
  return [
    caps.resume.includes('native-session') && '会话恢复',
    caps.resume.includes('host-context') && '上下文重建',
    caps.inputModes.includes('next-turn') && '下一轮输入',
    caps.inputModes.includes('live-queue') && '实时排队',
    caps.inputModes.includes('live-steer') && '实时引导',
    caps.inputModes.includes('context-inject') && '上下文注入',
    caps.toolBridges.includes('mcp') && 'MCP 工具',
    caps.toolBridges.includes('dsh-tools') && 'DSH 工具',
    caps.toolBridges.includes('native-callback') && '原生工具回调',
    caps.images.length > 0 && '图片输入',
    caps.reattach && '运行中重连',
    caps.subagents === 'bounded' && '受控子智能体',
    caps.subagents === 'uncontrolled' && '子智能体不受控',
    caps.background !== 'none' && '后台任务',
    caps.usage.includes('tokens') && '用量统计',
    caps.usage.includes('estimated-cost') && '费用估算',
  ].filter((label): label is string => !!label)
}

export function AgentDetails({ id, agent, onConfigure, onTest, onLogin, testUnavailable }: {
  id: string
  agent: ExecutionHubProvider
  onConfigure?: () => void
  onLogin?: () => void
  onTest(): void
  testUnavailable?: string
}) {
  const { probe, models, defaultModel, defaultEffort } = agent
  const capabilities = capabilityLabels(probe.capabilities)
  const checked = new Date(probe.checkedAt)
  const model = models?.find((item) => item.slug === defaultModel)
  const runtime = [
    ['适配器版本', agent.adapterVersion],
    ['安装来源', agent.source && sources[agent.source]],
    ['最近检测', Number.isFinite(checked.getTime()) && checked.toLocaleString('zh-CN', { hour12: false })],
    ['执行文件', agent.binaryPath],
    ['配置目录', agent.homeDir],
  ]
  return (
    <section className="hub-agent-details" id={id} aria-label={`${agentName(agent.providerId)} 详情`}>
      <dl className="hub-agent-facts">
        <div><dt>默认模型</dt><dd>{model?.displayName || defaultModel || '沿用客户端配置'}</dd></div>
        {defaultEffort && <div><dt>思考程度</dt><dd>{effort.get(defaultEffort) ?? defaultEffort}</dd></div>}
        <div><dt>登录状态</dt><dd>{auth[probe.authentication]}</dd></div>
        {probe.binaryVersion && <div><dt>客户端版本</dt><dd>{probe.binaryVersion}</dd></div>}
      </dl>
      {!!models?.length && (
        <div className="hub-agent-line">
          <strong><Icon name="models" />模型列表</strong>
          <div className="hub-pills">
            {models.map(({ slug, displayName }) => (
              <span key={slug} title={slug} className={slug === defaultModel ? 'default' : ''}>
                {displayName || slug}{slug === defaultModel && <small>默认</small>}
              </span>
            ))}
          </div>
        </div>
      )}
      {!!capabilities.length && (
        <div className="hub-agent-line">
          <strong><Icon name="plugins" />执行能力</strong>
          <div className="hub-pills">{capabilities.map((label) => <span key={label}>{label}</span>)}</div>
        </div>
      )}
      <details className="hub-runtime">
        <summary><Icon name="folder" />运行环境<Icon name="caret" /></summary>
        <dl>
          {runtime.map(([label, value]) => value && <div key={String(label)}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </details>
      <div className="hub-agent-config-actions">
        {testUnavailable ? <span id={`${id}-test-unavailable`}>{testUnavailable}</span>
          : onConfigure && <span>新建会话时使用此节点的默认参数</span>}
        <div className="actions">
          {onConfigure && <button type="button" className="sm" onClick={onConfigure}>配置执行默认值</button>}
          {onLogin && <button type="button" className="sm" aria-haspopup="dialog" onClick={onLogin}>CLI 登录</button>}
          <button type="button" className="sm" aria-haspopup="dialog" disabled={!!testUnavailable}
            aria-describedby={testUnavailable ? `${id}-test-unavailable` : undefined} onClick={onTest}>模型测试</button>
        </div>
      </div>
    </section>
  )
}
