import { describe, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { ExecutionService } from '../src/execution/application/execution-service.ts'
import { selectTicketExecutionRoute, routeNaturalLanguageTarget } from '../src/execution/application/route-policy.ts'
import { DefaultTargetResolver } from '../src/execution/application/target-resolver.ts'
import type { ExecutionDriver } from '../src/execution/contracts/index.ts'
import type { AssessmentOutcome, Assignment } from '../src/core/index.ts'

const accepted = { kind: 'accept', title: 'Fix the issue', scope: 'one change', reason: 'explicit request' } as const

function ticket(channels: string[] = ['github']): Ticket {
  return {
    id: 'ticket-1', title: 'Fix the issue', decisionId: 'decision-1',
    mandate: { strength: 'explicit', policyVersion: 'policy-1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'github', id: 'user-1' }, scope: 'one change' },
    channels: channels.map(source => ({ source, thread: 'thread-1', address: {} })),
    assignments: [], inputs: [], undelivered: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] },
  }
}

function routingSettings() {
  return SettingsSchema.parse({ executor: { routing: {
    targets: [
      { id: 'dsh', kind: 'embedded-dsh' },
      { id: 'codex-local', kind: 'hosted-agent', providerId: 'codex', nodeId: 'self' },
      { id: 'claude-remote', kind: 'hosted-agent', providerId: 'claude-code', nodeId: 'linux-1' },
    ],
    defaultTargetId: 'dsh',
    rules: [
      { id: 'remote-linux', priority: 100, match: { sources: ['dingtalk'] }, targetId: 'claude-remote' },
      { id: 'explicit-github', priority: 50, match: { sources: ['github'], mandateStrength: 'explicit' }, targetId: 'codex-local' },
    ],
  } } })
}

function driver(kind: 'embedded-dsh' | 'hosted-agent') {
  const prepare = vi.fn((value: Ticket) => value)
  const start = vi.fn()
  const base = {
    kind,
    reader: {
      inspect: vi.fn(async () => ({ execution: { kind: 'embedded-dsh' as const, sessionId: 'worker' } })),
      readTranscript: vi.fn(async () => ({ entries: [] })),
      readPromptBindings: vi.fn(async () => []),
      readPromptVersion: vi.fn(async () => ({ revision: '1', body: {} })),
    },
    prepare,
    start,
    deliver: vi.fn(),
    stop: vi.fn(),
    install: vi.fn(),
    resume: vi.fn(),
    activeCount: vi.fn(() => 0),
    shutdown: vi.fn(async () => {}),
    dispose: vi.fn(),
  }
  return { value: base as unknown as ExecutionDriver<Ticket, Assignment, Extract<AssessmentOutcome, { kind: 'accept' }>>, prepare, start }
}

