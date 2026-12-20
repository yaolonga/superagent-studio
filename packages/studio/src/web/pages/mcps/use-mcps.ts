import type { McpServerDefinition, McpSummary } from '@shared/types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { client } from '../../api/client'
import { fromEnvSchemaRows } from '../../components/resource-env/EnvSchemaEditor'
import { EMPTY_FORM, formFromMcp, pairsToRecord, type McpFormState, type McpsPageProps } from './model'

export function useMcpsController({ onToast, onConfirm }: McpsPageProps) {
  const [mcps, setMcps] = useState<McpSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [batchDeleting, setBatchDeleting] = useState(false)

  const [editing, setEditing] = useState<McpFormState | null>(null)
  const [isNew, setIsNew] = useState(false)
  const [saving, setSaving] = useState(false)

  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [importing, setImporting] = useState(false)
  const [testingTarget, setTestingTarget] = useState<{
    mcp: Partial<McpServerDefinition> & { id: string; serverName: string; name?: string }
    isDraft: boolean
  } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await client.mcps()
      setMcps(res.mcps)
      setSelectedIds((prev) => {
        const existing = new Set(res.mcps.map((m) => m.id))
        return new Set([...prev].filter((id) => existing.has(id)))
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

  const filteredMcps = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return mcps
    return mcps.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.serverName.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q),
    )
  }, [mcps, query])

  const allVisibleSelected = filteredMcps.length > 0 && filteredMcps.every((m) => selectedIds.has(m.id))

  const startCreate = () => {
    setIsNew(true)
    setEditing({ ...EMPTY_FORM, envPairs: [], headerPairs: [], envFields: [] })
  }

  const startEdit = (item: McpSummary) => {
    setIsNew(false)
    setEditing(formFromMcp(item))
  }

  const startDuplicate = (item: McpSummary) => {
    setIsNew(true)
    setEditing({
      ...formFromMcp(item),
      id: `${item.id}-copy`,
      name: `${item.name}（副本）`,
    })
  }

  const buildPayloadFromForm = (
    form: McpFormState,
    forTest = false,
  ): Partial<McpServerDefinition> & { id: string; serverName: string } => {
    const id = form.id.trim() || (forTest ? 'draft-test' : '')
    const serverName = form.serverName.trim() || id || (forTest ? 'draft' : '')
    return {
      id,
      name: form.name.trim() || id,
      serverName,
      description: form.description.trim(),
      transport: form.transport,
      ...(form.transport === 'stdio'
        ? {
            command: form.command.trim(),
            args: form.argsText
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean),
            cwd: form.cwd.trim() || undefined,
            envTemplate: pairsToRecord(form.envPairs),
          }
        : {
            url: form.url.trim(),
            headersTemplate: pairsToRecord(form.headerPairs),
          }),
      toolCallTimeoutMs: form.toolCallTimeoutMs.trim() ? Number(form.toolCallTimeoutMs.trim()) : undefined,
      failOnStartupError: form.failOnStartupError,
      env: fromEnvSchemaRows(form.envFields),
    }
  }

  const handleSave = async () => {
    if (!editing) return
    setSaving(true)
    try {
      const payload = buildPayloadFromForm(editing, false)
      const res = await client.saveMcp(payload)
      const syncMsg = res.syncedProfiles.length
        ? `（已同步到 ${res.syncedProfiles.join('、')}，请按需重启对应 Profile）`
        : ''
      onToast(`MCP 服务「${res.mcp.name}」已保存${syncMsg}`)
      setEditing(null)
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteSingle = async (item: McpSummary) => {
    const ok = await onConfirm({
      title: `删除 MCP 服务「${item.name}」`,
      message: item.usedBy.length
        ? `当前被 ${item.usedBy.join('、')} 引用。删除将解除绑定并清理对应配置。确认删除？`
        : `将删除全局 MCP 定义「${item.id}」。确认删除？`,
      confirmLabel: '删除',
      danger: true,
    })
    if (!ok) return
    try {
      const res = await client.deleteMcp(item.id)
      onToast(
        res.unlinkedProfiles.length
          ? `已删除 ${res.deleted}（已从 ${res.unlinkedProfiles.join('、')} 解绑）`
          : `已删除 ${res.deleted}`,
      )
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    }
  }

  const handleBatchDelete = async () => {
    const ids = [...selectedIds]
    if (!ids.length) return
    const ok = await onConfirm({
      title: `批量删除 ${ids.length} 个 MCP 服务`,
      message: `将删除选中的 ${ids.length} 个 MCP 定义并从引用它们的 Profile 中解绑。此操作不可恢复。`,
      confirmLabel: '批量删除',
      danger: true,
    })
    if (!ok) return
    setBatchDeleting(true)
    try {
      const res = await client.batchDeleteMcps(ids)
      setSelectedIds(new Set())
      onToast(`已批量删除 ${res.deleted.length} 个 MCP 服务`)
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setBatchDeleting(false)
    }
  }

  const handleImportJson = async () => {
    if (!importText.trim()) {
      onToast('请先粘贴或选择 JSON 配置', true)
      return
    }
    setImporting(true)
    try {
      const res = await client.importMcps(importText)
      onToast(`已导入 ${res.imported.length} 个 MCP 服务`)
      setImportOpen(false)
      setImportText('')
      await load()
    } catch (err: any) {
      onToast(err.message, true)
    } finally {
      setImporting(false)
    }
  }
  return {
    mcps,
    setMcps,
    loading,
    setLoading,
    query,
    setQuery,
    selectedIds,
    setSelectedIds,
    batchDeleting,
    setBatchDeleting,
    editing,
    setEditing,
    isNew,
    setIsNew,
    saving,
    setSaving,
    importOpen,
    setImportOpen,
    importText,
    setImportText,
    importing,
    setImporting,
    testingTarget,
    setTestingTarget,
    fileRef,
    load,
    filteredMcps,
    allVisibleSelected,
    startCreate,
    startEdit,
    startDuplicate,
    buildPayloadFromForm,
    handleSave,
    handleDeleteSingle,
    handleBatchDelete,
    handleImportJson,
    onToast,
    onConfirm,
  }
}
export type McpsState = ReturnType<typeof useMcpsController>
