import type { ScaffoldTreeEntry } from '@shared/scaffolds'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { client } from '../../api/client'
import { Icon } from '../../components/Icons'

interface TreeNode {
  name: string
  path: string
  kind: 'dir' | 'file'
  size?: number
  fileCount?: number
  children?: TreeNode[]
}

interface Props {
  scaffoldId: string
  files: readonly ScaffoldTreeEntry[]
  totalFileCount: number
  lazy?: boolean
  activePath: string
  onSelect(path: string): void
}

function formatSize(bytes?: number): string {
  if (bytes === undefined) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function sortEntries(entries: readonly ScaffoldTreeEntry[]): ScaffoldTreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })
}

function buildTree(entries: readonly ScaffoldTreeEntry[]): { roots: TreeNode[]; dirPaths: string[]; totalFiles: number } {
  const fileEntries = entries.filter((entry) => entry.kind === 'file')
  const rootMap = new Map<string, TreeNode>()
  const dirSet = new Set<string>()
  const childrenMaps = new Map<string, Map<string, TreeNode>>()
  childrenMaps.set('', rootMap)

  for (const entry of fileEntries) {
    const parts = entry.path.split('/').filter(Boolean)
    if (!parts.length) continue
    let currentPath = ''
    let currentMap = rootMap
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!
      const nextPath = currentPath ? `${currentPath}/${seg}` : seg
      if (!currentMap.has(seg)) {
        currentMap.set(seg, { name: seg, path: nextPath, kind: 'dir', fileCount: 0, children: [] })
        dirSet.add(nextPath)
      }
      let nextMap = childrenMaps.get(nextPath)
      if (!nextMap) {
        nextMap = new Map<string, TreeNode>()
        childrenMaps.set(nextPath, nextMap)
      }
      currentPath = nextPath
      currentMap = nextMap
    }
    const fileName = parts[parts.length - 1]!
    currentMap.set(fileName, {
      name: fileName,
      path: entry.path,
      kind: 'file',
      size: entry.size,
      fileCount: 1,
      children: [],
    })
  }

  const finalize = (map: Map<string, TreeNode>): TreeNode[] => {
    const nodes = [...map.values()]
    for (const node of nodes) {
      if (node.kind === 'dir') {
        const subMap = childrenMaps.get(node.path)
        node.children = subMap ? finalize(subMap) : []
        node.fileCount = node.children.reduce((sum, child) => sum + (child.fileCount ?? 0), 0)
      }
    }
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })
    return nodes
  }

  return { roots: finalize(rootMap), dirPaths: [...dirSet], totalFiles: fileEntries.length }
}

