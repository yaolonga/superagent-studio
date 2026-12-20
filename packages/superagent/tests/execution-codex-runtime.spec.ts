import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodexJsonlDecoder } from '@superagent-studio/agent-host/providers/codex/jsonl'
import { RuntimeStatusCache, type CliRuntimeState } from '@superagent-studio/agent-host/providers/shared/discovery'
import { CODEX_CAPABILITIES, CodexAdapter } from '@superagent-studio/agent-host/providers/codex/adapter'
import { codexHomeOverride, detectCodexAuth, discoverCodexCatalog, discoverCodexRuntime, resolveCodexCandidates } from '@superagent-studio/agent-host/providers/codex/discovery'
import { AgentHost, LocalExecutionGateway } from '@superagent-studio/agent-host/host'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { ControlToolService } from '../src/execution/agent-host/tool-service.ts'
import { startMcpBridge } from '@superagent-studio/agent-host/mcp-bridge'
import { ExecutionService, type AnyExecutionDriver } from '../src/execution/application/execution-service.ts'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import type { Ticket } from '@superagent-studio/core'
import type { AttemptRef, ExecutionCommand, StartSpec, ToolBinding } from '@superagent-studio/contracts/hosted'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codex-runtime-test-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const makeTicket = (id: string, overrides: Partial<Ticket> = {}): Ticket => ({
  id,
  title: `Ticket ${id}`,
  decisionId: 'dec-1',
  mandate: {
    strength: 'explicit',
    policyVersion: 'v1',
    basis: { via: 'addressed', sender: 'alice', addressed: 'mention' },
    actor: { source: 'github', id: 'alice' },
    scope: 'fix bug',
  },
  channels: [],
  assignments: [{ id: `asg-${id}`, state: 'running', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:01Z' }],
  inputs: [],
  undelivered: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  origin: { triggerId: 'trig-1', triggerIds: ['trig-1'] },
  execution: { name: `work-${id}`, directory: dir, assignment: 'Fix issue' },
  ...overrides,
})

const makeSpec = (ticketId: string, threadId?: string): StartSpec => ({
  target: {
    id: 'local-codex',
    placement: 'local',
    nodeId: 'self',
    providerId: 'codex',
    runtimeId: 'local-codex',
    configRevision: 'rev-1',
  },
  effectiveConfigDigest: 'cfg-1',
  workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
  brief: {
    title: 'Fix test',
    assignment: 'Fix bug',
    acceptanceCriteria: ['All green'],
    mandate: { digest: 'm1', policyVersion: 'p1', strength: 'explicit', scope: 'fix' },
    prompt: { revision: '1', digest: 'pd1', content: [{ kind: 'text', text: 'System prompt' }] },
    skills: [],
  },
  requirements: {
    inputMode: 'next-turn',
    resume: 'native-session',
    requireConsumedEvidence: false,
    requireImages: false,
    requireOwnedCancellation: true,
    allowInternalSubagents: true,
  },
  negotiated: CODEX_CAPABILITIES,
  tools: { bindingId: `bind-${ticketId}`, toolNames: ['orchestrator_report'], schemaRevision: 'v1' },
  budget: { maxTurnMs: 30_000 },
  continuity: threadId
    ? { kind: 'resume', conversation: { key: `conv-${ticketId}`, providerId: 'codex', nodeId: 'self', runtimeId: 'local-codex', continuity: 'native-session', nativeThreadId: threadId } }
    : { kind: 'new', conversationKey: `conv-${ticketId}` },
})

const makeRef = (ticketId: string, attemptId: string, fence: number, attemptNumber = fence): AttemptRef => ({
  scope: { profileId: 'default', ticketId, assignmentId: `asg-${ticketId}` },
  runId: `run-${ticketId}`,
  attemptId,
  attemptNumber,
  fence,
})

function writeFakeLauncher(basePath: string, jsFile: string): string {
  if (process.platform === 'win32') {
    const cmdFile = `${basePath}.cmd`
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8')
    return cmdFile
  }
  const shFile = `${basePath}.sh`
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
  chmodSync(shFile, 0o755)
  return shFile
}

function writeFakeCodex(logFile: string, options: { hangForever?: boolean; threadId?: string; exitAfterTurn?: boolean; failExitCode?: number; failStderr?: string } = {}): string {
  const jsFile = join(dir, `fake-codex-${Math.random().toString(36).slice(2)}.mjs`)
  writeFileSync(jsFile, `
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stdin = ${options.hangForever ? "''" : "readFileSync(0, 'utf8')"}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args,
  stdin,
  envKeys: Object.keys(process.env),
  bridgeTokenInEnv: /^[0-9a-f-]{36}$/i.test(process.env.DSH_WORKER_MCP_TOKEN ?? ''),
  bridgeTokenInArgv: Boolean(process.env.DSH_WORKER_MCP_TOKEN && args.some(arg => arg.includes(process.env.DSH_WORKER_MCP_TOKEN))),
  secretLeaked: Boolean(process.env.SKILL_SUPER_SECRET || process.env.HOST_SECRET_ENV),
  dshVar: process.env.DSH_SUPERAGENT_TICKET ?? null,
}) + '\\n')
if (${options.hangForever ? 'true' : 'false'}) {
  const { spawn } = await import('node:child_process')
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  setInterval(() => {}, 1000)
} else if (${options.failExitCode !== undefined ? 'true' : 'false'}) {
  process.stderr.write(${JSON.stringify(options.failStderr ?? '')})
  process.exit(${options.failExitCode ?? 1})
} else {
  const threadId = ${JSON.stringify(options.threadId ?? '11111111-2222-4333-8444-555555555555')}
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\\r\\n')
  process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'it-1', type: 'agent_message', text: 'Done coding without report' } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }) + '\\n')
  process.exit(0)
}
`, 'utf8')
  return writeFakeLauncher(join(dir, `fake-codex-${Math.random().toString(36).slice(2)}`), jsFile)
}

it('keeps the latest requested runtime probe when an older probe finishes last', async () => {
  const probes: Array<(status: { state: CliRuntimeState }) => void> = []
  const cache = new RuntimeStatusCache(() => new Promise<{ state: CliRuntimeState }>(resolve => probes.push(resolve)))
  const first = cache.get()
  const refresh = cache.get(true)
  probes[1]!({ state: 'available' })
  await refresh
  probes[0]!({ state: 'missing' })
  await first
  expect(await cache.get()).toEqual({ state: 'available' })
})

it('decodes split UTF-8, CRLF, malformed JSON noise, oversized lines, and normal events without misclassifying exit 0 as ready', () => {
  const decoder = new CodexJsonlDecoder(120)

  // Split multi-byte UTF-8 ("你好世界") across chunks with CRLF and malformed noise
  const msgLine = Buffer.from(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '修复完成：你好世界' } }) + '\r\n', 'utf8')
  const cut = 22
  const events = [
    ...decoder.push(Buffer.from('{"type":"thread.started","thread_id":"uuid-1234"}\r\nnot-json-noise\n', 'utf8')),
    ...decoder.push(msgLine.subarray(0, cut)),
    ...decoder.push(msgLine.subarray(cut)),
    ...decoder.push(Buffer.from(`{"type":"progress","msg":"${'x'.repeat(200)}"}\n{"type":"unknown.future.event","x":1}\n{"type":"turn.completed"}\n`, 'utf8')),
    ...decoder.flush(),
  ]

  expect(events.some(e => e.kind === 'thread' && e.threadId === 'uuid-1234')).toBe(true)
  expect(events.some(e => e.kind === 'warning' && e.error.code === 'MALFORMED_JSONL')).toBe(true)
  expect(events.some(e => e.kind === 'warning' && e.error.code === 'OVERSIZED_JSONL_LINE')).toBe(true)
  expect(events.some(e => e.kind === 'assistant.text' && e.text.includes('你好世界'))).toBe(true)
  expect(events.some(e => e.kind === 'turn.completed')).toBe(true)

  const toolDecoder = new CodexJsonlDecoder()
  const toolEvents = [
    ...toolDecoder.push(Buffer.from([
      JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git status' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'git status', status: 'completed', exit_code: 0 } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'dsh_worker', tool: 'orchestrator_ack', status: 'completed' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{ kind: 'update', path: 'CHANGELOG.md' }] } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'web_search', query: 'codex exec json' } }),
    ].join('\n') + '\n', 'utf8')),
    ...toolDecoder.flush(),
  ]
  expect(toolEvents.map(e => e.kind === 'progress' ? `${e.nativeKind}:${e.text}` : '')).toEqual([
    'command_execution:Running command: git status',
    'command_execution:Command completed (exit 0): git status',
    'mcp_tool_call:MCP dsh_worker.orchestrator_ack completed',
    'file_change:Files changed: update CHANGELOG.md',
    'web_search:Web search: codex exec json',
  ])
})

