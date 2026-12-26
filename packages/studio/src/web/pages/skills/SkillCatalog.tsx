/** 资源界面的独立展示职责。 */
import type { SkillsState } from './use-skills'
import { Icon } from '../../components/Icons'
import { EmptyState } from '../../components/EmptyState'

export function SkillCatalog({ state }: { state: SkillsState }) {
  const {
    skills,
    loading,
    query,
    setQuery,
    selectedIds,
    setSelectedIds,
    batchDeleting,
    fileRef,
    uploading,
    filteredSkills,
    openCreateIde,
    openEditIde,
    handleUploadFile,
    handleDeleteSingle,
    handleBatchDelete,
    allVisibleSelected,
  } = state
  return (
    <div className="card mgr-card studio-res-card-shell">
      <div className="studio-res-head">
        <div className="studio-res-head-main">
          <div className="studio-res-title-row">
            <h2>全局技能库</h2>
            <span className="studio-res-count">{skills.length}</span>
          </div>
          <p className="studio-res-sub">
            统一保存在 <code>~/.superagent-studio/skills/</code>，各项目通过软链共享技能实体并隔离 <code>skills.env</code>。
          </p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <input
            ref={fileRef}
            type="file"
            accept=".zip,.skill"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void handleUploadFile(f)
            }}
          />
          <button type="button" disabled={uploading} onClick={() => fileRef.current?.click()}>
            <Icon name="newFile" size={14} />
            {uploading ? '导入中…' : '导入技能包'}
          </button>
          <button type="button" className="primary" onClick={openCreateIde}>
            <Icon name="plus" size={15} />
            新增技能
          </button>
        </div>
      </div>

      <div className="studio-res-toolbar">
        <label className="studio-project-search mgr-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            aria-label="搜索技能"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索技能 ID、名称或描述…"
          />
        </label>
        {filteredSkills.length > 0 ? (
          <label className="studio-res-selectall">
            <input
              type="checkbox"
              checked={allVisibleSelected}
              onChange={(e) => {
                if (e.target.checked) {
                  setSelectedIds(new Set([...selectedIds, ...filteredSkills.map((s) => s.id)]))
                } else {
                  const visibleSet = new Set(filteredSkills.map((s) => s.id))
                  setSelectedIds(new Set([...selectedIds].filter((id) => !visibleSet.has(id))))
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
          <div className="skeleton" role="status">正在加载技能库…</div>
        ) : filteredSkills.length === 0 ? (
          <EmptyState
            icon="skills"
            title={skills.length === 0 ? '技能库还是空的' : '没有匹配的技能'}
            description={skills.length === 0 ? '创建可复用的项目技能，或导入 .zip / .skill 技能包。' : '换个关键词，或清空搜索条件查看全部技能。'}
            action={skills.length === 0 ? (
              <>
                <button type="button" className="primary" onClick={openCreateIde}>
                  <Icon name="plus" size={15} />新增技能
                </button>
                <button type="button" disabled={uploading} onClick={() => fileRef.current?.click()}>
                  <Icon name="newFile" size={14} />导入技能包
                </button>
              </>
            ) : (
              <button type="button" onClick={() => setQuery('')}>清空搜索</button>
            )}
          />
        ) : (
          <div className="studio-res-grid">
            {filteredSkills.map((item) => {
              const checked = selectedIds.has(item.id)
              const extraRefs = item.usedBy.length > 2 ? item.usedBy.length - 2 : 0
              return (
                <div key={item.id} className={`entity-card studio-res-card${checked ? ' selected' : ''}`}>
                  <div className="studio-res-card-head">
                    <span className={`studio-res-badge${item.usedBy.length > 0 ? ' is-ok' : ''}`}>
                      <Icon name="skills" size={16} />
                    </span>
                    <div className="studio-res-card-title">
                      <h3 title={item.name}>{item.name}</h3>
                      <span className="studio-res-id" title={item.id}>{item.id}</span>
                    </div>
                    <div className="studio-res-card-corner">
                      <span className="studio-res-pill">{item.fileCount} 文件</span>
                      <input
                        type="checkbox"
                        className="studio-res-check"
                        checked={checked}
                        aria-label={`选择技能 ${item.name}`}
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
                    {item.description || '暂无描述'}
                  </p>
                  <div className="studio-res-meta">
                    {item.hasScripts ? <span className="studio-res-pill mono ok">scripts/</span> : null}
                    {item.hasReferences ? <span className="studio-res-pill mono">references/</span> : null}
                    {item.hasAssets ? <span className="studio-res-pill mono">assets/</span> : null}
                    {item.env.length ? <span className="studio-res-pill">{item.env.length} 变量</span> : null}
                    {item.usedBy.slice(0, 2).map((p) => (
                      <a key={p} className="studio-res-pill ok" href={`#/p/${encodeURIComponent(p)}/config/environment`}>
                        {p}
                      </a>
                    ))}
                    {extraRefs > 0 ? <span className="studio-res-pill">+{extraRefs}</span> : null}
                    {item.usedBy.length === 0 ? <span className="studio-res-pill">未引用</span> : null}
                  </div>
                  <div className="entity-card-foot">
                    <button type="button" className="sm" onClick={() => void openEditIde(item.id)}>
                      <Icon name="edit" size={13} />
                      编辑工作台
                    </button>
                    <button type="button" className="sm" onClick={() => void openEditIde(item.id, 'env')}>
                      <Icon name="key" size={13} />
                      变量
                    </button>
                    <span className="spacer" />
                    <button
                      type="button"
                      className="studio-icon-action studio-danger-icon"
                      title={`删除技能 ${item.name}`}
                      aria-label={`删除技能 ${item.name}`}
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
