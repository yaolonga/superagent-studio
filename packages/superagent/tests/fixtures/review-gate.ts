import { Engine, MemoryRepositories } from '@superagent-studio/core'
import type { Assessor, Executor, Outbox, Policy, SourceScope, Trigger } from '@superagent-studio/core'

export function setup(reviewGate = true, acceptanceCriteria?: string[]) {
  const repo = new MemoryRepositories()
  const delivered: string[] = []
  const started: string[] = []
  const sent: string[] = []
  const executor: Executor = {
    start(_ticket, assignment) { started.push(assignment.id) },
    deliver(ticket) { delivered.push(ticket.id) },
    stop() {},
  }
  const assessor: Assessor = { request() {} }
  const outbox: Outbox = {
    send(msg) { sent.push(msg.id) },
    status(id) { return sent.includes(id) ? 'pending' : undefined },
    withdraw() {},
  }
  const scope: SourceScope = { scope: () => ({ listened: true, observed: false }) }
  const policy = (): Policy => ({
    version: 'v1',
    paused: false,
    evalTimeoutMs: 60_000,
    reviewGate,
    gate: () => ({
      admissible: true,
      strength: 'explicit',
      basis: { source: 'github', via: 'addressed', addressed: 'mention' },
    }),
    revalidate: () => true,
    admitsInferred: () => true,
  })
  let tick = 0
  const engine = new Engine({
    repo,
    scope,
    policy,
    assessor,
    executor,
    outbox,
    now: () => new Date(Date.parse('2026-12-01T00:00:00Z') + ++tick * 1000).toISOString(),
  })

  const trigger: Trigger = {
    id: 't1',
    source: 'github',
    threads: [{ source: 'github', id: '1' }],
    actor: { source: 'github', id: 'alice' },
    human: true,
    addressed: 'mention',
    at: '2026-12-01T00:00:00Z',
    text: '@bot fix bug',
    channel: { source: 'github', thread: 'github:1', address: { number: '1' } },
    meta: {},
  }
  engine.receive(trigger)
  engine.evaluateDue()
  const decision = engine.decide('t1', {
    kind: 'accept',
    title: 'Fix bug',
    scope: 'Fix the login bug',
    reason: 'explicit request',
    name: 'fix-bug', acceptanceCriteria,
  })
  const ticketId = decision.ticketId!
  const ticket = repo.tickets.get(ticketId)!
  engine.assignmentStarted(ticketId, ticket.assignments[0]!.id)
  const current = () => repo.tickets.get(ticketId)!
  const followUp = (id: string, read = true, overrides: Partial<Trigger> = {}) => {
    engine.receive({ ...trigger, id, text: 'one more change', ...overrides })
    const assignmentId = current().assignments.at(-1)!.id
    const inputId = current().inputs.at(-1)!.id
    engine.inputsDelivered(ticketId, assignmentId, [inputId])
    if (read) engine.inputsRead(ticketId, [inputId], undefined, { assignmentId, turnId: `turn-${id}` })
    return { assignmentId, inputId }
  }
  return { engine, repo, ticketId, delivered, started, sent, current, followUp }
}