it('enforces durable ledger idempotency, stale fence rejection, cancel tombstones, and read-only reconcile 100x', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const registry = new DefaultAgentRegistry()
  const logFile = join(dir, 'codex-invocations.jsonl')
  const fakeCodex = writeFakeCodex(logFile)

  const adapter = new CodexAdapter({
    stateDir: dir,
    toolsForTicket: () => [],
    environmentForTicket: () => ({ DSH_SUPERAGENT_TICKET: 't1' }),
  })
  registry.register(adapter)

  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: {} as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'nonexistent-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })

  const binding: ToolBinding = { bindingId: 'bind-t1', toolNames: ['orchestrator_report'], schemaRevision: 'v1' }
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({
      id,
      nodeId: 'self',
      providerId: 'codex',
      connection: 'exec-jsonl',
      installationRef: fakeCodex,
      configRevision: 'rev-1',
      options: { binary: fakeCodex, model: 'o4-mini', sandbox: 'workspace-write' },
    }),
    resolveBinding: () => binding,
  })
  const gateway = new LocalExecutionGateway(host)

  const nums1 = store.execution.nextAttemptNumbers('t1')
  const ref1 = makeRef('t1', 'att-1', nums1.fence, nums1.attemptNumber)
  store.execution.saveRun({
    runId: ref1.runId,
    scope: ref1.scope,
    target: makeSpec('t1').target,
    createdAt: '2026-01-01T00:00:00Z',
    configDigest: 'rev-1',
  })

  const startCmd: ExecutionCommand = {
    version: 1,
    commandId: 'cmd-start-1',
    ordinal: 1,
    ref: ref1,
    issuedAt: '2026-01-01T00:00:00Z',
    kind: 'start',
    spec: makeSpec('t1'),
    initialTurn: {
      id: 'turn-1',
      mode: 'next-turn',
      inputs: [{ id: 'in-1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'Please fix bug' }] }],
      providedThroughSeq: 1,
    },
  }

  process.env.HOST_SECRET_ENV = 'super-secret-value'
  try {
    const firstReceipt = await gateway.dispatch(startCmd)
    expect(firstReceipt.state).toBe('durably-accepted')

    for (let i = 0; i < 25; i++) {
      const dup = await gateway.dispatch(startCmd)
      expect(dup.state).toBe('durably-accepted')
    }

    const conflict = await gateway.dispatch({ ...startCmd, ordinal: 99 })
    expect(conflict.state).toBe('rejected')
    if (conflict.state === 'rejected') expect(conflict.error.code).toBe('COMMAND_CONFLICT')

    await vi.waitFor(async () => {
      const obs = await gateway.inspect(ref1)
      expect(obs.state).toBe('idle')
    })

    const submitCmd: ExecutionCommand = {
      version: 1,
      commandId: 'cmd-submit-2',
      ordinal: 2,
      ref: ref1,
      issuedAt: '2026-01-01T00:01:00Z',
      kind: 'submit',
      turn: {
        id: 'turn-2',
        mode: 'next-turn',
        inputs: [{ id: 'in-2', ticketSeq: 2, source: 'followup', content: [{ kind: 'text', text: 'Follow up instruction' }] }],
        providedThroughSeq: 2,
      },
    }
    const subReceipt = await gateway.dispatch(submitCmd)
    expect(subReceipt.state).toBe('durably-accepted')

    await vi.waitFor(() => {
      const lines = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(lines).toHaveLength(2)
    })

    const invocations = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(invocations[0].secretLeaked).toBe(false)
    expect(invocations[0].bridgeTokenInEnv).toBe(true)
    expect(invocations[0].bridgeTokenInArgv).toBe(false)
    expect(invocations[0].args.join(' ')).toContain('env_vars=["DSH_WORKER_MCP_URL", "DSH_WORKER_MCP_TOKEN"]')
    expect(invocations[0].dshVar).toBe('t1')
    expect(invocations[0].args).toContain('exec')
    expect(invocations[0].args).toContain('--json')
    expect(invocations[0].args).toContain('approval_policy="never"')
    expect(invocations[0].args).not.toContain('--last')
    expect(invocations[1].args).toContain('resume')
    expect(invocations[1].args).toContain('approval_policy="never"')
    expect(invocations[1].args).toContain('sandbox_mode="workspace-write"')
    expect(invocations[1].args).toContain('11111111-2222-4333-8444-555555555555')
    expect(invocations[1].args).not.toContain('--last')
    expect(invocations[1].stdin.trim().length).toBeGreaterThan(0)

    const numsEmptyResume = store.execution.nextAttemptNumbers('t-empty-resume')
    const refEmptyResume = makeRef('t-empty-resume', 'att-empty-resume', numsEmptyResume.fence, numsEmptyResume.attemptNumber)
    store.execution.saveRun({
      runId: refEmptyResume.runId,
      scope: refEmptyResume.scope,
      target: makeSpec('t-empty-resume').target,
      createdAt: '2026-01-01T00:00:00Z',
      configDigest: 'rev-1',
    })
    const emptyResumeReceipt = await gateway.dispatch({
      version: 1,
      commandId: 'cmd-empty-resume',
      ordinal: 1,
      ref: refEmptyResume,
      issuedAt: '2026-01-01T00:01:30Z',
      kind: 'start',
      spec: makeSpec('t-empty-resume', '22222222-3333-4444-8555-666666666666'),
      initialTurn: { id: 'turn-empty', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
    })
    expect(emptyResumeReceipt.state).toBe('durably-accepted')
    await vi.waitFor(() => {
      const lines = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(lines).toHaveLength(3)
    })
    const afterEmptyResume = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(afterEmptyResume[2].args).toContain('resume')
    expect(afterEmptyResume[2].args).toContain('approval_policy="never"')
    expect(afterEmptyResume[2].stdin.trim()).toContain('Continue working on ticket')

    const nums2 = store.execution.nextAttemptNumbers('t1')
    expect(nums2.fence).toBeGreaterThan(ref1.fence)

    const ref2 = makeRef('t1', 'att-2', nums2.fence, nums2.attemptNumber)
    store.execution.saveAttempt({ ...ref2, nodeIncarnation: 'new-node', createdAt: '2026-01-01T00:02:00Z', adapterVersion: '1', observation: { ref: ref2, nodeIncarnation: 'new-node', state: 'starting', ownedWork: 'unknown', lastEventSeq: 0 } }, undefined)
    const staleReceipt = await gateway.dispatch({ ...startCmd, commandId: 'cmd-stale', ref: ref1 })
    expect(staleReceipt.state).toBe('rejected')
    if (staleReceipt.state === 'rejected') expect(staleReceipt.error.code).toBe('STALE_FENCE')

    const cancelRef = store.execution.getAttempt(ref2.attemptId)!
    const cancelCommand: ExecutionCommand = { version: 1, commandId: 'cmd-cancel-2', ordinal: 1, ref: cancelRef, issuedAt: '2026-01-01T00:02:10Z', kind: 'cancel', reason: 'stop', deadline: '2026-01-01T00:03:00Z' }
    const cancelReceipt = await gateway.dispatch(cancelCommand)
    expect(cancelReceipt.state).toBe('durably-accepted')
    const replayedCancel = host.accept({
      ...cancelCommand, ref: store.execution.getAttempt(ref2.attemptId)!,
      reason: 'Cancelled all active workers', deadline: '2026-01-01T00:04:00Z',
    })
    expect(replayedCancel).toEqual(cancelReceipt)
    expect(store.execution.getCommandRecord(cancelCommand.commandId)?.command).toMatchObject({ kind: 'cancel', reason: 'stop' })
    const wrongAttemptReplay = await gateway.dispatch({ ...cancelCommand, ref: { ...cancelRef, scope: { ...cancelRef.scope, profileId: 'another-profile' } } })
    expect(wrongAttemptReplay).toMatchObject({ state: 'rejected', error: { code: 'COMMAND_CONFLICT' } })
    const postCancel = await gateway.dispatch({ ...submitCmd, commandId: 'cmd-post-cancel', ref: ref2 })
    expect(postCancel.state).toBe('rejected')
    if (postCancel.state === 'rejected') expect(postCancel.error.code).toBe('ATTEMPT_CANCELLED')

    const countRows = () => ({
      runs: (store.db.prepare('SELECT COUNT(*) AS c FROM execution_run').get() as { c: number }).c,
      attempts: (store.db.prepare('SELECT COUNT(*) AS c FROM execution_attempt').get() as { c: number }).c,
      commands: (store.db.prepare('SELECT COUNT(*) AS c FROM execution_command').get() as { c: number }).c,
      events: (store.db.prepare('SELECT COUNT(*) AS c FROM execution_event').get() as { c: number }).c,
    })
    const beforeReconcile = countRows()
    const freshHost = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: fakeCodex, configRevision: 'rev-1', options: { binary: fakeCodex } }),
      resolveBinding: () => binding,
    })
    for (let i = 0; i < 100; i++) {
      const rec = await freshHost.reconcile(ref1)
      expect(['terminal', 'native-resumable']).toContain(rec.disposition)
    }
    expect(countRows()).toEqual(beforeReconcile)
  } finally {
    delete process.env.HOST_SECRET_ENV
    await host.shutdown()
    store.close()
  }
}, 15_000)

