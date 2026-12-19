export type AgentDefaultValue = string | boolean | number
export type AgentDefaultValues = Record<string, AgentDefaultValue>

export interface AgentDefaultsSnapshot {
  agentId: string
  schemaVersion: number
  revision: string
  values: AgentDefaultValues
}

interface Field {
  key: string
  label: string
  hint?: string
}

export type AgentDefaultField = Field & (
  | { kind: 'model' }
  | {
      kind: 'select'
      options: ReadonlyArray<{ value: string; label: string }>
      control?: 'segmented' | 'dropdown'
    }
  | { kind: 'boolean' }
  | { kind: 'integer'; min: number; max: number }
)

export interface AgentConfigSchema {
  agentId: string
  schemaVersion: number
  fields: readonly AgentDefaultField[]
}

export interface AgentDefaultsForm {
  schema: AgentConfigSchema
  snapshot: AgentDefaultsSnapshot
}

export interface ProfileAgentDefaultsChange {
  agentId: string
  agentName: string
  field: string
  label: string
  before: AgentDefaultValue | null
  after: AgentDefaultValue | null
  overridden: boolean
}

export interface ProfileAgentDefaultsPreview {
  confirmation: string
  pending: boolean
  changes: ProfileAgentDefaultsChange[]
  unsupported: string[]
}
