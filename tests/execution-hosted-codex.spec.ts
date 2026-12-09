import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodexJsonlDecoder } from '../src/execution/providers/codex/jsonl.ts'
import { CODEX_CAPABILITIES, CodexAdapter } from '../src/execution/providers/codex/adapter.ts'
import { codexHomeOverride, discoverCodexCatalog, discoverCodexRuntime, resolveCodexCandidates } from '../src/execution/providers/codex/discovery.ts'
import { AgentHost, LocalExecutionGateway } from '../src/execution/agent-host/host.ts'
import { DefaultAgentRegistry } from '../src/execution/agent-host/agent-registry.ts'
import { ControlToolService } from '../src/execution/agent-host/tool-service.ts'
import { startMcpBridge } from '../src/execution/agent-host/mcp-bridge.ts'
import { ExecutionLedgerStore } from '../src/execution/application/ledger.ts'
import { sliceTranscriptPage } from '../src/execution/application/transcript-page.ts'
import { ExecutionService, type AnyExecutionDriver } from '../src/execution/application/execution-service.ts'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { Store } from '../src/app/store.ts'
import { Later } from '../src/app/effects.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { Ticket } from '../src/core/index.ts'
import type {
  AgentHostServices,
  AttemptRef,
  ExecutionCommand,
  ExecutionEventPayload,
  StartSpec,
  ToolBinding,
} from '../src/execution/contracts/hosted.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hosted-codex-test-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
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