it('cancels a running Codex process tree cleanly and blocks spoofed ticket tool calls or revoked calls via MCP bridge', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const ticket = makeTicket('t-real')
  store.tickets.save(ticket)
  const reportedCalls: string[] = []
  let resolveSlowTool: ((v: string) => void) | undefined

  const slowExecutorHost = {
    store,
    engine: {
      report: (tid: string, r: { summary: string }) => {
        reportedCalls.push(`${tid}:${r.summary}`)
        return ticket
      },
    },
  }
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { store, engine: slowExecutorHost.engine } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'missing-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('blocked') } },
    lifetime: new AbortController().signal,
  })

  const ref = makeRef('t-real', 'att-mcp', 1, 1)
  store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target: makeSpec('t-real').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'rev-1' })
  store.execution.saveAttempt({ ...ref, nodeIncarnation: 'n1', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref, nodeIncarnation: 'n1', state: 'running', ownedWork: 'active', lastEventSeq: 0 } }, undefined)
  const binding: ToolBinding = { bindingId: 'bind-mcp', toolNames: ['orchestrator_report'], schemaRevision: 'v1' }

  const invokeSpy = vi.fn(async (_ctx: unknown, _b: unknown, args: Record<string, unknown>) => {
    if (args.waitSlow) {
      return new Promise<string>(resolve => { resolveSlowTool = resolve })
    }
    return { ok: true, receivedTicket: ref.scope.ticketId }
  })
  vi.spyOn(toolService, 'toolsFor').mockImplementation(t => ({
    tools: new Map([
      ['orchestrator_report', {
        name: 'orchestrator_report',
        description: 'report',
        schema: { parse: (v: unknown) => v } as never,
        execute: (input: Record<string, unknown>) => invokeSpy(t.id, binding, input),
      } as never],
    ]),
    schemas: [{ name: 'orchestrator_report', description: 'report', parameters: { type: 'object', properties: {} } }],
  }))

  const bridge = await startMcpBridge(
    ref,
    [{ name: 'orchestrator_report', description: 'report', parameters: { type: 'object', properties: {} } }],
    (request, signal) => toolService.invoke(
      { kind: 'agent-host', ref, bindingId: binding.bindingId, deadline: request.deadline },
      binding,
      request,
      signal,
    ),
  )

  const mcpUrl = bridge.env.DSH_WORKER_MCP_URL!
  const mcpToken = bridge.env.DSH_WORKER_MCP_TOKEN!
  try {
    const res1 = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ callId: 'call-1', name: 'orchestrator_report', arguments: { ticket_id: 't-spoofed' } }),
    }).then(r => r.json())
    expect(res1.state).toBe('ok')
    expect(invokeSpy).toHaveBeenCalledTimes(1)
    expect(invokeSpy.mock.calls[0]?.[0]).toBe('t-real')

    const resDup = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ callId: 'call-1', name: 'orchestrator_report', arguments: { ticket_id: 't-spoofed' } }),
    }).then(r => r.json())
    expect(resDup.state).toBe('ok')
    expect(invokeSpy).toHaveBeenCalledTimes(1)
    const resConflict = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ callId: 'call-1', name: 'orchestrator_report', arguments: {} }),
    }).then(r => r.json())
    expect(resConflict.state).toBe('error')
    expect(invokeSpy).toHaveBeenCalledTimes(1)

    const unauth = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'call-unauth', name: 'orchestrator_report', arguments: {} }),
    })
    expect(unauth.status).toBe(403)

    const slowPromise = fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ callId: 'call-slow', name: 'orchestrator_report', arguments: { waitSlow: true } }),
    }).then(r => r.json())
    await vi.waitFor(() => expect(resolveSlowTool).toBeDefined())
    toolService.revokeAttempt(ref.attemptId)
    resolveSlowTool!('late-value')
    const slowRes = await slowPromise
    expect(slowRes.state).not.toBe('ok')
    expect(JSON.stringify(slowRes)).toContain('REVOKED')

    const hangLog = join(dir, 'hang-codex.jsonl')
    const hangBin = writeFakeCodex(hangLog, { hangForever: true })
    const registry = new DefaultAgentRegistry()
    registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: hangBin, configRevision: 'r1', options: { binary: hangBin } }),
      resolveBinding: () => binding,
    })
    const hangTicket = makeTicket('t-hang')
    store.tickets.save(hangTicket)
    const hangRef = makeRef('t-hang', 'att-hang', 1, 1)
    store.execution.saveRun({ runId: hangRef.runId, scope: hangRef.scope, target: makeSpec('t-hang').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1' })
    await host.dispatch({
      version: 1,
      commandId: 'start-hang',
      ordinal: 1,
      ref: hangRef,
      issuedAt: '2026-01-01T00:00:00Z',
      kind: 'start',
      spec: makeSpec('t-hang'),
      initialTurn: { id: 't1', mode: 'next-turn', inputs: [{ id: 'i1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'hang' }] }], providedThroughSeq: 1 },
    })
    await vi.waitFor(async () => expect((await host.inspect(hangRef)).state).toBe('running'))
    await host.dispatch({
      version: 1,
      commandId: 'cancel-hang',
      ordinal: 2,
      ref: hangRef,
      issuedAt: '2026-01-01T00:00:01Z',
      kind: 'cancel',
      reason: 'Operator stop',
      deadline: new Date(Date.now() + 5000).toISOString(),
    })
    const obs = await host.inspect(hangRef)
    expect(obs.state).toBe('terminal')
    await host.shutdown()
  } finally {
    await bridge.close()
    store.close()
  }
})

it('routes new tickets to the profile default, pins existing tickets across changes, and enforces shared WorkerSlots cap', () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  let routing = SettingsSchema.parse({}).executor.routing
  const settings = () => SettingsSchema.parse({
    executor: {
      routing,
      maxWorkers: 1,
      codex: { model: 'codex-mini', sandbox: 'workspace-write' },
    },
  })

  const dshCalls: string[] = []
  const hostedCalls: string[] = []
  const dshRunning = new Set<string>(['t-old'])
  const hostedRunning = new Set<string>()
  const slots = new WorkerSlots(() => [...dshRunning, ...hostedRunning], () => settings().executor.maxWorkers)

  const stubDriver = (kind: 'embedded-dsh' | 'hosted-agent', calls: string[]): AnyExecutionDriver => ({
    kind,
    reader: {
      inspect: async () => ({ execution: { kind: kind === 'hosted-agent' ? 'agent-host' : 'embedded-dsh', attempts: [], sessionId: 'x' } as never, displayRef: { kind: kind === 'hosted-agent' ? 'execution' : 'dsh-session', id: 'x' } }),
      readTranscript: async () => ({ entries: [{ id: '1', at: '', role: 'assistant', text: kind }] }),
      readPromptBindings: async () => [],
      readPromptVersion: async () => ({ revision: '0', body: {} }),
    },
    legacyReader: {
      readTranscriptIndex: async () => '',
      readMessage: async () => ({}),
      readModelRetry: () => ({}),
      workerSessionRef: id => kind === 'hosted-agent' ? '' : `worker-${id}`,
    },
    prepare: t => t,
    start: t => { calls.push(`start:${t.id}`) },
    deliver: t => { calls.push(`deliver:${t.id}`) },
    stop: t => { calls.push(`stop:${t.id}`) },
    install: () => {},
    resume: () => {},
    activeCount: () => kind === 'hosted-agent' ? hostedRunning.size : dshRunning.size,
    shutdown: async () => {},
    dispose: () => {},
  })

  const service = new ExecutionService({
    embedded: stubDriver('embedded-dsh', dshCalls),
    hosted: stubDriver('hosted-agent', hostedCalls),
    settings,
    ledger: store.execution,
  })

  const accept = { kind: 'accept', title: 'Task', scope: 'Test', reason: 'Accepted' } as const
  const tOld = service.prepare(makeTicket('t-old'), accept)
  expect(tOld.executionRoute?.kind).toBe('embedded-dsh')
  service.start(tOld, tOld.assignments[0]!)
  expect(dshCalls).toEqual(['start:t-old'])
  expect(service.workerRef('t-old')).toBe('worker-t-old')

  routing = hostedRouting('codex')
  service.deliver(tOld, tOld.assignments[0]!)
  expect(dshCalls).toEqual(['start:t-old', 'deliver:t-old'])
  expect(hostedCalls).toEqual([])

  const tNew = service.prepare(makeTicket('t-new', { assignments: [{ id: 'asg-new', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }] }), accept)
  expect(tNew.executionRoute).toMatchObject({ kind: 'hosted-agent', providerId: 'codex', nodeId: 'self' })
  store.execution.saveRun({
    runId: 'run-new',
    scope: { profileId: 'default', ticketId: 't-new', assignmentId: 'asg-new' },
    target: makeSpec('t-new').target,
    createdAt: '2026-01-01T00:00:00Z',
    configDigest: 'rev-1',
  })
  service.start(tNew, tNew.assignments[0]!)
  expect(hostedCalls).toEqual(['start:t-new'])
  expect(service.workerRef('t-new')).toBe('')
  expect(service.activeCount()).toBe(1)

  expect(() => slots.reserve('t-new', 'launch')).toThrow('No worker slot is free')
  expect(() => slots.reserve('t-old-wake', 'person')).not.toThrow()
  slots.free('t-old-wake')

  expect(HostedAgentDriver).toBeTypeOf('function')
  store.close()
})

it('discovers trusted Codex runtime (env override > native PATH > default install locations), filters /mnt wrappers on Linux, and passes DSH_SUPERAGENT_CODEX_HOME', async () => {
  const fakeHome = join(dir, 'home')
  const stateDir = join(dir, 'state')
  const defaultLocalBin = join(fakeHome, '.local', 'bin')
  const systemBin = join(dir, 'usr-local-bin')
  const mntBin = '/mnt/c/Windows/FakeCodex'
  const codexHome = join(dir, 'custom-codex-home')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(defaultLocalBin, { recursive: true })
  mkdirSync(systemBin, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(join(codexHome, 'auth.json'), '{}', 'utf8')
  expect(detectCodexAuth(codexHome)).toBe('known-valid')

  const defaultCodex = join(defaultLocalBin, 'codex')
  const sysCodex = join(systemBin, 'codex')
  const makeStub = (p: string, ver: string) => {
    writeFileSync(p, `#!/bin/sh\necho "${ver}"\n`, 'utf8')
    chmodSync(p, 0o755)
  }
  const stubExecProbe = async (binaryPath: string) => {
    const content = readFileSync(binaryPath, 'utf8')
    const match = /echo "([^"]+)"/.exec(content)
    return { stdout: match ? `${match[1]}\n` : '' }
  }
  makeStub(defaultCodex, 'codex-cli 0.200.0-default')
  makeStub(sysCodex, 'codex-cli 0.174.0-system')

  const injectedBin = join(dir, 'injected-codex')
  makeStub(injectedBin, 'codex-cli 0.999.0-override')

  // Verify real OS command execution path via cross-platform launcher too.
  const nativeStubJs = join(dir, 'native-ver.mjs')
  writeFileSync(nativeStubJs, 'console.log("codex-cli 0.999.0-native")\n', 'utf8')
  const nativeStubBin = writeFakeLauncher(join(dir, 'native-codex'), nativeStubJs)
  const nativeStatus = await discoverCodexRuntime({
    stateDir,
    homeDir: fakeHome,
    env: { DSH_SUPERAGENT_CODEX_BIN: nativeStubBin, DSH_SUPERAGENT_CODEX_HOME: codexHome, PATH: '' },
  })
  expect(nativeStatus.state).toBe('available')
  expect(nativeStatus.binaryVersion).toBe('codex-cli 0.999.0-native')
  const candsWithEnv = resolveCodexCandidates({
    stateDir,
    homeDir: fakeHome,
    platform: 'linux',
    execPath: join(dir, 'node-bin', 'node'),
    env: {
      DSH_SUPERAGENT_CODEX_BIN: injectedBin,
      PATH: `${mntBin}:${systemBin}`,
    },
  })
  expect(candsWithEnv[0]).toEqual({ source: 'env-override', path: injectedBin })
  expect(candsWithEnv.some(c => c.path.startsWith('/mnt/'))).toBe(false)

  const statusInjected = await discoverCodexRuntime({
    stateDir,
    homeDir: fakeHome,
    platform: 'linux',
    execPath: join(dir, 'node-bin', 'node'),
    execProbe: stubExecProbe,
    env: {
      DSH_SUPERAGENT_CODEX_BIN: injectedBin,
      DSH_SUPERAGENT_CODEX_HOME: codexHome,
      PATH: systemBin,
    },
  })
  expect(statusInjected.state).toBe('available')
  expect(statusInjected.source).toBe('env-override')
  expect(statusInjected.binaryPath).toBe(injectedBin)
  expect(statusInjected.binaryVersion).toBe('codex-cli 0.999.0-override')
  expect(statusInjected.authentication).toBe('known-valid')
  expect(statusInjected.codexHome).toBe(codexHome)
  expect(codexHomeOverride({ DSH_SUPERAGENT_CODEX_HOME: ` ${codexHome} ` })).toBe(codexHome)

  const brokenStatus = await discoverCodexRuntime({
    stateDir: join(dir, 'no-default-state'),
    homeDir: join(dir, 'no-default-home'),
    platform: 'linux',
    execPath: join(dir, 'node-bin', 'node'),
    execProbe: stubExecProbe,
    env: {
      DSH_SUPERAGENT_CODEX_BIN: join(dir, 'does-not-exist'),
      PATH: '',
    },
  })
  expect(brokenStatus.state).toBe('misconfigured')
  expect(brokenStatus.source).toBe('env-override')

  const defaultStatus = await discoverCodexRuntime({
    stateDir,
    homeDir: fakeHome,
    platform: 'linux',
    execPath: join(dir, 'node-bin', 'node'),
    execProbe: stubExecProbe,
    env: { PATH: '' },
  })
  expect(defaultStatus.state).toBe('available')
  expect(defaultStatus.source).toBe('default-install')
  expect(defaultStatus.binaryPath).toBe(defaultCodex)
  expect(defaultStatus.authentication).toBe('required')

  const nvmBin = join(fakeHome, '.nvm', 'versions', 'node', 'v22.20.0', 'bin')
  mkdirSync(nvmBin, { recursive: true })
  const nvmCodex = join(nvmBin, 'codex')
  makeStub(nvmCodex, 'codex-cli 0.210.0-nvm')
  const customCatalogPath = join(dir, 'external-catalog.json')
  writeFileSync(customCatalogPath, JSON.stringify({
    models: [
      { slug: 'gpt-6-codex', display_name: 'GPT-6 Codex', visibility: 'list', default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'hidden-internal', visibility: 'hide' },
      { slug: 'o4-mini', display_name: 'o4-mini', visibility: 'list' },
    ],
  }), 'utf8')
  writeFileSync(join(codexHome, 'config.toml'), `model = "gpt-6-codex"\nmodel_catalog_json = "${customCatalogPath.replace(/\\/g, '\\\\')}"\n[profiles.other]\nmodel = "ignored-section-model"\n`, 'utf8')

  const nvmStatus = await discoverCodexRuntime({
    stateDir,
    homeDir: fakeHome,
    platform: 'linux',
    execPath: join(dir, 'node-bin', 'node'),
    execProbe: stubExecProbe,
    env: { PATH: '', DSH_SUPERAGENT_CODEX_HOME: codexHome },
  })
  expect(nvmStatus.state).toBe('available')
  expect(nvmStatus.binaryPath).toBe(nvmCodex)
  expect(nvmStatus.defaultModel).toBe('gpt-6-codex')
  expect(nvmStatus.models?.map(m => m.slug)).toEqual(['gpt-6-codex', 'o4-mini'])
  expect(nvmStatus.models?.[0]?.supportedReasoningLevels).toEqual(['low', 'high'])

  const tokenHome = join(dir, 'token-codex-home')
  mkdirSync(tokenHome, { recursive: true })
  writeFileSync(join(tokenHome, 'config.toml'), '[model_providers.magpie]\nexperimental_bearer_token = "token-from-config"\n', 'utf8')
  expect(detectCodexAuth(tokenHome)).toBe('known-valid')
  expect((await discoverCodexRuntime({
    stateDir,
    homeDir: fakeHome,
    platform: 'linux',
    execPath: join(dir, 'node-bin', 'node'),
    execProbe: stubExecProbe,
    env: { PATH: systemBin, DSH_SUPERAGENT_CODEX_HOME: tokenHome },
  })).authentication).toBe('known-valid')

  const cacheHome = join(dir, 'cache-home')
  mkdirSync(cacheHome, { recursive: true })
  writeFileSync(join(cacheHome, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'cached-model', display_name: 'Cached Model' }] }), 'utf8')
  expect(discoverCodexCatalog(cacheHome).models.map(m => m.slug)).toEqual(['cached-model'])
})

