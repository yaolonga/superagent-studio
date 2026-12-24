/** 资源界面的独立展示职责。 */
import type { McpsState } from './use-mcps'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icons'

export function McpCatalog({ state }: { state: McpsState }) {
  const {
    mcps,
    loading,
    query,
    setQuery,
    selectedIds,
    setSelectedIds,
    batchDeleting,
    setImportOpen,
    setImportText,
    setTestingTarget,
    fileRef,
    filteredMcps,
    allVisibleSelected,
    startCreate,
    startEdit,
    startDuplicate,
    handleDeleteSingle,
    handleBatchDelete,
  } = state
  return (
    <>
      <div className="card mgr-card">
        <div className="mgr-toolbar">
          <label className="studio-project-search mgr-search">
            <Icon name="search" size={16} />
            <input
              type="search"
              aria-label="搜索 MCP 服务"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 MCP ID、名称、serverName 或描述…"
            />
          </label>
          {filteredMcps.length > 0 ? (
            <label
              style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5, cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                checked={allVisibleSelected}
                style={{ width: 'auto' }}
                onChange={(e) => {
                  if (e.target.checked) {
                    setSelectedIds(new Set([...selectedIds, ...filteredMcps.map((m) => m.id)]))
                  } else {
                    const visible = new Set(filteredMcps.map((m) => m.id))
                    setSelectedIds(new Set([...selectedIds].filter((id) => !visible.has(id))))
                  }
                }}
              />
              <span>全选</span>
            </label>
          ) : null}
          {selectedIds.size > 0 ? (
            <button
              type="button"
              className="sm"
              style={{ color: 'var(--dsw-alias-state-error-primary)' }}
              disabled={batchDeleting}
              onClick={() => void handleBatchDelete()}
            >
              {batchDeleting ? '删除中…' : `批量删除 (${selectedIds.size})`}
            </button>
          ) : null}
          <span className="spacer" />
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) {
                void f.text().then((txt) => {
                  setImportText(txt)
                  setImportOpen(true)
                })
              }
              e.target.value = ''
            }}
          />
          <button
            type="button"
            onClick={() => {
              setImportOpen(true)
            }}
          >
            导入 MCP JSON
          </button>
          <button type="button" className="primary" onClick={startCreate}>
            <Icon name="plus" size={15} />
            新增 MCP
          </button>
        </div>

        <p className="muted mgr-desc" style={{ margin: '0 0 14px', fontSize: 12.5 }}>
          统一保存在 <code>~/.superagent-studio/mcps/&lt;mcp-id&gt;.json</code>。DSH 执行器会自动注入
          <code>@deepseek-ai/dsh-mcp-client</code> 并通过 <code>skills.env</code> 传递秘钥变量，Claude Code /
          Codex 则生成对应 <code>.mcp.json</code>。
        </p>

        <div className="scroll-pane">
          {loading ? (
            <div className="muted">正在加载 MCP 服务…</div>
          ) : filteredMcps.length === 0 ? (
            <EmptyState
              icon="mcps"
              title={mcps.length === 0 ? '还没有 MCP 服务' : '没有匹配的 MCP 服务'}
              description={mcps.length === 0 ? '添加一个服务后，可在项目和执行器配置中复用，也可以导入现有 mcpServers JSON。' : '试试缩短关键词，或清空搜索条件查看全部服务。'}
              action={mcps.length === 0 ? (
                <>
                  <button type="button" className="primary" onClick={startCreate}>
                    <Icon name="plus" size={15} />新增 MCP 服务
                  </button>
                  <button type="button" onClick={() => setImportOpen(true)}>导入 JSON</button>
                </>
              ) : (
                <button type="button" onClick={() => setQuery('')}>清空搜索</button>
              )}
            />
          ) : (
            <div className="entity-grid">
              {filteredMcps.map((item) => {
                const checked = selectedIds.has(item.id)
                return (
                  <div key={item.id} className={`entity-card${checked ? ' selected' : ''}`}>
                    <div className="entity-card-head">
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={`选择 MCP ${item.name}`}
                        style={{ width: 'auto', marginTop: 3 }}
                        onChange={(e) => {
                          setSelectedIds((prev) => {
                            const next = new Set(prev)
                            if (e.target.checked) next.add(item.id)
                            else next.delete(item.id)
                            return next
                          })
                        }}
                      />
                      <div className="entity-card-title">
                        <h3 title={item.name}>{item.name}</h3>
                        <div className="row" style={{ gap: 6 }}>
                          <span className="tag mono">{item.id}</span>
                          <span className="tag ok">mcp__{item.serverName}__*</span>
                        </div>
                      </div>
                    </div>

                    <p className="entity-card-desc" title={item.description}>
                      {item.description ||
                        (item.transport === 'stdio'
                          ? `${item.command ?? ''} ${(item.args ?? []).join(' ')}`
                          : (item.url ?? '暂无描述'))}
                    </p>

                    <div className="entity-card-meta">
                      <span className="tag">{item.transport}</span>
                      {item.env.length > 0 ? <span className="tag">{item.env.length} 变量</span> : null}
                      {item.usedBy.length > 0 ? (
                        <span className="tag ok">已绑定 {item.usedBy.length} 个项目</span>
                      ) : (
                        <span className="tag">未绑定</span>
                      )}
                    </div>

                    <div className="entity-card-foot">
                      <button type="button" className="sm primary" onClick={() => startEdit(item)}>
                        编辑
                      </button>
                      <button
                        type="button"
                        className="sm"
                        onClick={() => setTestingTarget({ mcp: item, isDraft: false })}
                      >
                        测试工具
                      </button>
                      <button type="button" className="sm" onClick={() => startDuplicate(item)}>
                        复制
                      </button>
                      <span className="spacer" />
                      <button type="button" className="sm" onClick={() => void handleDeleteSingle(item)}>
                        删除
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </>
  )
}
