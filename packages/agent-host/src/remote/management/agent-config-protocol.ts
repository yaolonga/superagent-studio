import { z } from 'zod'
import type { AgentOptionValues, NodeAgentConfigField } from '@superagent-studio/contracts/agent-defaults'

export const NODE_AGENT_CONFIG_VERSION = 1 as const
export const MAX_AGENT_CONFIG_BYTES = 64 * 1024
export const agentConfigProviderId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
export const agentConfigFieldKey = z.string().regex(/^[a-z][a-zA-Z0-9]{0,47}$/)
  .refine(key => key !== 'constructor' && key !== 'prototype')
export const agentConfigValue = z.union([z.string().max(200), z.boolean(), z.number().safe()])
export const agentConfigValues = z.record(agentConfigFieldKey, agentConfigValue)
export const agentConfigRevision = z.string().regex(/^[a-f0-9-]{36}:(?:0|[1-9]\d{0,14})$/)
export const agentConfigOperationId = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/)
const provider = { providerId: agentConfigProviderId }

export const configReadParams = z.strictObject(provider)
export const configOperationParams = configReadParams.extend({
  operationId: agentConfigOperationId,
  baseRevision: agentConfigRevision,
})
export const configApplyParams = configOperationParams.extend({
  schemaVersion: z.number().int().positive(),
  patch: z.strictObject({ set: agentConfigValues, unset: z.array(agentConfigFieldKey).max(32) }),
})

export const nodeAgentPolicies = z.record(agentConfigProviderId,
  z.record(agentConfigFieldKey, z.array(agentConfigValue).min(1).max(32)))
export type NodeAgentPolicies = z.infer<typeof nodeAgentPolicies>
export type AgentConfigApply = z.infer<typeof configApplyParams>
export type AgentConfigAccess = 'read' | 'manage'

export interface AgentConfigCapability {
  version: typeof NODE_AGENT_CONFIG_VERSION
  access: AgentConfigAccess
  providers: string[]
}

export interface NodeAgentConfigSnapshot {
  providerId: string
  schemaVersion: number
  revision: string
  values: AgentOptionValues
  updatedAt?: string
}

export interface NodeAgentConfigForm {
  schema: { fields: readonly NodeAgentConfigField[] }
  snapshot: NodeAgentConfigSnapshot
  effective: AgentOptionValues
  models: string[]
  nativeDefaultModel?: string
  modelChoices?: Array<{ model: string; fields: Record<string, string[]> }>
  authentication: 'known-valid' | 'required' | 'unknown'
}

export const agentConfigMessages = {
  invalidRequest: '配置请求格式无效。',
  unsupportedProvider: '该智能体未开放远程执行配置。',
  schemaMismatch: '配置字段版本已变化，请重新读取。',
  revisionConflict: '配置已在另一处修改。请重新读取后保存。',
  operationConflict: '同一个操作编号不能提交不同的改动。',
  invalidField: '存在不支持的字段或选项。',
  policyDenied: '该选项超出执行节点允许的范围。',
  storeChanged: '节点的配置存储已更换，请重新读取。',
  forbidden: '此连接无权执行该配置操作。',
  unavailable: '暂时无法访问节点配置。',
} as const

export type AgentConfigErrorCode = keyof typeof agentConfigMessages
export type AgentConfigFailure = { code: AgentConfigErrorCode; message: string; field?: string; revision?: string }
export type AgentConfigReceipt =
  | { status: 'applied'; operationId: string; revision: string; snapshot: NodeAgentConfigSnapshot }
  | { status: 'rejected'; operationId: string; error: AgentConfigFailure }
export type AgentConfigOperation = AgentConfigReceipt | { status: 'unknown'; operationId: string }
export type AgentConfigResponse<T> = { ok: true; result: T } | { ok: false; error: AgentConfigFailure }

/** Carries a stable error code across local and Hub configuration requests. */
export class NodeAgentConfigError extends Error {
  readonly failure: AgentConfigFailure

  constructor(code: AgentConfigErrorCode, details?: Pick<AgentConfigFailure, 'field' | 'revision'>) {
    super(agentConfigMessages[code])
    this.failure = { code, message: this.message, ...details }
  }
}

export async function nodeAgentConfigResponse<T>(fn: () => T | Promise<T>): Promise<AgentConfigResponse<T>> {
  try { return { ok: true, result: await fn() } }
  catch (error) {
    return { ok: false, error: (error instanceof NodeAgentConfigError ? error : new NodeAgentConfigError('unavailable')).failure }
  }
}
