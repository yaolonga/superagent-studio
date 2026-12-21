import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClaudeStreamJsonDecoder } from '@superagent-studio/agent-host/providers/claude/stream-json'
import { CodexAdapter } from '@superagent-studio/agent-host/providers/codex/adapter'
import { CLAUDE_CAPABILITIES, ClaudeAdapter, buildClaudeExecArgs, normalizeAnthropicBaseUrl } from '@superagent-studio/agent-host/providers/claude/adapter'
import {
  claudeHomeOverride,
  detectClaudeAuth,
  discoverClaudeCatalog,
  discoverClaudeRuntime,
  resolveClaudeCandidates,
} from '@superagent-studio/agent-host/providers/claude/discovery'
import { DefaultTargetResolver } from '../src/execution/application/target-resolver.ts'
import { HostedAgentDriver } from '../src/execution/application/hosted-driver.ts'
import { WorkerSlots } from '../src/execution/application/slots.ts'
import { AgentHost, LocalExecutionGateway } from '@superagent-studio/agent-host/host'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { ControlToolService } from '../src/execution/agent-host/tool-service.ts'
import { Engine } from '@superagent-studio/core/engine'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import type { Ticket } from '@superagent-studio/core'
import type { AttemptRef, ExecutionCommand, StartSpec, ToolBinding } from '@superagent-studio/contracts/hosted'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-runtime-test-'))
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

const makeSpec = (ticketId: string, sessionId?: string): StartSpec => ({
  target: {
    id: 'local-claude-code',
    placement: 'local',
    nodeId: 'self',
    providerId: 'claude-code',
    runtimeId: 'local-claude-code',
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
  negotiated: CLAUDE_CAPABILITIES,
  tools: { bindingId: `bind-${ticketId}`, toolNames: ['orchestrator_ack'], schemaRevision: 'v1' },
  budget: { maxTurnMs: 30_000 },
  continuity: sessionId
    ? {
        kind: 'resume',
        conversation: {
          key: `conv-${ticketId}`,
          providerId: 'claude-code',
          nodeId: 'self',
          runtimeId: 'local-claude-code',
          continuity: 'native-session',
          nativeThreadId: sessionId,
          nativeSessionId: sessionId,
        },
      }
    : { kind: 'new', conversationKey: `conv-${ticketId}` },
})

const makeRef = (ticketId: string, attemptId: string, fence: number, attemptNumber = fence): AttemptRef => ({
  scope: { profileId: 'default', ticketId, assignmentId: `asg-${ticketId}` },
  runId: `run-${ticketId}`,
  attemptId,
  attemptNumber,
  fence,
})

function writeFakeWrapper(basePath: string, jsFile: string): string {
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

function writeFakeClaude(logFile: string, options: {
  hangForever?: boolean
  sessionId?: string
  failResult?: boolean
  failExitCode?: number
  failStderr?: string
  callMcpAck?: boolean
} = {}): string {
  const jsFile = join(dir, `fake-claude-${Math.random().toString(36).slice(2)}.mjs`)
  writeFileSync(jsFile, `
import { appendFileSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

const args = process.argv.slice(2)
const stdin = ${options.hangForever ? "''" : "readFileSync(0, 'utf8')"}
const mcpFlag = args.indexOf('--mcp-config')
const mcpConfig = mcpFlag >= 0 && args[mcpFlag + 1] ? JSON.parse(readFileSync(args[mcpFlag + 1], 'utf8')) : null
let mcpAckResponse = null

if (${options.callMcpAck ? 'true' : 'false'} && mcpConfig?.mcpServers?.dsh_worker) {
  const srv = mcpConfig.mcpServers.dsh_worker
  mcpAckResponse = await new Promise((resolve, reject) => {
    const child = spawn(srv.command, srv.args || [], { env: { ...process.env, ...(srv.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', chunk => {
      out += chunk.toString('utf8')
      for (const line of out.split('\\n').filter(Boolean)) {
        const msg = JSON.parse(line)
        if (msg.id === 2) {
          child.kill()
          resolve(msg.result)
        }
      }
    })
    child.on('error', reject)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'orchestrator_ack', arguments: { trigger_id: 'trig-1', text: 'started' } } }) + '\\n')
  })
}

appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args,
  stdin,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  dshVar: process.env.DSH_SUPERAGENT_TICKET ?? null,
  secretLeaked: Boolean(process.env.HOST_SECRET_ENV),
  hasMcpConfig: Boolean(mcpConfig?.mcpServers?.dsh_worker),
  mcpTokenInEnv: Boolean(mcpConfig?.mcpServers?.dsh_worker?.env?.DSH_WORKER_MCP_TOKEN),
  mcpAckResponse,
}) + '\\n')

if (${options.hangForever ? 'true' : 'false'}) {
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  setInterval(() => {}, 1000)
} else if (${options.failResult ? 'true' : 'false'}) {
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(options.sessionId ?? 'sess-fail-1')} }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: ${JSON.stringify(options.sessionId ?? 'sess-fail-1')}, errors: ['Reached max turns'] }) + '\\n')
  process.exit(1)
} else if (${options.failExitCode !== undefined ? 'true' : 'false'}) {
  process.stderr.write(${JSON.stringify(options.failStderr ?? '')})
  process.exit(${options.failExitCode ?? 1})
} else {
  const sessionId = ${JSON.stringify(options.sessionId ?? 'sess-claude-1111')}
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, uuid: 'u-init-1' }) + '\\r\\n')
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    session_id: sessionId,
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Inspecting workspace files' },
        { type: 'tool_use', id: 'tu-bash-1', name: 'Bash', input: { command: 'git status' } },
      ],
    },
  }) + '\\n')
  process.stdout.write(JSON.stringify({
    type: 'user',
    session_id: sessionId,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu-bash-1', is_error: false, content: 'clean working tree' }],
    },
  }) + '\\n')
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    session_id: sessionId,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done coding without report' }],
    },
  }) + '\\n')
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    result: 'Done coding without report',
    usage: { input_tokens: 20, output_tokens: 8 },
  }) + '\\n')
  process.exit(0)
}
`, 'utf8')
  return writeFakeWrapper(join(dir, `fake-claude-${Math.random().toString(36).slice(2)}`), jsFile)
}

it('decodes Claude stream-json events including UTF-8 splits, thinking, tool_use/tool_result, malformed lines, and error results', () => {
  const decoder = new ClaudeStreamJsonDecoder(1024)
  const textLine = Buffer.from(JSON.stringify({
    type: 'assistant',
    session_id: 'sess-1',
    message: { content: [{ type: 'text', text: '修复完成：你好世界' }] },
  }) + '\r\n', 'utf8')
  const cut = 32
  const events = [
    ...decoder.push(Buffer.from('{"type":"system","subtype":"init","session_id":"sess-1","uuid":"u1"}\r\nnot-json\n', 'utf8')),
    ...decoder.push(textLine.subarray(0, cut)),
    ...decoder.push(textLine.subarray(cut)),
    ...decoder.push(Buffer.from(JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'Checking edge cases' },
          { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } },
          { type: 'tool_use', id: 'c2', name: 'mcp__dsh_worker__orchestrator_ack', input: { message: 'ok' } },
          { type: 'tool_use', id: 'c3', name: 'Read', input: { file_path: 'src/index.ts' } },
          { type: 'tool_use', id: 'c4', name: 'Grep', input: { pattern: 'ClaudeAdapter' } },
        ],
      },
    }) + '\n', 'utf8')),
    ...decoder.push(Buffer.from(JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'c1', is_error: true, content: [{ type: 'text', text: '1 test failed' }] },
        ],
      },
    }) + '\n', 'utf8')),
    ...decoder.push(Buffer.from(`{"type":"assistant","x":"${'y'.repeat(1200)}"}\n`, 'utf8')),
    ...decoder.push(Buffer.from(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'sess-1',
      result: '修复完成：你好世界',
      usage: { input_tokens: 10, output_tokens: 5 },
    }) + '\n', 'utf8')),
    ...decoder.flush(),
  ]

  expect(events.some(e => e.kind === 'thread' && e.threadId === 'sess-1')).toBe(true)
  expect(events.some(e => e.kind === 'turn.started' && e.nativeTurnId === 'u1')).toBe(true)
  expect(events.some(e => e.kind === 'warning' && e.error.code === 'MALFORMED_JSONL')).toBe(true)
  expect(events.some(e => e.kind === 'warning' && e.error.code === 'OVERSIZED_JSONL_LINE')).toBe(true)
  expect(events.some(e => e.kind === 'assistant.text' && e.text === '修复完成：你好世界')).toBe(true)
  expect(events.some(e => e.kind === 'progress' && e.nativeKind === 'thinking' && e.text === 'Checking edge cases')).toBe(true)
  expect(events.some(e => e.kind === 'progress' && e.tool?.category === 'command' && e.tool.callId === 'c1')).toBe(true)
  expect(events.some(e => e.kind === 'progress' && e.tool?.category === 'mcp' && e.tool.name === 'dsh_worker.orchestrator_ack')).toBe(true)
  expect(events.some(e => e.kind === 'progress' && e.tool?.category === 'file' && e.tool.summary === 'src/index.ts')).toBe(true)
  expect(events.some(e => e.kind === 'progress' && e.tool?.category === 'search' && e.tool.summary === 'ClaudeAdapter')).toBe(true)
  expect(events.some(e => e.kind === 'progress' && e.nativeKind === 'tool_result' && e.tool?.callId === 'c1' && e.tool.status === 'error')).toBe(true)
  expect(events.some(e => e.kind === 'turn.completed' && (e.usage as { input_tokens?: number })?.input_tokens === 10)).toBe(true)

  const errDecoder = new ClaudeStreamJsonDecoder()
  const errEvents = [
    ...errDecoder.push(Buffer.from(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '\u200b' }, { type: 'text', text: '\u200b\uFEFF' }] } }) + '\n', 'utf8')),
    ...errDecoder.push(Buffer.from(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['Max turns hit'] }) + '\n', 'utf8')),
    ...errDecoder.flush(),
  ]
  expect(errEvents).toEqual([{ kind: 'turn.failed', message: 'Max turns hit' }])
})