function writeFakeCodex(logFile: string, options: { hangForever?: boolean; threadId?: string; exitAfterTurn?: boolean; failExitCode?: number; failStderr?: string } = {}): string {
  const jsFile = join(dir, `fake-codex-${Math.random().toString(36).slice(2)}.mjs`)
  const binFile = join(dir, `fake-codex-${Math.random().toString(36).slice(2)}.sh`)
  writeFileSync(jsFile, `
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stdin = ${options.hangForever ? "''" : "readFileSync(0, 'utf8')"}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args,
  stdin,
  envKeys: Object.keys(process.env),
  secretLeaked: Boolean(process.env.SKILL_SUPER_SECRET || process.env.HOST_SECRET_ENV),
  dshVar: process.env.DSH_SUPERAGENT_TICKET ?? null,
}) + '\\n')
if (${options.hangForever ? 'true' : 'false'}) {
  // Spawn a child to verify process-tree cancellation kills descendants too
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
  writeFileSync(binFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
  chmodSync(binFile, 0o755)
  return binFile
}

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

  // Inject secret into process.env to assert scrubbedParentEnv strips it from child Codex env
  process.env.HOST_SECRET_ENV = 'super-secret-value'
  try {
    const firstReceipt = await gateway.dispatch(startCmd)
    expect(firstReceipt.state).toBe('durably-accepted')

    // Repeat identical command 25 times -> must remain durably-accepted without respawning
    for (let i = 0; i < 25; i++) {
      const dup = await gateway.dispatch(startCmd)
      expect(dup.state).toBe('durably-accepted')
    }

    // Same commandId with mutated digest -> rejected conflict
    const conflict = await gateway.dispatch({ ...startCmd, ordinal: 99 })
    expect(conflict.state).toBe('rejected')
    if (conflict.state === 'rejected') expect(conflict.error.code).toBe('COMMAND_CONFLICT')

    // Wait for fake codex Turn 1 process to finish (idle & ready for next-turn resume)
    await vi.waitFor(async () => {
      const obs = await gateway.inspect(ref1)
      expect(obs.state).toBe('idle')
    })

    // Sequential follow-up resume via exec resume <UUID> (NEVER --last!)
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

    // Direct resume with empty turn.inputs still passes a non-empty stdin prompt so codex exec resume never fails with "No prompt provided via stdin."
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

    // Crash/restart recovery simulation: fresh AgentHost reading existing SQLite ledger
    const nums2 = store.execution.nextAttemptNumbers('t1')
    expect(nums2.fence).toBeGreaterThan(ref1.fence)

    // Stale fence dispatch with ref1 after ref2 exists -> rejected STALE_FENCE
    const ref2 = makeRef('t1', 'att-2', nums2.fence, nums2.attemptNumber)
    store.execution.saveAttempt({ ...ref2, nodeIncarnation: 'new-node', createdAt: '2026-01-01T00:02:00Z', adapterVersion: '1', observation: { ref: ref2, nodeIncarnation: 'new-node', state: 'starting', ownedWork: 'unknown', lastEventSeq: 0 } }, undefined)
    const staleReceipt = await gateway.dispatch({ ...startCmd, commandId: 'cmd-stale', ref: ref1 })
    expect(staleReceipt.state).toBe('rejected')
    if (staleReceipt.state === 'rejected') expect(staleReceipt.error.code).toBe('STALE_FENCE')

    // Cancel tombstone rejects subsequent submit/start on that attempt
    await gateway.dispatch({ version: 1, commandId: 'cmd-cancel-2', ordinal: 1, ref: ref2, issuedAt: '2026-01-01T00:02:10Z', kind: 'cancel', reason: 'stop', deadline: '2026-01-01T00:03:00Z' })
    const postCancel = await gateway.dispatch({ ...submitCmd, commandId: 'cmd-post-cancel', ref: ref2 })
    expect(postCancel.state).toBe('rejected')
    if (postCancel.state === 'rejected') expect(postCancel.error.code).toBe('ATTEMPT_CANCELLED')

    // Reconcile is strictly read-only across 100 invocations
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
})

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
  // Test MCP bridge + ControlToolService host binding + deduplication + revocation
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

  // Stub toolsFor on toolService so we test invoke() fence + deduplication + spoofed-ticket rejection deterministically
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
    // 1) Spoofed ticket_id in arguments still routes ONLY to ref.scope.ticketId ('t-real'), never 't-spoofed'
    const res1 = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ callId: 'call-1', name: 'orchestrator_report', arguments: { ticket_id: 't-spoofed' } }),
    }).then(r => r.json())
    expect(res1.state).toBe('ok')
    expect(invokeSpy).toHaveBeenCalledTimes(1)
    expect(invokeSpy.mock.calls[0]?.[0]).toBe('t-real')

    // 2) Duplicate callId with identical arguments returns deduplicated result WITHOUT re-invoking underlying handler; different arguments reject with CALL_CONFLICT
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

    // 3) Unauthorized request without bearer token -> 403 Forbidden
    const unauth = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'call-unauth', name: 'orchestrator_report', arguments: {} }),
    })
    expect(unauth.status).toBe(403)

    // 4) Post-await revocation: start slow call then revoke attempt -> returns REVOKED error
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

    // 5) Hanging Codex process tree cancellation terminates cleanly via Adapter + Host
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

it('routes new tickets per configured driver, pins existing tickets immutably across toggles, and enforces shared WorkerSlots cap', () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  let currentDriver: 'embedded-dsh' | 'codex' = 'embedded-dsh'
  const settings = () => SettingsSchema.parse({
    executor: {
      driver: currentDriver,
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

  const tOld = makeTicket('t-old')
  service.start(tOld, tOld.assignments[0]!)
  expect(dshCalls).toEqual(['start:t-old'])
  expect(service.workerRef('t-old')).toBe('worker-t-old')

  // Toggle global setting to 'codex' -> t-old MUST stay pinned on embedded-dsh; only new ticket t-new uses hosted-agent!
  currentDriver = 'codex'
  service.deliver(tOld, tOld.assignments[0]!)
  expect(dshCalls).toEqual(['start:t-old', 'deliver:t-old'])
  expect(hostedCalls).toEqual([])

  const tNew = makeTicket('t-new', { assignments: [{ id: 'asg-new', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }] })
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

  // Shared WorkerSlots cap: since t-old holds the 1 global slot on DSH, reserving launch for t-new must throw Later!
  expect(() => slots.reserve('t-new', 'launch')).toThrow('No worker slot is free')
  // Human wake (+1 slot) is allowed even when regular capacity is full
  expect(() => slots.reserve('t-old-wake', 'person')).not.toThrow()
  slots.free('t-old-wake')

  // Never treats Codex exit 0 without report as ready (verify HostedAgentDriver type link & behavior)
  expect(HostedAgentDriver).toBeTypeOf('function')
  store.close()
})

it('HostedAgentDriver marks Codex exit 0 without orchestrator_report as waiting (never ready) and serves transcript via reader', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const logFile = join(dir, 'driver-e2e.jsonl')
  const fakeCodex = writeFakeCodex(logFile, { threadId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })
  const workDir = join(dir, 'work-t-e2e')
  mkdirSync(workDir, { recursive: true })

  store.saveSettings(SettingsSchema.parse({
    executor: {
      driver: 'codex',
      maxWorkers: 2,
      codex: { model: 'o4-mini', sandbox: 'workspace-write' },
    },
  }))

  const ticket = makeTicket('t-e2e', {
    assignments: [{ id: 'asg-e2e', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-t-e2e', directory: workDir, assignment: 'Implement change' },
  })
  store.triggers.save({
    id: 'trig-1',
    source: 'github',
    threads: [{ source: 'github', id: '1' }],
    actor: { source: 'github', id: 'alice' },
    human: true,
    at: '2026-01-01T00:00:00Z',
    text: 'Please implement change',
    meta: {},
  })
  store.tickets.save(ticket)

  const reports: Array<{ state: string; summary: string }> = []
  const relays: string[] = []
  const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()

  const engine = {
    assignmentStarted: (tid: string, aid: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({
        ...t,
        assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a),
      })
    },
    inputsDelivered: () => {},
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string, r: { state: any; summary: string }) => {
      reports.push({ state: r.state, summary: r.summary })
      const t = store.tickets.get(tid)!
      const updated: Ticket = {
        ...t,
        assignments: t.assignments.map(a => a.state === 'running' ? { ...a, report: { state: r.state, summary: r.summary, at: new Date().toISOString() } } : a),
      }
      store.tickets.save(updated)
      return updated
    },
  }

  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { store, engine } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'missing-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: fakeCodex, configRevision: 'r1', options: { binary: fakeCodex } }),
    resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
  })
  const slots = new WorkerSlots(() => driver.runningTicketIds(), () => 2)
  driver = new HostedAgentDriver({
    context: {
      subprocess: {
        spawn: () => ({
          done: Promise.resolve({ exitCode: 0 }),
          collected: {
            stdout: { readFrom: () => ({ text: '' }) },
            stderr: { readFrom: () => ({ text: '' }) },
          },
        }),
      },
    } as never,
    engine,
    store,
    effects: {
      handle: (kind, fn) => { handlers.set(kind, fn as never) },
      enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) },
    },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir },
    lifetime: new AbortController().signal,
    sessions: { relay: (_id, text) => { relays.push(text) }, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: {
      current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      version: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      compose: () => 'Worker system prompt',
      skills: () => [],
    },
    slots,
    gateway: new LocalExecutionGateway(host),
    toolNamesForTicket: () => ['orchestrator_report'],
    closing: () => false,
    paused: () => false,
    environment: () => [],
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
  })

  driver.start(ticket, ticket.assignments[0]!)
  await vi.waitFor(() => expect(reports.length).toBe(1), { timeout: 5000 })

  // Crucial invariant: Codex exit 0 without calling orchestrator_report -> waiting (NEVER ready!)
  expect(reports[0]!.state).toBe('waiting')
  expect(reports[0]!.summary).toContain('Done coding without report')
  expect(relays.length).toBe(1)

  const transcript = await driver.reader.readTranscript({ kind: 'control', subjectKey: 'master' }, 't-e2e')
  expect(transcript.entries.some(e => e.role === 'user')).toBe(true)
  expect(transcript.entries.some(e => e.role === 'assistant' && e.text.includes('Done coding without report'))).toBe(true)

  // Retry assignment with no pending undelivered inputs must still resume nativeThreadId with RETRIED context & approval_policy="never"
  const storedAfterTurn1 = store.tickets.get('t-e2e')!
  const retryAssignment = { id: 'asg-e2e-retry', state: 'pending' as const, createdAt: '2026-01-01T00:02:00Z' }
  const retriedTicket: Ticket = {
    ...storedAfterTurn1,
    assignments: [
      { ...storedAfterTurn1.assignments[0]!, state: 'ended', endedAt: '2026-01-01T00:01:59Z', endedReason: 'retried' },
      retryAssignment,
    ],
  }
  store.tickets.save(retriedTicket)
  driver.start(retriedTicket, retryAssignment)
  await vi.waitFor(() => expect(reports.length).toBe(2), { timeout: 5000 })
  const e2eInvocations = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  expect(e2eInvocations).toHaveLength(2)
  expect(e2eInvocations[1].args).toContain('resume')
  expect(e2eInvocations[1].args).toContain('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  expect(e2eInvocations[1].args).toContain('approval_policy="never"')
  expect(e2eInvocations[1].args).toContain('sandbox_mode="workspace-write"')
  expect(e2eInvocations[1].stdin).toContain('A person retried this ticket.')

  await driver.shutdown()
  await host.shutdown()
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

  const defaultCodex = join(defaultLocalBin, 'codex')
  const sysCodex = join(systemBin, 'codex')
  const makeStub = (p: string, ver: string) => {
    writeFileSync(p, `#!/bin/sh\necho "${ver}"\n`, 'utf8')
    chmodSync(p, 0o755)
  }
  makeStub(defaultCodex, 'codex-cli 0.200.0-default')
  makeStub(sysCodex, 'codex-cli 0.174.0-system')

  // 1) Linux/WSL skips /mnt/* wrapper paths from PATH; DSH_SUPERAGENT_CODEX_BIN takes highest precedence
  const injectedBin = join(dir, 'injected-codex')
  makeStub(injectedBin, 'codex-cli 0.999.0-override')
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

  // 2) Broken env override returns misconfigured cleanly
  const brokenStatus = await discoverCodexRuntime({
    stateDir: join(dir, 'no-default-state'),
    homeDir: join(dir, 'no-default-home'),
    platform: 'linux',
    execPath: join(dir, 'node-bin', 'node'),
    env: {
      DSH_SUPERAGENT_CODEX_BIN: join(dir, 'does-not-exist'),
      PATH: '',
    },
  })
  expect(brokenStatus.state).toBe('misconfigured')
  expect(brokenStatus.source).toBe('env-override')

  // 3) Discovers default install path (~/.local/bin/codex) when PATH is empty without needing any manager-specific path
  const defaultStatus = await discoverCodexRuntime({
    stateDir,
    homeDir: fakeHome,
    platform: 'linux',
    execPath: join(dir, 'node-bin', 'node'),
    env: { PATH: '' },
  })
  expect(defaultStatus.state).toBe('available')
  expect(defaultStatus.source).toBe('default-install')
  expect(defaultStatus.binaryPath).toBe(defaultCodex)
  expect(defaultStatus.authentication).toBe('required')

  // 4) Discovers ~/.nvm/versions/node/<ver>/bin/codex and parses config.toml + model_catalog_json + models_cache.json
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
    env: { PATH: '', DSH_SUPERAGENT_CODEX_HOME: codexHome },
  })
  expect(nvmStatus.state).toBe('available')
  expect(nvmStatus.binaryPath).toBe(nvmCodex)
  expect(nvmStatus.defaultModel).toBe('gpt-6-codex')
  expect(nvmStatus.models?.map(m => m.slug)).toEqual(['gpt-6-codex', 'o4-mini'])
  expect(nvmStatus.models?.[0]?.supportedReasoningLevels).toEqual(['low', 'high'])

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

