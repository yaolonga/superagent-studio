import type { McpSummary, ProfileSharedVar } from '@shared/types'
import { useState } from 'react'
import { EnvFieldInput } from '../resource-env/EnvFieldInput'
import { McpDiscoveryModal } from './McpDiscoveryModal'

interface ProfileMcpsPickerProps {
  profileName?: string
  availableMcps: McpSummary[]
  selectedMcps: string[]
  onChangeMcps: (next: string[]) => void
  mcpEnv: Record<string, Record<string, string>>
  onChangeMcpEnv: (next: Record<string, Record<string, string>>) => void
  mcpEnvRefs?: Record<string, Record<string, string>>
  onChangeMcpEnvRefs?: (next: Record<string, Record<string, string>>) => void
  sharedVars?: ProfileSharedVar[]
  configuredSecrets?: Record<string, string[]>
  clearSecrets?: Record<string, string[]>
  onToggleClearSecret?: (mcpId: string, key: string, clear: boolean) => void
}

export function ProfileMcpsPicker({
  profileName,
  availableMcps,
  selectedMcps,
  onChangeMcps,
  mcpEnv,
  onChangeMcpEnv,
  mcpEnvRefs,
  onChangeMcpEnvRefs,
  sharedVars,
  configuredSecrets,
  clearSecrets,
  onToggleClearSecret,
}: ProfileMcpsPickerProps) {
  const selectedMeta = availableMcps.filter((m) => selectedMcps.includes(m.id))

  const serverNameCounts = new Map<string, number>()
  for (const item of selectedMeta) {
    serverNameCounts.set(item.serverName, (serverNameCounts.get(item.serverName) ?? 0) + 1)
  }
  const duplicateServerNames = [...serverNameCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([name]) => name)

  const updateEnvVal = (mcpId: string, key: string, value: string) => {
    onChangeMcpEnv({
      ...mcpEnv,
      [mcpId]: {
        ...(mcpEnv[mcpId] ?? {}),
        [key]: value,
      },
    })
  }

  const updateEnvRef = (mcpId: string, key: string, sharedKey: string | undefined) => {
    if (!onChangeMcpEnvRefs) return
    const nextGroup = { ...(mcpEnvRefs?.[mcpId] ?? {}) }
    if (sharedKey) nextGroup[key] = sharedKey
    else delete nextGroup[key]
    const nextRefs = { ...(mcpEnvRefs ?? {}) }
    if (Object.keys(nextGroup).length) nextRefs[mcpId] = nextGroup
    else delete nextRefs[mcpId]
    onChangeMcpEnvRefs(nextRefs)
  }

  const [testingMcp, setTestingMcp] = useState<McpSummary | null>(null)
  const pickerPrefix = profileName ? `p-${profileName}` : 'new'

  return (
    <div>
      {duplicateServerNames.length > 0 ? (
        <div className="banner warn" style={{ marginBottom: 10 }}>
          <span>
            存在重复的 MCP <code>serverName</code>：<b>{duplicateServerNames.join('、')}</b>。同一 Profile
            下每个 MCP 的 <code>serverName</code> 必须唯一，请取消重复勾选项。
          </span>
        </div>
      ) : null}

      {availableMcps.length === 0 ? (
        <div className="hint">
          统一 MCP 库暂无配置；可先前往左侧 <a href="#/g/mcps">「MCP 服务」</a> 新增或导入{' '}
          <code>mcpServers</code> JSON。
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {availableMcps.map((mcp) => {
            const checked = selectedMcps.includes(mcp.id)
            const hasDupServerName = checked && (serverNameCounts.get(mcp.serverName) ?? 0) > 1
            return (
              <div
                key={mcp.id}
                style={{
                  border: `1px solid ${
                    hasDupServerName ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-border-l2)'
                  }`,
                  borderRadius: 10,
                  padding: '10px 12px',
                  background: checked ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                }}
              >
                <div
                  className="row"
                  style={{
                    gap: 8,
                    alignItems: 'center',
                    flexWrap: 'wrap',
                  }}
                >
                  <label
                    style={{
                      display: 'flex',
                      gap: 8,
                      alignItems: 'center',
                      cursor: 'pointer',
                      flexWrap: 'wrap',
                      margin: 0,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      style={{ width: 'auto' }}
                      onChange={(e) => {
                        if (e.target.checked) {
                          onChangeMcps([...new Set([...selectedMcps, mcp.id])])
                        } else {
                          onChangeMcps(selectedMcps.filter((id) => id !== mcp.id))
                        }
                      }}
                    />
                    <b style={{ fontSize: 13 }}>{mcp.name}</b>
                    <span className="tag mono">{mcp.id}</span>
                    <span className="tag ok">mcp__{mcp.serverName}__*</span>
                    <span className="tag">{mcp.transport}</span>
                    {mcp.env.length ? <span className="tag">{mcp.env.length} 变量</span> : null}
                    {mcp.description ? (
                      <span className="muted" style={{ fontSize: 12, marginLeft: 4 }}>
                        {mcp.description}
                      </span>
                    ) : null}
                  </label>
                  <span className="spacer" />
                  <button type="button" className="sm" onClick={() => setTestingMcp(mcp)}>
                    测试工具
                  </button>
                </div>

                {checked && mcp.env.length > 0 ? (
                  <div
                    className="form-2col"
                    style={{
                      marginTop: 10,
                      paddingTop: 10,
                      borderTop: '1px solid var(--dsw-alias-border-l2)',
                    }}
                  >
                    {mcp.env.map((field) => (
                      <EnvFieldInput
                        key={field.key}
                        id={`${pickerPrefix}-mcp-env-${mcp.id}-${field.key}`}
                        field={field}
                        value={mcpEnv[mcp.id]?.[field.key] ?? ''}
                        sharedVars={sharedVars}
                        sharedRef={mcpEnvRefs?.[mcp.id]?.[field.key]}
                        onChangeSharedRef={
                          onChangeMcpEnvRefs
                            ? (sharedKey) => updateEnvRef(mcp.id, field.key, sharedKey)
                            : undefined
                        }
                        isConfiguredSecret={
                          field.type === 'secret' &&
                          (configuredSecrets?.[mcp.id]?.includes(field.key) ?? false)
                        }
                        isCleared={
                          field.type === 'secret' && (clearSecrets?.[mcp.id]?.includes(field.key) ?? false)
                        }
                        onToggleClearSecret={
                          onToggleClearSecret
                            ? (clear) => onToggleClearSecret(mcp.id, field.key, clear)
                            : undefined
                        }
                        onChange={(next) => updateEnvVal(mcp.id, field.key, next)}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}

      {selectedMcps.length > 0 ? (
        <div className="hint" style={{ marginTop: 10 }}>
          MCP 服务和变量绑定仅应用于当前 Profile。
        </div>
      ) : null}

      {testingMcp ? (
        <McpDiscoveryModal
          mcp={testingMcp}
          profileName={profileName}
          initialEnvValues={mcpEnv[testingMcp.id]}
          initialEnvRefs={mcpEnvRefs?.[testingMcp.id]}
          sharedVars={sharedVars}
          configuredSecrets={configuredSecrets?.[testingMcp.id]}
          clearSecrets={clearSecrets?.[testingMcp.id]}
          onClose={() => setTestingMcp(null)}
        />
      ) : null}
    </div>
  )
}
