import { z } from 'zod'
import type { AssistantOperationSpec } from '../../../../shared/assistant.js'
import type { LocalAgentProbeOutcome } from '../../../../shared/types.js'
import { management, readOverlay } from '../../../infra/dsh-client.js'
import { isPortListening } from '../../../infra/exec.js'
import type { ExecutionHub } from '../../execution-hub/hub.js'
import type { getMcp, listMcps } from '../../mcps/definitions.js'
import { overview, serviceAction } from '../../profile.js'
import { redactSecrets, truncateText } from '../store.js'

export const projectIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(
  (value) => !value.includes('..'),
  '项目 ID 非法',
)
export const newProfileNameSchema = z.string().trim().regex(
  /^[a-z][a-z0-9-]{0,127}$/,
  '项目 ID 只能是小写字母开头，含小写字母、数字和横线，最多 128 字符',
)
export const providerNameSchema = z.string().trim().regex(/^[a-z0-9-]+$/, '提供商标识仅支持小写字母、数字和横线')
export const resourceIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'ID 仅支持小写字母、数字、- 和 _')
export const agentIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, '智能体标识非法')
export const actorIdSchema = z.string().trim().regex(/^[A-Za-z0-9._-]+$/, '账号仅支持字母、数字、点、下划线和横线')
export const sourceIdSchema = z.string().trim().regex(/^[a-z][a-z0-9-]{0,31}$/, '来源 ID 非法')
export const pluginNameSchema = z.string().trim().regex(/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i, '插件名非法')
export const pluginSpecSchema = z.string().trim().min(1).max(200).refine(
  (value) => !/[\s;&|`$<>]/.test(value),
  '插件规格含非法字符',
)
export const relPathSchema = z.string().trim().min(1).max(160).refine(
  (p) => !p.startsWith('/') && !p.includes('..') && !p.includes('\0'),
  '相对路径非法',
)
export const proxyUrlSchema = z.string().trim().max(260).refine(
  (value) => !value || /^(https?|socks5h?):\/\/[^\s]+$/i.test(value),
  '代理地址格式不合法，应以 http://、https:// 或 socks5:// 开头',
)
export const hubIdSchema = z.string().trim().min(1).max(120).refine(
  (value) => !/[\r\n\0]/.test(value),
  'Hub 标识含非法字符',
)
export const optionalIdentitySchema = z.string().trim().max(80).regex(/^[A-Za-z0-9._-]*$/, '身份标识非法').optional()

export const envFieldSchema = z.object({
  key: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  label: z.string().trim().min(1).max(80),
  type: z.enum(['text', 'secret', 'url', 'number', 'boolean', 'select']).default('text'),
  required: z.boolean().optional(),
  default: z.string().optional(),
  description: z.string().max(240).optional(),
}).strict()

const SENSITIVE_KEY_RE = /(?:key|token|secret|password|passwd|auth)/i

export interface StudioOpExecContext {
  hub?: ExecutionHub | null
}

export interface StudioWriteOpDef<T extends z.ZodTypeAny = z.ZodTypeAny> {
  toolName: string
  op: string
  label: string
  destructive?: boolean
  description: string
  parameters: Record<string, unknown>
  schema: T
  buildTarget(args: z.infer<T>): Promise<{ projectId: string; projectName: string; expectedState?: string }>
  summarize(args: z.infer<T>): Array<{ key: string; value: string }>
  /** 审批单落盘前的 payload 加工（用于剔除不需要展示或需特殊处理的字段） */
  toPayload(args: z.infer<T>): Record<string, unknown>
  execute(payload: Record<string, unknown>, ctx?: StudioOpExecContext): Promise<{ ok: boolean; message: string; resultState?: string }>
}

export function defineOp<T extends z.ZodTypeAny>(def: StudioWriteOpDef<T>): StudioWriteOpDef {
  return def as unknown as StudioWriteOpDef
}

export const globalTarget = async () => ({ projectId: 'global', projectName: 'Studio 全局' })

let selfMutationBypass: <T>(fn: () => T) => T = (fn) => fn()

/**
 * 审批接口本身属于写请求，会让 `activeMutations` 至少为 1；
 * 在同步调用 `startStudioUpdate` 时仅扣除当前请求自身计数（由 `AsyncLocalStorage` 判定）。
 */
export function configureApprovalSelfMutationBypass(wrapper: <T>(fn: () => T) => T): void {
  selfMutationBypass = wrapper
}

export function runWithoutSelfMutation<T>(fn: () => T): T {
  return selfMutationBypass(fn)
}

export function textResult(value: unknown, details?: unknown) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const sanitized = truncateText(redactSecrets(raw), 4000)
  return {
    content: [{ type: 'text' as const, text: sanitized }],
    details: details ?? value,
  }
}

export function summarizeRecord(value: Record<string, string> | undefined): string {
  if (!value) return '无'
  const keys = Object.keys(value)
  return keys.length ? `${keys.length} 项（${keys.join(', ')}）` : '无'
}

export function redactProxyUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : ''
      parsed.password = parsed.password ? '***' : ''
    }
    return parsed.toString()
  } catch {
    return trimmed.replace(/(\/\/)[^/@\s]+@/, '$1***@')
  }
}

export function sanitizeSharedEnvPayload(items: unknown): unknown {
  if (!Array.isArray(items)) return items
  return items.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry
    const rec = { ...(entry as Record<string, unknown>) }
    const isSecret = rec.type === 'secret' || (typeof rec.key === 'string' && SENSITIVE_KEY_RE.test(rec.key))
    if (isSecret && typeof rec.value === 'string' && rec.value) {
      rec.value = '[REDACTED]'
    }
    return rec
  })
}

export function sanitizeSourceValuePayload(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const rec = { ...(value as Record<string, unknown>) }
  if (rec.config && typeof rec.config === 'object' && !Array.isArray(rec.config)) {
    const cfg = { ...(rec.config as Record<string, unknown>) }
    for (const key of ['token', 'clientSecret', 'appSecret', 'password']) {
      if (key in cfg && cfg[key]) cfg[key] = '[REDACTED]'
    }
    rec.config = cfg
  }
  return rec
}

export function sanitizeMcpForRead(mcp: ReturnType<typeof listMcps>[number]) {
  return {
    id: mcp.id,
    name: mcp.name,
    serverName: mcp.serverName,
    description: mcp.description,
    transport: mcp.transport,
    command: mcp.command ?? null,
    args: mcp.args ?? [],
    url: mcp.url ?? null,
    envKeys: (mcp.env ?? []).map((f) => ({ key: f.key, label: f.label, type: f.type, required: Boolean(f.required) })),
    headerKeys: Object.keys(mcp.headersTemplate ?? {}),
    usedBy: mcp.usedBy ?? [],
  }
}

export function sanitizeMcpDetail(mcp: ReturnType<typeof getMcp>) {
  return {
    id: mcp.id,
    name: mcp.name,
    serverName: mcp.serverName,
    description: mcp.description,
    transport: mcp.transport,
    command: mcp.command ?? null,
    args: mcp.args ?? [],
    cwd: mcp.cwd ?? null,
    url: mcp.url ?? null,
    envKeys: (mcp.env ?? []).map((f) => ({ key: f.key, label: f.label, type: f.type, required: Boolean(f.required) })),
    headerKeys: Object.keys(mcp.headersTemplate ?? {}),
    usedBy: mcp.usedBy ?? [],
  }
}

export function sanitizeLocalAgentForRead(agent: LocalAgentProbeOutcome) {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    npmPackage: agent.npmPackage,
    available: agent.available,
    source: agent.source,
    binPath: agent.binPath,
    version: agent.version,
    managedInstalled: agent.managedInstalled,
    managedVersion: agent.managedVersion,
    latestVersion: agent.latestVersion,
    hasUpdate: agent.hasUpdate,
    updateError: agent.updateError,
    auth: agent.auth,
    modelConfig: agent.modelConfig,
    capabilities: agent.capabilities,
    supportsExecutionDefaults: Boolean(agent.supportsExecutionDefaults),
    compatibilityWarning: agent.compatibilityWarning ?? null,
    error: agent.error,
    checkedAt: agent.checkedAt,
  }
}

export async function resolveProjectLabel(projectId: string): Promise<{ name: string; alias: string | null; state: string }> {
  const ov = await overview()
  const found = ov.profiles.find((profile) => profile.name === projectId && !profile.orphan)
  if (!found) throw new Error(`项目不存在或记录不完整：${projectId}`)
  return { name: found.name, alias: found.alias || null, state: found.health.state }
}

export function buildRestartDeps(restartIdle?: boolean) {
  if (restartIdle === false) return undefined
  return {
    restartProfile: (name: string) => serviceAction(name, 'restart', { origin: 'maintenance' }),
  }
}

export function requireHub(ctx?: StudioOpExecContext): ExecutionHub {
  if (!ctx?.hub) throw new Error('当前上下文未挂载 ExecutionHub，无法执行远程执行器节点操作')
  return ctx.hub
}

export async function projectClient(projectId: string) {
  const overlay = readOverlay(projectId)
  if (!overlay.port || !isPortListening(overlay.port)) {
    throw new Error(`项目 ${projectId} 当前未启动，无法查询运行时数据`)
  }
  const client = await management(overlay.port)
  if (!client) throw new Error(`暂时无法连接项目 ${projectId} 的管理接口`)
  return client
}

export async function postProjectApi(client: { base: string; cookie: string }, path: string, body: unknown = {}) {
  const response = await fetch(`${client.base}/orchestrator/api/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-orchestrator-request': '1',
      origin: client.base,
      cookie: client.cookie,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(`${path}: HTTP ${response.status}${(data as any)?.error ? ` ${(data as any).error}` : ''}`)
  }
  return data
}

