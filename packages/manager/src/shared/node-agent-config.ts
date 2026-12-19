import type { AgentDefaultField, AgentDefaultValues } from './agent-defaults.js'

export interface NodeAgentConfigCapability {
  version: 1
  access: 'read' | 'manage'
  providers: string[]
}

export interface NodeAgentConfigSnapshot {
  providerId: string
  schemaVersion: number
  revision: string
  values: AgentDefaultValues
  updatedAt?: string
}

export interface NodeAgentConfigForm {
  schema: { fields: readonly AgentDefaultField[] }
  snapshot: NodeAgentConfigSnapshot
  effective: AgentDefaultValues
  models: string[]
  nativeDefaultModel?: string
  modelChoices?: Array<{ model: string; fields: Record<string, string[]> }>
  authentication: 'known-valid' | 'required' | 'unknown'
}

export interface NodeAgentConfigApply {
  schemaVersion: number
  baseRevision: string
  operationId: string
  patch: { set: AgentDefaultValues; unset: string[] }
}

export interface NodeAgentConfigFailure {
  code: string
  message: string
  field?: string
  revision?: string
}

export type NodeAgentConfigReceipt =
  | { status: 'applied'; operationId: string; revision: string; snapshot: NodeAgentConfigSnapshot }
  | { status: 'rejected'; operationId: string; error: NodeAgentConfigFailure }

export type NodeAgentConfigOperation = NodeAgentConfigReceipt | { status: 'unknown'; operationId: string }