it('discovers Claude CLI precedence, auth modes, model catalog, and skips Windows cross-mount wrappers on Linux/WSL', async () => {
  const binDir = join(dir, 'bin')
  const claudeHome = join(dir, 'claude-home')
  const fakeHome = join(dir, 'fake-home')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(claudeHome, { recursive: true })
  mkdirSync(fakeHome, { recursive: true })

  const customBin = join(binDir, 'claude')
  writeFileSync(customBin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.4 (Claude Code)"; exit 0; fi\n`, 'utf8')
  chmodSync(customBin, 0o755)
  const stubExecProbe = async (binaryPath: string) => {
    const content = readFileSync(binaryPath, 'utf8')
    return { stdout: content.includes('2.1.4') ? '2.1.4 (Claude Code)\n' : '' }
  }

  writeFileSync(join(claudeHome, 'settings.json'), JSON.stringify({
    model: 'claude-sonnet-4-5',
    effortLevel: 'high',
    env: { ANTHROPIC_AUTH_TOKEN: 'sk-ant-test' },
  }), 'utf8')
  writeFileSync(join(claudeHome, 'model_catalog.json'), JSON.stringify({
    models: [
      { slug: 'claude-opus-4-1', display_name: 'Claude Opus 4.1', defaultEffortLevel: 'max', supportedEffortLevels: ['medium', 'high', 'max'] },
      { slug: 'hidden-model', visibility: 'hide' },
    ],
  }), 'utf8')

  const env: NodeJS.ProcessEnv = {
    DSH_SUPERAGENT_CLAUDE_BIN: customBin,
    DSH_SUPERAGENT_CLAUDE_HOME: claudeHome,
    PATH: `/mnt/c/Users/alice/AppData/Roaming/npm:${binDir}`,
  }
  expect(claudeHomeOverride(env)).toBe(claudeHome)
  expect(detectClaudeAuth(claudeHome, env, fakeHome)).toBe('known-valid')

  const candidates = resolveClaudeCandidates({ stateDir: dir, env, homeDir: fakeHome, platform: 'linux' })
  expect(candidates[0]).toEqual({ path: customBin, source: 'env-override' })
  expect(candidates.some(c => c.path.startsWith('/mnt/'))).toBe(false)

  const catalog = discoverClaudeCatalog(claudeHome)
  expect(catalog.defaultModel).toBe('claude-sonnet-4-5')
  expect(catalog.defaultEffort).toBe('high')
  expect(catalog.models[0]).toMatchObject({ slug: 'claude-opus-4-1', defaultEffortLevel: 'max', supportedEffortLevels: ['medium', 'high', 'max'] })
  expect(catalog.models.map(m => m.slug)).toEqual(['claude-opus-4-1', 'claude-sonnet-4-5', 'sonnet', 'opus', 'haiku'])

  const status = await discoverClaudeRuntime({ stateDir: dir, env, homeDir: fakeHome, platform: 'linux', execProbe: stubExecProbe })
  expect(status).toMatchObject({
    state: 'available',
    source: 'env-override',
    binaryPath: customBin,
    binaryVersion: '2.1.4 (Claude Code)',
    authentication: 'known-valid',
    claudeHome,
    defaultModel: 'claude-sonnet-4-5',
    defaultEffort: 'high',
  })

  const nativeJs = join(dir, 'native-claude-ver.mjs')
  writeFileSync(nativeJs, 'console.log("2.1.4 (Claude Code)")\n', 'utf8')
  const nativeBin = writeFakeWrapper(join(dir, 'native-claude'), nativeJs)
  const nativeStatus = await discoverClaudeRuntime({
    stateDir: dir,
    env: { DSH_SUPERAGENT_CLAUDE_BIN: nativeBin, DSH_SUPERAGENT_CLAUDE_HOME: claudeHome, PATH: '' },
    homeDir: fakeHome,
  })
  expect(nativeStatus).toMatchObject({ state: 'available', binaryVersion: '2.1.4 (Claude Code)' })

  const emptyHome = join(dir, 'empty-claude-home')
  mkdirSync(emptyHome, { recursive: true })
  expect(detectClaudeAuth(emptyHome, {}, fakeHome)).toBe('required')
  writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'acc-1' } }), 'utf8')
  expect(detectClaudeAuth(emptyHome, {}, fakeHome)).toBe('known-valid')
})