export function scrubOperationSecrets(operation: AssistantOperationSpec | undefined): AssistantOperationSpec | undefined {
  if (!operation) return undefined
  const hasApiKey = 'apiKey' in operation.payload
  const hasHeaders = 'headersTemplate' in operation.payload
  const hasProxyUrl = operation.op === 'proxy_save' && typeof operation.payload.url === 'string' && operation.payload.url.length > 0
  const hasSharedEnv = operation.op === 'profile_shared_env_save' && Array.isArray(operation.payload.sharedEnv)
  const hasSourceValue = operation.op === 'profile_source_save' && operation.payload.value !== undefined
  const hasMcpRaw = operation.op === 'mcp_import_json' && 'raw' in operation.payload
  if (!hasApiKey && !hasHeaders && !hasProxyUrl && !hasSharedEnv && !hasSourceValue && !hasMcpRaw) return operation
  const nextPayload = { ...operation.payload }
  if (hasApiKey) delete nextPayload.apiKey
  if (hasProxyUrl) nextPayload.url = redactProxyUrl(String(nextPayload.url))
  if (hasSharedEnv) nextPayload.sharedEnv = sanitizeSharedEnvPayload(nextPayload.sharedEnv)
  if (hasSourceValue) nextPayload.value = sanitizeSourceValuePayload(nextPayload.value)
  if (hasMcpRaw) nextPayload.raw = '[REDACTED_AFTER_EXECUTION]'
  if (nextPayload.headersTemplate && typeof nextPayload.headersTemplate === 'object') {
    nextPayload.headersTemplate = Object.fromEntries(
      Object.keys(nextPayload.headersTemplate as Record<string, unknown>).map((k) => [k, '[REDACTED]']),
    )
  }
  return { ...operation, payload: nextPayload }
}
