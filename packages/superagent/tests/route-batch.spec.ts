import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { key, type Trigger } from '@superagent-studio/core'
import { deferred, waitUntil } from './fixtures/async.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let host: Host
beforeEach(async () => {
  host = await startRuntime()
  const settings = host.runtime.store.settings()
  settings.eval.model = { provider: 'fixture', model: 'selector' }
  settings.executor.routing = {
    schemaVersion: 1, defaultTargetId: 'editor', rules: [], targets: [
      { id: 'editor', kind: 'embedded-dsh', strategy: { kind: 'natural-language', instruction: 'Edit copy' } },
    ],
  }
  host.runtime.store.saveSettings(settings)
})
afterEach(async () => { await host.stop() })

async function candidates(...triggers: Trigger[]) {
  for (const trigger of triggers) host.runtime.engine.receive(trigger)
  await host.runtime.pump()
  await host.runtime.idle()
}

function selector(hold: (title: string) => boolean) {
  const gate = deferred()
  const calls: string[] = []
  Object.assign(host.ctx.llm, {
    async *stream(request: { messages: { content: { text: string }[] }[] }) {
      const { title } = JSON.parse(request.messages[0]!.content[0]!.text).task
      calls.push(title)
      if (hold(title)) await gate.promise
      yield { type: 'text-delta', text: '{"targetId":"editor"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  return { gate, calls }
}

const accept = (trigger: Trigger) => ({ kind: 'accept', trigger_id: trigger.id, title: trigger.text,
  worktree_name: 'update-copy', acknowledgement: '收到，修改文案。' })
const assess = (trigger: Trigger) => ({ trigger_id: trigger.id, title: trigger.text, decision: 'accept', worktree_name: 'update-copy',
  scope: '副标题', reason: '明确的文案要求', intent_evidence: trigger.text, acknowledgement: '收到，修改副标题。',
  direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: trigger.text },
  rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'wording' }, { rule_id: 'visual', matched: false, reason: 'no style change' }] })
const submit = (name: string, args: unknown, signal = new AbortController().signal) =>
  host.tools.get(host.runtime.masterId)!.get(name)!.execute(args, { signal })
const ticketFor = (trigger: Trigger) => host.runtime.store.tickets.list().find(ticket => ticket.origin.triggerIds.includes(trigger.id))

it('lets a fast direct decision launch without moving a slower direct request into a new Eval', async () => {
  const slow = feishu('1', '补充标题'), fast = feishu('2', '补充页脚')
  host.runtime.engine.receive(slow)
  host.runtime.engine.receive(fast)
  const { gate } = selector(title => title === slow.text)
  const pending = submit('orchestrator_route', { decisions: [accept(slow), accept(fast)] })
  try {
    await waitUntil(() => ticketFor(fast)?.assignments[0]?.state === 'running')
    expect(host.runtime.engine.candidate(slow.id)).toBeUndefined()
  } finally { gate.resolve() }
  await expect(pending).resolves.toMatchObject({ results: [
    { trigger_id: slow.id, decision: 'accept' }, { trigger_id: fast.id, decision: 'accept' },
  ] })
})

it('launches independent work past a slow Eval, its replays and an attach targeting its future ticket', async () => {
  const slow = feishu('1', '修改页眉'), sibling = feishu('2', '使用新标题', { root_id: 'om_1' })
  const attach = feishu('3', '补充来源'), fast = feishu('4', '修改页脚'), related = feishu('5', '谢谢')
  sibling.threads.push(related.threads[0]!)
  await candidates(slow, sibling, attach, related, fast)
  const id = key('ticket', host.runtime.engine.candidate(slow.id)!.evalId)
  const { calls, gate } = selector(title => title === slow.text)
  const pending = submit('orchestrator_route', { decisions: [
    accept(slow), accept(sibling), accept(slow), { kind: 'ignore', trigger_id: sibling.id, reason: 'duplicate' },
    { kind: 'attach', ticket_id: id, trigger_id: attach.id }, { kind: 'ignore', trigger_id: related.id, reason: 'thanks' }, accept(fast),
  ] })
  try {
    await waitUntil(() => ticketFor(fast)?.assignments[0]?.state === 'running')
    expect(ticketFor(slow)).toBeUndefined()
    expect(host.runtime.engine.candidate(attach.id)).toBeDefined()
    expect(host.runtime.engine.candidate(related.id)).toBeDefined()
    expect(calls).toEqual([slow.text, fast.text])
  } finally { gate.resolve() }
  await expect(pending).resolves.toMatchObject({ results: [
    { trigger_id: slow.id, ticket: { ticket_id: id, title: slow.text } },
    { trigger_id: sibling.id, ticket: { ticket_id: id }, reason: expect.stringContaining('Already accepted') },
    { trigger_id: slow.id, ticket: { ticket_id: id }, reason: expect.stringContaining('Already accepted') },
    { trigger_id: sibling.id, refused: expect.stringContaining('Decided in this call') },
    { trigger_id: attach.id, ticket: { ticket_id: id } }, { trigger_id: related.id, decision: 'ignore' },
    { trigger_id: fast.id, decision: 'accept' },
  ] })
  expect(calls).toHaveLength(2)
  expect(host.runtime.store.tickets.get(id)?.inputs).toContainEqual(expect.objectContaining({ triggerId: attach.id }))
})

it('assesses independent candidates concurrently and reports a malformed assessment in its own position', async () => {
  const slow = feishu('1', '改成“浏览网页”', { mentions: [] }), fast = feishu('2', '改成“查看详情”', { mentions: [] })
  await candidates(slow, fast)
  const { gate } = selector(title => title === slow.text)
  const pending = submit('orchestrator_eval_decide', { decisions: [assess(slow), { trigger_id: 'invalid' }, assess(fast)] })
  try {
    await waitUntil(() => ticketFor(fast)?.assignments[0]?.state === 'running')
    expect(ticketFor(slow)).toBeUndefined()
  } finally { gate.resolve() }
  await expect(pending).resolves.toMatchObject({ results: [
    { trigger_id: slow.id, decision: 'accept' }, { trigger_id: 'invalid', refused: expect.any(String) },
    { trigger_id: fast.id, decision: 'accept' },
  ] })
  expect(ticketFor(slow)?.executionRoute?.trace).toMatchObject({ queueMs: expect.any(Number), modelMs: expect.any(Number), elapsedMs: expect.any(Number) })
})

it('shares four slots with single assessments, cancels queued and running calls and releases their capacity', async () => {
  const blocked = ['1', '2', '3', '4'].map(id => feishu(id, '更新文案' + id))
  const skipped = feishu('5', '取消'), pending = feishu('6', '改成“详情”', { mentions: [] })
  await candidates(...blocked, skipped, pending)
  const { calls, gate } = selector(title => title !== pending.text)
  const cancel = new AbortController()
  const running = submit('orchestrator_route', { decisions: [...blocked.map(accept), accept(skipped)] }, cancel.signal)
  const assessment = submit('orchestrator_eval_decide', assess(pending))
  try {
    await waitUntil(() => calls.length >= 4)
    expect(calls).toEqual(blocked.map(trigger => trigger.text))
    cancel.abort(new Error('cancel route batch'))
    await expect(running).rejects.toThrow('cancel route batch')
    await expect(assessment).resolves.toMatchObject({ decision: 'accept' })
  } finally { gate.resolve() }
  expect(calls).toEqual([...blocked.map(trigger => trigger.text), pending.text])
  expect(ticketFor(pending)?.executionRoute?.trace?.queueMs).toBeGreaterThan(0)
  expect(host.runtime.store.tickets.list()).toHaveLength(1)
  for (const trigger of [...blocked, skipped]) expect(host.runtime.engine.candidate(trigger.id)).toBeDefined()
})

it('refuses a replaced Eval while waiting without submitting stale evidence to the selector', async () => {
  const blocked = ['1', '2', '3', '4'].map(id => feishu(id, '更新文案' + id))
  const waiting = feishu('5', '修改标题')
  await candidates(...blocked, waiting)
  const { calls, gate } = selector(() => true)
  const pending = submit('orchestrator_route', { decisions: [...blocked.map(accept), accept(waiting)] })
  try {
    await waitUntil(() => calls.length >= 4)
    const thread = host.runtime.engine.candidate(waiting.id)!.thread
    thread.evaluating!.deadline = '2000-01-01T00:00:00.000Z'
    host.runtime.store.threads.save(thread)
    host.runtime.engine.receive(feishu('6', '等一下', { root_id: 'om_5' }))
    host.runtime.engine.evaluateDue()
  } finally { gate.resolve() }
  await expect(pending).resolves.toMatchObject({ results: expect.arrayContaining([
    expect.objectContaining({ trigger_id: waiting.id, refused: expect.stringContaining('replaced') }),
  ]) })
  expect(calls).toHaveLength(4)
  expect(ticketFor(waiting)).toBeUndefined()
})
