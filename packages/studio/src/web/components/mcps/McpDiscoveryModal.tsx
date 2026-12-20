import type { McpDiscoveredTool, McpServerDefinition, McpTestResult, ProfileSharedVar } from '@shared/types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { client } from '../../api/client'
import { EnvFieldInput } from '../resource-env/EnvFieldInput'

interface McpDiscoveryModalProps {
  mcp: Partial<McpServerDefinition> & { id: string; serverName: string; name?: string }
  isDraft?: boolean
  profileName?: string
  initialEnvValues?: Record<string, string>
  initialEnvRefs?: Record<string, string>
  sharedVars?: ProfileSharedVar[]
  configuredSecrets?: string[]
  clearSecrets?: string[]
  onClose: () => void
}

function summarizeSchemaParams(schema?: Record<string, unknown>): {
  summary: string
  required: string[]
} {
  if (!schema || typeof schema !== 'object') return { summary: '无参数', required: [] }
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (!props || typeof props !== 'object') return { summary: '无声明参数', required: [] }
  const req = Array.isArray(schema.required) ? schema.required.map(String) : []
  const reqSet = new Set(req)
  const parts = Object.entries(props).map(([k, v]) => {
    const t = typeof v?.type === 'string' ? v.type : Array.isArray(v?.type) ? v.type.join('|') : 'any'
    return `${k}${reqSet.has(k) ? '*' : ''}: ${t}`
  })
  return {
    summary: parts.length ? parts.join(', ') : '无参数',
    required: req,
  }
}

