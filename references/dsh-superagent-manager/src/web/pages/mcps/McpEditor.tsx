/** 资源界面的独立展示职责。 */
import type { McpsState } from './use-mcps'
import { EnvSchemaEditor } from '../../components/resource-env/EnvSchemaEditor'
import { nextUid } from './model'
export function McpEditor({ state }: { state: McpsState }) {
  const { editing, setEditing, isNew, saving, setTestingTarget, buildPayloadFromForm, handleSave } = state
  return (
    <>
      {editing ? (
        <div className="modal open">
          <div className="modal-card wide">
            <div className="modal-head">
              <h3>{isNew ? '新增 MCP 服务' : `编辑 MCP：${editing.name || editing.id}`}</h3>
              <span className="spacer" />
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => setEditing(null)}
              >
                ✕
              </button>
            </div>

            <div className="modal-body-scroll">
              <div className="form-2col">
                <div className="field">
                  <label htmlFor="mcp-id">MCP ID</label>
                  <input
                    id="mcp-id"
                    value={editing.id}
                    disabled={!isNew}
                    onChange={(e) => {
                      const nextId = e.target.value
                      setEditing({
                        ...editing,
                        id: nextId,
                        serverName: editing.serverName || nextId.slice(0, 32),
                      })
                    }}
                    placeholder="github-mcp"
                  />
                </div>
                <div className="field">
                  <label htmlFor="mcp-name">显示名称</label>
                  <input
                    id="mcp-name"
                    value={editing.name}
                    onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    placeholder="GitHub MCP"
                  />
                </div>
                <div className="field">
                  <label htmlFor="mcp-server-name">
                    工具前缀 <code>serverName</code>（1-32 位）
                  </label>
                  <input
                    id="mcp-server-name"
                    value={editing.serverName}
                    onChange={(e) => setEditing({ ...editing, serverName: e.target.value })}
                    placeholder="github"
                  />
                  <div className="hint">
                    模型看到的工具名为 <code>mcp__{editing.serverName || 'name'}__&lt;tool&gt;</code>
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="mcp-transport">传输方式</label>
                  <select
                    id="mcp-transport"
                    value={editing.transport}
                    onChange={(e) =>
                      setEditing({
                        ...editing,
                        transport: e.target.value as 'stdio' | 'streamable-http',
                      })
                    }
                  >
                    <option value="stdio">stdio（本地子进程）</option>
                    <option value="streamable-http">streamable-http（远端 HTTP 服务）</option>
                  </select>
                </div>
                <div className="field span-2">
                  <label htmlFor="mcp-desc">描述</label>
                  <input
                    id="mcp-desc"
                    value={editing.description}
                    onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                    placeholder="说明该 MCP 提供的能力与适用场景"
                  />
                </div>

                {editing.transport === 'stdio' ? (
                  <>
                    <div className="field">
                      <label htmlFor="mcp-command">启动命令 command</label>
                      <input
                        id="mcp-command"
                        value={editing.command}
                        onChange={(e) => setEditing({ ...editing, command: e.target.value })}
                        placeholder="npx 或 uvx 或 /path/to/bin"
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="mcp-cwd">工作目录 cwd（可选）</label>
                      <input
                        id="mcp-cwd"
                        value={editing.cwd}
                        onChange={(e) => setEditing({ ...editing, cwd: e.target.value })}
                        placeholder="留空则默认当前工作区"
                      />
                    </div>
                    <div className="field span-2">
                      <label htmlFor="mcp-args">
                        命令参数 args（每行一个参数，支持 <code>{'{{VAR}}'}</code>）
                      </label>
                      <textarea
                        id="mcp-args"
                        rows={3}
                        style={{ width: '100%', fontFamily: 'var(--ds-font-family-code)', fontSize: 12.5 }}
                        value={editing.argsText}
                        onChange={(e) => setEditing({ ...editing, argsText: e.target.value })}
                        placeholder={'-y\n@modelcontextprotocol/server-github'}
                      />
                    </div>
                    <div className="field span-2">
                      <div className="row" style={{ marginBottom: 6 }}>
                        <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                          子进程环境变量映射（可选，支持 <code>{'{{VAR}}'}</code>；下方声明的变量也会自动传入
                          stdio）
                        </span>
                        <span className="spacer" />
                        <button
                          type="button"
                          className="sm"
                          onClick={() =>
                            setEditing({
                              ...editing,
                              envPairs: [...editing.envPairs, { uid: nextUid(), k: '', v: '' }],
                            })
                          }
                        >
                          + 添加 env
                        </button>
                      </div>
                      {editing.envPairs.map((row, idx) => (
                        <div className="row" key={row.uid} style={{ gap: 8, marginBottom: 6 }}>
                          <input
                            style={{ width: 200 }}
                            value={row.k}
                            placeholder="GITHUB_TOKEN"
                            onChange={(e) => {
                              const next = [...editing.envPairs]
                              next[idx] = { ...next[idx], k: e.target.value }
                              setEditing({ ...editing, envPairs: next })
                            }}
                          />
                          <input
                            style={{ flex: 1 }}
                            value={row.v}
                            placeholder="{{GITHUB_TOKEN}}"
                            onChange={(e) => {
                              const next = [...editing.envPairs]
                              next[idx] = { ...next[idx], v: e.target.value }
                              setEditing({ ...editing, envPairs: next })
                            }}
                          />
                          <button
                            type="button"
                            className="sm"
                            onClick={() =>
                              setEditing({
                                ...editing,
                                envPairs: editing.envPairs.filter((_, i) => i !== idx),
                              })
                            }
                          >
                            删除
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="field span-2">
                      <label htmlFor="mcp-url">
                        服务地址 URL（支持 <code>{'{{VAR}}'}</code> 占位符）
                      </label>
                      <input
                        id="mcp-url"
                        value={editing.url}
                        onChange={(e) => setEditing({ ...editing, url: e.target.value })}
                        placeholder="https://mcp.example.com/mcp"
                      />
                    </div>
                    <div className="field span-2">
                      <div className="row" style={{ marginBottom: 6 }}>
                        <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                          HTTP 请求头 Headers（如 <code>Authorization</code>:{' '}
                          <code>{'Bearer {{API_TOKEN}}'}</code>）
                        </span>
                        <span className="spacer" />
                        <button
                          type="button"
                          className="sm"
                          onClick={() =>
                            setEditing({
                              ...editing,
                              headerPairs: [...editing.headerPairs, { uid: nextUid(), k: '', v: '' }],
                            })
                          }
                        >
                          + 添加 Header
                        </button>
                      </div>
                      {editing.headerPairs.map((row, idx) => (
                        <div className="row" key={row.uid} style={{ gap: 8, marginBottom: 6 }}>
                          <input
                            style={{ width: 200 }}
                            value={row.k}
                            placeholder="Authorization"
                            onChange={(e) => {
                              const next = [...editing.headerPairs]
                              next[idx] = { ...next[idx], k: e.target.value }
                              setEditing({ ...editing, headerPairs: next })
                            }}
                          />
                          <input
                            style={{ flex: 1 }}
                            value={row.v}
                            placeholder="Bearer {{API_TOKEN}}"
                            onChange={(e) => {
                              const next = [...editing.headerPairs]
                              next[idx] = { ...next[idx], v: e.target.value }
                              setEditing({ ...editing, headerPairs: next })
                            }}
                          />
                          <button
                            type="button"
                            className="sm"
                            onClick={() =>
                              setEditing({
                                ...editing,
                                headerPairs: editing.headerPairs.filter((_, i) => i !== idx),
                              })
                            }
                          >
                            删除
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                <div className="field">
                  <label htmlFor="mcp-timeout">调用超时毫秒（可选，默认 60000）</label>
                  <input
                    id="mcp-timeout"
                    value={editing.toolCallTimeoutMs}
                    inputMode="numeric"
                    onChange={(e) => setEditing({ ...editing, toolCallTimeoutMs: e.target.value })}
                    placeholder="60000"
                  />
                </div>
                <div className="field" style={{ justifyContent: 'flex-end' }}>
                  <label
                    style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, marginTop: 22 }}
                  >
                    <input
                      type="checkbox"
                      checked={editing.failOnStartupError}
                      style={{ width: 'auto' }}
                      onChange={(e) => setEditing({ ...editing, failOnStartupError: e.target.checked })}
                    />
                    启动失败时拒绝插件激活（<code>failOnStartupError</code>）
                  </label>
                </div>
              </div>

              <div
                style={{
                  marginTop: 16,
                  paddingTop: 14,
                  borderTop: '1px solid var(--dsw-alias-border-l2)',
                }}
              >
                <EnvSchemaEditor
                  fields={editing.envFields}
                  onChange={(next) => setEditing({ ...editing, envFields: next })}
                  subtitle={
                    <>
                      上方可通过 <code>{'{{VAR_KEY}}'}</code> 引用；秘钥字段会脱敏保存至对应 Profile 的{' '}
                      <code>skills.env</code>。
                    </>
                  }
                  emptyText="尚未定义变量；若该 MCP 不需要凭证或动态参数可留空。"
                />
              </div>
            </div>

            <div className="modal-foot">
              <button
                type="button"
                onClick={() =>
                  setTestingTarget({
                    mcp: buildPayloadFromForm(editing, true),
                    isDraft: true,
                  })
                }
              >
                测试发现工具
              </button>
              <span className="spacer" />
              <button type="button" onClick={() => setEditing(null)}>
                取消
              </button>
              <button type="button" className="primary" disabled={saving} onClick={() => void handleSave()}>
                {saving ? '保存中…' : '保存 MCP'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
