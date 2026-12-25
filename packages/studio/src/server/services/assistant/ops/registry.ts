import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { AssistantOperationSpec, AssistantToolTier } from '../../../../shared/assistant.js'
import type { ExecutionHub } from '../../execution-hub/hub.js'
import { EXECUTORS_READ_TOOL_META, EXECUTORS_WRITE_OPS, buildExecutorsReadTools } from './executors.js'
import { MODELS_READ_TOOL_META, MODELS_WRITE_OPS, buildModelsReadTools } from './models.js'
import { PROJECTS_READ_TOOL_META, PROJECTS_WRITE_OPS, buildProjectsReadTools } from './projects.js'
import { RESOURCES_READ_TOOL_META, RESOURCES_WRITE_OPS, buildResourcesReadTools } from './resources.js'
import {
  type StudioOpExecContext,
  type StudioWriteOpDef,
  scrubOperationSecrets,
} from './shared.js'
import { SYSTEM_READ_TOOL_META, SYSTEM_WRITE_OPS, buildSystemReadTools } from './system.js'

export type { StudioOpExecContext, StudioWriteOpDef }
export { scrubOperationSecrets }

/** 按业务领域组织的 Studio 统一管理操作目录（供 Web / CLI / 全局智能体 / IM 审批共用）。 */
export const STUDIO_OP_DOMAINS = {
  models: MODELS_WRITE_OPS,
  resources: RESOURCES_WRITE_OPS,
  projects: PROJECTS_WRITE_OPS,
  executors: EXECUTORS_WRITE_OPS,
  system: SYSTEM_WRITE_OPS,
} as const

export const STUDIO_WRITE_OPS: readonly StudioWriteOpDef[] = [
  ...MODELS_WRITE_OPS,
  ...RESOURCES_WRITE_OPS,
  ...PROJECTS_WRITE_OPS,
  ...EXECUTORS_WRITE_OPS,
  ...SYSTEM_WRITE_OPS,
]

const WRITE_OP_MAP = new Map(STUDIO_WRITE_OPS.map((def) => [def.toolName, def]))
const WRITE_OP_BY_KEY = new Map(STUDIO_WRITE_OPS.map((def) => [def.op, def]))

export const STUDIO_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  ...MODELS_READ_TOOL_META,
  ...RESOURCES_READ_TOOL_META,
  ...PROJECTS_READ_TOOL_META,
  ...EXECUTORS_READ_TOOL_META,
  ...SYSTEM_READ_TOOL_META,
}

export const STUDIO_WRITE_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = Object.fromEntries(
  STUDIO_WRITE_OPS.map((def) => [def.toolName, { tier: 'write', label: def.label }]),
)

export async function resolveStudioOperationSpec(
  toolName: string,
  rawArgs: unknown,
): Promise<{
  action: 'studio_operation'
  projectId: string
  projectName: string
  expectedState?: string
  reason: string
  operation: AssistantOperationSpec
} | null> {
  const def = WRITE_OP_MAP.get(toolName)
  if (!def) return null
  const parsed = def.schema.parse(rawArgs ?? {}) as Record<string, unknown>
  const target = await def.buildTarget(parsed)
  return {
    action: 'studio_operation',
    projectId: target.projectId,
    projectName: target.projectName,
    ...(target.expectedState ? { expectedState: target.expectedState } : {}),
    reason: String(parsed.reason ?? def.label),
    operation: {
      op: def.op,
      label: def.label,
      ...(def.destructive ? { destructive: true } : {}),
      summary: def.summarize(parsed),
      payload: def.toPayload(parsed),
    },
  }
}

export async function executeStudioOperation(
  operation: AssistantOperationSpec | undefined,
  ctx?: StudioOpExecContext,
): Promise<{ ok: boolean; message: string; resultState?: string }> {
  if (!operation) return { ok: false, message: '审批单缺少 Studio 操作详情。' }
  const def = WRITE_OP_BY_KEY.get(operation.op)
  if (!def) return { ok: false, message: `不支持的 Studio 操作：${operation.op}` }
  return def.execute(operation.payload, ctx)
}

export function buildStudioReadTools(hub?: ExecutionHub | null): AgentTool<any>[] {
  return [
    ...buildModelsReadTools(),
    ...buildResourcesReadTools(),
    ...buildProjectsReadTools(),
    ...buildExecutorsReadTools(hub),
    ...buildSystemReadTools(),
  ]
}

export function buildStudioWriteTools(): AgentTool<any>[] {
  return STUDIO_WRITE_OPS.map((def) => ({
    name: def.toolName,
    label: def.label,
    description: def.description,
    parameters: def.parameters,
    execute: async () => {
      throw new Error(`安全拦截：${def.label}必须经过人工审批确认`)
    },
  }))
}