it('runs ClaudeAdapter turns via AgentHost, merges tool_use/tool_result, forwards MCP tools without leaking tokens on argv, and resumes sessions', async () => {
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  const registry = new DefaultAgentRegistry()
  const logFile = join(dir, 'claude-invocations.jsonl')
  const fakeClaude = writeFakeClaude(logFile, { callMcpAck: true, sessionId: 'sess-claude-xyz' })
  const claudeHome = join(dir, 'claude-home')
  mkdirSync(claudeHome, { recursive: true })

  const ackCalls: string[] = []
  let fakeReportTool = false
  const adapter = new ClaudeAdapter({
    stateDir: dir,
    claudeHome,
    toolsForTicket: () => [{
      name: 'orchestrator_ack',
      description: 'Acknowledge work started',
      parameters: { type: 'object', properties: { message: { type: 'string' } } },
    }],
    environmentForTicket: () => ({ DSH_SUPERAGENT_TICKET: 't1' }),
  })
  registry.register(adapter)

  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: {
      engine: {
        reply: (input: { text: string }) => {
          ackCalls.push(input.text)
          return { id: 'rep-1', status: 'sent', reused: false }
        },
        report: () => { fakeReportTool = true },
        markUnrelated: () => ({}),
        handback: () => ({}),
        followForContext: () => ({}),
      },
      store: {
        tickets: store.tickets,
        replyStatus: () => ({ id: 'rep-1', status: 'sent', channel: 'github', target: 'alice', sentAt: '2026-01-01T00:00:00Z' }),
        atomic: store.atomic.bind(store),
      },
      sessions: { relay: () => {}, notify: () => {} },
      resources: {} as never,
      github: { deployment: { github: { login: 'bot' } } } as never,
      sendReplies: async () => {},
    } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'nonexistent-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })

  const binding: ToolBinding = { bindingId: 'bind-t1', toolNames: ['orchestrator_ack'], schemaRevision: 'v1' }
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({
      id,
      nodeId: 'self',
      providerId: 'claude-code',
      connection: 'exec-jsonl',
      installationRef: fakeClaude,
      configRevision: 'rev-1',
      options: { binary: fakeClaude, model: 'sonnet', effort: 'high', permissionMode: 'acceptEdits' },
    }),
    resolveBinding: () => binding,
  })
  const gateway = new LocalExecutionGateway(host)

  store.tickets.save(makeTicket('t1'))
  const nums = store.execution.nextAttemptNumbers('t1')
  const ref = makeRef('t1', 'att-1', nums.fence, nums.attemptNumber)
  store.execution.saveRun({
    runId: ref.runId,
    scope: ref.scope,
    target: makeSpec('t1').target,
    createdAt: '2026-01-01T00:00:00Z',
    configDigest: 'rev-1',
  })

  expect(buildClaudeExecArgs({
    permissionMode: 'bypassPermissions',
    model: 'opus',
    effort: 'xhigh',
    mcpConfigPath: '/tmp/mcp.json',
    resumeSessionId: 'sess-99',
  })).toEqual([
    '-p', '--verbose', '--output-format', 'stream-json',
    '--permission-mode', 'bypassPermissions',
    '--mcp-config', '/tmp/mcp.json',
    '--model', 'opus',
    '--effort', 'xhigh',
    '--resume', 'sess-99',
  ])

  process.env.HOST_SECRET_ENV = 'secret-parent-env'
  try {
    const startReceipt = await gateway.dispatch({
      version: 1,
      commandId: 'cmd-claude-start',
      ordinal: 1,
      ref,
      issuedAt: '2026-01-01T00:00:00Z',
      kind: 'start',
      spec: makeSpec('t1'),
      initialTurn: {
        id: 'turn-1',
        mode: 'next-turn',
        inputs: [{ id: 'in-1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'Inspect and report' }] }],
        providedThroughSeq: 1,
      },
    })
    expect(startReceipt.state).toBe('durably-accepted')

    await vi.waitFor(async () => {
      const obs = await gateway.inspect(ref)
      expect(obs?.state).toBe('idle')
    }, { timeout: 10_000 })

    expect(fakeReportTool).toBe(false)
    expect(ackCalls).toEqual(['started'])

    const transcript = await gateway.readTranscript(ref)
    expect(transcript.entries.some(e => e.kind === 'reasoning' && e.text === 'Inspecting workspace files')).toBe(true)
    expect(transcript.entries.some(e => e.kind === 'message' && e.text === 'Inspecting workspace files')).toBe(false)
    expect(transcript.entries.some(e => e.kind === 'tool' && e.tool?.callId === 'tu-bash-1' && e.tool.status === 'done' && e.tool.output?.includes('clean working tree'))).toBe(true)

    const events = await gateway.readEvents(ref, 0, 100)
    expect(events.events.some(e => e.payload.kind === 'turn.ended' && e.payload.status === 'completed')).toBe(true)
    expect(events.events.some(e => e.payload.kind === 'input.evidence' && e.payload.receipt.evidence === 'consumed')).toBe(true)

    // Follow-up turn on same session should pass --resume sess-claude-xyz
    const followReceipt = await gateway.dispatch({
      version: 1,
      commandId: 'cmd-claude-turn-2',
      ordinal: 2,
      ref,
      issuedAt: '2026-01-01T00:01:00Z',
      kind: 'submit',
      turn: {
        id: 'turn-2',
        mode: 'next-turn',
        inputs: [{ id: 'in-2', ticketSeq: 2, source: 'request', content: [{ kind: 'text', text: 'Follow up' }] }],
        providedThroughSeq: 2,
      },
    })
    expect(followReceipt.state).toBe('durably-accepted')

    await vi.waitFor(async () => {
      const ev = await gateway.readEvents(ref, 0, 100)
      expect(ev.events.filter(item => item.payload.kind === 'turn.ended')).toHaveLength(2)
    }, { timeout: 10_000 })

    const invocations = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(invocations).toHaveLength(2)
    expect(invocations[0]).toMatchObject({
      claudeConfigDir: claudeHome,
      dshVar: 't1',
      secretLeaked: false,
      hasMcpConfig: true,
      mcpTokenInEnv: true,
    })
    expect(invocations[0].mcpAckResponse).toBeTruthy()
    expect(invocations[0].args.join(' ')).not.toContain('Bearer')
    expect(invocations[0].args).toContain('--permission-mode')
    expect(invocations[0].args).toContain('acceptEdits')
    expect(invocations[0].args).toContain('--model')
    expect(invocations[0].args).toContain('sonnet')
    expect(invocations[0].args).toContain('--effort')
    expect(invocations[0].args).toContain('high')
    expect(invocations[1].args).toContain('--resume')
    expect(invocations[1].args).toContain('sess-claude-xyz')
  } finally {
    delete process.env.HOST_SECRET_ENV
    await host.shutdown()
    store.close()
  }
})

