import type { SkillEnvField, SkillSummary, SkillUploadConflict } from '@shared/types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { client } from '../../api/client'
import {
  type EnvSchemaRow,
  fromEnvSchemaRows,
  toEnvSchemaRows,
} from '../../components/resource-env/EnvSchemaEditor'
import {
  buildTree,
  buildInitialFiles,
  buildSkillJsonText,
  type TreeNode,
  type SkillsPageProps,
} from './model'

/** 技能列表与编辑工作台的状态和操作。 */
export function useSkillsController({ onToast, onConfirm }: SkillsPageProps) {
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [batchDeleting, setBatchDeleting] = useState(false)

  // Upload & conflict state
  const fileRef = useRef<HTMLInputElement | null>(null)
  const [uploading, setUploading] = useState(false)
  const [conflictModal, setConflictModal] = useState<{
    file: File
    conflict: SkillUploadConflict
    renameId: string
  } | null>(null)

  // Fullscreen IDE workspace modal state
  const [ideOpen, setIdeOpen] = useState(false)
  const [ideMode, setIdeMode] = useState<'create' | 'edit'>('create')
  const [ideSkillId, setIdeSkillId] = useState('')
  const [ideSkillName, setIdeSkillName] = useState('')
  const [ideDirs, setIdeDirs] = useState<string[]>([])
  const [ideFiles, setIdeFiles] = useState<string[]>([])
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [savedOriginals, setSavedOriginals] = useState<Record<string, string>>({})
  const [activeFile, setActiveFile] = useState('SKILL.md')
  const [ideTab, setIdeTab] = useState<'files' | 'env'>('files')
  const [ideDesc, setIdeDesc] = useState('')
  const [envRows, setEnvRows] = useState<EnvSchemaRow[]>([])
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set())
  const [mdViewMode, setMdViewMode] = useState<'edit' | 'split' | 'preview'>('split')
  const [loadingFile, setLoadingFile] = useState(false)
  const [savingAll, setSavingAll] = useState(false)

  // Inline create file/folder prompt inside tree (VS Code style)
  const [selectedTreeDir, setSelectedTreeDir] = useState('')
  const [newEntryPrompt, setNewEntryPrompt] = useState<{
    kind: 'file' | 'dir'
    parentDir: string
    value: string
  } | null>(null)

  const fileLoadSeq = useRef(0)
  const fileAbortRef = useRef<AbortController | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await client.skills()
      setSkills(res.skills)
      setSelectedIds((prev) => {
        const valid = new Set(res.skills.map((s) => s.id))
        return new Set([...prev].filter((id) => valid.has(id)))
      })
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setLoading(false)
    }
  }, [onToast])

  useEffect(() => {
    void load()
  }, [load])

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return skills
    return skills.filter(
      (s) =>
        s.id.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    )
  }, [skills, query])

  const dirtyPaths = useMemo(() => {
    const dirty = new Set<string>()
    for (const f of ideFiles) {
      if (ideMode === 'create') {
        dirty.add(f)
      } else if (f in drafts && drafts[f] !== (savedOriginals[f] ?? '')) {
        dirty.add(f)
      }
    }
    return dirty
  }, [ideFiles, ideMode, drafts, savedOriginals])

  const hasUnsaved = ideMode === 'create' ? ideOpen : dirtyPaths.size > 0

  const selectFileInIde = async (
    path: string,
    modeOverride?: 'create' | 'edit',
    skillIdOverride?: string,
  ) => {
    const mode = modeOverride ?? ideMode
    const targetId = skillIdOverride ?? ideSkillId
    setIdeTab('files')
    setActiveFile(path)
    const slash = path.lastIndexOf('/')
    setSelectedTreeDir(slash >= 0 ? path.slice(0, slash) : '')
    if (mode === 'create' || path in drafts) {
      setLoadingFile(false)
      return
    }
    fileAbortRef.current?.abort()
    const controller = new AbortController()
    fileAbortRef.current = controller
    const seq = ++fileLoadSeq.current
    setLoadingFile(true)
    try {
      const res = await client.readSkillFile(targetId, path, controller.signal)
      if (seq !== fileLoadSeq.current) return
      setSavedOriginals((prev) => ({ ...prev, [path]: res.content }))
      setDrafts((prev) => (path in prev ? prev : { ...prev, [path]: res.content }))
    } catch (err: any) {
      if (err?.name === 'AbortError' || seq !== fileLoadSeq.current) return
      onToast(err.message, true)
    } finally {
      if (seq === fileLoadSeq.current) setLoadingFile(false)
    }
  }

  const syncVisualToSkillJson = (opts: {
    id?: string
    name?: string
    description?: string
    rows?: EnvSchemaRow[]
  }) => {
    const nextRows = opts.rows ?? envRows
    const nextId = opts.id ?? ideSkillId
    const nextName = opts.name ?? ideSkillName
    const nextDesc = opts.description ?? ideDesc
    setDrafts((prev) => ({
      ...prev,
      'skill.json': buildSkillJsonText(prev['skill.json'], prev['SKILL.md'] ?? '', {
        id: nextId,
        name: nextName,
        description: nextDesc,
        env: fromEnvSchemaRows(nextRows),
      }),
    }))
    setIdeFiles((prev) => (prev.includes('skill.json') ? prev : [...prev, 'skill.json'].sort()))
  }

  const openEnvTab = () => {
    const raw = drafts['skill.json']
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          onToast('skill.json 必须是 JSON 对象', true)
          return
        }
        if (typeof parsed.name === 'string' && parsed.name.trim()) setIdeSkillName(parsed.name.trim())
        if (typeof parsed.description === 'string') setIdeDesc(parsed.description)
        setEnvRows(toEnvSchemaRows(Array.isArray(parsed.env) ? (parsed.env as SkillEnvField[]) : []))
      } catch (err: any) {
        onToast(`当前 skill.json 语法有误，请先在源码视图修正：${err?.message ?? err}`, true)
        return
      }
    }
    setIdeTab('env')
  }

  const openCreateIde = () => {
    const initialId = 'custom-skill'
    const initialName = '自定义技能'
    const init = buildInitialFiles(initialId)
    let initDesc = ''
    let initRows: EnvSchemaRow[] = []
    try {
      const obj = JSON.parse(init.files['skill.json'])
      obj.name = initialName
      initDesc = String(obj.description ?? '')
      initRows = toEnvSchemaRows(Array.isArray(obj.env) ? obj.env : [])
      init.files['skill.json'] = `${JSON.stringify(obj, null, 2)}\n`
    } catch {
      /* ignore */
    }
    setIdeMode('create')
    setIdeSkillId(initialId)
    setIdeSkillName(initialName)
    setIdeDesc(initDesc)
    setEnvRows(initRows)
    setIdeTab('files')
    setIdeDirs(init.dirs)
    setIdeFiles(Object.keys(init.files))
    setDrafts(init.files)
    setSavedOriginals({})
    setCollapsedDirs(new Set())
    setSelectedTreeDir('')
    setNewEntryPrompt(null)
    setActiveFile('SKILL.md')
    setMdViewMode('split')
    setIdeOpen(true)
  }

  const openEditIde = async (id: string, initialTab: 'files' | 'env' = 'files') => {
    try {
      const res = await client.skillDetail(id)
      const detail = res.skill
      const textFiles = detail.files.filter((f) => f.isText).map((f) => f.path)
      const initialDrafts: Record<string, string> = { 'SKILL.md': detail.skillMd }
      const initialSaved: Record<string, string> = { 'SKILL.md': detail.skillMd }
      if (detail.skillJsonRaw !== null) {
        initialDrafts['skill.json'] = detail.skillJsonRaw
        initialSaved['skill.json'] = detail.skillJsonRaw
      }
      setIdeMode('edit')
      setIdeSkillId(detail.id)
      setIdeSkillName(detail.name)
      setIdeDesc(detail.description)
      setEnvRows(toEnvSchemaRows(detail.env ?? []))
      setIdeDirs(detail.dirs ?? [])
      setIdeFiles(textFiles)
      setDrafts(initialDrafts)
      setSavedOriginals(initialSaved)
      setCollapsedDirs(new Set())
      setSelectedTreeDir('')
      setNewEntryPrompt(null)
      setMdViewMode('split')
      setIdeOpen(true)
      if (initialTab === 'env') {
        setIdeTab('env')
      } else {
        await selectFileInIde('SKILL.md', 'edit', detail.id)
      }
    } catch (err: any) {
      onToast(err.message, true)
    }
  }

  const closeIde = async () => {
    if (ideMode === 'edit' && dirtyPaths.size > 0) {
      const ok = await onConfirm({
        title: '放弃未保存更改',
        message: `有 ${dirtyPaths.size} 个文件存在未保存修改（${[...dirtyPaths].join('、')}），确认关闭吗？`,
        confirmLabel: '放弃并关闭',
        danger: true,
      })
      if (!ok) return
    } else if (ideMode === 'create') {
      const ok = await onConfirm({
        title: '关闭新建技能',
        message: '关闭后尚未保存的新建技能内容将会丢失，确认关闭吗？',
        confirmLabel: '确认关闭',
        danger: true,
      })
      if (!ok) return
    }
    fileAbortRef.current?.abort()
    setIdeOpen(false)
  }

  const handleSaveIde = async () => {
    const cleanId = ideSkillId.trim()
    if (!cleanId) {
      onToast('请填写技能 ID', true)
      return
    }
    setSavingAll(true)
    try {
      if (ideMode === 'create') {
        const filesPayload = ideFiles.map((path) => ({ path, content: drafts[path] ?? '' }))
        const res = await client.createSkillWithFiles({
          id: cleanId,
          dirs: ideDirs,
          files: filesPayload,
        })
        onToast(`已创建技能「${res.skill.name}」(${res.skill.id})`)
        setIdeOpen(false)
        await load()
      } else {
        const toSave = ideFiles.filter(
          (f) => !(f in savedOriginals) || (f in drafts && drafts[f] !== savedOriginals[f]),
        )
        if (!toSave.length) {
          onToast('没有需要保存的改动')
          return
        }
        // Save non-metadata files first or SKILL.md first; save sequentially for deterministic validation
        for (const path of toSave) {
          await client.saveSkillFile(ideSkillId, path, drafts[path] ?? '')
        }
        setSavedOriginals((prev) => {
          const next = { ...prev }
          for (const p of toSave) next[p] = drafts[p] ?? ''
          return next
        })
        onToast(`已保存 ${toSave.length} 个文件到 ${ideSkillId}（已绑定 Profile 自动生效）`)
        await load()
      }
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setSavingAll(false)
    }
  }

  const beginInlineCreate = (kind: 'file' | 'dir', parentDir: string) => {
    if (parentDir) {
      setCollapsedDirs((prev) => {
        const next = new Set(prev)
        const parts = parentDir.split('/')
        for (let i = 1; i <= parts.length; i++) next.delete(parts.slice(0, i).join('/'))
        return next
      })
    }
    setNewEntryPrompt({ kind, parentDir, value: '' })
  }

  const handleCreateEntry = async () => {
    if (!newEntryPrompt) return
    const rawInput = newEntryPrompt.value.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!rawInput) {
      setNewEntryPrompt(null)
      return
    }
    const rel = newEntryPrompt.parentDir ? `${newEntryPrompt.parentDir}/${rawInput}` : rawInput
    if (rel.includes('..') || rel.split('/').some((seg) => !seg || seg === '.')) {
      onToast('路径格式不合法', true)
      return
    }
    try {
      if (newEntryPrompt.kind === 'dir') {
        if (ideMode === 'edit') {
          await client.createSkillDir(ideSkillId, rel)
        }
        setIdeDirs((prev) => [...new Set([...prev, rel])].sort())
        setCollapsedDirs((prev) => {
          const next = new Set(prev)
          next.delete(rel)
          return next
        })
        setSelectedTreeDir(rel)
        onToast(`已新建文件夹 ${rel}/`)
      } else {
        const defaultContent = rel.endsWith('.sh')
          ? '#!/usr/bin/env bash\nset -euo pipefail\n\n'
          : rel.endsWith('.md')
            ? `# ${rel}\n\n`
            : ''
        if (ideMode === 'edit') {
          await client.saveSkillFile(ideSkillId, rel, defaultContent)
          setSavedOriginals((prev) => ({ ...prev, [rel]: defaultContent }))
        }
        const parts = rel.split('/')
        if (parts.length > 1) {
          const parentDirs: string[] = []
          for (let i = 1; i < parts.length; i++) parentDirs.push(parts.slice(0, i).join('/'))
          setIdeDirs((prev) => [...new Set([...prev, ...parentDirs])].sort())
        }
        setIdeFiles((prev) => [...new Set([...prev, rel])].sort())
        setDrafts((prev) => ({ ...prev, [rel]: defaultContent }))
        setActiveFile(rel)
        setSelectedTreeDir(parts.length > 1 ? parts.slice(0, -1).join('/') : '')
        onToast(`已新建文件 ${rel}`)
      }
      setNewEntryPrompt(null)
    } catch (err: any) {
      onToast(err.message, true)
    }
  }

  const handleDeleteTreeNode = async (node: TreeNode) => {
    if (node.path === 'SKILL.md') {
      onToast('SKILL.md 为技能必需文件，不可删除', true)
      return
    }
    const ok = await onConfirm({
      title: `删除${node.kind === 'dir' ? '文件夹' : '文件'}`,
      message: `确定要移除 ${node.path}${node.kind === 'dir' ? ' 及其下全部内容' : ''} 吗？`,
      confirmLabel: '确认删除',
      danger: true,
    })
    if (!ok) return
    try {
      if (ideMode === 'edit') {
        await client.deleteSkillEntry(ideSkillId, node.path)
      }
      if (node.kind === 'dir') {
        const prefix = `${node.path}/`
        setIdeDirs((prev) => prev.filter((d) => d !== node.path && !d.startsWith(prefix)))
        const remaining = ideFiles.filter((f) => f !== node.path && !f.startsWith(prefix))
        setIdeFiles(remaining)
        if (activeFile.startsWith(prefix)) setActiveFile(remaining[0] ?? 'SKILL.md')
      } else {
        const remaining = ideFiles.filter((f) => f !== node.path)
        setIdeFiles(remaining)
        if (activeFile === node.path) setActiveFile(remaining[0] ?? 'SKILL.md')
      }
      onToast(`已删除 ${node.path}`)
    } catch (err: any) {
      onToast(err.message, true)
    }
  }

  const handleUploadFile = async (
    file: File,
    opts?: { conflictPolicy?: 'error' | 'overwrite' | 'rename'; newId?: string },
  ) => {
    setUploading(true)
    try {
      const res = await client.uploadSkill(file, opts)
      if ('conflict' in res && res.conflict) {
        setConflictModal({ file, conflict: res, renameId: res.suggestedRenameId })
        return
      }
      if ('ok' in res && res.ok) {
        setConflictModal(null)
        onToast(`已导入技能「${res.skill.name}」(${res.skill.id})`)
        await load()
        await openEditIde(res.skill.id)
      }
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const handleDeleteSingle = async (skill: SkillSummary) => {
    const usedNote = skill.usedBy.length
      ? `该技能正被 ${skill.usedBy.join('、')} 引用，删除后将从这些 Profile 自动解绑。`
      : '删除后不可恢复。'
    const ok = await onConfirm({
      title: `删除技能「${skill.name}」`,
      message: `确定删除 ~/.dsh-superagent-manager/skills/${skill.id} 吗？${usedNote}`,
      confirmLabel: '确认删除',
      danger: true,
    })
    if (!ok) return
    try {
      await client.deleteSkill(skill.id)
      onToast(`已删除技能 ${skill.id}`)
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    }
  }

  const handleBatchDelete = async () => {
    const ids = [...selectedIds]
    if (!ids.length) return
    const affectedProfiles = [...new Set(skills.filter((s) => ids.includes(s.id)).flatMap((s) => s.usedBy))]
    const ok = await onConfirm({
      title: `批量删除 ${ids.length} 个技能`,
      message: `将永久删除：${ids.join('、')}${affectedProfiles.length ? `（会同时从 ${affectedProfiles.join('、')} 卸载并清除关联环境变量）` : ''}。确认继续吗？`,
      confirmLabel: '确认批量删除',
      danger: true,
    })
    if (!ok) return
    setBatchDeleting(true)
    try {
      const res = await client.batchDeleteSkills(ids)
      setSelectedIds(new Set())
      onToast(`已批量删除 ${res.deleted.length} 个技能`)
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setBatchDeleting(false)
    }
  }

  const treeNodes = useMemo(() => buildTree(ideFiles, ideDirs), [ideFiles, ideDirs])
  const allVisibleSelected = filteredSkills.length > 0 && filteredSkills.every((s) => selectedIds.has(s.id))
  const isMarkdown = activeFile.toLowerCase().endsWith('.md')
  const activeContent = drafts[activeFile] ?? ''

  const inlineInputRef = useRef<HTMLInputElement>(null)
  const promptTargetKey = newEntryPrompt ? `${newEntryPrompt.kind}:${newEntryPrompt.parentDir}` : ''

  useEffect(() => {
    if (!promptTargetKey) return
    const timer = requestAnimationFrame(() => {
      inlineInputRef.current?.focus()
    })
    return () => cancelAnimationFrame(timer)
  }, [promptTargetKey])
  return {
    skills,
    setSkills,
    loading,
    setLoading,
    query,
    setQuery,
    selectedIds,
    setSelectedIds,
    batchDeleting,
    setBatchDeleting,
    fileRef,
    uploading,
    setUploading,
    conflictModal,
    setConflictModal,
    ideOpen,
    setIdeOpen,
    ideMode,
    setIdeMode,
    ideSkillId,
    setIdeSkillId,
    ideSkillName,
    setIdeSkillName,
    ideDirs,
    setIdeDirs,
    ideFiles,
    setIdeFiles,
    drafts,
    setDrafts,
    savedOriginals,
    setSavedOriginals,
    activeFile,
    setActiveFile,
    ideTab,
    setIdeTab,
    ideDesc,
    setIdeDesc,
    envRows,
    setEnvRows,
    collapsedDirs,
    setCollapsedDirs,
    mdViewMode,
    setMdViewMode,
    loadingFile,
    setLoadingFile,
    savingAll,
    setSavingAll,
    selectedTreeDir,
    setSelectedTreeDir,
    newEntryPrompt,
    setNewEntryPrompt,
    fileLoadSeq,
    fileAbortRef,
    load,
    filteredSkills,
    dirtyPaths,
    hasUnsaved,
    selectFileInIde,
    syncVisualToSkillJson,
    openEnvTab,
    openCreateIde,
    openEditIde,
    closeIde,
    handleSaveIde,
    beginInlineCreate,
    handleCreateEntry,
    handleDeleteTreeNode,
    handleUploadFile,
    handleDeleteSingle,
    handleBatchDelete,
    treeNodes,
    allVisibleSelected,
    isMarkdown,
    activeContent,
    inlineInputRef,
    promptTargetKey,
    onToast,
    onConfirm,
  }
}
export type SkillsState = ReturnType<typeof useSkillsController>
