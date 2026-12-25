import { randomInt, randomUUID } from 'node:crypto'
import type { AssistantApproval } from '../../../../shared/assistant.js'
import { redactSecrets, truncateText } from '../store.js'
import { isImApprovalAllowed } from './commands.js'
import type { ApprovalCardPayload } from './types.js'

const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function generateShortCode(existing: Set<string>): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = ''
    for (let i = 0; i < 4; i++) {
      code += SHORT_CODE_ALPHABET[randomInt(SHORT_CODE_ALPHABET.length)]
    }
    if (!existing.has(code)) return code
  }
  return randomUUID().slice(0, 4).toUpperCase()
}

export function approvalActionLabel(approval: AssistantApproval): string {
  return approval.operation?.label
    || (approval.action === 'task_dispatch'
      ? '交接任务到项目'
      : approval.action === 'project_start'
        ? '启动项目'
        : approval.action === 'project_stop'
          ? '停止项目'
          : approval.action === 'project_restart'
            ? '重启项目'
            : approval.action === 'project_sync_plugins'
              ? '同步公共插件'
              : 'Studio 管理操作')
}

export function buildApprovalCardPayload(
  approval: AssistantApproval,
  options: {
    allowRemoteApproval: boolean
    ttlMinutes: number
    resolved?: { tone: 'approved' | 'rejected' | 'failed' | 'expired'; message: string }
  },
): ApprovalCardPayload {
  const target = approval.projectName || approval.projectId
  const label = approvalActionLabel(approval)
  const fields: Array<{ key: string; value: string }> = [
    { key: '操作', value: `${label} · ${target}` },
    { key: '原因', value: redactSecrets(truncateText(approval.reason, 240)) },
  ]
  if (approval.dispatchPayload?.title) {
    fields.push({ key: '任务标题', value: redactSecrets(truncateText(approval.dispatchPayload.title, 120)) })
  }
  if (approval.dispatchPayload?.attachmentSource) {
    fields.push({ key: '随附文件', value: redactSecrets(approval.dispatchPayload.attachmentSource.names.join('、')) })
  }
  if (approval.operation?.summary?.length) {
    for (const item of approval.operation.summary.slice(0, 5)) {
      fields.push({ key: item.key, value: redactSecrets(truncateText(item.value, 160)) })
    }
  }
  if (options.resolved) {
    const titleMap = {
      approved: `已执行 · ${label}`,
      rejected: `已取消 · ${label}`,
      failed: `执行失败 · ${label}`,
      expired: `已过期 · ${label}`,
    }
    return {
      title: titleMap[options.resolved.tone],
      subtitle: target,
      tone: options.resolved.tone,
      fields,
      note: truncateText(redactSecrets(options.resolved.message), 600),
    }
  }
  const check = isImApprovalAllowed(approval)
  if (!options.allowRemoteApproval) {
    return {
      title: `待网页端确认 · ${label}`,
      subtitle: target,
      tone: 'disabled',
      fields,
      note: `🔒 当前已关闭 IM 远程审批，请前往 Studio 网页端确认（审批单 \`${approval.id}\`）。`,
    }
  }
  if (!check.allowed) {
    return {
      title: `需网页端审批 · ${label}`,
      subtitle: target,
      tone: 'high_risk',
      fields,
      note: `⚠️ ${check.reason ?? '高危操作请前往 Studio 网页端审批。'}`,
    }
  }
  return {
    title: `待确认操作 · ${label}`,
    subtitle: `${target} · ${options.ttlMinutes} 分钟内有效`,
    tone: 'pending',
    fields,
    note: approval.shortCode
      ? `可直接点击下方按钮审批，或回复 \`确认 ${approval.shortCode}\` / \`取消 ${approval.shortCode}\`。`
      : '请点击下方按钮确认或取消。',
    buttons: [
      {
        label: '确认执行',
        type: 'primary',
        value: {
          approvalId: approval.id,
          conversationId: approval.conversationId,
          decision: 'approve',
          ...(approval.shortCode ? { code: approval.shortCode } : {}),
        },
      },
      {
        label: '取消',
        type: 'default',
        value: {
          approvalId: approval.id,
          conversationId: approval.conversationId,
          decision: 'reject',
          ...(approval.shortCode ? { code: approval.shortCode } : {}),
        },
      },
    ],
  }
}

export function formatApprovalPrompt(
  approval: AssistantApproval,
  options: { allowRemoteApproval: boolean; ttlMinutes: number },
): string {
  const target = approval.projectName || approval.projectId
  const label = approvalActionLabel(approval)
  const check = isImApprovalAllowed(approval)
  const lines = [
    `【待确认操作】${label} · ${target}`,
    `原因：${approval.reason}`,
  ]
  if (approval.dispatchPayload?.title) {
    lines.push(`任务标题：${approval.dispatchPayload.title}`)
  }
  if (approval.dispatchPayload?.attachmentSource) {
    lines.push('随附文件：' + redactSecrets(approval.dispatchPayload.attachmentSource.names.join('、')))
  }
  if (approval.operation?.summary?.length) {
    for (const item of approval.operation.summary.slice(0, 5)) {
      lines.push(`${item.key}：${item.value}`)
    }
  }
  if (!options.allowRemoteApproval) {
    lines.push(`🔒 当前已关闭 IM 远程审批，请前往 Studio 网页端确认审批（审批单 ${approval.id}）。`)
  } else if (!check.allowed) {
    lines.push(`⚠️ ${check.reason}`)
  } else if (approval.shortCode) {
    lines.push(`回复「确认 ${approval.shortCode}」执行，或回复「取消 ${approval.shortCode}」放弃（${options.ttlMinutes} 分钟内有效）。`)
  }
  return lines.join('\n')
}
