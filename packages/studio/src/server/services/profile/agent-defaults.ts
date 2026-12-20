import { createHash } from 'node:crypto'
import type { AgentDefaultsSnapshot, ProfileAgentDefaultsPreview } from '../../../shared/agent-defaults.js'
import { type ManagementClient, management, readOverlay } from '../../infra/dsh-client.js'
import { getAgentRuntimeRegistry } from '../local-agents/index.js'
import { AgentDefaultsConflict } from '../local-agents/shared/execution-defaults.js'

const endpoint = 'execution/agent-defaults'

interface PluginDefaultsView {
  revision: number
  supported: Record<string, number>
  defaults: AgentDefaultsSnapshot[]
  overrides: Record<string, string[]>
}

async function request<T>(client: ManagementClient, input?: { revision: number; defaults: AgentDefaultsSnapshot[] }): Promise<T> {
  const response = await fetch(`${client.base}/orchestrator/api/${endpoint}`, {
    method: input ? 'PUT' : 'GET',
    headers: { 'x-orchestrator-request': '1', origin: client.base, cookie: client.cookie, 'content-type': 'application/json' },
    ...(input ? { body: JSON.stringify(input) } : {}),
    signal: AbortSignal.timeout(8000),
  })
  if (response.status === 404) throw new Error('当前 SuperAgent 插件需要升级后才能同步执行默认值')
  if (response.status === 409) throw new AgentDefaultsConflict('实例配置已更新，请重新预览')
  if (!response.ok) throw new Error(`读取或写入插件执行默认值失败（HTTP ${response.status}）`)
  return response.json() as Promise<T>
}

async function loadPlan(name: string, forms = getAgentRuntimeRegistry().listExecutionDefaults()) {
  const client = await management(readOverlay(name).port).catch(() => undefined)
  if (!client) throw new Error('请先启动该实例，等插件面板可用后再同步')
  const view = await request<PluginDefaultsView>(client)
  if (!Number.isSafeInteger(view.revision) || !view.supported || !Array.isArray(view.defaults) || !view.overrides) {
    throw new Error('当前 SuperAgent 插件未返回可用的执行配置版本')
  }
  const previous = new Map(view.defaults.map(snapshot => [snapshot.agentId, snapshot]))
  const updates: AgentDefaultsSnapshot[] = []
  const changes: ProfileAgentDefaultsPreview['changes'] = []
  const unsupported: string[] = []
  for (const { name: agentName, snapshot, schema } of forms) {
    const last = previous.get(snapshot.agentId)
    if (last?.revision === snapshot.revision && last.schemaVersion === snapshot.schemaVersion) continue
    if (!last && !Object.keys(snapshot.values).length) continue
    if (view.supported[snapshot.agentId] !== snapshot.schemaVersion) {
      unsupported.push(agentName)
      continue
    }
    updates.push(snapshot)
    for (const { key: field, label } of schema.fields) {
      const before = last?.values[field] ?? null
      const after = snapshot.values[field] ?? null
      if (before === after) continue
      const overridden = view.overrides[snapshot.agentId]?.includes(field) ?? false
      changes.push({ agentId: snapshot.agentId, agentName, field, label, before, after, overridden })
    }
  }
  const confirmation = createHash('sha256').update(JSON.stringify([name, view.revision, updates, unsupported])).digest('hex')
  const preview: ProfileAgentDefaultsPreview = { confirmation, pending: updates.length > 0, changes, unsupported }
  return { client, preview, updates, revision: view.revision }
}

export async function previewProfileAgentDefaults(name: string) {
  return (await loadPlan(name)).preview
}

export async function syncProfileAgentDefaults(name: string, confirmation: unknown) {
  const { client, preview, updates, revision } = await loadPlan(name)
  if (confirmation !== preview.confirmation) throw new AgentDefaultsConflict('执行默认值或实例配置已更新，请重新预览')
  if (preview.pending) await request(client, { revision, defaults: updates })
  return { updated: preview.pending, unsupported: preview.unsupported }
}

/** Invoked only during creation. A missing endpoint or unavailable panel is recoverable by manual sync. */
export async function initializeProfileAgentDefaults(name: string): Promise<string | undefined> {
  try {
    const forms = getAgentRuntimeRegistry().listExecutionDefaults()
    if (!forms.some(({ snapshot }) => Object.keys(snapshot.values).length)) return
    const { client, preview, updates, revision } = await loadPlan(name, forms)
    if (preview.pending) await request(client, { revision, defaults: updates })
    if (preview.unsupported.length) return `当前插件版本无法同步 ${preview.unsupported.join('、')} 的执行默认值，可在实例设置中重试。`
  } catch (error) {
    return `执行默认值未导入。${error instanceof Error ? error.message : '插件管理接口暂不可用'}。可在实例设置中手动同步。`
  }
}