it('HostedAgentDriver retries transient turn failures with backoff, attaches repliedTo & devlog_priors, propagates promptUpdate, and yields Later when paused', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const workDir = join(dir, 'work-parity')
  mkdirSync(workDir, { recursive: true })
  const logFile = join(dir, 'parity-codex.jsonl')
  const countFile = join(dir, 'parity-count.txt')
  const jsFile = join(dir, 'parity-codex.mjs')
  const binFile = join(dir, 'parity-codex.sh')
  writeFileSync(jsFile, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stdin = readFileSync(0, 'utf8')
const n = existsSync(${JSON.stringify(countFile)}) ? Number(readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1 : 1
writeFileSync(${JSON.stringify(countFile)}, String(n), 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ n, args, stdin }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'cccccccc-dddd-4eee-8fff-111111111111' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
if (n === 1) {
  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: '429 rate limit exceeded' } }) + '\\n')
  process.exit(1)
}
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'echo ok', status: 'completed', exit_code: 0 } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Recovered after transient backoff' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n')
process.exit(0)
`, 'utf8')
  writeFileSync(binFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
  chmodSync(binFile, 0o755)

  store.saveSettings(SettingsSchema.parse({ executor: { driver: 'codex', maxWorkers: 2, codex: { model: 'o4-mini', sandbox: 'workspace-write' } } }))
  store.triggers.save({
    id: 'trig-parent', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: 'bob' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Parent context message', meta: {},
  })
  const parentTrig = store.triggers.get('trig-parent')!
  store.triggers.save({
    id: 'trig-main', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: 'alice' },
    human: true, at: '2026-01-01T00:00:05Z', text: 'Fix regression please', meta: {},
  })
  store.devlog.add({
    slug: 'prior-fix', hook: 'Check token expiry before retry', summary: 'Earlier regression summary',
    files: ['src/auth.ts'], tags: ['regression'],
  }, workDir)

  const ticket = makeTicket('t-parity', {
    origin: { triggerId: 'trig-main', triggerIds: ['trig-main'] },
    assignments: [{ id: 'asg-parity', state: 'pending', createdAt: '2026-01-01T00:00:05Z' }],
    execution: { name: 'work-parity', directory: workDir, assignment: 'Fix regression' },
  })
  store.tickets.save(ticket)

  let isPaused = true
  let promptRev = 0
  const reports: Array<{ state: string; summary: string }> = []
  const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
  const engine = {
    assignmentStarted: (tid: string, aid: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a) })
    },
    inputsDelivered: (tid: string, _aid: string, ids: string[]) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, undelivered: t.undelivered.filter(id => !ids.includes(id)) })
    },
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string, r: { state: any; summary: string }) => {
      reports.push({ state: r.state, summary: r.summary })
      const t = store.tickets.get(tid)!
      const updated = { ...t, assignments: t.assignments.map(a => a.state === 'running' ? { ...a, report: { state: r.state, summary: r.summary, at: new Date().toISOString() } } : a) }
      store.tickets.save(updated)
      return updated
    },
  }

  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile, reasoningEffort: 'high' } }),
    resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
  })
  const slots = new WorkerSlots(() => driver.runningTicketIds(), () => 2)
  driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine, store,
    effects: { handle: (kind, fn) => { handlers.set(kind, fn as never) }, enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) } },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir }, lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: {
      current: () => ({ revision: promptRev, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: `Rev ${promptRev}`, delivery: '', skills: {} } }),
      version: r => ({ revision: r, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: `Rev ${r}`, delivery: '', skills: {} } }),
      compose: cfg => `Worker prompt: ${cfg.scope}`,
      skills: () => [],
    },
    slots, gateway: new LocalExecutionGateway(host), toolNamesForTicket: () => ['orchestrator_report'],
    transientBackoffMs: 20,
    closing: () => false, paused: () => isPaused, environment: () => [],
    sourceLink: async () => ({}), repliedTo: trig => trig.id === 'trig-main' ? parentTrig : undefined,
  })

  try {
    // When paused(), launch handler throws Later cleanly without marking ticket failed.
    await expect(handlers.get('hosted-launch')!({ ticketId: 't-parity', assignmentId: 'asg-parity' }, 'asg-parity')).rejects.toThrow(Later)
    expect(reports).toEqual([])

    isPaused = false
    driver.start(ticket, ticket.assignments[0]!)
    await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 5000 })
    // First attempt failed transiently (429), automatically retried with backoff -> only final waiting report emitted!
    expect(reports[0]!.state).toBe('waiting')
    expect(reports[0]!.summary).toContain('Recovered after transient backoff')

    const invocations = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(invocations).toHaveLength(2)
    expect(invocations[0].stdin).toContain('Parent context message')
    expect(invocations[0].stdin).toContain('prior-fix')
    expect(invocations[1].stdin).toContain('429 rate limit exceeded')

    // Command execution decoded into tool role in transcript
    const transcript = await driver.reader.readTranscript({ kind: 'control', subjectKey: 'master' }, 't-parity')
    expect(transcript.entries.some(e => e.role === 'tool' && e.text.includes('echo ok'))).toBe(true)

    // Next-turn follow-up after prompt revision bump propagates turn.contextUpdate
    promptRev = 1
    const withFollowup: Ticket = {
      ...store.tickets.get('t-parity')!,
      inputs: [{ id: 'in-follow', kind: 'text', text: 'Use new prompt', at: '2026-01-01T00:01:00Z' }],
      undelivered: ['in-follow'],
    }
    store.tickets.save(withFollowup)
    await handlers.get('hosted-delivery')!({ ticketId: 't-parity' }, 't-parity')
    await vi.waitFor(() => {
      const lines = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(lines).toHaveLength(3)
    })
    const third = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))[2]!
    expect(third.stdin).toContain('[Prompt update revision 1]')
    expect(third.stdin).toContain('Worker prompt: Rev 1')
  } finally {
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
}, 15_000)

it('HostedAgentDriver forwards downloaded image attachments via -i and workspace file paths in prompt', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const workDir = join(dir, 'work-attach')
  mkdirSync(workDir, { recursive: true })
  const imgFile = join(workDir, '.dsh-attachments', 'screen.png')
  const mdFile = join(workDir, '.dsh-attachments', 'spec.md')
  mkdirSync(join(workDir, '.dsh-attachments'), { recursive: true })
  writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(mdFile, '# Spec\n')
  const logFile = join(dir, 'attach-codex.jsonl')
  const jsFile = join(dir, 'attach-codex.mjs')
  const binFile = join(dir, 'attach-codex.sh')
  writeFileSync(jsFile, `
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stdin = readFileSync(0, 'utf8')
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'dddddddd-1111-4222-8333-444444444444' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Reviewed image and spec' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n')
process.exit(0)
`, 'utf8')
  writeFileSync(binFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
  chmodSync(binFile, 0o755)

  store.saveSettings(SettingsSchema.parse({ executor: { driver: 'codex', maxWorkers: 2, codex: { model: 'o4-mini', sandbox: 'workspace-write' } } }))
  store.triggers.save({
    id: 'trig-att', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'cid1' }], actor: { source: 'dingtalk', id: 'u1' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Review screenshot and spec [dingtalk-image:c1] [dingtalk-file:spec.md|c2]', meta: {},
  })
  const ticket = makeTicket('t-att', {
    origin: { triggerId: 'trig-att', triggerIds: ['trig-att'] },
    assignments: [{ id: 'asg-att', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-attach', directory: workDir, assignment: 'Inspect attachments' },
  })
  store.tickets.save(ticket)

  const reports: Array<{ state: string; summary: string }> = []
  const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
  const engine = {
    assignmentStarted: (tid: string, aid: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a) })
    },
    inputsDelivered: () => {},
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string, r: { state: any; summary: string }) => {
      reports.push({ state: r.state, summary: r.summary })
      return store.tickets.get(tid)!
    },
  }
  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile, reasoningEffort: 'high' } }),
    resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
  })
  driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine, store,
    effects: { handle: (kind, fn) => { handlers.set(kind, fn as never) }, enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) } },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir }, lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: {
      current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      version: r => ({ revision: r, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      compose: () => 'Worker prompt',
      skills: () => [],
    },
    slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
    gateway: new LocalExecutionGateway(host), toolNamesForTicket: () => ['orchestrator_report'],
    resolveAttachments: async () => [
      { kind: 'image', path: imgFile, name: 'screen.png' },
      { kind: 'file', path: mdFile, name: 'spec.md' },
    ],
    closing: () => false, paused: () => false, environment: () => [],
    sourceLink: async () => ({}), repliedTo: () => undefined,
  })

  try {
    driver.start(ticket, ticket.assignments[0]!)
    await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 5000 })
    const call = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))[0]!
    expect(call.args).toContain('-i')
    expect(call.args[call.args.indexOf('-i') + 1]).toBe(imgFile)
    expect(call.args).toContain('model_reasoning_effort="high"')
    expect(call.stdin).toContain('## Downloaded Attachments (readable in workspace)')
    expect(call.stdin).toContain(mdFile)
  } finally {
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
})

it('CodexAdapter enforces maxTurnMs hard timeout and HostedAgentDriver exposes readModelRetry & cancelWorkers', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const workDir = join(dir, 'work-timeout')
  mkdirSync(workDir, { recursive: true })
  const jsFile = join(dir, 'hang-codex.mjs')
  const binFile = join(dir, 'hang-codex.sh')
  writeFileSync(jsFile, `