it('does not mark inputs consumed on failed Claude turn and enforces maxTurnMs hard timeout with child cleanup', async () => {
  const store = new Store(join(dir, 'orchestrator-fail.sqlite'))
  const registry = new DefaultAgentRegistry()
  const logFail = join(dir, 'fail.jsonl')
  const failBin = writeFakeClaude(logFail, { failResult: true })

  registry.register(new ClaudeAdapter({
    stateDir: dir,
    toolsForTicket: () => [],
    environmentForTicket: () => ({}),
  }))

  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: {} as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'nonexistent-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })

  let currentBin = failBin
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({
      id,
      nodeId: 'self',
      providerId: 'claude-code',
      connection: 'exec-jsonl',
      installationRef: currentBin,
      configRevision: 'rev-1',
      options: { binary: currentBin, permissionMode: 'bypassPermissions' },
    }),
    resolveBinding: id => ({ bindingId: id.runId, toolNames: [], schemaRevision: 'v1' }),
  })
  const gateway = new LocalExecutionGateway(host)

  store.tickets.save(makeTicket('t-fail'))
  const nums1 = store.execution.nextAttemptNumbers('t-fail')
  const ref1 = makeRef('t-fail', 'att-fail', nums1.fence, nums1.attemptNumber)
  store.execution.saveRun({
    runId: ref1.runId,
    scope: ref1.scope,
    target: makeSpec('t-fail').target,
    createdAt: '2026-01-01T00:00:00Z',
    configDigest: 'rev-1',
  })

  await gateway.dispatch({
    version: 1,
    commandId: 'cmd-fail',
    ordinal: 1,
    ref: ref1,
    issuedAt: '2026-01-01T00:00:00Z',
    kind: 'start',
    spec: makeSpec('t-fail'),
    initialTurn: {
      id: 'turn-fail',
      mode: 'next-turn',
      inputs: [{ id: 'in-f1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'Fail cleanly' }] }],
      providedThroughSeq: 1,
    },
  })

  await vi.waitFor(async () => {
    const ev = await gateway.readEvents(ref1, 0, 100)
    expect(ev.events.some(item => item.payload.kind === 'turn.ended' && item.payload.status === 'failed')).toBe(true)
  }, { timeout: 10_000 })

  const failEvents = await gateway.readEvents(ref1, 0, 100)
  expect(failEvents.events.some(e => e.payload.kind === 'input.evidence' && e.payload.receipt.evidence === 'consumed')).toBe(false)

  // Now verify hard timeout kills hung CLI + grandchild cleanly
  currentBin = writeFakeClaude(join(dir, 'hang.jsonl'), { hangForever: true })
  store.tickets.save(makeTicket('t-hang'))
  const nums2 = store.execution.nextAttemptNumbers('t-hang')
  const ref2 = makeRef('t-hang', 'att-hang', nums2.fence, nums2.attemptNumber)
  store.execution.saveRun({
    runId: ref2.runId,
    scope: ref2.scope,
    target: makeSpec('t-hang').target,
    createdAt: '2026-01-01T00:00:00Z',
    configDigest: 'rev-1',
  })

  const shortTimeoutSpec = { ...makeSpec('t-hang'), budget: { maxTurnMs: 250 } }
  await gateway.dispatch({
    version: 1,
    commandId: 'cmd-hang',
    ordinal: 1,
    ref: ref2,
    issuedAt: '2026-01-01T00:00:00Z',
    kind: 'start',
    spec: shortTimeoutSpec,
    initialTurn: {
      id: 'turn-hang',
      mode: 'next-turn',
      inputs: [{ id: 'in-h1', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'Hang forever' }] }],
      providedThroughSeq: 1,
    },
  })

  await vi.waitFor(async () => {
    const ev = await gateway.readEvents(ref2, 0, 100)
    const ended = ev.events.find(item => item.payload.kind === 'turn.ended')
    expect(ended?.payload.kind).toBe('turn.ended')
    if (ended?.payload.kind === 'turn.ended') {
      expect(ended.payload.status).toBe('failed')
      expect(ended.payload.error?.code).toBe('CLAUDE_TURN_TIMEOUT')
    }
  }, { timeout: 10_000 })

  const hangObs = await gateway.inspect(ref2)
  expect(hangObs?.ownedWork).toBe('confirmed-stopped')

  await host.shutdown()
  store.close()
})

