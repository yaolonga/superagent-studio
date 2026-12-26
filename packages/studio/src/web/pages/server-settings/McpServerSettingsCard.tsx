import type {
  ExecutionHubConnectionAddress,
  StudioMcpTokenCreateResponse,
  StudioMcpTokenScope,
  StudioMcpTokenSummary,
} from '@shared/types'
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react'
import { client, copyToClipboard } from '../../api/client'
import { Dropdown, type DropdownOption } from '../../components/Dropdown'
import { Icon } from '../../components/Icons'

interface Props {
  onToast(message: string, error?: boolean): void
  onConfirm(opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }): Promise<boolean>
}

type SnippetMode = 'stdio' | 'http' | 'proxy'
type ClientPreset = 'cursor' | 'claude' | 'antigravity' | 'codex'
type OutputKind = 'json' | 'curl'

const MODE_OPTIONS: DropdownOption[] = [
  { value: 'stdio', label: '本机 stdio', sub: '同机免令牌（推荐）' },
  { value: 'http', label: '远程 HTTP', sub: 'POST /mcp 直连' },
  { value: 'proxy', label: '远程 stdio 代理', sub: '无 WSL 透传' },
]

const PRESET_META: Record<ClientPreset, { label: string; slug: string; pathHint: string }> = {
  cursor: { label: 'Cursor', slug: 'cursor', pathHint: '~/.cursor/mcp.json' },
  claude: { label: 'Claude Desktop', slug: 'claude-desktop', pathHint: 'claude_desktop_config.json' },
  antigravity: { label: 'Antigravity', slug: 'antigravity', pathHint: 'MCP Servers 配置' },
  codex: { label: 'Codex / CLI', slug: 'codex-cli', pathHint: 'MCP JSON 配置' },
}

const SCOPE_META: Record<StudioMcpTokenScope, { label: string; short: string; count: number; tone: string; hint: string }> = {
  read: {
    label: 'read · 只读查询',
    short: '只读',
    count: 13,
    tone: 'ok',
    hint: '仅查看状态、项目、工单、线程、日志、执行器、空间快照、开发模板、体检与审批列表。',
  },
  dispatch: {
    label: 'dispatch · 派单与提案（推荐）',
    short: '推荐',
    count: 16,
    tone: 'warn',
    hint: '包含只读，可派发任务、追加追问并提交待审批单（高危操作需人工确认）。',
  },
  ops: {
    label: 'ops · 完整运维',
    short: '运维',
    count: 19,
    tone: 'fail',
    hint: '包含派单，可直接启停/重启项目、重试/停止工单及触发空间扫描。',
  },
}

const TOOL_GROUPS: Array<{ scope: StudioMcpTokenScope; title: string; tools: string[] }> = [
  {
    scope: 'read',
    title: 'read · 基础只读（13）',
    tools: [
      'studio_status',
      'studio_list_projects',
      'studio_get_project',
      'studio_get_project_tickets',
      'studio_get_project_threads',
      'studio_get_project_logs',
      'studio_list_dispatches',
      'studio_list_executors',
      'studio_get_storage',
      'studio_run_doctor',
      'studio_list_approvals',
      'studio_list_operations',
      'studio_list_scaffolds',
    ],
  },
  {
    scope: 'dispatch',
    title: 'dispatch · 额外开放（+3）',
    tools: ['studio_dispatch_task', 'studio_dispatch_followup', 'studio_propose_operation'],
  },
  {
    scope: 'ops',
    title: 'ops · 额外开放（+3）',
    tools: ['studio_project_lifecycle', 'studio_ticket_action', 'studio_scan_storage'],
  },
]

const TOKEN_PLACEHOLDER = 'ssm_your_scoped_token'

function wsUrlToHttpOrigin(raw: string): string {
  try {
    const parsed = new URL(raw)
    const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    return `${protocol}//${parsed.host}`
  } catch {
    return raw.replace(/^ws/i, 'http').replace(/\/+$/, '')
  }
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

function formatTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { hour12: false })
}

function buildConfigSnippet(
  mode: SnippetMode,
  scope: StudioMcpTokenScope,
  baseUrl: string,
  tokenValue: string,
): string {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  if (mode === 'stdio') {
    const args = scope === 'dispatch' ? ['mcp'] : ['mcp', '--scope', scope]
    return JSON.stringify(
      {
        mcpServers: {
          'superagent-studio': {
            command: 'superagent-studio',
            args,
          },
        },
      },
      null,
      2,
    )
  }
  if (mode === 'http') {
    return JSON.stringify(
      {
        mcpServers: {
          'superagent-studio-remote': {
            url: `${cleanBase}/mcp`,
            headers: {
              Authorization: `Bearer ${tokenValue}`,
            },
          },
        },
      },
      null,
      2,
    )
  }
  return JSON.stringify(
    {
      mcpServers: {
        'superagent-studio-remote': {
          command: 'superagent-studio',
          args: ['mcp', '--url', cleanBase],
          env: {
            SUPERAGENT_STUDIO_TOKEN: tokenValue,
          },
        },
      },
    },
    null,
    2,
  )
}

