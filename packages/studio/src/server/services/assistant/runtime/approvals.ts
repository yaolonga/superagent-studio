import { randomUUID } from 'node:crypto'
import type { AssistantApproval, AssistantConversation } from '../../../../shared/assistant.js'
import type { ExecutionHub } from '../../execution-hub/hub.js'
import { scrubOperationSecrets } from '../ops/registry.js'
import { type AssistantStore, redactSecrets } from '../store.js'
import { executeApprovedOperation } from '../tools.js'
import { approvalLabel } from './messages.js'

export async function decideAssistantApproval(
  store: AssistantStore,
  approvalId: string,
  decision: 'approve' | 'reject',
  hub?: ExecutionHub | null,
): Promise<{ approval: AssistantApproval; conversation: AssistantConversation }> {
  const found = store.findApproval(approvalId)
  if (!found) throw new Error('审批单不存在')
  const { conversation, approval } = found
  if (approval.status !== 'pending') {
    throw new Error(`该审批单已处理（当前状态：${approval.status}）`)
  }
  if (Date.parse(approval.expiresAt) <= Date.now()) {
    const expired = store.updateApproval(conversation.id, approval.id, { status: 'expired' })
    throw new Error(`审批单 ${expired.id} 已过期，请重新发起。`)
  }

  const decidedAt = new Date().toISOString()
  const targetLabel = approval.projectName || approval.projectId
  const actionText = approvalLabel(approval.action, approval.operation?.label)
  const scrubbedOp = scrubOperationSecrets(approval.operation)
  if (decision === 'reject') {
    const updated = store.updateApproval(conversation.id, approval.id, {
      status: 'rejected',
      decidedAt,
      resultMessage: '用户已拒绝本次操作，未做任何变更。',
      ...(scrubbedOp ? { operation: scrubbedOp } : {}),
    })
    store.appendAudit({
      conversationId: conversation.id,
      approvalId: approval.id,
      kind: 'approval_rejected',
      name: approval.operation?.op || approval.action,
      projectId: approval.projectId,
      summary: `已拒绝：${actionText}「${targetLabel}」`,
    })
    const nextConv = store.appendMessage(conversation.id, {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      role: 'assistant',
      text: `已拒绝「${actionText} · ${targetLabel}」，未执行任何变更。`,
      createdAt: new Date().toISOString(),
      approvalIds: [approval.id],
    })
    return { approval: updated, conversation: nextConv }
  }

  store.updateApproval(conversation.id, approval.id, { status: 'approved', decidedAt })
  store.appendAudit({
    conversationId: conversation.id,
    approvalId: approval.id,
    kind: 'approval_approved',
    name: approval.operation?.op || approval.action,
    projectId: approval.projectId,
    summary: `已批准：${actionText}「${targetLabel}」`,
  })

  try {
    const outcome = await executeApprovedOperation(approval, hub, store)
    const updated = store.updateApproval(conversation.id, approval.id, {
      status: outcome.ok ? 'executed' : 'failed',
      resultMessage: outcome.message,
      ...(outcome.resultState ? { resultState: outcome.resultState } : {}),
      ...(scrubbedOp ? { operation: scrubbedOp } : {}),
    })
    store.appendAudit({
      conversationId: conversation.id,
      approvalId: approval.id,
      kind: outcome.ok ? 'approval_executed' : 'approval_failed',
      name: approval.operation?.op || approval.action,
      projectId: approval.projectId,
      summary: outcome.message,
    })
    const nextConv = store.appendMessage(conversation.id, {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      role: 'assistant',
      text: outcome.message,
      createdAt: new Date().toISOString(),
      approvalIds: [approval.id],
    })
    return { approval: updated, conversation: nextConv }
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    const updated = store.updateApproval(conversation.id, approval.id, {
      status: 'failed',
      resultMessage: message,
      ...(scrubbedOp ? { operation: scrubbedOp } : {}),
    })
    store.appendAudit({
      conversationId: conversation.id,
      approvalId: approval.id,
      kind: 'approval_failed',
      name: approval.operation?.op || approval.action,
      projectId: approval.projectId,
      summary: message,
    })
    const nextConv = store.appendMessage(conversation.id, {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      role: 'assistant',
      text: `执行「${actionText} · ${targetLabel}」失败：${message}`,
      createdAt: new Date().toISOString(),
      approvalIds: [approval.id],
    })
    return { approval: updated, conversation: nextConv }
  }
}