it('DefaultTargetResolver resolves the Claude Code route and pins Claude options separately from Codex', () => {
  const registry = new DefaultAgentRegistry()
  registry.register(new ClaudeAdapter({
    stateDir: dir,
    toolsForTicket: () => [],
    environmentForTicket: () => ({}),
  }))

  const resolver = new DefaultTargetResolver({ registry })
  const settings = SettingsSchema.parse({
    executor: {
      routing: hostedRouting('claude-code'),
      claude: { model: 'opus', effort: 'max', permissionMode: 'acceptEdits' },
    },
  })

  const resolved = resolver.resolve({
    settings,
    ticket: makeTicket('t-resolve'),
    promptRevision: 'p1',
    promptDigest: 'pd1',
    skillsDigest: 'sd1',
  })

  expect(resolved.ok).toBe(true)
  if (!resolved.ok) return
  expect(resolved.plan.target).toMatchObject({
    id: 'local-claude-code',
    placement: 'local',
    providerId: 'claude-code',
    runtimeId: 'local-claude-code',
  })
  expect(resolved.plan.runtimeOptions).toEqual({
    model: 'opus',
    effort: 'max',
    permissionMode: 'acceptEdits',
  })

  // R14: allowInternalSubagents=false rejects uncontrolled Codex while allowing bounded Claude Code.
  registry.register(new CodexAdapter({
    stateDir: dir,
    toolsForTicket: () => [],
    environmentForTicket: () => ({}),
  }))
  const disallowSubagents = SettingsSchema.parse({
    executor: { routing: hostedRouting('claude-code'), allowInternalSubagents: false },
  })
  const claudeStrict = resolver.resolve({
    settings: disallowSubagents,
    ticket: makeTicket('t-sub-claude'),
    promptRevision: 'p1',
    promptDigest: 'pd1',
    skillsDigest: 'sd1',
  })
  expect(claudeStrict.ok).toBe(true)
  if (claudeStrict.ok) expect(claudeStrict.plan.requirements.allowInternalSubagents).toBe(false)

  const codexStrict = resolver.resolve({
    settings: SettingsSchema.parse({ executor: { routing: hostedRouting('codex'), allowInternalSubagents: false } }),
    ticket: makeTicket('t-sub-codex'),
    promptRevision: 'p1',
    promptDigest: 'pd1',
    skillsDigest: 'sd1',
  })
  expect(codexStrict.ok).toBe(false)
  if (!codexStrict.ok) expect(codexStrict.error.message).toContain('uncontrolled internal subagents')
})

