import { createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { liveTicket, pendingAttentions, runningAssignment, type AttentionQuestion } from '@superagent-studio/core'
import { reportRelay } from '../../app/notices.ts'
import type { Store } from '../../app/store.ts'
import type { ExecutorToolsHost } from '../../app/tools/executor.ts'
import type { AttemptRef, WorkerControlCall } from '@superagent-studio/contracts/hosted'

interface ApprovalHost {
  store: Pick<Store, 'tickets' | 'triggers'>
  executorToolsHost: ExecutorToolsHost
}

const questions = (ticket: Parameters<typeof pendingAttentions>[0]): AttentionQuestion[] => pendingAttentions(ticket).map(item => ({
  key: item.key ?? 'legacy', question: item.question,
  ...(item.options ? { options: item.options } : {}), ...(item.triggerId ? { askedBy: item.triggerId } : {}),
}))

export async function requestToolApproval(host: ApprovalHost, ref: AttemptRef,
  call: Extract<WorkerControlCall, { kind: 'approval' }>, signal: AbortSignal, valid: () => boolean): Promise<boolean> {
  const key = `approval_${createHash('sha256').update(`${ref.attemptId}:${call.callId}`).digest('hex').slice(0, 40)}`
  const { ticketId, assignmentId } = ref.scope
  let attentionId: string | undefined
  try {
    signal.throwIfAborted()
    if (!valid()) return false
    const ticket = host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId || pendingAttentions(ticket).length >= 10) return false
    const details = JSON.stringify(call.details).slice(0, 650)
    const report = { state: 'progress' as const, assignmentId, turnId: call.turnId,
      summary: '执行器正在等待本次工具操作的审批。',
      questions: [...questions(ticket), { key, question: `是否允许执行器执行本次${call.category === 'command' ? '命令' : call.category === 'file' ? '文件' : '工具'}操作？\n${call.description.slice(0, 180)}\n${details}`.slice(0, 1000),
        options: [{ id: 'allow', label: '允许一次' }, { id: 'deny', label: '拒绝' }] }],
    }
    const updated = host.executorToolsHost.engine.report(ticketId, report)
    attentionId = pendingAttentions(updated).find(item => item.key === key)?.id
    if (!attentionId) return false
    const relay = reportRelay(updated, report)
    if (relay) host.executorToolsHost.sessions.relay(relay.id, relay.text)
    while (valid()) {
      signal.throwIfAborted()
      const fresh = host.store.tickets.get(ticketId)
      if (!fresh || !liveTicket(fresh) || runningAssignment(fresh)?.id !== assignmentId) return false
      for (const input of fresh.inputs) {
        if (input.kind !== 'trigger' || !input.human || input.disposition !== 'accepted') continue
        const answer = host.store.triggers.get(input.triggerId)?.meta.attentionAnswer
        if (answer && typeof answer === 'object' && 'ticketId' in answer && answer.ticketId === ticketId
          && 'attentionId' in answer && answer.attentionId === attentionId && 'assignmentId' in answer && answer.assignmentId === assignmentId) {
          return 'optionId' in answer && answer.optionId === 'allow'
        }
      }
      if (!pendingAttentions(fresh).some(item => item.id === attentionId)) return false
      await pause(100, undefined, { signal })
    }
    return false
  } finally {
    if (attentionId) {
      const fresh = host.store.tickets.get(ticketId)
      if (fresh && liveTicket(fresh) && runningAssignment(fresh)?.id === assignmentId
        && pendingAttentions(fresh).some(item => item.id === attentionId)) {
        host.executorToolsHost.engine.report(ticketId, { state: 'progress', assignmentId,
          summary: runningAssignment(fresh)?.report?.summary ?? '工具审批已结束。',
          questions: questions(fresh).filter(item => item.key !== key) })
      }
    }
  }
}
