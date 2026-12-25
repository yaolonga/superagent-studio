import type { AssistantApproval, AssistantApprovalMode } from '../../../../shared/assistant.js'

const APPROVAL_MODES = new Set<AssistantApprovalMode>(['ask', 'smart', 'full'])

export function normalizeApprovalMode(raw: unknown): AssistantApprovalMode {
  return typeof raw === 'string' && APPROVAL_MODES.has(raw as AssistantApprovalMode)
    ? (raw as AssistantApprovalMode)
    : 'ask'
}

export function approvalModeLabel(mode: AssistantApprovalMode): string {
  switch (mode) {
    case 'smart':
      return '帮我批准'
    case 'full':
      return '完全访问权限'
    default:
      return '请求批准'
  }
}

export interface ApprovalRiskSpec {
  action: AssistantApproval['action']
  operation?: {
    op?: string
    destructive?: boolean
    payload?: Record<string, unknown>
  }
}

/**
 * 判断某项操作是否属于高危操作（高危操作必须在 Studio 网页端审批，IM 远程不可直接批准）。
 */
export function isHighRiskOperation(spec: ApprovalRiskSpec): boolean {
  if (spec.operation?.destructive) return true
  if (spec.action === 'project_stop') return true
  if (spec.operation?.op === 'hub_node_lifecycle') {
    const lifecycleAction = String(spec.operation.payload?.action ?? '').toLowerCase()
    if (lifecycleAction === 'stop' || lifecycleAction === 'restart') return true
  }
  return false
}

/**
 * 统一审批策略：
 * - `ask`：所有变更操作都需要确认
 * - `full`：所有变更操作直接执行
 * - `smart`（帮我批准）：高危操作、任务交接、项目停止/重启、远程节点停止/重启均需人工确认
 */
export function shouldRequireApproval(mode: AssistantApprovalMode, spec: ApprovalRiskSpec): boolean {
  if (mode === 'ask') return true
  if (mode === 'full') return false
  if (isHighRiskOperation(spec)) return true
  if (spec.action === 'task_dispatch' || spec.action === 'project_restart') return true
  return false
}