it('forwards local PNG images via --input-format stream-json, passes --disallowedTools Agent,Task, and rejects missing/unsupported images', async () => {
  const store = new Store(join(dir, 'claude-images.sqlite'))
  const registry = new DefaultAgentRegistry()
  const logFile = join(dir, 'claude-image-invocations.jsonl')
  const fakeClaude = writeFakeClaude(logFile, { sessionId: 'sess-img-1' })
  registry.register(new ClaudeAdapter({
    stateDir: dir,
    toolsForTicket: () => [],
    environmentForTicket: () => ({}),
  }))
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { github: { deployment: { github: { login: 'bot' } } } } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'missing-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({
      id,
      nodeId: 'self',
      providerId: 'claude-code',
      connection: 'exec-jsonl',
      installationRef: fakeClaude,
      configRevision: 'rev-img',
      options: { binary: fakeClaude, model: 'sonnet', permissionMode: 'bypassPermissions' },
    }),
    resolveBinding: id => ({ bindingId: id.runId, toolNames: [], schemaRevision: 'v1' }),
  })

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const pngPath = join(dir, 'shot.png')
  writeFileSync(pngPath, pngBytes)

  try {
    const tOk = makeTicket('t-claude-img')
    store.tickets.save(tOk)
    const refOk = makeRef('t-claude-img', 'att-img-ok', 1, 1)
    const specNoSub = {
      ...makeSpec('t-claude-img'),
      requirements: { ...makeSpec('t-claude-img').requirements, allowInternalSubagents: false },
    }
    store.execution.saveRun({ runId: refOk.runId, scope: refOk.scope, target: specNoSub.target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'rev-img' })
    await host.dispatch({
      version: 1,
      commandId: 'cmd-img-ok',
      ordinal: 1,
      ref: refOk,
      issuedAt: '2026-01-01T00:00:00Z',
      kind: 'start',
      spec: specNoSub,
      initialTurn: {
        id: 'turn-img-ok',
        mode: 'next-turn',
        inputs: [{ id: 'in-img', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: 'Inspect screenshot' }, { kind: 'image', path: pngPath }] }],
        providedThroughSeq: 1,
      },
    })
    await vi.waitFor(async () => expect((await host.inspect(refOk)).state).toBe('idle'), { timeout: 10_000 })
    const logged = JSON.parse(readFileSync(logFile, 'utf8').trim().split('\n')[0]!)
    expect(logged.args).toContain('--input-format')
    expect(logged.args[logged.args.indexOf('--input-format') + 1]).toBe('stream-json')
    expect(logged.args).toContain('--disallowedTools')
    expect(logged.args[logged.args.indexOf('--disallowedTools') + 1]).toBe('Agent,Task')
    const streamPayload = JSON.parse(logged.stdin.trim())
    expect(streamPayload).toMatchObject({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: expect.stringContaining('Inspect screenshot') },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBytes.toString('base64') } },
        ],
      },
    })

    // Missing image path fails explicitly rather than degrading silently to plain text.
    const refMissing = makeRef('t-claude-img-missing', 'att-img-missing', 1, 1)
    store.tickets.save(makeTicket('t-claude-img-missing'))
    store.execution.saveRun({ runId: refMissing.runId, scope: refMissing.scope, target: makeSpec('t-claude-img-missing').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'rev-img' })
    await expect(host.dispatch({
      version: 1,
      commandId: 'cmd-img-missing',
      ordinal: 1,
      ref: refMissing,
      issuedAt: '2026-01-01T00:00:00Z',
      kind: 'start',
      spec: makeSpec('t-claude-img-missing'),
      initialTurn: {
        id: 'turn-img-miss',
        mode: 'next-turn',
        inputs: [{ id: 'in-miss', ticketSeq: 1, source: 'request', content: [{ kind: 'image', path: join(dir, 'nope.png') }] }],
        providedThroughSeq: 1,
      },
    })).rejects.toThrow('Image attachment does not exist for Claude Code')
    const missingAttempt = store.execution.getAttempt('att-img-missing')
    expect(missingAttempt?.observation.state).toBe('terminal')
    expect(missingAttempt?.observation.exit?.error?.message).toContain('Image attachment does not exist for Claude Code')
  } finally {
    await host.shutdown()
    store.close()
  }
})