/** 轻量矢量文件/目录图标（无外部 CDN，明暗主题自适应）。 */
export function FileTypeIcon({ path, isDir = false, expanded = false }: { path: string; isDir?: boolean; expanded?: boolean }) {
  if (isDir) {
    const folderName = path.split('/').pop()?.toLowerCase() ?? ''
    const isSpecial = folderName === 'src' || folderName === 'src-tauri' || folderName === 'server' || folderName === 'web'
    return (
      <svg
        className={`sc-ficon is-dir${isSpecial ? ' is-src' : ''}${expanded ? ' is-open' : ''}`}
        viewBox="0 0 16 16"
        width="15"
        height="15"
        aria-hidden="true"
      >
        {expanded ? (
          <>
            <path fill="currentColor" opacity="0.22" d="M1.5 3.5A1 1 0 0 1 2.5 2.5h3.2l1.2 1.4h6.6a1 1 0 0 1 1 1v1.4H3L1.5 11.8z" />
            <path fill="currentColor" opacity="0.78" d="M2.6 6.4h11.6a.8.8 0 0 1 .76 1.04l-1.35 4.4a1 1 0 0 1-.96.7H2.2a.8.8 0 0 1-.76-1.04l1.16-5.1z" />
          </>
        ) : (
          <path
            fill="currentColor"
            opacity="0.82"
            d="M1.5 3.6A1.1 1.1 0 0 1 2.6 2.5h3.1l1.2 1.4h6.5a1.1 1.1 0 0 1 1.1 1.1v6.9a1.1 1.1 0 0 1-1.1 1.1H2.6a1.1 1.1 0 0 1-1.1-1.1z"
          />
        )}
      </svg>
    )
  }

  const base = path.split('/').pop()?.toLowerCase() ?? ''
  const dot = base.lastIndexOf('.')
  const ext = dot >= 0 ? base.slice(dot + 1) : ''

  if (base === '.gitignore' || base === '.gitattributes' || base === '.dockerignore' || base === '.npmignore') {
    return (
      <svg className="sc-ficon is-git" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="5" cy="4" r="1.4" />
        <circle cx="5" cy="12" r="1.4" />
        <circle cx="11.2" cy="7" r="1.4" />
        <path d="M5 5.4v5.2M11.2 8.4c0 2.1-3.2 1.8-6.2 3.6" />
      </svg>
    )
  }
  if (base === '.env' || base.startsWith('.env.')) {
    return (
      <svg className="sc-ficon is-env" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="5.5" cy="9.5" r="2.5" />
        <path d="M7.5 7.5 13 2M10.8 4.2l1.8 1.8" />
      </svg>
    )
  }
  if (ext === 'ts' || ext === 'mts' || ext === 'cts') return <span className="sc-fbadge is-ts" aria-hidden="true">TS</span>
  if (ext === 'tsx') return <span className="sc-fbadge is-tsx" aria-hidden="true">TX</span>
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return <span className="sc-fbadge is-js" aria-hidden="true">JS</span>
  if (ext === 'jsx') return <span className="sc-fbadge is-jsx" aria-hidden="true">JX</span>
  if (ext === 'rs') return <span className="sc-fbadge is-rust" aria-hidden="true">RS</span>
  if (ext === 'json' || ext === 'jsonc') {
    return (
      <svg className={`sc-ficon ${base === 'package.json' ? 'is-pkg' : 'is-json'}`} viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 3.2c-1.2 0-1.6.7-1.6 1.8v1.4c0 .9-.4 1.4-1.2 1.6.8.2 1.2.7 1.2 1.6V11c0 1.1.4 1.8 1.6 1.8M10 3.2c1.2 0 1.6.7 1.6 1.8v1.4c0 .9.4 1.4 1.2 1.6-.8.2-1.2.7-1.2 1.6V11c0 1.1-.4 1.8-1.6 1.8" />
      </svg>
    )
  }
  if (ext === 'html' || ext === 'htm' || ext === 'xml' || ext === 'svg') {
    return (
      <svg className="sc-ficon is-html" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m5.5 4.8-3 3.2 3 3.2M10.5 4.8l3 3.2-3 3.2M8.8 3.2 7.2 12.8" />
      </svg>
    )
  }
  if (ext === 'css' || ext === 'scss' || ext === 'less') {
    return (
      <svg className="sc-ficon is-css" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <path d="M3.5 6h9M3 10h9M6.5 3 5 13M11 3 9.5 13" />
      </svg>
    )
  }
  if (ext === 'md' || ext === 'mdx') {
    return (
      <svg className={`sc-ficon ${base === 'agents.md' ? 'is-agents' : 'is-md'}`} viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="1.8" y="3.2" width="12.4" height="9.6" rx="1.6" />
        <path d="M4.3 10.2V5.9l1.9 2.3 1.9-2.3v4.3M10.9 6v4.1m-1.3-1.4 1.3 1.4 1.3-1.4" />
      </svg>
    )
  }
  if (ext === 'toml' || ext === 'yaml' || ext === 'yml' || ext === 'ini' || ext === 'conf') {
    return (
      <svg className="sc-ficon is-cfg" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <path d="M3 4.5h6M12 4.5h1M3 8h2M8 8h5M3 11.5h7M13 11.5h0" />
        <circle cx="10.5" cy="4.5" r="1.2" />
        <circle cx="6.5" cy="8" r="1.2" />
        <circle cx="11.5" cy="11.5" r="1.2" />
      </svg>
    )
  }
  if (ext === 'sh' || ext === 'bash' || ext === 'zsh' || ext === 'ps1' || ext === 'cmd') {
    return (
      <svg className="sc-ficon is-sh" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2" y="3" width="12" height="10" rx="1.6" />
        <path d="m4.7 6.3 2 1.7-2 1.7M8.2 9.8h3" />
      </svg>
    )
  }
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp' || ext === 'gif' || ext === 'ico') {
    return (
      <svg className="sc-ficon is-img" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2" y="3" width="12" height="10" rx="1.6" />
        <circle cx="5.7" cy="6.2" r="1" />
        <path d="m3 11.5 3.4-3.3 2.5 2.4 1.8-1.7 2.3 2.6" />
      </svg>
    )
  }
  return (
    <svg className="sc-ficon is-plain" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.4 2.2H4.2a1 1 0 0 0-1 1v9.6a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.6z" />
      <path d="M9.4 2.2v3.4h3.4" />
    </svg>
  )
}

