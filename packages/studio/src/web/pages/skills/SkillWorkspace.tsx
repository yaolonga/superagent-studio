/** 资源界面的独立展示职责。 */
import type { SkillsState } from './use-skills'
import { Icon } from '../../components/Icons'
import { EnvSchemaEditor } from '../../components/resource-env/EnvSchemaEditor'
import { MarkdownPreview } from '../../components/skills/MarkdownPreview'
import { SkillFileTree } from './SkillFileTree'
export function SkillWorkspace({ state }: { state: SkillsState }) {
  const {
    ideOpen,
    ideMode,
    ideSkillId,
    setIdeSkillId,
    ideSkillName,
    setIdeSkillName,
    ideDirs,
    ideFiles,
    setDrafts,
    activeFile,
    ideTab,
    ideDesc,
    setIdeDesc,
    envRows,
    setEnvRows,
    setCollapsedDirs,
    mdViewMode,
    setMdViewMode,
    loadingFile,
    savingAll,
    selectedTreeDir,
    setSelectedTreeDir,
    dirtyPaths,
    hasUnsaved,
    selectFileInIde,
    syncVisualToSkillJson,
    openEnvTab,
    closeIde,
    handleSaveIde,
    beginInlineCreate,
    isMarkdown,
    activeContent,
  } = state
  return (
    <>
      {ideOpen ? (
        <div className="modal open">
          <div className="modal-card fullscreen">
            <div className="modal-head">
              <h3>{ideMode === 'create' ? '新建技能工作台' : `编辑技能：${ideSkillName || ideSkillId}`}</h3>
              <div className="row" style={{ gap: 8 }}>
                <label
                  htmlFor="ide-skill-name"
                  style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }}
                >
                  技能名称
                </label>
                <input
                  id="ide-skill-name"
                  style={{ width: 180 }}
                  value={ideSkillName}
                  onChange={(e) => {
                    const nextName = e.target.value
                    setIdeSkillName(nextName)
                    setDrafts((prev) => {
                      const updated = { ...prev }
                      if (updated['skill.json']) {
                        try {
                          const obj = JSON.parse(updated['skill.json'])
                          obj.name = nextName || ideSkillId || 'custom-skill'
                          updated['skill.json'] = `${JSON.stringify(obj, null, 2)}\n`
                        } catch {
                          /* keep draft */
                        }
                      }
                      return updated
                    })
                  }}
                  placeholder="Docker 服务发布"
                />
              </div>
              {ideMode === 'create' ? (
                <div className="row" style={{ gap: 8 }}>
                  <label
                    htmlFor="ide-new-skill-id"
                    style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }}
                  >
                    技能 ID
                  </label>
                  <input
                    id="ide-new-skill-id"
                    style={{ width: 180 }}
                    value={ideSkillId}
                    onChange={(e) => {
                      const nextId = e.target.value
                      setIdeSkillId(nextId)
                      setDrafts((prev) => {
                        const updated = { ...prev }
                        if (updated['SKILL.md']) {
                          updated['SKILL.md'] = updated['SKILL.md'].replace(
                            /^(name:\s*).*$/m,
                            `$1${nextId || 'custom-skill'}`,
                          )
                        }
                        if (updated['skill.json']) {
                          try {
                            const obj = JSON.parse(updated['skill.json'])
                            obj.id = nextId || 'custom-skill'
                            updated['skill.json'] = `${JSON.stringify(obj, null, 2)}\n`
                          } catch {
                            /* keep draft */
                          }
                        }
                        return updated
                      })
                    }}
                    placeholder="deploy-docker"
                  />
                </div>
              ) : (
                <span className="tag mono">{ideSkillId}</span>
              )}
              {hasUnsaved && ideMode === 'edit' ? (
                <span className="tag warn">{dirtyPaths.size} 个文件未保存</span>
              ) : null}
              <span className="spacer" />
              <button
                type="button"
                className="primary"
                disabled={savingAll}
                onClick={() => void handleSaveIde()}
              >
                {savingAll ? '保存中…' : ideMode === 'create' ? '保存并创建技能' : '保存全部修改'}
              </button>
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => void closeIde()}
              >
                ✕
              </button>
            </div>

            <div className="ide-shell">
              <div className="ide-tree">
                <div className="ide-tree-head">
                  <span>目录结构</span>
                  <span className="spacer" />
                  <div className="tools">
                    <button
                      type="button"
                      className="ide-row-action"
                      title={selectedTreeDir ? `在 ${selectedTreeDir} 下新建文件` : '新建文件'}
                      onClick={() => beginInlineCreate('file', selectedTreeDir)}
                    >
                      <Icon name="newFile" size={14} />
                    </button>
                    <button
                      type="button"
                      className="ide-row-action"
                      title={selectedTreeDir ? `在 ${selectedTreeDir} 下新建文件夹` : '新建文件夹'}
                      onClick={() => beginInlineCreate('dir', selectedTreeDir)}
                    >
                      <Icon name="newFolder" size={14} />
                    </button>
                    <button
                      type="button"
                      className="ide-row-action"
                      title="全部折叠"
                      onClick={() => setCollapsedDirs(new Set(ideDirs))}
                    >
                      <Icon name="collapseAll" size={14} />
                    </button>
                  </div>
                </div>

                <div className="ide-tree-list">
                  <div
                    className={`item${ideTab === 'env' ? ' active' : ''}`}
                    style={{
                      marginBottom: 4,
                      borderBottom: '1px solid var(--dsw-alias-border-l2)',
                      paddingBottom: 6,
                    }}
                  >
                    <button
                      type="button"
                      style={{
                        all: 'unset',
                        boxSizing: 'border-box',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        flex: 1,
                        minWidth: 0,
                        cursor: 'pointer',
                      }}
                      onClick={() => openEnvTab()}
                    >
                      <span className="label" style={{ fontWeight: 600 }}>
                        环境变量配置
                      </span>
                      <span className="tag" style={{ fontSize: 10.5, padding: '0 6px' }}>
                        {envRows.length}
                      </span>
                    </button>
                  </div>
                  <SkillFileTree state={state} />
                  <button
                    type="button"
                    aria-label="取消选中文件夹"
                    style={{
                      display: 'block',
                      width: '100%',
                      flex: 1,
                      minHeight: 28,
                      border: 0,
                      background: 'transparent',
                      cursor: 'default',
                    }}
                    onClick={() => setSelectedTreeDir('')}
                  />
                </div>
              </div>

              <div className="ide-editor">
                {ideTab === 'env' ? (
                  <>
                    <div className="ide-editor-bar">
                      <span className="mono" style={{ fontSize: 12.5 }}>
                        环境变量配置（skill.json）
                      </span>
                      {dirtyPaths.has('skill.json') && ideMode === 'edit' ? (
                        <span className="tag warn">已修改</span>
                      ) : null}
                      <span className="spacer" />
                      <button
                        type="button"
                        className="sm"
                        onClick={() => {
                          if (!ideFiles.includes('skill.json')) {
                            syncVisualToSkillJson({})
                          }
                          void selectFileInIde('skill.json')
                        }}
                      >
                        查看 JSON 源码
                      </button>
                    </div>
                    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 16 }}>
                      <div className="banner info" style={{ marginBottom: 14 }}>
                        <span>
                          这里声明的环境变量会自动生成或更新技能目录下的 <code>skill.json</code>
                          ；绑定该技能的每个 Profile 都可独立填写对应变量与秘钥（保存至各自的{' '}
                          <code>skills.env</code>）。
                        </span>
                      </div>

                      <div className="field" style={{ marginBottom: 16 }}>
                        <label htmlFor="ide-skill-desc">技能描述（skill.json description）</label>
                        <input
                          id="ide-skill-desc"
                          value={ideDesc}
                          placeholder="说明技能适用场景与执行时机"
                          onChange={(e) => {
                            const nextDesc = e.target.value
                            setIdeDesc(nextDesc)
                            syncVisualToSkillJson({ description: nextDesc })
                          }}
                        />
                      </div>

                      <EnvSchemaEditor
                        fields={envRows}
                        onChange={(nextRows) => {
                          setEnvRows(nextRows)
                          syncVisualToSkillJson({ rows: nextRows })
                        }}
                        showPlaceholder
                        subtitle="支持文本、秘钥（脱敏隔离）、数字与布尔类型；点击「保存全部修改」立即写入 skill.json 并同步至已绑定 Profile。"
                        emptyText="当前技能暂未定义环境变量，点击右上角「+ 新增变量」添加。"
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="ide-editor-bar">
                      <span className="mono" style={{ fontSize: 12.5 }}>
                        {activeFile}
                      </span>
                      {activeFile.startsWith('scripts/') ? <span className="tag ok">+x 可执行</span> : null}
                      {dirtyPaths.has(activeFile) && ideMode === 'edit' ? (
                        <span className="tag warn">已修改</span>
                      ) : null}
                      <span className="spacer" />
                      {activeFile === 'skill.json' ? (
                        <button type="button" className="sm" onClick={() => openEnvTab()}>
                          可视化配置环境变量
                        </button>
                      ) : null}
                      {isMarkdown ? (
                        <div className="seg">
                          <button
                            type="button"
                            className={mdViewMode === 'edit' ? 'active' : ''}
                            onClick={() => setMdViewMode('edit')}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className={mdViewMode === 'split' ? 'active' : ''}
                            onClick={() => setMdViewMode('split')}
                          >
                            分栏预览
                          </button>
                          <button
                            type="button"
                            className={mdViewMode === 'preview' ? 'active' : ''}
                            onClick={() => setMdViewMode('preview')}
                          >
                            纯预览
                          </button>
                        </div>
                      ) : null}
                    </div>

                    <div className={`ide-panes${isMarkdown && mdViewMode === 'split' ? ' split' : ''}`}>
                      {!isMarkdown || mdViewMode !== 'preview' ? (
                        <textarea
                          aria-label={`编辑 ${activeFile}`}
                          className="ide-textarea"
                          disabled={loadingFile}
                          value={loadingFile ? '加载文件内容中…' : activeContent}
                          onChange={(e) => {
                            const val = e.target.value
                            setDrafts((prev) => ({ ...prev, [activeFile]: val }))
                          }}
                        />
                      ) : null}
                      {isMarkdown && mdViewMode !== 'edit' ? (
                        <MarkdownPreview content={activeContent} />
                      ) : null}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