it('preserves lazy get engine() getter in HostedAgentDriver so HostedAttemptWatcher settles failed Claude turns and consumed PR follow-ups', async () => {
  const store = new Store(join(dir, 'lazy-engine.sqlite'))
  const board = new HealthBoard()
  const effects = new Effects(store, board)
  const failBin = writeFakeClaude(join(dir, 'bad-model.jsonl'), {
    failExitCode: undefined,
    sessionId: 'sess-bad-model',
  })
  // Overwrite fake binary to emit the exact non-transient bad-model assistant+result failure.
  const badModelJs = join(dir, 'bad-model.mjs')
  writeFileSync(badModelJs, `
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-bad-model', uuid: 'u1' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'assistant', session_id: 'sess-bad-model', message: { content: [{ type: 'text', text: "There's an issue with the selected model (group/xingchi-gpt). It may not exist or you may not have access to it." }] } }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, session_id: 'sess-bad-model', result: "There's an issue with the selected model (group/xingchi-gpt). It may not exist or you may not have access to it." }) + '\\n')
process.exit(1)
`, 'utf8')
  const badModelSh = writeFakeWrapper(join(dir, 'bad-model'), badModelJs)
  void failBin

  store.saveSettings(SettingsSchema.parse({
    executor: {
      routing: hostedRouting('claude-code'),
      claude: { model: 'group/xingchi-gpt', permissionMode: 'bypassPermissions' },
    },
  }))

  const registry = new DefaultAgentRegistry()
  registry.register(new ClaudeAdapter({
    stateDir: dir,
    toolsForTicket: () => [],
    environmentForTicket: () => ({}),
  }))

  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { github: { deployment: { github: { login: 'bot' } } } } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'nonexistent-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })

  const ac = new AbortController()
  const relayed: Array<{ id: string; text: string }> = []
  let driver!: HostedAgentDriver
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({
      id,
      nodeId: 'self',
      providerId: 'claude-code',
      connection: 'exec-jsonl',
      installationRef: badModelSh,
      configRevision: 'rev-bad',
      options: { binary: badModelSh, model: 'group/xingchi-gpt', permissionMode: 'bypassPermissions' },
    }),
    resolveBinding: (_ref, bindingId) => driver.getBinding(bindingId.replace(/^bind-/, '')),
  })
  const gateway = new LocalExecutionGateway(host)

  // Mirror src/app/runtime.ts: HostedAgentDriver is constructed BEFORE lateEngine is initialized.
  let lateEngine!: Engine
  const slots = new WorkerSlots(() => driver.runningTicketIds(), () => 2)
  driver = new HostedAgentDriver({
    context: {
      subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) },
      logger: { warn: () => {} },
    } as never,
    get engine() { return lateEngine },
    store,
    effects,
    health: board.claim('worker'),
    machine: { stateDir: dir },
    lifetime: ac.signal,
    sessions: { relay: (id, text) => { relayed.push({ id, text }) }, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: {
      current: () => ({ revision: 1, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }),
      version: () => ({} as never),
      compose: () => 'System prompt',
      skills: () => [],
    },
    slots,
    gateway,
    registry,
    toolNamesForTicket: () => [],
    closing: () => false,
    paused: () => false,
    environment: () => [],
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
  })
  lateEngine = new Engine({
    repo: store,
    scope: { list: () => [], instance: () => undefined, channel: () => undefined, policy: () => undefined } as never,
    policy: () => ({ paused: false, revalidate: () => true, decide: () => ({ kind: 'ignore' }), version: '1' }) as never,
    assessor: { enqueue: () => {}, cancel: () => {} } as never,
    executor: driver,
    outbox: { send: () => {}, withdrawAttention: () => {}, status: () => undefined } as never,
    emit: () => {},
  })

  try {
    store.triggers.save({
      id: 'trig-bad-model',
      source: 'dingtalk',
      threads: [{ source: 'dingtalk', id: 'c1' }],
      actor: { source: 'dingtalk', id: 'u1' },
      human: true,
      at: '2026-01-01T00:00:00Z',
      text: 'Adjust page width',
      meta: {},
    })
    const ticket = makeTicket('t-bad-model', {
      origin: { triggerId: 'trig-bad-model', triggerIds: ['trig-bad-model'] },
      assignments: [{ id: 'asg-bad-1', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    })
    store.tickets.save(ticket)
    effects.start()
    driver.start(ticket, ticket.assignments[0]!)

    await vi.waitFor(() => {
      const updated = store.tickets.get('t-bad-model')
      expect(updated?.assignments[0]?.report?.state).toBe('failed')
    }, { timeout: 10_000 })

    const updated = store.tickets.get('t-bad-model')!
    expect(updated.assignments[0]?.idleAt).toBeDefined()
    expect(updated.assignments[0]?.report?.summary).toContain('selected model')
    expect(relayed.some(r => r.text.includes('selected model'))).toBe(true)
    expect(driver.isTicketRunning('t-bad-model')).toBe(false)
  } finally {
    ac.abort()
    await effects.drain()
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
})

it('normalizes trailing /v1 in ANTHROPIC_BASE_URL via temp --settings override and env when settings.json appends /v1', async () => {
  expect(normalizeAnthropicBaseUrl('http://10.1.102.48:3425/v1')).toBe('http://10.1.102.48:3425')
  expect(normalizeAnthropicBaseUrl('http://10.1.102.48:3425/v1/')).toBe('http://10.1.102.48:3425')
  expect(normalizeAnthropicBaseUrl('http://10.1.102.48:3425')).toBe('http://10.1.102.48:3425')
  expect(buildClaudeExecArgs({
    permissionMode: 'bypassPermissions',
    model: 'sonnet',
    mcpConfigPath: '/tmp/mcp.json',
    settingsPath: '/tmp/settings.json',
  })).toContain('--settings')

  const claudeHome = join(dir, 'claude-home-v1')
  mkdirSync(claudeHome, { recursive: true })
  writeFileSync(join(claudeHome, 'settings.json'), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'http://10.1.102.48:3425/v1',
      ANTHROPIC_AUTH_TOKEN: 'tok-test',
    },
  }), 'utf8')

  const jsFile = join(dir, 'fake-claude-settings.mjs')
  const outLog = join(dir, 'settings-override-log.json')
  writeFileSync(jsFile, `
import { readFileSync, writeFileSync } from 'node:fs'
readFileSync(0, 'utf8')
const args = process.argv.slice(2)
const idx = args.indexOf('--settings')
const override = idx >= 0 && args[idx + 1] ? JSON.parse(readFileSync(args[idx + 1], 'utf8')) : null
writeFileSync(${JSON.stringify(outLog)}, JSON.stringify({ args, override, envBaseUrl: process.env.ANTHROPIC_BASE_URL ?? null }))
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-norm' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-norm', result: 'ok' }) + '\\n')
process.exit(0)
`, 'utf8')
  const binFile = writeFakeWrapper(join(dir, 'fake-claude-settings'), jsFile)

  const store = new Store(join(dir, 'norm.sqlite'))
  const registry = new DefaultAgentRegistry()
  registry.register(new ClaudeAdapter({
    stateDir: dir,
    claudeHome,
    toolsForTicket: () => [],
    environmentForTicket: () => ({ ANTHROPIC_BASE_URL: 'http://10.1.102.48:3425/v1/' }),
  }))
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { github: { deployment: { github: { login: 'bot' } } } } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'nonexistent-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: id => ({
      id,
      nodeId: 'self',
      providerId: 'claude-code',
      connection: 'exec-jsonl',
      installationRef: binFile,
      configRevision: 'rev-norm',
      options: { binary: binFile, model: 'workbuddy/hy4flash-free', permissionMode: 'bypassPermissions' },
    }),
    resolveBinding: id => ({ bindingId: id.runId, toolNames: [], schemaRevision: 'v1' }),
  })
  const gateway = new LocalExecutionGateway(host)
  store.tickets.save(makeTicket('t-norm'))
  const nums = store.execution.nextAttemptNumbers('t-norm')
  const ref = makeRef('t-norm', 'att-norm', nums.fence, nums.attemptNumber)
  store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target: makeSpec('t-norm').target, createdAt: '2026-01-01T00:00:00Z', configDigest: 'rev-norm' })

  try {
    await gateway.dispatch({
      version: 1,
      commandId: 'cmd-norm',
      ordinal: 1,
      ref,
      issuedAt: '2026-01-01T00:00:00Z',
      kind: 'start',
      spec: makeSpec('t-norm'),
      initialTurn: { id: 'turn-norm', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
    })
    await vi.waitFor(async () => {
      const obs = await gateway.inspect(ref)
      expect(obs?.state).toBe('idle')
    }, { timeout: 10_000 })

    const captured = JSON.parse(readFileSync(outLog, 'utf8'))
    expect(captured.args).toContain('--settings')
    expect(captured.override).toEqual({
      env: {
        ANTHROPIC_BASE_URL: 'http://10.1.102.48:3425',
        ANTHROPIC_AUTH_TOKEN: 'tok-test',
      },
    })
    expect(captured.envBaseUrl).toBe('http://10.1.102.48:3425')
  } finally {
    await host.shutdown()
    store.close()
  }
})