it('preserves real exitCode and strips benign arg0 temp dir warning in non-zero Codex exit diagnostics', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const logFile = join(dir, 'fail-codex.jsonl')
  const failBin = writeFakeCodex(logFile, {
    failExitCode: 7,
    failStderr: 'WARNING: failed to clean up stale arg0 temp dirs: Permission denied (os error 13)\nfatal: upstream gateway timeout\n',
  })
  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: {} as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'missing-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const binding: ToolBinding = { bindingId: 'bind-fail', toolNames: [], schemaRevision: 'v1' }
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: failBin, configRevision: 'r1', options: { binary: failBin } }),
    resolveBinding: () => binding,
  })
  try {
    const ref = makeRef('t-fail-diag', 'att-fail-diag', 1, 1)
    store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target: makeSpec('t-fail-diag').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1' })
    await host.dispatch({
      version: 1,
      commandId: 'start-fail-diag',
      ordinal: 1,
      ref,
      issuedAt: '2026-01-01T00:00:00Z',
      kind: 'start',
      spec: makeSpec('t-fail-diag'),
      initialTurn: { id: 't-f', mode: 'next-turn', inputs: [{ id: 'i-f', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'hi' }] }], providedThroughSeq: 1 },
    })
    await vi.waitFor(async () => expect((await host.inspect(ref)).state).toBe('idle'))
    const page = store.execution.readEvents(ref, 0, 20)
    const ended = page.events.find(e => e.payload.kind === 'turn.ended')
    expect(ended?.payload.kind).toBe('turn.ended')
    if (ended?.payload.kind === 'turn.ended') {
      expect(ended.payload.status).toBe('failed')
      expect(ended.payload.error?.message).toContain('codex exited with 7')
      expect(ended.payload.error?.message).toContain('upstream gateway timeout')
      expect(ended.payload.error?.message).not.toContain('stale arg0 temp dirs')
    }
  } finally {
    await host.shutdown()
    store.close()
  }
})
