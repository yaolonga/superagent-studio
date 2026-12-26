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
    <div className="card mgr-card studio-res-card-shell">
      <div className="studio-res-head">
        <div className="studio-res-head-main">
          <div className="studio-res-title-row">
            <h2>全局 MCP 服务</h2>
            <span className="studio-res-count">{mcps.length}</span>
          </div>
          <p className="studio-res-sub">
            统一保存在 <code>~/.superagent-studio/mcps/</code>，自动向 DSH / Claude Code / Codex 项目同步并隔离密钥变量。
          </p>
        </div>
        <div className="row" style={{ gap: 8 }}>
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
          <button type="button" onClick={() => setImportOpen(true)}>
            <Icon name="newFile" size={14} />
            导入 JSON
          </button>
          <button type="button" className="primary" onClick={startCreate}>
            <Icon name="plus" size={15} />
            新增 MCP
          </button>
        </div>
      </div>

      <div className="studio-res-toolbar">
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
          <label className="studio-res-selectall">
            <input
              type="checkbox"
              checked={allVisibleSelected}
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
            className="sm studio-res-batch-del"
            disabled={batchDeleting}
            onClick={() => void handleBatchDelete()}
          >
            <Icon name="trash" size={14} />
            {batchDeleting ? '删除中…' : `批量删除 (${selectedIds.size})`}
          </button>
        ) : null}
      </div>

      <div className="scroll-pane">
        {loading ? (
          <div className="skeleton" role="status">正在加载 MCP 服务…</div>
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
                <button type="button" onClick={() => setImportOpen(true)}>
                  <Icon name="newFile" size={14} />导入 JSON
                </button>
              </>
            ) : (
              <button type="button" onClick={() => setQuery('')}>清空搜索</button>
            )}
          />
        ) : (
          <div className="studio-res-grid">
            {filteredMcps.map((item) => {
              const checked = selectedIds.has(item.id)
              return (
                <div key={item.id} className={`entity-card studio-res-card${checked ? ' selected' : ''}`}>
                  <div className="studio-res-card-head">
                    <span className={`studio-res-badge${item.usedBy.length > 0 ? ' is-ok' : ''}`}>
                      <Icon name="mcps" size={16} />
                    </span>
                    <div className="studio-res-card-title">
                      <h3 title={item.name}>{item.name}</h3>
                      <span className="studio-res-id" title={item.id}>{item.id}</span>
                    </div>
                    <div className="studio-res-card-corner">
                      <span className="studio-res-pill mono">{item.transport}</span>
                      <input
                        type="checkbox"
                        className="studio-res-check"
                        checked={checked}
                        aria-label={`选择 MCP ${item.name}`}
                        onChange={(e) => {
                          setSelectedIds((prev) => {
                            const next = new Set(prev)
                            if (e.target.checked) next.add(item.id)
                            else next.delete(item.id)
                            return next
                          })
                        }}
                      />
                    </div>
                  </div>

                  <p className="studio-res-desc" title={item.description}>
                    {item.description ||
                      (item.transport === 'stdio'
                        ? `${item.command ?? ''} ${(item.args ?? []).join(' ')}`
                        : (item.url ?? '暂无描述'))}
                  </p>

                  <div className="studio-res-meta">
                    <span className="studio-res-pill mono">mcp__{item.serverName}__*</span>
                    {item.env.length > 0 ? <span className="studio-res-pill">{item.env.length} 变量</span> : null}
                    {item.usedBy.length > 0 ? (
                      <span className="studio-res-pill ok">已绑定 {item.usedBy.length} 项目</span>
                    ) : (
                      <span className="studio-res-pill">未绑定</span>
                    )}
                  </div>

                  <div className="entity-card-foot">
                    <button type="button" className="sm" onClick={() => startEdit(item)}>
                      <Icon name="edit" size={13} />
                      编辑
                    </button>
                    <button
                      type="button"
                      className="sm"
                      onClick={() => setTestingTarget({ mcp: item, isDraft: false })}
                    >
                      <Icon name="activity" size={13} />
                      测试
                    </button>
                    <button type="button" className="sm" onClick={() => startDuplicate(item)}>
                      <Icon name="copy" size={13} />
                      复制
                    </button>
                    <span className="spacer" />
                    <button
                      type="button"
                      className="studio-icon-action studio-danger-icon"
                      title={`删除 MCP ${item.name}`}
                      aria-label={`删除 MCP ${item.name}`}
                      onClick={() => void handleDeleteSingle(item)}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