import { readFileSync } from 'node:fs'
readFileSync(0, 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'eeeeeeee-1111-4222-8333-555555555555' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
setInterval(() => {}, 1000)
`, 'utf8')
  writeFileSync(binFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
  chmodSync(binFile, 0o755)

  store.saveSettings(SettingsSchema.parse({ executor: { driver: 'codex', maxWorkers: 2 } }))
  store.triggers.save({
    id: 'trig-to', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: 'u1' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Timeout test', meta: {},
  })
  const ticket = makeTicket('t-timeout', {
    origin: { triggerId: 'trig-to', triggerIds: ['trig-to'] },
    assignments: [{ id: 'asg-to', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-timeout', directory: workDir, assignment: 'Hang check' },
  })
  store.tickets.save(ticket)

  const engine = {
    assignmentStarted: () => {},
    inputsDelivered: () => {},
    inputsRead: () => {},
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string) => store.tickets.get(tid)!,
  }
  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile } }),
    resolveBinding: (_ref, bindingId) => ({ bindingId, toolNames: [], schemaRevision: 'v1' }),
  })
  try {
    const run = {
      runId: 'run-to',
      scope: { profileId: 'default', ticketId: 't-timeout', assignmentId: 'asg-to' },
      target: { id: 'local-codex', placement: 'local' as const, nodeId: 'self', providerId: 'codex', runtimeId: 'local-codex', configRevision: 'r1' },
      createdAt: '2026-01-01T00:00:00Z',
      configDigest: 'r1',
    }
    store.execution.saveRun(run)
    const ref = { scope: run.scope, runId: run.runId, attemptId: 'att-to', attemptNumber: 1, fence: 1 }
    await host.dispatch({
      version: 1, commandId: 'start-to', ordinal: 1, ref, issuedAt: '2026-01-01T00:00:00Z', kind: 'start',
      spec: {
        target: run.target, effectiveConfigDigest: 'r1',
        workspace: { nodeId: 'self', workspaceId: workDir, directory: workDir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
        brief: { title: 'Timeout test', assignment: 'Hang', acceptanceCriteria: [], mandate: { digest: 'd', policyVersion: '1', strength: 'explicit', scope: 'test' }, prompt: { revision: '0', digest: 'd', content: [] }, skills: [] },
        requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
        negotiated: CODEX_CAPABILITIES, tools: { bindingId: 'b1', toolNames: [], schemaRevision: 'v1' }, budget: { maxTurnMs: 250 }, continuity: { kind: 'new', conversationKey: 'conv-to' },
      },
      initialTurn: { id: 'turn-to', mode: 'next-turn', inputs: [{ id: 'i1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'hang' }] }], providedThroughSeq: 1 },
    })

    await vi.waitFor(async () => {
      const page = await host.readEvents(ref, 0, 50)
      const ended = page.events.find(e => e.payload.kind === 'turn.ended')
      expect(ended?.payload.kind).toBe('turn.ended')
      if (ended?.payload.kind === 'turn.ended') {
        expect(ended.payload.status).toBe('failed')
        expect(ended.payload.error?.code).toBe('CODEX_TURN_TIMEOUT')
        expect(ended.payload.error?.message).toContain('250ms')
      }
    }, { timeout: 3000 })

    // Verify HostedAgentDriver.cancelWorkers() and readModelRetry()
    let driver!: HostedAgentDriver
    driver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine, store,
      effects: { handle: () => {}, enqueue: () => {} },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir }, lifetime: new AbortController().signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
      slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
      gateway: new LocalExecutionGateway(host), toolNamesForTicket: () => [],
      closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
    })
    expect(driver.legacyReader?.readModelRetry({ kind: 'control', subjectKey: 'master' }, 't-timeout')).toEqual({})
    ;(driver as any).modelRetries.set('t-timeout', { attempt: 1, delayMs: 20, at: '2026-01-01T00:00:00Z', error: '429 rate limit' })
    expect(driver.legacyReader?.readModelRetry({ kind: 'control', subjectKey: 'master' }, 't-timeout')).toMatchObject({
      model_retry: { attempt: 1, delayMs: 20, error: '429 rate limit' },
    })
    await driver.cancelWorkers()
    expect(driver.legacyReader?.readModelRetry({ kind: 'control', subjectKey: 'master' }, 't-timeout')).toEqual({})
    expect(driver.activeCount()).toBe(0)
  } finally {
    await host.shutdown()
    store.close()
  }
})

it('HostedAgentDriver records inputsRead on turn-observed evidence and heals already-merged ready tickets on resume', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const workDir = join(dir, 'work-read-sync')
  mkdirSync(workDir, { recursive: true })
  const logFile = join(dir, 'read-sync-codex.jsonl')
  const binFile = writeFakeCodex(logFile, { threadId: 'ffffffff-1111-4222-8333-666666666666' })

  store.saveSettings(SettingsSchema.parse({ executor: { driver: 'codex', maxWorkers: 2 } }))
  store.triggers.save({
    id: 'trig-init', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'cid1' }], actor: { source: 'dingtalk', id: 'u1' },
    human: true, at: '2026-01-01T00:00:00Z', text: 'Initial request', meta: {},
  })
  store.triggers.save({
    id: 'trig-followup', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'cid1' }], actor: { source: 'dingtalk', id: 'u1' },
    human: true, at: '2026-01-01T00:01:00Z', text: 'Fix image 404 in PR description', meta: {},
  })
  store.triggers.saveDisposition('trig-followup', { fanout: ['t-sync'], acked: ['t-sync'], at: '2026-01-01T00:01:00Z' })

  const followTicket = makeTicket('t-sync', {
    origin: { triggerId: 'trig-init', triggerIds: ['trig-init'] },
    assignments: [{ id: 'asg-sync', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    execution: { name: 'work-read-sync', directory: workDir, assignment: 'Initial work' },
    inputs: [{ id: 'in-follow-1', kind: 'trigger', triggerId: 'trig-followup', at: '2026-01-01T00:01:00Z', human: true }],
    undelivered: ['in-follow-1'],
    follows: [{ thread: 'github:gitea:https://git.example.com:a/b:18', own: true }],
  })
  store.tickets.save(followTicket)

  const readCalls: Array<{ ticketId: string; inputIds: string[]; at?: string }> = []
  const handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
  const engine = {
    assignmentStarted: (tid: string, aid: string) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({ ...t, assignments: t.assignments.map(a => a.id === aid ? { ...a, state: 'running', startedAt: new Date().toISOString() } : a) })
    },
    inputsDelivered: (tid: string, aid: string, ids: string[]) => {
      const t = store.tickets.get(tid)!
      store.tickets.save({
        ...t,
        undelivered: t.undelivered.filter(id => !ids.includes(id)),
        assignments: t.assignments.map(a => a.id === aid ? { ...a, deliveredAt: new Date().toISOString() } : a),
        inputs: t.inputs.map(i => i.kind === 'trigger' && ids.includes(i.id) ? { ...i, readAt: i.readAt ?? null, deliveredTo: aid } : i),
      })
    },
    inputsRead: (tid: string, ids: string[], at?: string) => {
      readCalls.push({ ticketId: tid, inputIds: ids, ...(at ? { at } : {}) })
      const t = store.tickets.get(tid)!
      store.tickets.save({
        ...t,
        inputs: t.inputs.map(i => i.kind === 'trigger' && ids.includes(i.id) ? { ...i, readAt: i.readAt || at || new Date().toISOString() } : i),
      })
    },
    turnEnded: () => {},
    deliveryFailed: () => {},
    assignmentInterrupted: () => {},
    report: (tid: string) => store.tickets.get(tid)!,
  }

  const registry = new DefaultAgentRegistry()
  registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile } }),
    resolveBinding: (_ref, bid) => driver.getBinding(bid.replace(/^bind-/, '')),
  })
  driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
    engine, store,
    effects: { handle: (kind, fn) => { handlers.set(kind, fn as never) }, enqueue: (kind, key, payload) => { void handlers.get(kind)?.(payload, key) } },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    machine: { stateDir: dir }, lifetime: new AbortController().signal,
    sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
    slots: new WorkerSlots(() => driver.runningTicketIds(), () => 2),
    gateway: new LocalExecutionGateway(host), toolNamesForTicket: () => [],
    closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
  })

  try {
    driver.start(followTicket, followTicket.assignments[0]!)
    await vi.waitFor(() => expect(readCalls.some(c => c.inputIds.includes('in-follow-1'))).toBe(true), { timeout: 4000 })
    const updated = store.tickets.get('t-sync')!
    expect(updated.inputs[0]!.kind === 'trigger' && typeof updated.inputs[0]!.readAt === 'string').toBe(true)
    expect(store.execution.getInput('t-sync', 'in-follow-1')?.evidence).toBe('consumed')

    // Simulate legacy stuck ticket on restart: readAt is null, PR already merged, execution_event has turn-observed.
    store.tickets.save({
      ...updated,
      inputs: updated.inputs.map(i => i.kind === 'trigger' ? { ...i, readAt: null } : i),
      follows: [{ thread: 'github:gitea:https://git.example.com:a/b:18', own: true, closed: { at: '2026-01-01T00:05:00Z', outcome: 'merged' } }],
    })
    readCalls.length = 0
    driver.resume()
    expect(readCalls.some(c => c.ticketId === 't-sync' && c.inputIds.includes('in-follow-1'))).toBe(true)
    const healed = store.tickets.get('t-sync')!
    expect(healed.inputs[0]!.kind === 'trigger' && typeof healed.inputs[0]!.readAt === 'string').toBe(true)
  } finally {
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
})

it('AgentHost.readTranscript merges paired tool start/complete events, separates reasoning, deduplicates trailing candidate, and paginates latest-first', async () => {
  const store = new Store(join(dir, 'transcript.sqlite'))
  const registry = new DefaultAgentRegistry()
  const toolService = new ControlToolService({
    store, ledger: store.execution, executorToolsHost: { store, engine: {} as never } as never,
    stateDir: dir, skillEnvFile: join(dir, 'missing-skill-env.json'), subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution, registry, toolService,
    resolveRuntime: id => ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: 'codex', configRevision: 'r1', options: {} }),
    resolveBinding: () => undefined,
  })
  const ref: AttemptRef = {
    scope: { profileId: 'default', ticketId: 't-tr', assignmentId: 'asg-tr' },
    runId: 'run-tr', attemptId: 'att-tr', attemptNumber: 1, fence: 1,
  }
  const emit = (seq: number, payload: ExecutionEventPayload) => {
    store.execution.appendEvent(ref, `ev-${seq}`, payload, `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`)
  }
  try {
    store.execution.saveRun({
      runId: 'run-tr', scope: ref.scope,
      target: { id: 'local-codex', placement: 'local', nodeId: 'self', providerId: 'codex', runtimeId: 'local-codex', configRevision: 'r1' },
      createdAt: '2026-01-01T00:00:00Z', configDigest: 'd1', currentAttemptId: 'att-tr',
    })
    store.execution.saveAttempt({
      attemptId: 'att-tr', runId: 'run-tr', scope: ref.scope,
      attemptNumber: 1, fence: 1, nodeIncarnation: 'inc-1', adapterVersion: '1', createdAt: '2026-01-01T00:00:00Z',
      observation: { ref, nodeIncarnation: 'inc-1', state: 'idle', lastEventSeq: 0, ownedWork: 'confirmed-stopped' },
    })

    emit(1, { kind: 'user.input', turnId: 'turn-1', text: 'Please inspect package files', inputIds: ['in-1'] })
    emit(2, { kind: 'turn.started', turnId: 'turn-1' })
    emit(3, { kind: 'progress', text: 'Let me inspect package files first.', nativeKind: 'reasoning' })
    emit(4, { kind: 'progress', text: 'Running command: ls -la', nativeKind: 'command_execution' })
    emit(5, { kind: 'progress', text: 'Command completed (exit 0): ls -la', nativeKind: 'command_execution' })
    emit(6, { kind: 'progress', text: 'Calling MCP dsh_worker.orchestrator_read', nativeKind: 'mcp_tool_call' })
    emit(7, { kind: 'progress', text: 'MCP dsh_worker.orchestrator_read completed', nativeKind: 'mcp_tool_call' })
    emit(8, { kind: 'progress', text: 'Inspected files and read ticket details.', nativeKind: 'agent_message' })
    emit(9, { kind: 'result.candidate', turnId: 'turn-1', content: [{ kind: 'text', text: 'Inspected files and read ticket details.' }] })
    emit(10, { kind: 'progress', text: 'Calling MCP dsh_worker.orchestrator_report', nativeKind: 'mcp_tool_call' })
    emit(11, { kind: 'turn.ended', turnId: 'turn-1', status: 'completed' })

    const page = await host.readTranscript(ref)
    expect(page.entries.map(e => ({ role: e.role, kind: e.kind }))).toEqual([
      { role: 'system', kind: 'turn-start' },
      { role: 'user', kind: 'message' },
      { role: 'assistant', kind: 'reasoning' },
      { role: 'tool', kind: 'tool' },
      { role: 'tool', kind: 'tool' },
      { role: 'assistant', kind: 'message' },
      { role: 'tool', kind: 'tool' },
      { role: 'system', kind: 'turn-end' },
    ])
    expect(page.entries[1]!.text).toBe('Please inspect package files')
    expect(page.entries[3]!.tool).toMatchObject({ category: 'command', summary: 'ls -la', status: 'done', exitCode: 0 })
    expect(page.entries[4]!.tool).toMatchObject({ category: 'mcp', name: 'dsh_worker.orchestrator_read', status: 'done' })
    // Unfinished tool call in an ended turn settles instead of remaining `running`.
    expect(page.entries[6]!.tool).toMatchObject({ category: 'mcp', name: 'dsh_worker.orchestrator_report', status: 'done' })

    // Tail pagination: sliceTranscriptPage returns newest N entries and `before:<N>` cursor for earlier items
    const many = Array.from({ length: 65 }, (_, idx) => ({ id: `m-${idx}`, at: '', role: 'assistant' as const, kind: 'message' as const, text: `msg-${idx}` }))
    const latest = sliceTranscriptPage(many, undefined, 25)
    expect(latest.entries).toHaveLength(25)
    expect(latest.entries[0]!.id).toBe('m-40')
    expect(latest.entries[24]!.id).toBe('m-64')
    expect(latest.nextCursor).toBe('before:40')
    const earlier = sliceTranscriptPage(many, latest.nextCursor, 25)
    expect(earlier.entries).toHaveLength(25)
    expect(earlier.entries[0]!.id).toBe('m-15')
    expect(earlier.nextCursor).toBe('before:15')
  } finally {
    await host.shutdown()
    store.close()
  }
})

it('CodexAdapter cleans up background grandchild processes left behind after codex exits 0', async () => {
  const orphanPidFile = join(dir, 'orphan.pid')
  const promptLog = join(dir, 'orphan-prompt.txt')
  const jsFile = join(dir, 'orphan-codex.mjs')
  const binFile = join(dir, 'orphan-codex.sh')
  writeFileSync(jsFile, `
import { readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
writeFileSync(${JSON.stringify(promptLog)}, readFileSync(0, 'utf8'), 'utf8')
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(orphanPidFile)}, String(child.pid), 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'uuid-orphan' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'it-1', type: 'agent_message', text: 'Started bg server and exited' } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n')
process.exit(0)
`, 'utf8')
  writeFileSync(binFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
  chmodSync(binFile, 0o755)

  const adapter = new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) })
  const emitted: ExecutionEventPayload[] = []
  const session = await adapter.open({
    ref: makeRef('t-orphan', 'att-orphan', 1),
    runtime: { id: 'local-codex', nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFile, configRevision: 'r1', options: { binary: binFile } },
    workspace: { nodeId: 'self', workspaceId: dir, directory: dir, repository: null, verifiedAt: '2026-01-01T00:00:00Z' },
    spec: makeSpec('t-orphan'),
  }, {
    emit: async ({ payload }) => { emitted.push(payload) },
    controlCall: async () => { throw new Error('unused') },
  }, new AbortController().signal)

  try {
    await session.submit({
      id: 'turn-orphan',
      mode: 'next-turn',
      inputs: [{ id: 'in-1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'Run test server' }] }],
      providedThroughSeq: 1,
    }, new AbortController().signal)

    await vi.waitFor(() => expect(emitted.some(e => e.kind === 'turn.ended')).toBe(true), { timeout: 5000 })
    const orphanPid = Number(readFileSync(orphanPidFile, 'utf8').trim())
    expect(orphanPid).toBeGreaterThan(0)
    expect(readFileSync(promptLog, 'utf8')).toContain('Do not leave background servers')
    // On POSIX, the detached turn process group must already be reaped when turn.ended emits.
    let alive = false
    try { process.kill(orphanPid, 0); alive = true } catch { alive = false }
    expect(alive).toBe(false)
  } finally {
    await session.close()
  }
})

it('enforces Phase A invariants: R04 concurrent pending/conflict control calls, R06 startup terminal failure, R03 non-read turn.failed, R01/R02/R05 durable cancel and orphan lock', async () => {
  // 1) R04: 20 concurrent calls with identical callId coalesce to 1 execution; conflicting args/fence reject before handler; orphaned pending stays unknown.
  const store = new Store(join(dir, 'phase-a.sqlite'))
  const ticketR04 = makeTicket('t-r04')
  store.tickets.save(ticketR04)
  let sideEffects = 0
  const r04Engine = { report: () => { sideEffects++; return ticketR04 } }
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { store, engine: r04Engine, github: { deployment: { github: { login: 'agent-bot' } } } } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'missing-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const refR04 = makeRef('t-r04', 'att-r04', 1, 1)
  store.execution.saveRun({ runId: refR04.runId, scope: refR04.scope, target: makeSpec('t-r04').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1' })
  store.execution.saveAttempt({ ...refR04, nodeIncarnation: 'n1', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref: refR04, nodeIncarnation: 'n1', state: 'running', ownedWork: 'active', lastEventSeq: 0 } })
  const r04Binding: ToolBinding = { bindingId: 'bind-r04', toolNames: ['orchestrator_report'], schemaRevision: 'v1' }
  const origToolsFor = toolService.toolsFor.bind(toolService)
  let slowExecCount = 0
  vi.spyOn(toolService, 'toolsFor').mockImplementation((tk: Ticket) => {
    const base = origToolsFor(tk)
    const reportTool = base.tools.get('orchestrator_report')!
    base.tools.set('orchestrator_report', {
      ...reportTool,
      execute: async () => {
        slowExecCount++
        await new Promise(r => setTimeout(r, 30))
        return { ok: true, count: slowExecCount }
      },
    })
    return base
  })

  try {
    const deadline = new Date(Date.now() + 30_000).toISOString()
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        toolService.invoke(
          { kind: 'agent-host', ref: refR04, bindingId: 'bind-r04', deadline },
          r04Binding,
          { callId: 'call-concurrent-1', kind: 'tool', name: 'orchestrator_report', arguments: { state: 'progress', summary: 'x' } },
          new AbortController().signal,
        ),
      ),
    )
    expect(slowExecCount).toBe(1)
    expect(results.every(r => r.state === 'ok')).toBe(true)

    const conflictArgs = await toolService.invoke(
      { kind: 'agent-host', ref: refR04, bindingId: 'bind-r04', deadline },
      r04Binding,
      { callId: 'call-concurrent-1', kind: 'tool', name: 'orchestrator_report', arguments: { state: 'ready', summary: 'different' } },
      new AbortController().signal,
    )
    expect(conflictArgs).toMatchObject({ state: 'error', error: { code: 'CALL_CONFLICT' } })
    expect(slowExecCount).toBe(1)

    // Crash recovery: an unresolved pending call turns into `unknown` and never re-executes on a fresh host.
    store.execution.beginControlCall({
      version: 1,
      callId: 'call-crash-pending',
      kind: 'tool',
      name: 'orchestrator_report',
      arguments: { state: 'progress', summary: 'crashed' },
      ref: refR04,
      deadline,
    })
    expect(store.execution.markPendingControlCallsUnknown()).toBe(1)
    const afterCrash = await toolService.invoke(
      { kind: 'agent-host', ref: refR04, bindingId: 'bind-r04', deadline },
      r04Binding,
      { callId: 'call-crash-pending', kind: 'tool', name: 'orchestrator_report', arguments: { state: 'progress', summary: 'crashed' } },
      new AbortController().signal,
    )
    expect(afterCrash).toMatchObject({ state: 'unknown', error: { code: 'CALL_UNRESOLVED' } })
    expect(slowExecCount).toBe(1)

    // 2) R03: turn.started followed immediately by turn.failed never triggers inputsRead.
    const jsFailAfterTurnStart = join(dir, 'r03-fail.mjs')
    const binFail = join(dir, 'r03-fail.sh')
    writeFileSync(jsFailAfterTurnStart, `
