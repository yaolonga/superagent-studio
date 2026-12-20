import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { AgentOpenSpec, AgentRuntime, ExecutionEventPayload } from '@superagent-studio/contracts/hosted'
import { ACP_CAPABILITIES } from '@superagent-studio/agent-host/providers/acp/adapter'
import { ACP_CLI_PROVIDERS } from '@superagent-studio/agent-host/providers/acp/catalog'
import { resolveAcpBinary } from '@superagent-studio/agent-host/providers/acp/discovery'
import { createBuiltinLocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'

const guide = readFileSync(new URL('../docs/integrations/cli-workers.md', import.meta.url), 'utf8')
const launches = Array.from(guide.matchAll(/^\|\s*`([a-z0-9-]+)`\s*\|[^|]+\|\s*`([a-z0-9-]+)([^`]*)`\s*\|/gm), match => ({
  id: match[1]!, command: match[2]!, args: match[3]!.trim().split(/\s+/).filter(Boolean),
}))
const catalog = createBuiltinLocalProviderCatalog()

it('启动表逐项覆盖全部 ACP 执行器', () => {
  expect(launches.length).toBeGreaterThanOrEqual(24)
  expect(launches.map(row => row.id).sort()).toEqual(ACP_CLI_PROVIDERS.map(provider => provider.id).sort())
})

const agent = String.raw`
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const trace = {
  binary: process.argv[2], args: process.argv.slice(3), cwd: process.cwd(), ticket: process.env.MATRIX_TICKET,
  augment: process.env.AUGMENT_DISABLE_AUTO_UPDATE, droid: process.env.DROID_DISABLE_AUTO_UPDATE,
  factory: process.env.FACTORY_DROID_AUTO_UPDATE_ENABLED, methods: [],
}
for await (const line of createInterface({ input: process.stdin })) {
  const { jsonrpc, id, method, params } = JSON.parse(line)
  if (jsonrpc !== '2.0' || id == null) process.exit(2)
  trace.methods.push(method)
  if (method === 'initialize') {
    trace.version = params.protocolVersion
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (method === 'session/new') {
    trace.workspace = params.cwd
    trace.servers = params.mcpServers.map(server => server.name)
    send({ id, result: { sessionId: '临时会话' } })
  } else if (method === 'session/prompt') {
    trace.session = params.sessionId
    trace.received = params.prompt.some(block => block.type === 'text' && block.text.includes('核对中文输入 🧪'))
    writeFileSync('observed.json', JSON.stringify(trace))
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已收到 🧪' },
    } } })
    send({ id, result: { stopReason: 'end_turn' } })
  } else process.exit(3)
}
`

function openSpec(runtime: AgentRuntime, directory: string): AgentOpenSpec {
  const { providerId, nodeId, configRevision } = runtime
  const workspace = { nodeId, workspaceId: 'workspace', directory, repository: null, verifiedAt: new Date().toISOString() }
  return {
    runtime, workspace, ref: {
      scope: { profileId: 'matrix', ticketId: `工单 ${providerId}`, assignmentId: 'assignment', nodeId },
      runId: 'run', attemptId: 'attempt', attemptNumber: 1, fence: 1,
    },
    spec: {
      target: { id: providerId, placement: 'local', nodeId, providerId, runtimeId: runtime.id, configRevision },
      workspace, effectiveConfigDigest: configRevision, continuity: { kind: 'new', conversationKey: 'matrix' },
      brief: { title: 'ACP', assignment: '检查输入', acceptanceCriteria: ['中文回执'], skills: [],
        mandate: { digest: 'test', policyVersion: '1', strength: 'explicit', scope: 'test' },
        prompt: { revision: '1', digest: 'test', content: [{ kind: 'text', text: '检查输入' }] } },
      requirements: { inputMode: 'next-turn', resume: 'host-context', requireConsumedEvidence: true, requireImages: false,
        requireOwnedCancellation: true, allowInternalSubagents: true },
      negotiated: ACP_CAPABILITIES, tools: { bindingId: 'binding', toolNames: [], schemaRevision: '1' }, budget: { maxTurnMs: 8000 },
    },
  }
}

it.each(launches)('$id 从已安装的 $command 启动并完成一次 ACP v1 交互', async ({ id, command, args }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ACP 启动矩阵 ')))
  try {
    const directory = join(root, '工单 工作区')
    mkdirSync(directory)
    const script = join(root, '模拟 agent.mjs')
    writeFileSync(script, agent)
    const binary = join(root, process.platform === 'win32' ? `${command}.cmd` : command)
    writeFileSync(binary, process.platform === 'win32'
      ? '@echo off\r\n"%MATRIX_NODE%" "%MATRIX_SCRIPT%" "%~f0" %*\r\n'
      : '#!/bin/sh\nexec "$MATRIX_NODE" "$MATRIX_SCRIPT" "$0" "$@"\n', { mode: 0o755 })
    const provider = ACP_CLI_PROVIDERS.find(entry => entry.id === id)!
    const env: NodeJS.ProcessEnv = { PATH: root }
    if (id === 'antigravity') env.DSH_SUPERAGENT_ANTIGRAVITY_BIN = binary
    const found = resolveAcpBinary(provider, root, { env, homeDir: root, execPath: join(root, 'node') })
    expect(found).toBe(binary)
    const settings = SettingsSchema.parse({ executor: { routing: hostedRouting(id) } })
    const runtime = catalog.resolveRuntime(id, `local-${id}`, settings, {
      stateDir: root, cachedBinaryPath: requested => requested === id ? found : null,
    })!
    expect(runtime).toMatchObject({ providerId: id, connection: 'acp', installationRef: binary, options: { binary } })
    const adapter = catalog.get(id)!.createAdapter({
      stateDir: root, toolsForTicket: () => [], environmentForTicket: ticketId => ({
        MATRIX_NODE: process.execPath, MATRIX_SCRIPT: script, MATRIX_TICKET: ticketId,
        AUGMENT_DISABLE_AUTO_UPDATE: 'ticket', DROID_DISABLE_AUTO_UPDATE: 'ticket', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'ticket',
      }),
    })
    const events: ExecutionEventPayload[] = []
    const finished = Promise.withResolvers<void>()
    const signal = new AbortController().signal
    const session = await adapter.open(openSpec(runtime, directory), {
      emit: async ({ payload }) => {
        events.push(payload)
        if (payload.kind === 'attempt.status' || payload.kind === 'attempt.terminal') finished.resolve()
      },
      controlCall: async () => { throw new Error('Unexpected tool request') },
    }, signal)
    try {
      await session.submit({ id: 'turn', mode: 'next-turn', providedThroughSeq: 1, inputs: [
        { id: 'input', ticketSeq: 1, source: 'request', content: [{ kind: 'text', text: '核对中文输入 🧪' }] },
      ] }, signal)
      await finished.promise
      expect(events.find(event => event.kind === 'turn.ended')).toMatchObject({ status: 'completed' })
      expect(events.at(-1)).toMatchObject({ kind: 'attempt.status', observation: { state: 'idle', ownedWork: 'confirmed-stopped' } })
      expect(events.find(event => event.kind === 'result.candidate')).toMatchObject({ content: [{ kind: 'text', text: '已收到 🧪' }] })
      expect(JSON.parse(readFileSync(join(directory, 'observed.json'), 'utf8'))).toEqual({
        binary, args, cwd: directory, workspace: directory, ticket: `工单 ${id}`, version: 1,
        methods: ['initialize', 'session/new', 'session/prompt'], servers: ['dsh_worker'], session: '临时会话', received: true,
        augment: id === 'augment' ? '1' : 'ticket', droid: id === 'droid' ? 'true' : 'ticket', factory: id === 'droid' ? 'false' : 'ticket',
      })
    } finally { await session.close() }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})