export function ScaffoldFileTree({ scaffoldId, files, totalFileCount, lazy = false, activePath, onSelect }: Props) {
  const activeScaffoldRef = useRef(scaffoldId)
  activeScaffoldRef.current = scaffoldId

  const [filter, setFilter] = useState('')
  // 默认全部折叠，按需展开
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [loadedDirs, setLoadedDirs] = useState<Record<string, ScaffoldTreeEntry[]>>({})
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set())
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({})

  // 懒加载模式下的后端搜索结果
  const [searchResults, setSearchResults] = useState<ScaffoldTreeEntry[]>([])
  const [searchTruncated, setSearchTruncated] = useState(false)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState('')

  // 切换模板时重置折叠状态与目录缓存
  useEffect(() => {
    setExpanded(new Set())
    setLoadedDirs({})
    setLoadingDirs(new Set())
    setDirErrors({})
    setFilter('')
    setSearchResults([])
    setSearchTruncated(false)
    setSearchLoading(false)
    setSearchError('')
  }, [scaffoldId])

  const loadDir = useCallback(async (dirPath: string) => {
    const reqScaffold = scaffoldId
    setLoadingDirs((prev) => {
      const next = new Set(prev)
      next.add(dirPath)
      return next
    })
    setDirErrors((prev) => {
      if (!(dirPath in prev)) return prev
      const next = { ...prev }
      delete next[dirPath]
      return next
    })
    try {
      const res = await client.scaffoldTree(reqScaffold, dirPath)
      if (activeScaffoldRef.current !== reqScaffold) return
      setLoadedDirs((prev) => ({ ...prev, [dirPath]: sortEntries(res.entries ?? []) }))
    } catch (reason) {
      if (activeScaffoldRef.current !== reqScaffold) return
      setDirErrors((prev) => ({
        ...prev,
        [dirPath]: reason instanceof Error ? reason.message : String(reason),
      }))
    } finally {
      if (activeScaffoldRef.current === reqScaffold) {
        setLoadingDirs((prev) => {
          const next = new Set(prev)
          next.delete(dirPath)
          return next
        })
      }
    }
  }, [scaffoldId])

  const normalizedFilter = filter.trim().toLowerCase()

  // 懒加载模式下输入关键字时向后端检索（含未展开目录）
  useEffect(() => {
    if (!lazy || !normalizedFilter) {
      setSearchResults([])
      setSearchTruncated(false)
      setSearchLoading(false)
      setSearchError('')
      return
    }
    const reqScaffold = scaffoldId
    let alive = true
    setSearchLoading(true)
    setSearchError('')
    const timer = window.setTimeout(() => {
      client.scaffoldSearchFiles(reqScaffold, filter.trim()).then(
        (res) => {
          if (!alive || activeScaffoldRef.current !== reqScaffold) return
          setSearchResults(res.entries ?? [])
          setSearchTruncated(Boolean(res.truncated))
        },
        (reason) => {
          if (!alive || activeScaffoldRef.current !== reqScaffold) return
          setSearchResults([])
          setSearchError(reason instanceof Error ? reason.message : String(reason))
        },
      ).finally(() => {
        if (alive && activeScaffoldRef.current === reqScaffold) setSearchLoading(false)
      })
    }, 220)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [lazy, scaffoldId, filter, normalizedFilter])

  // 非懒加载模式构建完整内存树
  const staticTree = useMemo(() => (lazy ? null : buildTree(files)), [lazy, files])
  const lazyRoots = useMemo(() => (lazy ? sortEntries(files) : []), [lazy, files])

  const filteredStaticRoots = useMemo(() => {
    if (!staticTree) return []
    if (!normalizedFilter) return staticTree.roots
    const prune = (nodes: TreeNode[]): TreeNode[] => {
      const out: TreeNode[] = []
      for (const node of nodes) {
        if (node.kind === 'file') {
          if (node.path.toLowerCase().includes(normalizedFilter)) out.push(node)
        } else {
          const children = prune(node.children ?? [])
          if (children.length > 0 || node.name.toLowerCase().includes(normalizedFilter)) {
            out.push({ ...node, children })
          }
        }
      }
      return out
    }
    return prune(staticTree.roots)
  }, [staticTree, normalizedFilter])

  const hasAnyDir = lazy
    ? lazyRoots.some((item) => item.kind === 'dir')
    : (staticTree?.dirPaths.length ?? 0) > 0
  const allExpandedStatic = !lazy && Boolean(staticTree && staticTree.dirPaths.length > 0 && staticTree.dirPaths.every((p) => expanded.has(p)))

  const toggleDir = (path: string) => {
    const isOpening = !expanded.has(path)
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
    if (lazy && isOpening && !(path in loadedDirs) && !loadingDirs.has(path)) {
      void loadDir(path)
    }
  }

  const handleToggleCollapseAll = () => {
    if (lazy) {
      setExpanded(new Set())
      return
    }
    setExpanded(allExpandedStatic ? new Set() : new Set(staticTree?.dirPaths ?? []))
  }

  const renderGuides = (depth: number) => (
    depth > 0 ? (
      <span className="sc-tree-guides" aria-hidden="true">
        {Array.from({ length: depth }, (_, i) => (
          <i key={i} style={{ left: 14 + i * 14 }} />
        ))}
      </span>
    ) : null
  )

  const renderLazyNodes = (entries: readonly ScaffoldTreeEntry[], depth: number) => (
    entries.map((entry) => {
      const isDir = entry.kind === 'dir'
      const isOpen = isDir && expanded.has(entry.path)
      const isLoading = isDir && loadingDirs.has(entry.path)
      const dirErr = isDir ? dirErrors[entry.path] : undefined
      const loadedChildren = isDir ? loadedDirs[entry.path] : undefined
      const isActive = !isDir && activePath === entry.path
      const paddingLeft = 8 + depth * 14

      return (
        <div key={entry.path} className="sc-tree-group" role="none">
          <button
            type="button"
            role="treeitem"
            aria-expanded={isDir ? isOpen : undefined}
            aria-selected={isDir ? undefined : isActive}
            title={entry.path}
            className={`sc-tree-row${isDir ? ' is-dir' : ' is-file'}${isActive ? ' active' : ''}`}
            style={{ paddingLeft }}
            onClick={() => {
              if (isDir) toggleDir(entry.path)
              else onSelect(entry.path)
            }}
          >
            {renderGuides(depth)}
            {isDir ? (
              isLoading ? (
                <span className="sc-tree-spin" aria-hidden="true" />
              ) : (
                <span className={`sc-tree-caret${isOpen ? ' is-open' : ''}`} aria-hidden="true">
                  <Icon name="caret" size={11} />
                </span>
              )
            ) : (
              <span className="sc-tree-caret-spacer" aria-hidden="true" />
            )}
            <FileTypeIcon path={entry.path} isDir={isDir} expanded={isOpen} />
            <span className="sc-tree-name">{entry.name}</span>
            {!isDir ? <span className="sc-tree-meta muted">{formatSize(entry.size)}</span> : null}
          </button>
          {isDir && isOpen ? (
            <div className="sc-tree-children" role="group">
              {isLoading && !loadedChildren ? (
                <div className="sc-tree-status muted" style={{ paddingLeft: paddingLeft + 24 }}>
                  加载中…
                </div>
              ) : dirErr ? (
                <div className="sc-tree-status sc-tree-error" style={{ paddingLeft: paddingLeft + 24 }}>
                  <span>加载失败</span>
                  <button type="button" onClick={() => void loadDir(entry.path)}>重试</button>
                </div>
              ) : loadedChildren && loadedChildren.length > 0 ? (
                renderLazyNodes(loadedChildren, depth + 1)
              ) : loadedChildren ? (
                <div className="sc-tree-status muted" style={{ paddingLeft: paddingLeft + 24 }}>空目录</div>
              ) : null}
            </div>
          ) : null}
        </div>
      )
    })
  )

  const renderStaticNodes = (nodes: TreeNode[], depth: number) => (
    nodes.map((node) => {
      const isDir = node.kind === 'dir'
      const isOpen = isDir && (Boolean(normalizedFilter) || expanded.has(node.path))
      const isActive = !isDir && activePath === node.path
      const paddingLeft = 8 + depth * 14

      return (
        <div key={node.path} className="sc-tree-group" role="none">
          <button
            type="button"
            role="treeitem"
            aria-expanded={isDir ? isOpen : undefined}
            aria-selected={isDir ? undefined : isActive}
            title={node.path}
            className={`sc-tree-row${isDir ? ' is-dir' : ' is-file'}${isActive ? ' active' : ''}`}
            style={{ paddingLeft }}
            onClick={() => {
              if (isDir) toggleDir(node.path)
              else onSelect(node.path)
            }}
          >
            {renderGuides(depth)}
            {isDir ? (
              <span className={`sc-tree-caret${isOpen ? ' is-open' : ''}`} aria-hidden="true">
                <Icon name="caret" size={11} />
              </span>
            ) : (
              <span className="sc-tree-caret-spacer" aria-hidden="true" />
            )}
            <FileTypeIcon path={node.path} isDir={isDir} expanded={isOpen} />
            <span className="sc-tree-name">{node.name}</span>
            {isDir ? (
              !isOpen && node.fileCount !== undefined ? <span className="sc-tree-meta muted">{node.fileCount}</span> : null
            ) : (
              <span className="sc-tree-meta muted">{formatSize(node.size)}</span>
            )}
          </button>
          {isDir && isOpen && node.children && node.children.length > 0 ? (
            <div className="sc-tree-children" role="group">
              {renderStaticNodes(node.children, depth + 1)}
            </div>
          ) : null}
        </div>
      )
    })
  )

  const displayCount = totalFileCount || (staticTree?.totalFiles ?? files.filter((f) => f.kind === 'file').length)
  const showCollapseBtn = lazy ? expanded.size > 0 : hasAnyDir

  return (
    <aside className="sc-tree" aria-label="模板文件结构">
      <div className="sc-tree-head">
        <span className="sc-tree-title">
          文件结构
          <span className="sc-tree-count">{displayCount}</span>
        </span>
        {showCollapseBtn ? (
          <button
            type="button"
            className="sc-tree-icon-btn"
            title={lazy || allExpandedStatic ? '全部折叠' : '全部展开'}
            aria-label={lazy || allExpandedStatic ? '全部折叠' : '全部展开'}
            onClick={handleToggleCollapseAll}
          >
            <Icon name="collapseAll" size={13} />
          </button>
        ) : null}
      </div>
      {displayCount >= 5 ? (
        <div className="sc-tree-search">
          <Icon name="search" size={12} />
          <input
            type="search"
            value={filter}
            placeholder="搜索文件（含子目录）…"
            aria-label="筛选模板文件"
            onChange={(event) => setFilter(event.target.value)}
          />
        </div>
      ) : null}
      <div className="sc-tree-list" role="tree">
        {lazy && normalizedFilter ? (
          searchLoading ? (
            <div className="sc-tree-empty muted">正在检索文件…</div>
          ) : searchError ? (
            <div className="sc-tree-empty sc-tree-error">{searchError}</div>
          ) : searchResults.length > 0 ? (
            <>
              {searchResults.map((entry) => {
                const slash = entry.path.lastIndexOf('/')
                const dirHint = slash > 0 ? entry.path.slice(0, slash) : ''
                const isActive = activePath === entry.path
                return (
                  <button
                    key={entry.path}
                    type="button"
                    role="treeitem"
                    aria-selected={isActive}
                    title={entry.path}
                    className={`sc-tree-row is-file is-search-hit${isActive ? ' active' : ''}`}
                    style={{ paddingLeft: 10 }}
                    onClick={() => onSelect(entry.path)}
                  >
                    <FileTypeIcon path={entry.path} />
                    <span className="sc-tree-name-wrap">
                      <span className="sc-tree-name">{entry.name}</span>
                      {dirHint ? <span className="sc-tree-dir-hint muted">{dirHint}</span> : null}
                    </span>
                    <span className="sc-tree-meta muted">{formatSize(entry.size)}</span>
                  </button>
                )
              })}
              {searchTruncated ? (
                <div className="sc-tree-status muted" style={{ paddingLeft: 10 }}>
                  仅显示前 100 条匹配结果，请缩小关键字
                </div>
              ) : null}
            </>
          ) : (
            <div className="sc-tree-empty muted">没有匹配的文件</div>
          )
        ) : lazy ? (
          lazyRoots.length > 0 ? renderLazyNodes(lazyRoots, 0) : (
            <div className="sc-tree-empty muted">目录为空</div>
          )
        ) : filteredStaticRoots.length > 0 ? (
          renderStaticNodes(filteredStaticRoots, 0)
        ) : (
          <div className="sc-tree-empty muted">没有匹配的文件</div>
        )}
      </div>
    </aside>
  )
}
