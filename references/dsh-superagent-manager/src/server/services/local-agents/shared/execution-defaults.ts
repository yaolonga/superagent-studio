import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { AgentDefaultField, AgentDefaultsSnapshot, AgentDefaultValues } from '../../../../shared/agent-defaults.js'
import type { LocalAgentRuntimeDeps } from '../types.js'

export interface AgentDefaultsDefinition {
  version: number
  fields: readonly AgentDefaultField[]
  migrate?(previous: AgentDefaultsSnapshot): unknown
}

export class AgentDefaultsConflict extends Error {}

export const modelField = { key: 'model', label: '默认模型', kind: 'model' } as const

export type ChoiceItem = string | { value: string; label: string }

export function choices(
  key: string,
  label: string,
  values: readonly ChoiceItem[],
  options?: { control?: 'segmented' | 'dropdown'; hint?: string },
): AgentDefaultField {
  return {
    key,
    label,
    ...(options?.hint ? { hint: options.hint } : {}),
    kind: 'select',
    ...(options?.control ? { control: options.control } : {}),
    options: values.map(item => (typeof item === 'string' ? { value: item, label: item } : item)),
  }
}

function parseValues(fields: readonly AgentDefaultField[], raw: unknown): AgentDefaultValues {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('执行配置必须是一个对象')
  const definitions = new Map(fields.map(field => [field.key, field]))
  const parsed = new Map<string, AgentDefaultValues[string]>()
  for (const [key, value] of Object.entries(raw)) {
    const field = definitions.get(key)
    if (!field) throw new Error('执行配置包含当前智能体不支持的字段')
    const invalid = () => new Error(`请检查「${field.label}」的值`)
    if (field.kind === 'model') {
      if (typeof value !== 'string') throw invalid()
      const model = value.trim()
      if (!/^[a-z0-9][a-z0-9._:/@+~-]{0,199}$/i.test(model) || /^(?:[a-z]:\/)|:\/\//i.test(model)) throw invalid()
      parsed.set(key, model)
    } else if (field.kind === 'select') {
      if (typeof value !== 'string' || !field.options.some(option => option.value === value)) throw invalid()
      parsed.set(key, value)
    } else if (field.kind === 'boolean') {
      if (typeof value !== 'boolean') throw invalid()
      parsed.set(key, value)
    } else {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < field.min || value > field.max) throw invalid()
      parsed.set(key, value)
    }
  }
  return Object.fromEntries([...parsed].sort(([a], [b]) => a.localeCompare(b)))
}

interface ConfiguredAgent {
  id: string
  name: string
  executionDefaults: AgentDefaultsDefinition
}

function snapshotPath(deps: LocalAgentRuntimeDeps, agent: ConfiguredAgent): string {
  return posix.join(deps.paths.configDir, 'agent-defaults', `${agent.id}.json`)
}

function snapshotOf(agentId: string, schemaVersion: number, values: AgentDefaultValues): AgentDefaultsSnapshot {
  const revision = createHash('sha256').update(JSON.stringify([agentId, schemaVersion, values])).digest('hex')
  return { agentId, schemaVersion, revision, values }
}

export function readExecutionDefaults(deps: LocalAgentRuntimeDeps, agent: ConfiguredAgent): AgentDefaultsSnapshot {
  const { id, name, executionDefaults } = agent
  const path = snapshotPath(deps, agent)
  const saved = deps.readJson<AgentDefaultsSnapshot>(path)
  if (!saved && !deps.exists(path)) return snapshotOf(id, executionDefaults.version, {})
  if (saved?.agentId !== id || !Number.isSafeInteger(saved.schemaVersion) || saved.schemaVersion < 1) {
    throw new Error(`${name} 的默认执行配置无法读取`)
  }
  if (saved.schemaVersion === executionDefaults.version) {
    return snapshotOf(id, executionDefaults.version, parseValues(executionDefaults.fields, saved.values))
  }
  if (saved.schemaVersion > executionDefaults.version || !executionDefaults.migrate) {
    throw new Error(`${name} 的默认执行配置版本不受支持`)
  }
  return snapshotOf(id, executionDefaults.version, parseValues(executionDefaults.fields, executionDefaults.migrate(saved)))
}

export function saveExecutionDefaults(
  deps: LocalAgentRuntimeDeps, agent: ConfiguredAgent, revision: unknown, raw: unknown,
): AgentDefaultsSnapshot {
  const current = readExecutionDefaults(deps, agent)
  if (revision !== current.revision) throw new AgentDefaultsConflict('默认执行配置已更新，请重新打开配置后再保存')
  const values = parseValues(agent.executionDefaults.fields, raw)
  const snapshot = snapshotOf(agent.id, agent.executionDefaults.version, values)
  if (snapshot.revision === current.revision) return current
  const path = snapshotPath(deps, agent)
  deps.mkdir(posix.dirname(path))
  deps.writeTextAtomic(path, `${JSON.stringify(snapshot, null, 2)}\n`, 0o600)
  return snapshot
}