import { readFileSync } from 'node:fs'
readFileSync(0, 'utf8')
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'uuid-r03' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'Invalid API key' } }) + '\\n')
process.exit(1)
`, 'utf8')
    writeFileSync(binFail, `#!/bin/sh\nexec "${process.execPath}" "${jsFailAfterTurnStart}" "$@"\n`, 'utf8')
    chmodSync(binFail, 0o755)

    const r03Ticket = makeTicket('t-r03', {
      assignments: [{ id: 'asg-r03', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
      inputs: [{ id: 'in-r03', kind: 'trigger', triggerId: 'trig-r03', at: '2026-01-01T00:00:00Z', human: true }],
      undelivered: ['in-r03'],
    })
    store.triggers.save({ id: 'trig-r03', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'c1' }], actor: { source: 'dingtalk', id: 'u1' }, human: true, at: '2026-01-01T00:00:00Z', text: 'Do work', meta: {} })
    store.tickets.save(r03Ticket)

    const r03Reports: Array<{ ticketId: string; state: string; summary: string }> = []
    const r03ReadCalls: string[][] = []
    const r03Handlers = new Map<string, (payload: any, key: string) => Promise<void>>()
    const registry = new DefaultAgentRegistry()
    registry.register(new CodexAdapter({ stateDir: dir, toolsForTicket: () => [], environmentForTicket: () => ({}) }))
    let missingRuntime = false
    const host = new AgentHost({
      ledger: store.execution,
      registry,
      toolService,
      resolveRuntime: id => missingRuntime ? undefined : ({ id, nodeId: 'self', providerId: 'codex', connection: 'exec-jsonl', installationRef: binFail, configRevision: 'r1', options: { binary: binFail } }),
      resolveBinding: () => undefined,
    })
    let driver!: HostedAgentDriver
    driver = new HostedAgentDriver({
      context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) } } as never,
      engine: {
        assignmentStarted: () => {},
        inputsDelivered: (tid, _aid, ids) => {
          const t = store.tickets.get(tid)!
          store.tickets.save({ ...t, undelivered: t.undelivered.filter(x => !ids.includes(x)), inputs: t.inputs.map(i => i.kind === 'trigger' ? { ...i, readAt: null } : i) })
        },
        inputsRead: (_tid, ids) => { r03ReadCalls.push(ids) },
        turnEnded: () => {},
        deliveryFailed: () => {},
        assignmentInterrupted: () => {},
        report: (tid, rep) => { r03Reports.push({ ticketId: tid, state: rep.state, summary: rep.summary }); return store.tickets.get(tid)! },
      },
      store,
      effects: { handle: (k, fn) => { r03Handlers.set(k, fn as never) }, enqueue: (k, key, payload) => { void r03Handlers.get(k)?.(payload, key) } },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      machine: { stateDir: dir },
      lifetime: new AbortController().signal,
      sessions: { relay: () => {}, promptVersion: () => ({} as never), mayRead: () => true },
      prompts: { current: () => ({ revision: 0, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
      slots: new WorkerSlots(() => driver.runningTicketIds(), () => 4),
      gateway: new LocalExecutionGateway(host),
      toolNamesForTicket: () => [],
      closing: () => false,
      paused: () => false,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })

    driver.start(r03Ticket, r03Ticket.assignments[0]!)
    await vi.waitFor(() => expect(r03Reports.some(r => r.ticketId === 't-r03')).toBe(true), { timeout: 5000 })
    expect(r03Reports.find(r => r.ticketId === 't-r03')!.state).toBe('failed')
    expect(r03ReadCalls).toEqual([])
    const r03After = store.tickets.get('t-r03')!
    expect(r03After.inputs[0]!.kind === 'trigger' && r03After.inputs[0]!.readAt).toBeNull()

    // 3) R06: ADAPTER_UNAVAILABLE (missing runtime during start) surfaces as `failed` (not `waiting`).
    missingRuntime = true
    const r06Ticket = makeTicket('t-r06', { assignments: [{ id: 'asg-r06', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }] })
    store.tickets.save(r06Ticket)
    driver.start(r06Ticket, r06Ticket.assignments[0]!)
    await vi.waitFor(() => expect(r03Reports.some(r => r.ticketId === 't-r06')).toBe(true), { timeout: 4000 })
    expect(r03Reports.find(r => r.ticketId === 't-r06')).toMatchObject({ state: 'failed', summary: expect.stringContaining('No adapter') })

    // 4) R02 + R05: Orphaned running attempt across host restart locks workspace instead of launching a second writer.
    missingRuntime = false
    const refOrphan = makeRef('t-orphan-lock', 'att-orphan-lock', 1, 1)
    const orphanTicket = makeTicket('t-orphan-lock', {
      assignments: [{ id: refOrphan.scope.assignmentId, state: 'running', createdAt: '2026-01-01T00:00:00Z' }],
    })
    store.tickets.save(orphanTicket)
    store.execution.saveRun({ runId: refOrphan.runId, scope: refOrphan.scope, target: makeSpec('t-orphan-lock').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1', currentAttemptId: refOrphan.attemptId })
    store.execution.saveAttempt({ ...refOrphan, nodeIncarnation: 'old-inc', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref: refOrphan, nodeIncarnation: 'old-inc', state: 'running', ownedWork: 'active', lastEventSeq: 1 } })
    const rec = await host.reconcile(refOrphan)
    expect(rec.disposition).toBe('orphaned')
    expect(rec.observation.ownedWork).toBe('unknown')

    driver.resume()
    await vi.waitFor(() => expect(store.execution.getAttempt('att-orphan-lock')?.observation.ownedWork).toBe('unknown'), { timeout: 4000 })
    await vi.waitFor(() => expect(r03Reports.some(r => r.ticketId === 't-orphan-lock')).toBe(true), { timeout: 4000 })
    expect(r03Reports.find(r => r.ticketId === 't-orphan-lock')).toMatchObject({ state: 'failed', summary: expect.stringContaining('orphaned') })

    // Launching a fresh attempt while the previous attempt is still ownedWork=unknown must also be refused.
    r03Reports.length = 0
    driver.start(orphanTicket, orphanTicket.assignments[0]!)
    await vi.waitFor(() => expect(r03Reports.some(r => r.ticketId === 't-orphan-lock')).toBe(true), { timeout: 4000 })
    expect(r03Reports.find(r => r.ticketId === 't-orphan-lock')).toMatchObject({ state: 'failed', summary: expect.stringContaining('unconfirmed background work') })

    // 5) R01: stop() enqueues durable `hosted-cancel` effect.
    const cancelAttempt = makeRef('t-r01', 'att-r01', 1, 1)
    const r01Ticket = makeTicket('t-r01', { assignments: [{ id: cancelAttempt.scope.assignmentId, state: 'running', createdAt: '2026-01-01T00:00:00Z' }] })
    store.tickets.save(r01Ticket)
    store.execution.saveRun({ runId: cancelAttempt.runId, scope: cancelAttempt.scope, target: makeSpec('t-r01').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'r1', currentAttemptId: cancelAttempt.attemptId })
    store.execution.saveAttempt({ ...cancelAttempt, nodeIncarnation: 'old-inc', createdAt: '2026-01-01T00:00:00Z', adapterVersion: '1', observation: { ref: cancelAttempt, nodeIncarnation: 'old-inc', state: 'running', ownedWork: 'active', lastEventSeq: 1 } })
    driver.stop(r01Ticket, r01Ticket.assignments[0]!, 'user stopped')
    await vi.waitFor(() => expect(store.execution.getAttempt('att-r01')?.observation.state).toBe('terminal'), { timeout: 4000 })
    expect(store.execution.getAttempt('att-r01')?.observation.ownedWork).toBe('unknown')

    await driver.shutdown()
    await host.shutdown()
  } finally {
    store.close()
  }
}, 15_000)
