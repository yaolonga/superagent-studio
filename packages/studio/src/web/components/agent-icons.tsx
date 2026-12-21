import catalog from '../assets/agent-icons.generated.json'

// 由 scripts/sync-agent-icons.mjs 从插件同步。节点只提供 ID，图标和显示名均来自本地目录。
const agents = new Map(
  Object.entries(catalog).map(([id, { name, svg }]) => {
    const src = `data:image/svg+xml,${encodeURIComponent(svg)}`
    const darkInk = /#(?:18181b|111111|000000)\b/i.test(svg)
    return [id, { name, src, darkInk }] as const
  }),
)

export const agentName = (id: string) => agents.get(id)?.name ?? id

export function AgentStrategyIcon({ id, size = 20 }: { id: string; size?: number }) {
  const icon = agents.get(id) ?? agents.get('default')
  return (
    <img
      className={icon?.darkInk ? 'agent-icon dark-ink' : 'agent-icon'}
      src={icon?.src}
      alt=""
      width={size}
      height={size}
    />
  )
}
