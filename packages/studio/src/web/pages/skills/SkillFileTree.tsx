import { Icon } from '../../components/Icons'
import type { ReactNode } from 'react'
import type { TreeNode } from './model'
import type { SkillsState } from './use-skills'

/** 文件树负责目录折叠与文件操作入口。 */
export function SkillFileTree({ state }: { state: SkillsState }) {
  const {
    activeFile,
    ideTab,
    collapsedDirs,
    setCollapsedDirs,
    selectedTreeDir,
    setSelectedTreeDir,
    newEntryPrompt,
    setNewEntryPrompt,
    dirtyPaths,
    selectFileInIde,
    beginInlineCreate,
    handleCreateEntry,
    handleDeleteTreeNode,
    treeNodes,
    inlineInputRef,
  } = state
  const renderInlineInput = (parentDir: string) => {
    if (!newEntryPrompt || newEntryPrompt.parentDir !== parentDir) return null
    return (
      <div className="ide-inline-row">
        <Icon name={newEntryPrompt.kind === 'dir' ? 'folder' : 'file'} size={14} />
        <input
          ref={inlineInputRef}
          className="ide-inline-input"
          aria-label={newEntryPrompt.kind === 'dir' ? '新文件夹名称' : '新文件名称'}
          value={newEntryPrompt.value}
          onChange={(e) => setNewEntryPrompt((prev) => (prev ? { ...prev, value: e.target.value } : null))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void handleCreateEntry()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setNewEntryPrompt(null)
            }
          }}
          onBlur={() => void handleCreateEntry()}
          placeholder={newEntryPrompt.kind === 'dir' ? 'folder-name' : 'filename.md'}
        />
      </div>
    )
  }

  const renderTree = (nodes: TreeNode[]): ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'dir') {
        const collapsed = collapsedDirs.has(node.path)
        const dirSelected = selectedTreeDir === node.path
        return (
          <div key={`dir:${node.path}`}>
            <div className={`item${!collapsed ? ' open' : ''}${dirSelected ? ' active' : ''}`}>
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
                onClick={() => {
                  setSelectedTreeDir(node.path)
                  setCollapsedDirs((prev) => {
                    const next = new Set(prev)
                    if (next.has(node.path)) next.delete(node.path)
                    else next.add(node.path)
                    return next
                  })
                }}
              >
                <span className="caret">
                  <Icon name="caret" size={12} />
                </span>
                <Icon name="folder" size={14} />
                <span className="label">{node.name}</span>
              </button>
              <span className="ide-row-actions">
                <button
                  type="button"
                  className="ide-row-action"
                  title={`在 ${node.path} 下新建文件`}
                  onClick={() => beginInlineCreate('file', node.path)}
                >
                  <Icon name="newFile" size={12} />
                </button>
                <button
                  type="button"
                  className="ide-row-action"
                  title={`在 ${node.path} 下新建文件夹`}
                  onClick={() => beginInlineCreate('dir', node.path)}
                >
                  <Icon name="newFolder" size={12} />
                </button>
                <button
                  type="button"
                  className="ide-row-action danger"
                  title={`删除文件夹 ${node.path}`}
                  onClick={() => void handleDeleteTreeNode(node)}
                >
                  <Icon name="trash" size={12} />
                </button>
              </span>
            </div>
            {!collapsed ? (
              <div className="node-children open">
                {renderInlineInput(node.path)}
                {renderTree(node.children)}
              </div>
            ) : null}
          </div>
        )
      }
      const active = ideTab === 'files' && activeFile === node.path
      const isDirty = dirtyPaths.has(node.path)
      return (
        <div key={`file:${node.path}`} className={`item${active ? ' active' : ''}`}>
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
            onClick={() => void selectFileInIde(node.path)}
          >
            <span className="caret" style={{ visibility: 'hidden' }}>
              <Icon name="caret" size={12} />
            </span>
            <Icon name="file" size={14} />
            <span className="label">{node.name}</span>
            {isDirty ? (
              <span style={{ color: 'var(--dsw-alias-state-warn-label)', fontSize: 10 }}>●</span>
            ) : null}
          </button>
          {node.path !== 'SKILL.md' ? (
            <span className="ide-row-actions">
              <button
                type="button"
                className="ide-row-action danger"
                title={`删除文件 ${node.path}`}
                onClick={() => void handleDeleteTreeNode(node)}
              >
                <Icon name="trash" size={12} />
              </button>
            </span>
          ) : null}
        </div>
      )
    })

  return (
    <>
      {renderInlineInput('')}
      {renderTree(treeNodes)}
    </>
  )
}