describe('executor routing policy', () => {
  it('uses the highest-priority matching rule and persists a target snapshot on the Ticket', () => {
    const settings = routingSettings()
    const selected = selectTicketExecutionRoute(ticket(), settings)
    expect(selected).toMatchObject({ targetId: 'codex-local', kind: 'hosted-agent', providerId: 'codex', selectedBy: 'rule', ruleId: 'explicit-github' })
    expect(selectTicketExecutionRoute({ ...ticket(), executionRoute: selected }, SettingsSchema.parse({}))).toBe(selected)
  })

  it('uses the declared default if no rule matches and supports different sources independently', () => {
    const settings = routingSettings()
    expect(selectTicketExecutionRoute(ticket(['feishu']), settings)).toMatchObject({ targetId: 'dsh', selectedBy: 'default' })
    expect(selectTicketExecutionRoute(ticket(['dingtalk']), settings)).toMatchObject({
      targetId: 'claude-remote', kind: 'hosted-agent', providerId: 'claude-code', nodeId: 'linux-1', ruleId: 'remote-linux',
    })
  })

  it('maps legacy single-driver settings without enabling a route table', () => {
    const settings = SettingsSchema.parse({ executor: { driver: 'claude-code', nodeId: 'linux-1' } })
    expect(selectTicketExecutionRoute(ticket(), settings)).toMatchObject({
      targetId: 'remote-claude-code', kind: 'hosted-agent', providerId: 'claude-code', nodeId: 'linux-1', selectedBy: 'legacy',
    })
  })

  it('rejects ambiguous priorities and dangling target references at configuration parse time', () => {
    const base = routingSettings()
    const config = base.executor.routing!
    const first = config.rules[0]!
    const second = config.rules[1]!
    expect(() => SettingsSchema.parse({ executor: { routing: { ...config, rules: [
      first, { ...second, priority: first.priority },
    ] } } })).toThrow(/Duplicate route priority/)
    expect(() => SettingsSchema.parse({ executor: { routing: { ...config, rules: [
      { ...first, targetId: 'missing' },
    ] } } })).toThrow(/Unknown route target/)
  })

  it('selects the configured driver once at prepare and keeps that driver for start', () => {
    const embedded = driver('embedded-dsh')
    const hosted = driver('hosted-agent')
    const service = new ExecutionService({
      embedded: embedded.value,
      hosted: hosted.value,
      settings: routingSettings,
    })
    const routed = service.prepare(ticket(), accepted)
    const assignment = { id: 'assignment-1', state: 'pending', createdAt: '2026-01-01T00:00:00.000Z' } as Assignment
    service.start(routed, assignment)
    expect(routed.executionRoute).toMatchObject({ targetId: 'codex-local', kind: 'hosted-agent' })
    expect(hosted.prepare).toHaveBeenCalledWith(routed, accepted)
    expect(hosted.start).toHaveBeenCalledWith(routed, assignment)
    expect(embedded.start).not.toHaveBeenCalled()
  })

  it('resolves the provider and node from the Ticket route instead of the Profile default', () => {
    const settings = SettingsSchema.parse({ executor: { driver: 'codex', nodeId: 'self' } })
    const resolver = new DefaultTargetResolver({ registry: { list: () => [
      { id: 'codex', title: 'Codex', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: [] },
      { id: 'claude-code', title: 'Claude Code', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: [] },
    ] } })
    const result = resolver.resolve({
      settings,
      ticket: ticket(),
      promptRevision: '1',
      promptDigest: 'prompt',
      skillsDigest: 'skills',
      targetOverride: { id: 'claude-remote', providerId: 'claude-code', nodeId: 'linux-1' },
    })
    expect(result).toMatchObject({ ok: true, plan: { target: {
      id: 'claude-remote', placement: 'remote', nodeId: 'linux-1', providerId: 'claude-code', runtimeId: 'remote-claude-code',
    } } })
  })

  it('routes by natural-language executor policies and falls back safely when model routing is unavailable', async () => {
    const settings = SettingsSchema.parse({
      eval: { model: { provider: 'deepseek', model: 'deepseek-chat' } },
      executor: { routing: {
        targets: [
          { id: 'fallback', kind: 'embedded-dsh' },
          { id: 'frontend', kind: 'hosted-agent', providerId: 'codex', nodeId: 'self',
            strategy: { kind: 'natural-language', instruction: 'Handle frontend UI work.' } },
        ],
        defaultTargetId: 'fallback', rules: [],
      } },
    })
    const modelContext = { llm: { stream: vi.fn(() => (async function* () {
      yield { type: 'text-delta' as const, index: 0, text: '{"targetId":"frontend"}' }
    })()) } } as never
    const selected = await routeNaturalLanguageTarget(modelContext, settings, 'Build UI', 'Create a panel', 'Add a card')
    expect(selected).toBe('frontend')
    expect(selectTicketExecutionRoute(ticket(), settings, selected)).toMatchObject({
      targetId: 'frontend', providerId: 'codex', selectedBy: 'policy',
    })
    const unavailable = { llm: { stream: () => { throw new Error('offline') } } } as never
    await expect(routeNaturalLanguageTarget(unavailable, settings, 'Build UI', 'Create a panel', 'Add a card')).resolves.toBe('fallback')
  })

  it('delivers a subscribed follow-up through the persisted Ticket target after a service restart', () => {
    const embedded = driver('embedded-dsh')
    const hosted = driver('hosted-agent')
    const persistedRoute = selectTicketExecutionRoute(ticket(), routingSettings())
    const service = new ExecutionService({
      embedded: embedded.value,
      hosted: hosted.value,
      settings: () => SettingsSchema.parse({}),
      routeOfTicket: () => persistedRoute,
    })
    const currentTicket = ticket()
    const assignment = { id: 'assignment-1', state: 'running', createdAt: '2026-01-01T00:00:00.000Z' } as Assignment
    service.deliver(currentTicket, assignment)
    expect(hosted.value.deliver).toHaveBeenCalledWith(currentTicket, assignment)
    expect(embedded.value.deliver).not.toHaveBeenCalled()
  })
})
