import { describe, expect, it, vi } from 'vitest'
import type { Ticket } from '@superagent-studio/core'
import { SettingsSchema } from '../src/policy.ts'
import { ExecutionService } from '../src/execution/application/execution-service.ts'
import { RouteInventory } from '../src/execution/application/route-inventory.ts'
import { cliCapabilities } from './fixtures/provider-probe.ts'
import type { RemoteNodeRecord } from '@superagent-studio/contracts/remote-protocol'
import { selectTicketExecutionRoute, planDispatch } from '../src/execution/application/route-policy.ts'
import { DefaultTargetResolver } from '../src/execution/application/target-resolver.ts'
import type { ExecutionDriver } from '@superagent-studio/contracts'
import type { AssessmentOutcome, Assignment } from '@superagent-studio/core'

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

function routingFixture() {
  const strategy = { kind: 'natural-language', instruction: 'Handle frontend UI work.' }
  const settings = SettingsSchema.parse({
    eval: { model: { provider: 'test', model: 'evaluator' } },
    executor: { codex: { model: 'profile-model' }, routing: {
      targets: [
        { id: 'fallback', kind: 'embedded-dsh' },
        { id: 'local', kind: 'hosted-agent', providerId: 'codex', nodeId: 'self', strategy },
        ...['win', 'linux', 'offline'].map(nodeId => ({ id: nodeId, kind: 'hosted-agent', providerId: 'gemini', nodeId, strategy })),
        { id: 'claude', kind: 'hosted-agent', providerId: 'claude-code', nodeId: 'win', strategy },
      ], defaultTargetId: 'fallback',
    } },
  })
  const node = (nodeId: string): RemoteNodeRecord => ({
    nodeId, hostname: `${nodeId}-01`, nodeIncarnation: 'private-host', platform: nodeId, arch: 'x64', agentHostVersion: '1',
    status: 'online', connectedAt: '', lastSeenAt: '', activeAttempts: [], runningCount: nodeId === 'win' ? 4 : undefined,
    providers: ['gemini', 'claude-code'].map(providerId => ({
      providerId, adapterVersion: '1', defaultModel: 'node-model', binaryPath: '/private-path',
      probe: { runtimeId: 'private-runtime', state: 'available', authentication: 'unknown', adapterVersion: '1',
        configDigest: 'private-config', capabilities: { ...cliCapabilities(providerId)! }, checkedAt: '' },
    })),
  })
  const win = node('win')
  const nodes = new Map([['win', win], ['linux', node('linux')]])
  const host: ConstructorParameters<typeof RouteInventory>[0] = {
    providers: [{ id: 'codex', title: 'Local Coding Agent' }, { id: 'gemini', title: 'Gemini CLI' }, { id: 'claude-code', title: 'Claude Code' }]
      .map(({ id, title }) => ({ id, title, adapterVersion: '1', configSchemaVersion: 1,
      configSchema: {}, connections: [id === 'gemini' ? 'acp' : 'exec-jsonl'], capabilities: cliCapabilities(id) })),
    refreshLocal: vi.fn(async () => {}), local: () => ({ state: 'available', authentication: 'known-valid', defaultModel: 'cli-model' }),
    liveNode: id => nodes.get(id), runningNodes: () => ['win', 'self', 'self'], hasImages: () => false,
  }
  const task = { title: 'Build UI', scope: 'Create a panel', strength: 'explicit' as const, request: 'Add a card', channels: ticket().channels, requireImages: false }
  const inventory = new RouteInventory(host)
  const stream = vi.fn(async function* (request: { messages: { content: { text: string }[] }[] }) {
    yield { type: 'text-delta', text: '{"targetId":"win"}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const currentSelection = vi.fn<() => unknown>()
  const context = { llm: { stream }, get: (name: string) => name === 'agentDefaultModel' ? { currentSelection } : undefined }
  const decide = (signal?: AbortSignal) => planDispatch(context as never, settings, task, inventory, signal)
  return { decide, settings, task, nodes, win, host, inventory, stream, currentSelection }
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

  it('defaults to a DSH-only routing table and changes only future tickets when a remote default is saved', () => {
    let settings = SettingsSchema.parse({})
    const embedded = driver('embedded-dsh')
    const hosted = driver('hosted-agent')
    const service = new ExecutionService({ embedded: embedded.value, hosted: hosted.value, settings: () => settings })
    const first = service.prepare(ticket(), accepted)
    expect(first.executionRoute).toMatchObject({ targetId: 'builtin-dsh', kind: 'embedded-dsh', selectedBy: 'default' })
    settings = routingSettings()
    settings.executor.routing.defaultTargetId = 'claude-remote'
    settings.executor.routing.rules = []
    const second = service.prepare({ ...ticket(), id: 'ticket-2' }, accepted)
    expect(service.kind).toBe('hosted-agent')
    expect(second.executionRoute).toMatchObject({ targetId: 'claude-remote', kind: 'hosted-agent', nodeId: 'linux-1', selectedBy: 'default' })
    const assignment = { id: 'pending', state: 'pending', createdAt: first.createdAt } as Assignment
    service.start(first, assignment)
    settings = SettingsSchema.parse({})
    service.start(second, assignment)
    expect(embedded.start).toHaveBeenCalledExactlyOnceWith(first, assignment)
    expect(hosted.start).toHaveBeenCalledExactlyOnceWith(second, assignment)
  })

  it('rejects ambiguous priorities and dangling target references at configuration parse time', () => {
    const base = routingSettings()
    const config = base.executor.routing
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
    const settings = routingSettings()
    const current = ticket(['dingtalk'])
    current.executionRoute = selectTicketExecutionRoute(current, settings)
    const resolver = new DefaultTargetResolver({ registry: { list: () => [
      { id: 'codex', title: 'Codex', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: [] },
      { id: 'claude-code', title: 'Claude Code', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: [] },
    ] } })
    const result = resolver.resolve({
      settings,
      ticket: current,
      promptRevision: '1',
      promptDigest: 'prompt',
      skillsDigest: 'skills',
    })
    expect(result).toMatchObject({ ok: true, plan: { target: {
      id: 'claude-remote', placement: 'remote', nodeId: 'linux-1', providerId: 'claude-code', runtimeId: 'remote-claude-code',
    } } })
  })

  it('distinguishes the same CLI on two hosts, keeping only routing metadata and preserving the chosen strategy', async () => {
    const { decide, settings, inventory, stream, win } = routingFixture()
    win.providers[1]!.probe.authentication = 'required'
    const decision = await decide()
    const text = stream.mock.calls[0]![0].messages[0]!.content[0]!.text
    expect(text).not.toContain('private-')
    expect(JSON.parse(text).targets).toMatchObject([
      { id: 'local', agent: 'Local Coding Agent', model: 'profile-model', profileRunningOnNode: 2, authentication: 'known-valid' },
      { id: 'win', agent: 'Gemini CLI', nodeName: 'win-01', nodeRunning: 4, profileRunningOnNode: 1,
        model: 'node-model', health: 'online', capabilities: { images: [], toolBridges: ['mcp'] } },
      { id: 'linux', agent: 'Gemini CLI', nodeRunning: null, profileRunningOnNode: 0 },
    ])
    const route = selectTicketExecutionRoute(ticket(), settings, decision, inventory)
    expect(route.trace).toMatchObject({ sources: ['github'], strength: 'explicit', requireImages: false,
      assessor: { source: 'configured', model: 'evaluator' }, elapsedMs: expect.any(Number), candidates: [
        { targetId: 'local' }, { targetId: 'win' }, { targetId: 'linux' },
        { targetId: 'offline', excluded: 'offline' }, { targetId: 'claude', excluded: 'login' },
      ] })
    expect(JSON.stringify(route.trace)).not.toMatch(/private-|Add a card|Build UI|Create a panel/)
    expect(route).toMatchObject({ targetId: 'win', providerId: 'gemini', selectedBy: 'policy', nodeName: 'win-01',
      strategyInstruction: 'Handle frontend UI work.', model: 'node-model', connection: 'acp' })
    settings.executor.allowInternalSubagents = false
    expect(selectTicketExecutionRoute(ticket(), settings, decision, inventory)).toMatchObject({
      targetId: 'fallback', selectedBy: 'default', fallbackReason: 'policy-changed',
    })
    expect(selectTicketExecutionRoute({ ...ticket(), executionRoute: route }, settings)).toBe(route)
  })

  it('uses the live DSH default for each new dispatch without changing the worker model or the saved policy', async () => {
    const { decide, settings, inventory, stream, currentSelection } = routingFixture()
    settings.eval.model = null
    const first = { provider: 'host', model: 'default-a', reasoningEffort: 'high' }
    const next = { provider: 'another-host', model: 'default-b' }
    currentSelection.mockReturnValueOnce(first).mockReturnValueOnce(next)
    stream.mockImplementationOnce(async function* () {
      yield { type: 'text-delta', text: '{"targetId":"claude"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const route = selectTicketExecutionRoute(ticket(), settings, await decide(), inventory)
    expect(stream.mock.calls[0]![0]).toMatchObject(first)
    expect(route).toMatchObject({ selectedBy: 'policy', providerId: 'claude-code', nodeId: 'win', model: 'node-model' })
    await expect(decide()).resolves.toMatchObject({ targetId: 'win' })
    expect(stream.mock.calls[1]![0]).toMatchObject(next)
    expect(stream.mock.calls[1]![0]).not.toHaveProperty('reasoningEffort')
    expect(settings.eval.model).toBeNull()
  })

  it('uses an explicit assessor model without consulting the instance default', async () => {
    const { decide, settings, stream, currentSelection } = routingFixture()
    await expect(decide()).resolves.toMatchObject({ targetId: 'win' })
    expect(stream.mock.calls[0]![0]).toMatchObject(settings.eval.model!)
    expect(currentSelection).not.toHaveBeenCalled()
  })

  it('falls back without probing or evaluating when the default is missing, invalid or unreadable', async () => {
    const { decide, settings, stream, host, currentSelection } = routingFixture()
    settings.eval.model = null
    currentSelection.mockReturnValueOnce(undefined).mockReturnValueOnce({ provider: 'host', model: '  ' })
      .mockImplementationOnce(() => { throw new Error('unavailable') })
    for (let i = 0; i < 3; i++) {
      await expect(decide()).resolves.toMatchObject({ targetId: 'fallback', fallbackReason: 'no-model' })
    }
    expect(host.refreshLocal).not.toHaveBeenCalled()
    expect(stream).not.toHaveBeenCalled()
  })

  it('skips discovery for fixed rules and excludes incompatible agents before asking the model', async () => {
    const { decide, settings, task, host, stream, win, currentSelection } = routingFixture()
    currentSelection.mockReturnValue(settings.eval.model)
    settings.eval.model = null
    const rules = settings.executor.routing.rules
    rules.push({ id: 'fixed', priority: 1, targetId: 'fallback', match: { sources: ['github'] } })
    const fixed = await decide()
    expect(selectTicketExecutionRoute(ticket(), settings, fixed)).toMatchObject({ selectedBy: 'rule', trace: { candidates: [] } })
    expect(fixed.trace).not.toHaveProperty('modelMs')
    expect(currentSelection).not.toHaveBeenCalled()
    expect(host.refreshLocal).not.toHaveBeenCalled()
    rules.pop()
    task.requireImages = true
    settings.executor.allowInternalSubagents = false
    await expect(decide()).resolves.toMatchObject({ fallbackReason: 'invalid-target', trace: { candidates: expect.arrayContaining([
      expect.objectContaining({ targetId: 'local', excluded: 'restricted' }), expect.objectContaining({ targetId: 'win', excluded: 'restricted' }),
    ]) } })
    expect(JSON.parse(stream.mock.calls[0]![0].messages[0]!.content[0]!.text).targets).toMatchObject([{ id: 'claude' }])
    win.providers[1]!.probe.capabilities.images = []
    await expect(decide()).resolves.toMatchObject({ fallbackReason: 'no-candidates', trace: { candidates: expect.arrayContaining([
      expect.objectContaining({ targetId: 'claude', excluded: 'images' }),
    ]) } })
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['{"targetId":null}', 'no-match'], ['{"targetId":"offline"}', 'invalid-target'],
    ['{"targetId":"win","command":"unexpected"}', 'invalid-output'], ['invalid', 'invalid-output'],
    ['{"targetId":"win"}', 'target-unavailable'],
  ])('uses only the declared default when evaluation returns %s and the host disconnects', async (text, fallbackReason) => {
    const { decide, stream, settings, nodes } = routingFixture()
    stream.mockImplementationOnce(async function* () {
      nodes.delete('win')
      yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    expect(selectTicketExecutionRoute(ticket(), settings, await decide())).toMatchObject({
      targetId: 'fallback', selectedBy: 'default', fallbackReason,
    })
  })

  it.each([['max-tokens', 'output-truncated'], ['error', 'model-unavailable'], ['aborted', 'model-unavailable'],
    ['error', 'model-access-denied', 401], ['error', 'model-rate-limited', 429], ['tool-calls', 'invalid-output']] as const)(
    'records %s as %s without trusting partial JSON or exposing errors', async (kind, fallbackReason, status?: number) => {
      const { decide, stream } = routingFixture()
      stream.mockImplementationOnce(async function* () {
        yield { type: 'text-delta', text: '{"targetId":"win"}' }
        yield { type: 'finish', reason: { kind, failure: { message: 'private-error', status } } }
      })
      const result = await decide()
      expect(result).toMatchObject({ targetId: 'fallback', fallbackReason })
      expect(JSON.stringify(result)).not.toContain('private-error')
    })

  it('excludes a failed local probe and records a selected node lost during evaluation', async () => {
    const { decide, host, stream, nodes } = routingFixture()
    host.refreshLocal = async () => { throw new Error('private-probe-error') }
    stream.mockImplementationOnce(async function* () {
      nodes.delete('win')
      yield { type: 'text-delta', text: '{"targetId":"win"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const result = await decide()
    expect(result).toMatchObject({ fallbackReason: 'target-unavailable', trace: { candidates: expect.arrayContaining([
      expect.objectContaining({ targetId: 'local', excluded: 'probe-failed' }), expect.objectContaining({ targetId: 'win', lost: 'offline' }),
    ]) } })
    expect(JSON.stringify(result)).not.toContain('private-probe-error')
  })

  it('bounds local discovery without losing healthy peers and propagates caller cancellation', async () => {
    vi.useFakeTimers()
    try {
      const { decide, host, stream, nodes } = routingFixture()
      host.refreshLocal = () => new Promise(() => {})
      const pending = decide()
      await vi.advanceTimersByTimeAsync(3000)
      await expect(pending).resolves.toMatchObject({ targetId: 'win', trace: { candidates: expect.arrayContaining([
        expect.objectContaining({ targetId: 'local', excluded: 'probe-timeout' }),
      ]) } })
      expect(JSON.parse(stream.mock.calls[0]![0].messages[0]!.content[0]!.text).targets.map((item: { id: string }) => item.id)).not.toContain('local')
      nodes.clear()
      const alone = decide()
      await vi.advanceTimersByTimeAsync(3000)
      await expect(alone).resolves.toMatchObject({ fallbackReason: 'probe-timeout' })
      const controller = new AbortController()
      const cancelled = decide(controller.signal)
      controller.abort(new Error('cancelled intake'))
      await expect(cancelled).rejects.toThrow('cancelled intake')
      expect(stream).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('bounds a non-cooperative selector including the time spent in discovery', async () => {
    vi.useFakeTimers()
    try {
      const { decide, host, stream } = routingFixture()
      host.refreshLocal = () => new Promise(() => {})
      stream.mockImplementationOnce(async function* () { await new Promise(() => {}) })
      const pending = decide()
      await vi.advanceTimersByTimeAsync(20_000)
      await expect(pending).resolves.toMatchObject({ fallbackReason: 'evaluation-timeout', trace: { elapsedMs: 20_000, modelMs: 17_000 } })
    } finally { vi.useRealTimers() }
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