export function McpDiscoveryModal({
  mcp,
  isDraft = false,
  profileName,
  initialEnvValues,
  initialEnvRefs,
  sharedVars,
  configuredSecrets = [],
  clearSecrets = [],
  onClose,
}: McpDiscoveryModalProps) {
  const [envValues, setEnvValues] = useState<Record<string, string>>(() => ({ ...(initialEnvValues ?? {}) }))
  const [envRefs, setEnvRefs] = useState<Record<string, string>>(() => ({ ...(initialEnvRefs ?? {}) }))
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<McpTestResult | null>(null)
  const [toolFilter, setToolFilter] = useState('')
  const [expandedTool, setExpandedTool] = useState<string | null>(null)
  const autoRanRef = useRef(false)

  const envFields = mcp.env ?? []
  const hasMissingRequired = useMemo(() => {
    const clearSet = new Set(clearSecrets)
    const sharedMap = new Map((sharedVars ?? []).map((v) => [v.key.trim(), v]))
    return envFields.some((f) => {
      const refKey = envRefs[f.key]
      if (refKey) {
        const sv = sharedMap.get(refKey)
        const hasSharedVal = Boolean(sv && !sv.clearSecret && (sv.value || sv.hasSecret))
        return Boolean(f.required) && !hasSharedVal
      }
      const hasInput = (envValues[f.key] ?? '') !== ''
      const hasDefault = f.defaultValue !== undefined && f.defaultValue !== ''
      const hasSaved = f.type === 'secret' && configuredSecrets.includes(f.key) && !clearSet.has(f.key)
      return Boolean(f.required) && !hasInput && !hasDefault && !hasSaved
    })
  }, [envFields, envValues, envRefs, sharedVars, configuredSecrets, clearSecrets])

  const runTest = useCallback(async () => {
    setTesting(true)
    try {
      const res = await client.testMcp({
        ...(isDraft ? { mcp } : { mcpId: mcp.id }),
        profileName,
        envValues,
        ...(sharedVars !== undefined ? { envRefs, sharedEnv: sharedVars } : {}),
        clearSecrets,
      })
      setResult(res)
    } catch (err: any) {
      setResult({
        ok: false,
        transport: mcp.transport ?? 'stdio',
        serverName: mcp.serverName,
        durationMs: 0,
        tools: [],
        error: err.message || '请求失败',
      })
    } finally {
      setTesting(false)
    }
  }, [isDraft, mcp, profileName, envValues, envRefs, sharedVars, clearSecrets])

  useEffect(() => {
    if (autoRanRef.current) return
    autoRanRef.current = true
    if (!hasMissingRequired) {
      void runTest()
    }
  }, [hasMissingRequired, runTest])

  const filteredTools = useMemo(() => {
    if (!result?.tools.length) return []
    const q = toolFilter.trim().toLowerCase()
    if (!q) return result.tools
    return result.tools.filter(
      (t: McpDiscoveredTool) =>
        t.name.toLowerCase().includes(q) ||
        t.prefixedName.toLowerCase().includes(q) ||
        (t.description ?? '').toLowerCase().includes(q),
    )
  }, [result, toolFilter])

  const endpointDesc =
    mcp.transport === 'streamable-http'
      ? mcp.url || ''
      : `${mcp.command || ''} ${(mcp.args ?? []).join(' ')}`.trim()

  return (
    <div className="modal open">
      <div className="modal-card wide">
        <div className="modal-head">
          <div>
            <h3 style={{ margin: 0 }}>MCP 工具发现测试 · {mcp.name || mcp.id}</h3>
            <div className="muted mono" style={{ fontSize: 11.5, marginTop: 2 }}>
              {mcp.transport ?? 'stdio'} · mcp__{mcp.serverName}__*
              {profileName ? ` · Profile: ${profileName}` : ''}
              {endpointDesc ? ` · ${endpointDesc}` : ''}
            </div>
          </div>
          <span className="spacer" />
          <button type="button" className="icon-btn" title="关闭" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="modal-body-scroll">
          {envFields.length > 0 ? (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-2)',
                marginBottom: 14,
              }}
            >
              <div className="row" style={{ marginBottom: 8 }}>
                <b style={{ fontSize: 12.5 }}>测试变量值（仅本次探测使用，不会覆盖已保存配置）</b>
              </div>
              <div className="form-2col">
                {envFields.map((field) => (
                  <EnvFieldInput
                    key={field.key}
                    id={`mcp-test-${mcp.id}-${field.key}`}
                    field={field}
                    value={envValues[field.key] ?? ''}
                    sharedVars={sharedVars}
                    sharedRef={envRefs[field.key]}
                    onChangeSharedRef={
                      sharedVars
                        ? (nextRef) =>
                            setEnvRefs((prev) => {
                              const next = { ...prev }
                              if (nextRef) next[field.key] = nextRef
                              else delete next[field.key]
                              return next
                            })
                        : undefined
                    }
                    isConfiguredSecret={
                      field.type === 'secret' &&
                      configuredSecrets.includes(field.key) &&
                      !clearSecrets.includes(field.key)
                    }
                    onChange={(next) => setEnvValues((prev) => ({ ...prev, [field.key]: next }))}
                  />
                ))}
              </div>
            </div>
          ) : null}

          {testing ? (
            <div className="banner info">正在连接 MCP 服务并执行 initialize / tools/list 探测…</div>
          ) : result === null ? (
            <div className="banner warn">请填写以上必填变量后，点击右下角「开始探测」。</div>
          ) : result.ok ? (
            <>
              <div className="banner ok" style={{ marginBottom: 12 }}>
                <div>
                  <b>
                    连接成功 · {result.durationMs}ms · 发现 {result.tools.length} 个工具
                  </b>
                  {result.serverInfo?.name ? (
                    <div style={{ fontSize: 12, marginTop: 2 }}>
                      服务端：{result.serverInfo.name}
                      {result.serverInfo.version ? ` v${result.serverInfo.version}` : ''}
                      {result.serverInfo.protocolVersion
                        ? `（MCP ${result.serverInfo.protocolVersion}）`
                        : ''}
                    </div>
                  ) : null}
                </div>
              </div>

              {result.instructions ? (
                <div className="hint" style={{ marginBottom: 12 }}>
                  <b>Server Instructions：</b>
                  {result.instructions}
                </div>
              ) : null}

              {result.tools.length === 0 ? (
                <div className="banner warn">服务端已成功握手，但 tools/list 返回空列表（0 个工具）。</div>
              ) : (
                <>
                  {result.tools.length > 5 ? (
                    <div className="row" style={{ marginBottom: 10 }}>
                      <input
                        style={{ flex: 1 }}
                        value={toolFilter}
                        onChange={(e) => setToolFilter(e.target.value)}
                        placeholder={`搜索 ${result.tools.length} 个已发现工具…`}
                      />
                    </div>
                  ) : null}

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {filteredTools.map((tool) => {
                      const paramInfo = summarizeSchemaParams(tool.inputSchema)
                      const isExpanded = expandedTool === tool.name
                      return (
                        <div
                          key={tool.name}
                          style={{
                            border: '1px solid var(--dsw-alias-border-l2)',
                            borderRadius: 8,
                            padding: '9px 12px',
                            background: 'var(--dsw-alias-bg-layer-2)',
                          }}
                        >
                          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                            <b className="mono" style={{ fontSize: 13 }}>
                              {tool.name}
                            </b>
                            <span className="tag ok mono" style={{ fontSize: 11 }}>
                              {tool.prefixedName}
                            </span>
                            <span className="spacer" />
                            {tool.inputSchema ? (
                              <button
                                type="button"
                                className="sm"
                                onClick={() => setExpandedTool(isExpanded ? null : tool.name)}
                              >
                                {isExpanded ? '收起 Schema' : '查看 Schema'}
                              </button>
                            ) : null}
                          </div>
                          {tool.description ? (
                            <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>
                              {tool.description}
                            </div>
                          ) : null}
                          <div className="muted mono" style={{ fontSize: 11.5, marginTop: 4 }}>
                            参数：{paramInfo.summary}
                          </div>
                          {isExpanded && tool.inputSchema ? (
                            <pre
                              style={{
                                marginTop: 8,
                                padding: 10,
                                borderRadius: 6,
                                background: 'var(--dsw-alias-bg-layer-1)',
                                fontSize: 11.5,
                                maxHeight: 220,
                                overflow: 'auto',
                              }}
                            >
                              {JSON.stringify(tool.inputSchema, null, 2)}
                            </pre>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
            </>
          ) : (
            <div className="banner err" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
              <b>探测失败{result.durationMs ? ` · ${result.durationMs}ms` : ''}</b>
              <div style={{ fontSize: 12.5 }}>{result.error || '未知错误'}</div>
            </div>
          )}

          {result?.stderr ? (
            <details style={{ marginTop: 12 }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
                查看子进程 stderr 输出
              </summary>
              <pre
                style={{
                  marginTop: 6,
                  padding: 10,
                  borderRadius: 6,
                  background: 'var(--dsw-alias-bg-layer-2)',
                  fontSize: 11.5,
                  maxHeight: 180,
                  overflow: 'auto',
                }}
              >
                {result.stderr}
              </pre>
            </details>
          ) : null}
        </div>

        <div className="modal-foot">
          <span className="spacer" />
          <button type="button" className="icon-btn" title="关闭" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
          <button type="button" className="primary" disabled={testing} onClick={() => void runTest()}>
            {testing ? '探测中…' : result ? '重新探测' : '开始探测'}
          </button>
        </div>
      </div>
    </div>
  )
}