function buildCurlCheckSnippet(baseUrl: string, tokenValue: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  return [
    `curl -sS -X POST "${cleanBase}/mcp" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Authorization: Bearer ${tokenValue}" \\`,
    `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
  ].join('\n')
}

export function McpServerSettingsCard({ onToast, onConfirm }: Props) {
  const [tokens, setTokens] = useState<StudioMcpTokenSummary[]>([])
  const [addresses, setAddresses] = useState<ExecutionHubConnectionAddress[]>([])
  const [showRevoked, setShowRevoked] = useState(false)
  const [showCreateForm, setShowCreateForm] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<'create' | 'quick' | string | null>(null)
  const [error, setError] = useState('')

  const [mode, setMode] = useState<SnippetMode>('stdio')
  const [scope, setScope] = useState<StudioMcpTokenScope>('dispatch')
  const [preset, setPreset] = useState<ClientPreset>('cursor')
  const [outputKind, setOutputKind] = useState<OutputKind>('json')
  const [remoteBase, setRemoteBase] = useState(() => window.location.origin)

  const [newLabel, setNewLabel] = useState('')
  const [newScope, setNewScope] = useState<StudioMcpTokenScope>('dispatch')
  const [created, setCreated] = useState<StudioMcpTokenCreateResponse | null>(null)

  const loadTokens = useCallback(async (includeRevoked: boolean) => {
    setLoading(true)
    setError('')
    try {
      const data = await client.mcpTokens(includeRevoked)
      setTokens(data.tokens ?? [])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadTokens(showRevoked)
  }, [loadTokens, showRevoked])

  useEffect(() => {
    let alive = true
    client.executionHub().then(
      (res) => {
        if (!alive) return
        const list = res.connectionAddresses ?? []
        setAddresses(list)
        if (isLoopbackUrl(window.location.origin) && list.length > 0) {
          setRemoteBase(wsUrlToHttpOrigin(list[0]!.url))
        }
      },
      () => {
        /* 仅作局域网地址推荐，读取失败静默回退至当前 origin */
      },
    )
    return () => {
      alive = false
    }
  }, [])

  const addressOptions = useMemo<DropdownOption[]>(() => {
    const items: DropdownOption[] = []
    const seen = new Set<string>()
    for (const addr of addresses) {
      const origin = wsUrlToHttpOrigin(addr.url)
      if (seen.has(origin)) continue
      seen.add(origin)
      items.push({ value: origin, label: origin, sub: addr.interfaceName })
    }
    if (!seen.has(window.location.origin)) {
      items.push({ value: window.location.origin, label: window.location.origin, sub: '当前页面' })
    }
    return items
  }, [addresses])

  const activeCount = useMemo(() => tokens.filter((item) => item.active).length, [tokens])
  const effectiveBase = (remoteBase.trim() || window.location.origin).replace(/\/+$/, '')
  const mcpUrl = `${effectiveBase}/mcp`
  const isRemote = mode !== 'stdio'
  const effectiveOutputKind: OutputKind = isRemote ? outputKind : 'json'
  const hasMatchingToken = Boolean(created && created.record.scope === scope)
  const tokenInPreview = hasMatchingToken && created ? created.token : TOKEN_PLACEHOLDER
  const previewText = effectiveOutputKind === 'curl'
    ? buildCurlCheckSnippet(effectiveBase, tokenInPreview)
    : buildConfigSnippet(mode, scope, effectiveBase, tokenInPreview)

  const copyText = async (value: string, successLabel: string) => {
    const ok = await copyToClipboard(value).catch(() => false)
    onToast(ok ? successLabel : '复制失败，请手动复制', !ok)
  }

  const issueToken = async (label: string, targetScope: StudioMcpTokenScope, copyOutput: boolean) => {
    if (busy) return
    setBusy(copyOutput ? 'quick' : 'create')
    setError('')
    try {
      const result = await client.createMcpToken(label, targetScope)
      setCreated(result)
      setScope(targetScope)
      setNewLabel('')
      setShowCreateForm(false)
      if (copyOutput) {
        const text = effectiveOutputKind === 'curl'
          ? buildCurlCheckSnippet(effectiveBase, result.token)
          : buildConfigSnippet(mode, targetScope, effectiveBase, result.token)
        const ok = await copyToClipboard(text).catch(() => false)
        onToast(
          ok
            ? `已创建「${result.record.label}」并复制${effectiveOutputKind === 'curl' ? '自检命令' : '完整配置'}`
            : '已创建令牌，请手动复制下方内容',
          !ok,
        )
      } else {
        onToast(`已创建「${result.record.label}」，已自动填入上方预览`)
      }
      await loadTokens(showRevoked)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(null)
    }
  }

  const handleQuickCreateAndCopy = () => {
    const autoLabel = `${PRESET_META[preset].slug}-${scope}`
    void issueToken(autoLabel, scope, true)
  }

  const handleManualCreate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = newLabel.trim()
    if (!trimmed) {
      setError('请填写令牌名称')
      return
    }
    void issueToken(trimmed, newScope, false)
  }

  const handleRevoke = async (item: StudioMcpTokenSummary) => {
    if (busy) return
    const yes = await onConfirm({
      title: '吊销 MCP 令牌',
      message: `确认吊销令牌「${item.label}」（${item.prefix}）？吊销后使用该令牌的远程客户端将立即失效。`,
      confirmLabel: '确认吊销',
      danger: true,
    })
    if (!yes) return
    setBusy(item.id)
    setError('')
    try {
      await client.revokeMcpToken(item.id)
      if (created?.record.id === item.id) setCreated(null)
      onToast(`已吊销令牌「${item.label}」`)
      await loadTokens(showRevoked)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(null)
    }
  }

  const presetOptions = useMemo<DropdownOption[]>(
    () => (Object.entries(PRESET_META) as Array<[ClientPreset, typeof PRESET_META.cursor]>).map(
      ([id, meta]) => ({ value: id, label: meta.label, sub: meta.pathHint }),
    ),
    [],
  )

  return (
    <div className="studio-cfg-stack studio-mcp-page">
      {/* 卡片 1：快速接入（完全复用 .studio-cfg-card 与 .server-listeners / .studio-im-section-title） */}
      <section className="studio-cfg-card">
        <div className="studio-cfg-card-head">
          <div>
            <h2>MCP 服务端接入</h2>
            <p>将 Studio 暴露为 MCP 工具，供 Cursor、Claude Desktop、Antigravity 等外部 AI 工具调用。</p>
          </div>
          <div className="studio-mcp-head-actions">
            <span className={`tag ${activeCount > 0 ? 'ok' : ''}`} aria-live="polite">
              {activeCount} 个有效令牌
            </span>
            <button type="button" onClick={() => void copyText(mcpUrl, '已复制 HTTP 端点地址')}>
              <Icon name="copy" size={14} />
              复制端点
            </button>
          </div>
        </div>

        <div className="studio-cfg-card-body">
          <div className="server-listeners studio-mcp-summary">
            <div className="server-listener-item">
              <span>远程 HTTP 端点</span>
              <code>{mcpUrl}</code>
            </div>
            <div className="server-listener-item">
              <span>协议与鉴权</span>
              <span>stdio 免密 / HTTP Bearer（<code>ssm_</code>）</span>
            </div>
            <div className="server-listener-item">
              <span>当前开放工具</span>
              <span>{SCOPE_META[scope].count} 个（<code>{scope}</code>）</span>
            </div>
          </div>

          <div className="studio-im-section-title">1 · 选择接入参数</div>
          <div className={isRemote ? 'studio-mcp-grid-4' : 'studio-mcp-grid-3'}>
            <div className="field">
              <label htmlFor="mcp-mode-select">接入方式</label>
              <Dropdown
                id="mcp-mode-select"
                value={mode}
                onChange={(val) => {
                  const next = val as SnippetMode
                  setMode(next)
                  if (next === 'stdio') setOutputKind('json')
                }}
                options={MODE_OPTIONS}
              />
            </div>

            <div className="field">
              <label htmlFor="mcp-scope-select">权限范围</label>
              <Dropdown
                id="mcp-scope-select"
                value={scope}
                onChange={(val) => setScope(val as StudioMcpTokenScope)}
                options={[
                  { value: 'read', label: SCOPE_META.read.label },
                  { value: 'dispatch', label: SCOPE_META.dispatch.label },
                  { value: 'ops', label: SCOPE_META.ops.label },
                ]}
              />
            </div>

            <div className="field">
              <label htmlFor="mcp-client-select">目标客户端</label>
              <Dropdown
                id="mcp-client-select"
                value={preset}
                onChange={(val) => setPreset(val as ClientPreset)}
                options={presetOptions}
              />
            </div>

            {isRemote ? (
              <div className="field">
                <label htmlFor="mcp-remote-url">远程服务地址</label>
                <Dropdown
                  editable
                  id="mcp-remote-url"
                  value={remoteBase}
                  onChange={setRemoteBase}
                  placeholder={window.location.origin}
                  options={addressOptions}
                />
              </div>
            ) : null}
          </div>
          <div className="hint studio-mcp-param-hint">
            <span>{SCOPE_META[scope].hint}</span>
            {isRemote && isLoopbackUrl(effectiveBase) ? (
              <span className="studio-mcp-warn-text">当前为本机回环地址，其他机器连接请改为局域网 IP 或域名。</span>
            ) : null}
          </div>

          <div className="studio-im-section-title">2 · 复制并接入</div>
          <div className="studio-mcp-output-bar">
            {isRemote ? (
              <div className="studio-mcp-output-tabs" role="tablist" aria-label="输出格式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveOutputKind === 'json'}
                  className={effectiveOutputKind === 'json' ? 'active' : ''}
                  onClick={() => setOutputKind('json')}
                >
                  配置 JSON
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveOutputKind === 'curl'}
                  className={effectiveOutputKind === 'curl' ? 'active' : ''}
                  onClick={() => setOutputKind('curl')}
                >
                  curl 自检
                </button>
              </div>
            ) : (
              <span className="hint studio-mcp-no-margin">
                粘贴到 {PRESET_META[preset].label} 的 <code>{PRESET_META[preset].pathHint}</code>
              </span>
            )}
            <span className="spacer" />
            <div className="studio-mcp-output-actions">
              {!isRemote ? (
                <button
                  type="button"
                  className="primary"
                  onClick={() => void copyText(previewText, '已复制 MCP 配置 JSON')}
                >
                  <Icon name="copy" size={14} />
                  复制配置 JSON
                </button>
              ) : hasMatchingToken && created ? (
                <>
                  <button
                    type="button"
                    onClick={() => void copyText(created.token, '已复制令牌明文')}
                  >
                    仅复制令牌
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={handleQuickCreateAndCopy}
                  >
                    重新生成
                  </button>
                  <button
                    type="button"
                    className="primary"
                    onClick={() => void copyText(
                      previewText,
                      effectiveOutputKind === 'curl' ? '已复制含新令牌的自检命令' : '已复制含新令牌的配置 JSON',
                    )}
                  >
                    <Icon name="copy" size={14} />
                    {effectiveOutputKind === 'curl' ? '复制自检命令' : '复制完整配置'}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void copyText(
                      previewText,
                      effectiveOutputKind === 'curl' ? '已复制自检命令模板' : '已复制配置模板',
                    )}
                  >
                    <Icon name="copy" size={14} />
                    复制模板
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={Boolean(busy)}
                    onClick={handleQuickCreateAndCopy}
                  >
                    <Icon name="plus" size={14} />
                    {busy === 'quick' ? '创建中…' : `创建 ${scope} 令牌并复制`}
                  </button>
                </>
              )}
            </div>
          </div>

          {hasMatchingToken && created ? (
            <p className="server-note warn studio-mcp-note-row" role="status" aria-live="polite">
              <span>
                预览已填入「<strong>{created.record.label}</strong>」明文令牌（仅本次会话可见，重复点击复制不会新建令牌）。
              </span>
              <button type="button" onClick={() => setCreated(null)}>
                隐藏明文
              </button>
            </p>
          ) : null}

          <pre className="server-command studio-mcp-code">
            <code>{previewText}</code>
          </pre>

          <div className="hint studio-mcp-no-margin">
            {isRemote
              ? effectiveOutputKind === 'curl'
                ? '在目标机器终端运行该命令，返回 tools 列表即证明网络、防火墙与令牌均正常。'
                : `保存至 ${PRESET_META[preset].label} 的 ${PRESET_META[preset].pathHint} 并重启客户端；看到 studio_status 即连通。`
              : '本机 stdio 自动读取 Studio 运行配置与访问密钥，无需创建令牌，保存后重启客户端即可使用。'}
          </div>

          {error ? <p role="alert" className="server-error">{error}</p> : null}
        </div>
      </section>

      {/* 卡片 2：远程分权令牌台账（按需展开创建表单，保持页面清爽） */}
      <section className="studio-cfg-card">
        <div className="studio-cfg-card-head">
          <div>
            <h2>远程分权令牌</h2>
            <p>仅用于远程 <code>POST /mcp</code> 与代理鉴权，磁盘仅存 SHA-256 摘要，无法访问管理台 Cookie 或令牌接口。</p>
          </div>
          <div className="studio-mcp-head-actions">
            <label className="studio-mcp-switch-label muted">
              <button
                type="button"
                role="switch"
                aria-checked={showRevoked}
                aria-label="显示已吊销令牌"
                className={`studio-cfg-switch${showRevoked ? ' is-on' : ''}`}
                onClick={() => setShowRevoked((prev) => !prev)}
              >
                <span />
              </button>
              显示已吊销
            </label>
            <button
              type="button"
              onClick={() => {
                setNewScope(scope)
                setShowCreateForm((prev) => !prev)
              }}
            >
              <Icon name="plus" size={14} />
              {showCreateForm ? '收起' : '新建令牌'}
            </button>
          </div>
        </div>

        <div className="studio-cfg-card-body studio-mcp-tokens-body">
          {showCreateForm ? (
            <form className="studio-mcp-create-bar" onSubmit={handleManualCreate}>
              <div className="field">
                <label htmlFor="mcp-new-label">令牌名称</label>
                <input
                  id="mcp-new-label"
                  value={newLabel}
                  maxLength={80}
                  disabled={Boolean(busy)}
                  placeholder={`例如 ${PRESET_META[preset].slug}-office`}
                  onChange={(event) => {
                    setNewLabel(event.target.value)
                    if (error) setError('')
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor="mcp-new-scope">权限范围</label>
                <Dropdown
                  id="mcp-new-scope"
                  value={newScope}
                  disabled={Boolean(busy)}
                  onChange={(val) => setNewScope(val as StudioMcpTokenScope)}
                  options={[
                    { value: 'read', label: SCOPE_META.read.label },
                    { value: 'dispatch', label: SCOPE_META.dispatch.label },
                    { value: 'ops', label: SCOPE_META.ops.label },
                  ]}
                />
              </div>
              <div className="studio-mcp-create-actions">
                <button type="button" onClick={() => setShowCreateForm(false)}>
                  取消
                </button>
                <button className="primary" type="submit" disabled={!newLabel.trim() || Boolean(busy)}>
                  {busy === 'create' ? '创建中…' : '确认创建'}
                </button>
              </div>
            </form>
          ) : null}

          {loading ? (
            <div className="skeleton compact" role="status">正在加载令牌列表…</div>
          ) : tokens.length === 0 ? (
            <p className="muted studio-mcp-empty">
              暂无远程令牌。本机 stdio 模式无需创建；如需远程接入，可在上方切换到远程模式后点击「创建令牌并复制」，或点击右上角「新建令牌」。
            </p>
          ) : (
            <div className="studio-mcp-table-wrap">
              <table className="studio-mcp-table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>权限</th>
                    <th>前缀</th>
                    <th>创建时间</th>
                    <th>最近使用</th>
                    <th>状态</th>
                    <th aria-label="操作" />
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((item) => {
                    const meta = SCOPE_META[item.scope]
                    return (
                      <tr key={item.id} className={item.active ? '' : 'is-revoked'}>
                        <td className="studio-mcp-cell-name">{item.label}</td>
                        <td>
                          <span className={`tag ${meta.tone}`}>{item.scope}</span>
                        </td>
                        <td><code>{item.prefix}</code></td>
                        <td className="muted">{formatTime(item.createdAt)}</td>
                        <td className="muted">{formatTime(item.lastUsedAt)}</td>
                        <td>
                          <span className={`studio-mcp-dot ${item.active ? 'on' : ''}`} />
                          {item.active ? '有效' : '已吊销'}
                        </td>
                        <td className="studio-mcp-cell-action">
                          {item.active ? (
                            <button
                              type="button"
                              className="danger"
                              disabled={Boolean(busy)}
                              onClick={() => void handleRevoke(item)}
                            >
                              {busy === item.id ? '吊销中…' : '吊销'}
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* 折叠参考：与 server-settings 原生 details 保持一致 */}
      <details className="server-start studio-mcp-details">
        <summary>查看各权限档位开放的工具清单（13 / 16 / 19）</summary>
        <div className="studio-mcp-tools-grid">
          {TOOL_GROUPS.map((group) => (
            <div key={group.scope} className="studio-mcp-tool-col">
              <div>
                <span className={`tag ${SCOPE_META[group.scope].tone}`}>{group.title}</span>
              </div>
              <div className="studio-mcp-tool-chips">
                {group.tools.map((name) => (
                  <code key={name}>{name}</code>
                ))}
              </div>
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}
