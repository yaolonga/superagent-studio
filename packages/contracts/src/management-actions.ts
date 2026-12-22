import { z } from 'zod'

/** A node grants rights to a connection. A browser can never supply the grant or its owner. */
export const managementAccess = z.enum(['none', 'read', 'agents', 'full'])
export type ManagementAccess = z.infer<typeof managementAccess>
export const MANAGEMENT_ACTION_BYTES = 48 * 1024
const providerId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
const sessionId = z.uuid()
const body = z.record(z.string(), z.unknown())
export const managementCommand = z.union([
  z.strictObject({ action: z.literal('providers.refresh') }),
  z.strictObject({ action: z.literal('workspace.remove'), body: z.strictObject({ id: z.string().regex(/^[a-f0-9]{20}$/) }) }),
  z.strictObject({ providerId, action: z.enum(['config.get', 'modelProvider.get', 'cli.install', 'cli.uninstall', 'auth.open']) }),
  z.strictObject({ providerId, action: z.enum(['config.apply', 'modelProvider.save', 'modelProvider.fetch', 'modelTest.run']), body }),
  z.strictObject({ providerId, action: z.enum(['auth.poll', 'auth.close']), body: z.strictObject({ sessionId }) }),
  z.strictObject({ providerId, action: z.literal('auth.input'), body: z.strictObject({ sessionId, data: z.string().max(8192) }) }),
  z.strictObject({ providerId, action: z.literal('auth.resize'), body: z.strictObject({ sessionId, cols: z.int().min(2).max(300), rows: z.int().min(1).max(120) }) }),
])
export type ManagementCommand = z.infer<typeof managementCommand>
export type ManagementActionQuery = { nodeId: string; connection: string; command: ManagementCommand }
export const managementReply = z.union([
  z.strictObject({ ok: z.literal(true), value: z.record(z.string(), z.unknown()) }),
  z.strictObject({ ok: z.literal(false), code: z.enum(['denied', 'invalid', 'busy', 'failed']), message: z.string().max(512) }),
])
export type ManagementReply = z.infer<typeof managementReply>
export interface ManagementGrant {
  access?: ManagementAccess
  secure?: boolean
  defaults?: boolean
  modelTest?: boolean
}

export function sensitiveManagementAction(action: ManagementCommand['action']) {
  return action.startsWith('auth.') || action.startsWith('modelProvider.')
}

export function managementDenied(grant: ManagementGrant, action: ManagementCommand['action']): string | undefined {
  if (grant.access !== 'agents' && grant.access !== 'full') return '当前连接未授权管理智能体。'
  if (grant.access !== 'full' && (action === 'workspace.remove' || action === 'cli.uninstall')) return '此操作需要完整管理权限。'
  if (action.startsWith('config.') && grant.defaults === false) return '此连接未开放执行默认值管理。'
  if (action === 'modelTest.run' && grant.modelTest === false) return '此连接未开放模型测试。'
  if (sensitiveManagementAction(action) && !grant.secure) return 'CLI 登录和模型 Provider 需要受保护的连接。'
}

export function managementTimeout(action: ManagementCommand['action']) {
  if (action.startsWith('cli.')) return 240_000
  if (action === 'modelTest.run' || action === 'workspace.remove') return 120_000
  if (action === 'providers.refresh' || action === 'modelProvider.fetch') return 60_000
  return 30_000
}
