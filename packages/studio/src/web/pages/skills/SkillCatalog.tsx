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
    <>
      <div className="card mgr-card">
        <div className="mgr-toolbar">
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
            <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={allVisibleSelected}
                style={{ width: 'auto' }}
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
            accept=".zip,.skill"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void handleUploadFile(f)
            }}
          />
          <button type="button" disabled={uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? '导入中…' : '导入技能包 (.zip / .skill)'}
          </button>
          <button type="button" className="primary" onClick={openCreateIde}>
            <Icon name="plus" size={15} />
            新增技能
          </button>
        </div>

        <p className="muted mgr-desc" style={{ margin: '0 0 14px', fontSize: 12.5 }}>
          统一保存在 <code>~/.superagent-studio/skills/&lt;skill-id&gt;/</code>，各项目
          通过软链共享技能实体、在 <code>skills.env</code> 中隔离环境变量。
        </p>

        <div className="scroll-pane">
          {loading ? (
            <div className="muted">正在加载技能库…</div>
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
                    导入技能包
                  </button>
                </>
              ) : (
                <button type="button" onClick={() => setQuery('')}>清空搜索</button>
              )}
            />
          ) : (
            <div className="entity-grid">
              {filteredSkills.map((item) => {
                const checked = selectedIds.has(item.id)
                return (
                  <div key={item.id} className={`entity-card${checked ? ' selected' : ''}`}>
                    <div className="entity-card-head">
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={`选择技能 ${item.name}`}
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
                          <span className="tag">{item.fileCount} 文件</span>
                        </div>
                      </div>
                    </div>
                    <p className="entity-card-desc" title={item.description}>
                      {item.description}
                    </p>
                    <div className="entity-card-meta">
                      {item.hasScripts ? <span className="tag ok">scripts/</span> : null}
                      {item.hasReferences ? <span className="tag">references/</span> : null}
                      {item.hasAssets ? <span className="tag">assets/</span> : null}
                      {item.env.length ? <span className="tag">{item.env.length} 环境变量</span> : null}
                      {item.usedBy.map((p) => (
                        <a key={p} className="tag" href={`#/p/${encodeURIComponent(p)}/config/environment`}>
                          引用：{p}
                        </a>
                      ))}
                    </div>
                    <div className="entity-card-foot">
                      <button type="button" className="sm primary" onClick={() => void openEditIde(item.id)}>
                        打开工作台
                      </button>
                      <button type="button" className="sm" onClick={() => void openEditIde(item.id, 'env')}>
                        环境变量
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