it('settles a running assignment whose terminal attempt already recorded turn.ended(failed) before host restart', async () => {
  const store = new Store(join(dir, 'resume-terminal.sqlite'))
  const board = new HealthBoard()
  const effects = new Effects(store, board)
  store.triggers.save({
    id: 'trig-term',
    source: 'dingtalk',
    threads: [{ source: 'dingtalk', id: 'c1' }],
    actor: { source: 'dingtalk', id: 'u1' },
    human: true,
    at: '2026-01-01T00:00:00Z',
    text: 'Fix page width',
    meta: {},
  })
  const ticket = makeTicket('t-term-fail', {
    origin: { triggerId: 'trig-term', triggerIds: ['trig-term'] },
    assignments: [{ id: 'asg-term-1', state: 'running', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:01Z' }],
  })
  store.tickets.save(ticket)
  const ref = {
    scope: { profileId: 'default', ticketId: 't-term-fail', assignmentId: 'asg-term-1' },
    runId: 'run-term-1',
    attemptId: 'att-term-1',
    attemptNumber: 1,
    fence: 1,
  }
  store.execution.saveRun({
    runId: ref.runId,
    scope: ref.scope,
    target: makeSpec('t-term-fail').target,
    createdAt: '2026-01-01T00:00:00Z',
    configDigest: 'cfg-1',
    currentAttemptId: ref.attemptId,
  })
  store.execution.saveAttempt({
    ...ref,
    nodeIncarnation: 'self',
    createdAt: '2026-01-01T00:00:01Z',
    adapterVersion: '1.0.0',
    observation: {
      ref,
      nodeIncarnation: 'self',
      state: 'terminal',
      lastEventSeq: 2,
      ownedWork: 'confirmed-stopped',
      exit: { kind: 'cancelled', at: '2026-01-01T00:05:00Z', error: { code: 'CANCELLED', message: 'Cancelled all active workers', phase: 'stop', retryable: false } },
    },
  })
  store.execution.markAttemptCancelled(ref, 'Cancelled all active workers')
  store.execution.appendEvent(ref, 'ev-fail-1', {
    kind: 'turn.ended',
    turnId: 'turn-1',
    status: 'failed',
    error: { code: 'CLAUDE_TURN_FAILED', message: "There's an issue with the selected model (group/xingchi-gpt).", phase: 'observe', retryable: true },
  })
  store.execution.appendEvent(ref, 'ev-term-1', {
    kind: 'attempt.terminal',
    observation: {
      ref,
      nodeIncarnation: 'self',
      state: 'terminal',
      lastEventSeq: 2,
      ownedWork: 'confirmed-stopped',
      exit: { kind: 'cancelled', at: '2026-01-01T00:05:00Z', error: { code: 'CANCELLED', message: 'Cancelled all active workers', phase: 'stop', retryable: false } },
    },
  })

  const ac = new AbortController()
  const relayed: Array<{ id: string; text: string }> = []
  const registry = new DefaultAgentRegistry()
  const toolService = new ControlToolService({
    store,
    ledger: store.execution,
    executorToolsHost: { github: { deployment: { github: { login: 'bot' } } } } as never,
    stateDir: dir,
    skillEnvFile: join(dir, 'nonexistent-skill-env.json'),
    subprocess: { spawn: () => { throw new Error('unused') } },
    lifetime: new AbortController().signal,
  })
  const host = new AgentHost({
    ledger: store.execution,
    registry,
    toolService,
    resolveRuntime: () => undefined,
    resolveBinding: () => undefined,
  })
  const gateway = new LocalExecutionGateway(host)
  let lateEngine!: Engine
  const driver = new HostedAgentDriver({
    context: { subprocess: { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) }, logger: { warn: () => {} } } as never,
    get engine() { return lateEngine },
    store,
    effects,
    health: board.claim('worker'),
    machine: { stateDir: dir },
    lifetime: ac.signal,
    sessions: { relay: (id, text) => { relayed.push({ id, text }) }, promptVersion: () => ({} as never), mayRead: () => true },
    prompts: { current: () => ({ revision: 1, previousRevision: null, savedAt: '', source: 'panel', config: { communication: '', scope: '', delivery: '', skills: {} } }), version: () => ({} as never), compose: () => '', skills: () => [] },
    slots: new WorkerSlots(() => [], () => 2),
    gateway,
    registry,
    toolNamesForTicket: () => [],
    closing: () => false,
    paused: () => false,
    environment: () => [],
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
  })
  lateEngine = new Engine({
    repo: store,
    scope: { list: () => [], instance: () => undefined, channel: () => undefined, policy: () => undefined } as never,
    policy: () => ({ paused: false, revalidate: () => true, decide: () => ({ kind: 'ignore' }), version: '1' }) as never,
    assessor: { enqueue: () => {}, cancel: () => {} } as never,
    executor: driver,
    outbox: { send: () => {}, withdrawAttention: () => {}, status: () => undefined } as never,
    emit: () => {},
  })

  try {
    driver.resume()
    await vi.waitFor(() => {
      expect(store.tickets.get('t-term-fail')?.assignments[0]?.report?.state).toBe('failed')
    }, { timeout: 5000 })
    const settled = store.tickets.get('t-term-fail')!
    expect(settled.assignments[0]?.idleAt).toBeDefined()
    expect(settled.assignments[0]?.report?.summary).toContain('selected model')
    expect(relayed.some(r => r.text.includes('selected model'))).toBe(true)
  } finally {
    ac.abort()
    await effects.drain()
    await driver.shutdown()
    await host.shutdown()
    store.close()
  }
})
