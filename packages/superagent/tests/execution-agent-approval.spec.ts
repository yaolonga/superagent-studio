import { expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, pendingAttentions } from '@superagent-studio/core'
import type { Ticket, Trigger } from '@superagent-studio/core'
import { requestToolApproval } from '../src/execution/agent-host/approval.ts'

const actor = { source: 'dingtalk', id: 'alice' }
const channel = { source: 'dingtalk', thread: 'dingtalk:chat:root', address: { conversationId: 'chat', senderId: 'alice', conversationType: '2' } }
const origin: Trigger = { id: 'origin', source: 'dingtalk', actor, human: true, addressed: 'mention',
  threads: [{ source: 'dingtalk', id: 'chat:root' }], at: '2026-12-15T00:00:00.000Z', text: '请完成任务', channel, meta: {} }

function fixture() {
  const repo = new MemoryRepositories()
  const ticket: Ticket = {
    id: 'ticket-1', title: '受控修改', decisionId: 'decision-1', channels: [channel],
    mandate: { actor, basis: { via: 'listed' }, policyVersion: 'policy-1', scope: '只完成本工单', strength: 'explicit' },
    assignments: [{ id: 'assignment-1', state: 'running', createdAt: origin.at }], inputs: [], undelivered: [],
    origin: { triggerId: origin.id, triggerIds: [origin.id] }, createdAt: origin.at, updatedAt: origin.at,
  }
  repo.tickets.save(ticket)
  repo.triggers.save(origin)
  repo.threads.save({ key: channel.thread, ref: origin.threads[0]!, createdAt: origin.at,
    subscriptions: [ticket.id], correlated: [], pending: [], meta: {} })
  const engine = new Engine({
    repo, policy: () => ({ version: 'policy-1', paused: false, evalTimeoutMs: 60_000,
      admitsInferred: () => false, revalidate: () => true,
      gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }) }),
    scope: { scope: () => ({ listened: true, observed: true }) }, assessor: { request: vi.fn() },
    executor: { start: vi.fn(), stop: vi.fn(), deliver: vi.fn() }, emit: vi.fn(),
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
  })
  engine.report(ticket.id, { state: 'progress', summary: '已有问题等待回答', questions: [
    { key: 'existing', question: '是否同时更新文档？', options: [{ id: 'yes', label: '是' }, { id: 'no', label: '否' }] },
  ] })
  const host = { store: repo, executorToolsHost: { engine, sessions: { relay: vi.fn() } } } as never
  const ref = { scope: { profileId: 'profile-1', ticketId: ticket.id, assignmentId: 'assignment-1', nodeId: 'self' }, attemptId: 'attempt-1',
    runId: 'run-1', attemptNumber: 1, fence: 1 } as const
  const call = { callId: 'approval-call-1', kind: 'approval' as const, turnId: 'turn-1', inputIds: ['input-1'],
    category: 'command' as const, description: 'Run npm build', details: { command: 'npm run build' } }
  return { repo, engine, host, ref, call, ticket }
}

it.each([['allow', true], ['deny', false]] as const)(
  'returns only the selected one-time tool decision and preserves other ticket questions (%s)', async (optionId, approved) => {
    const { repo, engine, host, ref, call, ticket } = fixture()
    const controller = new AbortController()
    const pending = requestToolApproval(host, ref, call, controller.signal, () => true)
    await vi.waitFor(() => expect(pendingAttentions(repo.tickets.get(ticket.id)!)).toHaveLength(2))
    const approval = pendingAttentions(repo.tickets.get(ticket.id)!).find(item => item.key?.startsWith('approval_'))!
    const answer: Trigger = { ...origin, id: `answer-${optionId}`, text: '人类选择', meta: {} }
    const result = engine.answerAttention({ ticketId: ticket.id, attentionId: approval.id, assignmentId: 'assignment-1', optionId,
      trigger: answer })
    expect(result.status).toBe('accepted')
    await expect(pending).resolves.toBe(approved)
    expect(pendingAttentions(repo.tickets.get(ticket.id)!)).toMatchObject([{ key: 'existing', question: '是否同时更新文档？' }])
  },
)

it('does not approve a mismatched or rejected interaction option', async () => {
  const { repo, engine, host, ref, call, ticket } = fixture()
  const controller = new AbortController()
  let current = true
  const pending = requestToolApproval(host, ref, call, controller.signal, () => current)
  await vi.waitFor(() => expect(pendingAttentions(repo.tickets.get(ticket.id)!)).toHaveLength(2))
  const approval = pendingAttentions(repo.tickets.get(ticket.id)!).find(item => item.key?.startsWith('approval_'))!
  const answer: Trigger = { ...origin, id: 'answer-invalid', text: '未知选项', meta: {} }
  expect(engine.answerAttention({ ticketId: ticket.id, attentionId: approval.id, assignmentId: 'assignment-1', optionId: 'always', trigger: answer }).status)
    .toBe('forbidden')
  current = false
  await expect(pending).resolves.toBe(false)
})
