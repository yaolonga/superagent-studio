import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  AGENT_MODEL_TEST_OUTPUT_LIMIT, AGENT_MODEL_TEST_TIMEOUT_MS, modelTestFailure,
  type AgentModelTestErrorCode, type AgentModelTestInput, type AgentModelTestProvider, type AgentModelTestResult,
} from '@superagent-studio/contracts/agent-model-test'
import type { AgentSession, ExecutionError, ExecutionEventPayload, ExecutionTurn, StartSpec } from '@superagent-studio/contracts/hosted'
import { defaultLocalProviderCatalog, type LocalProviderCatalog } from '../../providers/registry.ts'
import { parseRuntimeOptions, portableModel, type AgentOptionValues } from '@superagent-studio/contracts/agent-defaults'

const samples = {
  reply: { prompt: 'Do not use tools. Reply with exactly MODEL_OK and no other text.', expected: 'MODEL_OK' },
  reasoning: { prompt: 'Do not use tools. What is (7 × 8) − 14? Reply with only the number.', expected: '42' },
}

export function modelTestProviders(catalog: LocalProviderCatalog = defaultLocalProviderCatalog): AgentModelTestProvider[] {
  return catalog.list().filter(provider => provider.modelTest).map(provider => ({
    providerId: provider.id, modelOverride: provider.configuration?.cliConfiguration?.model === true,
  }))
}

interface ModelTestRuntime {
  binary: string
  nodeId: string
  executionDefaults?: AgentOptionValues
  resolveNodeOptions?: (spec: StartSpec) => AgentOptionValues | undefined
  catalog?: LocalProviderCatalog
  timeoutMs?: number
}

type TurnEnd = Extract<ExecutionEventPayload, { kind: 'turn.ended' }>

export async function runAgentModelTest(input: AgentModelTestInput, runtime: ModelTestRuntime, signal: AbortSignal): Promise<AgentModelTestResult> {
  const { providerId } = input
  const provider = (runtime.catalog ?? defaultLocalProviderCatalog).get(providerId)
  if (!provider?.modelTest) return modelTestFailure(providerId, 'unsupportedProvider')
  if (input.model && !provider.configuration?.cliConfiguration?.model) return modelTestFailure(providerId, 'modelOverrideUnsupported')
  if (!isAbsolute(runtime.binary)) return modelTestFailure(providerId, 'notInstalled')

  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const timeoutMs = runtime.timeoutMs ?? AGENT_MODEL_TEST_TIMEOUT_MS
  const deadline = AbortSignal.timeout(timeoutMs)
  const execution = AbortSignal.any([signal, deadline])
  let model: string | undefined
  let modelSource: AgentModelTestResult['modelSource'] = input.model ? 'override' : 'cli-default'
  const details = () => ({ providerId, durationMs: elapsed(), modelSource, ...(model ? { model } : {}) })
  const fail = (code: AgentModelTestErrorCode) => ({ ...modelTestFailure(providerId, code), ...details() })

  let directory: string | undefined
  let session: AgentSession | undefined
  let clean = true
  let output = ''
  let phase: 'configuration' | 'execution' = 'configuration'
  let result: AgentModelTestResult
  const abortCode = () => signal.aborted ? 'cancelled' : 'timedOut'
  try {
    execution.throwIfAborted()
    const configuration = provider.configuration
    const options = { ...runtime.executionDefaults, ...(input.model ? { model: input.model } : {}) }
    if (!parseRuntimeOptions(configuration, options)) return fail('invalidConfiguration')
    directory = await mkdtemp(join(tmpdir(), 'dsh-model-test-'))
    execution.throwIfAborted()
    const id = randomUUID()
    const sample = samples[input.sample]
    const ref = { scope: { profileId: 'manager-model-test', nodeId: runtime.nodeId, ticketId: id, assignmentId: id },
      runId: id, attemptId: id, attemptNumber: 1, fence: 1 }
    const workspace = { nodeId: runtime.nodeId, workspaceId: id, repository: null, directory, verifiedAt: new Date().toISOString() }
    const adapter = provider.createAdapter({ stateDir: directory, toolsForTicket: () => [], environmentForTicket: () => ({}) })
    const { capabilities, connections } = adapter.describe()
    if (!capabilities?.inputModes.includes('next-turn') || capabilities.cancellation === 'none' || !connections[0]) {
      return fail('unsupportedProvider')
    }
    const spec: StartSpec = {
      target: { id, placement: runtime.resolveNodeOptions ? 'remote' : 'local', providerId,
        runtimeId: `${providerId}-model-test`, nodeId: runtime.nodeId, configRevision: 'model-test' },
      effectiveConfigDigest: 'model-test', workspace,
      ...(runtime.resolveNodeOptions ? { nodeOptionOverrides: { version: 1, values: options } } : {}),
      brief: { title: '模型测试', assignment: sample.prompt, acceptanceCriteria: [sample.expected],
        mandate: { digest: 'model-test', policyVersion: 'model-test', strength: 'explicit', scope: 'single model test' },
        prompt: { revision: 'model-test', digest: 'model-test', content: [] }, skills: [] },
      requirements: { inputMode: 'next-turn', resume: 'none', requireConsumedEvidence: false,
        requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: false },
      negotiated: capabilities, tools: { bindingId: id, toolNames: [], schemaRevision: 'model-test', toolSchemas: [] },
      budget: { maxTurnMs: timeoutMs, maxTurns: 1 }, continuity: { kind: 'new', conversationKey: id },
    }
    const effective = runtime.resolveNodeOptions ? runtime.resolveNodeOptions(spec) ?? options : options
    const validated = parseRuntimeOptions(configuration, effective)
    if (!validated) return fail('invalidConfiguration')
    spec.runtimeOptions = validated
    model = portableModel.safeParse(validated.model).data
    if (!input.model && model) modelSource = 'execution-default'
    phase = 'execution'
    const turn: ExecutionTurn = { id, mode: 'next-turn', providedThroughSeq: 1,
      inputs: [{ id, source: 'request', ticketSeq: 1, content: [{ kind: 'text', text: sample.prompt }] }] }
    let ended!: (event: TurnEnd) => void
    const turnEnd = new Promise<TurnEnd>(resolve => { ended = resolve })
    session = await adapter.open({ purpose: 'model-test', ref, workspace, spec, runtime: {
      id: spec.target.runtimeId, nodeId: runtime.nodeId, providerId, connection: connections[0],
      installationRef: runtime.binary, configRevision: 'model-test', options: validated,
    } }, {
      async emit({ payload }) {
        if (payload.kind === 'result.candidate' && payload.turnId === turn.id) {
          output = payload.content.filter(block => block.kind === 'text').map(block => block.text).join('\n')
            .trim().slice(0, AGENT_MODEL_TEST_OUTPUT_LIMIT)
        } else if (payload.kind === 'turn.ended' && payload.turnId === turn.id) ended(payload)
      },
      async controlCall(request) {
        return { callId: request.callId, state: 'denied',
          error: { code: 'MODEL_TEST_TOOL_DENIED', message: 'Tools are unavailable in a model test.', phase: 'tool', retryable: false } }
      },
    }, execution)
    await session.submit(turn, execution)
    const event = await untilAbort(turnEnd, execution)
    if (event.status !== 'completed') result = fail(classifyFailure(event.error))
    else if (!output) result = fail('noReply')
    else result = { ...details(), output, status: output === sample.expected ? 'passed' : 'unexpectedReply' }
  } catch (error) {
    const detail = error as { executionError?: ExecutionError; code?: string; message?: string }
    result = fail(execution.aborted ? abortCode() : phase === 'configuration' ? 'invalidConfiguration'
      : classifyFailure(detail?.executionError ?? detail))
  } finally {
    if (session) {
      clean = await stopSession(session)
    }
    if (directory && clean) await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
  return !clean ? fail('stopUnconfirmed') : result
}

async function stopSession(session: AgentSession): Promise<boolean> {
  let stopped = false
  try {
    stopped = (await session.inspect()).ownedWork === 'confirmed-stopped'
    if (!stopped) {
      const observation = await session.cancel('Model test finished', new Date(Date.now() + 5000).toISOString())
      stopped = observation.ownedWork === 'confirmed-stopped'
    }
  } catch { /* An unconfirmed process must not be reported as stopped. */ }
  try { await session.close() } catch { return false }
  return stopped
}

async function untilAbort<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let cancel!: () => void
  const aborted = new Promise<never>((_resolve, reject) => { cancel = () => reject(signal.reason) })
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([task, aborted]) }
  finally { signal.removeEventListener('abort', cancel) }
}

function classifyFailure(error?: { code?: string; message?: string; providerCode?: string; phase?: ExecutionError['phase'] }): AgentModelTestErrorCode {
  const description = `${error?.code ?? ''} ${error?.providerCode ?? ''} ${error?.message ?? ''}`
  if (error?.code === 'OWNED_WORK_UNKNOWN') return 'stopUnconfirmed'
  if (error?.code === 'MODEL_TEST_INCOMPLETE') return 'incompleteTurn'
  if (error?.code === 'ACP_MODEL_UNAVAILABLE') return 'modelUnavailable'
  if (error?.providerCode === '-32000') return 'authenticationRequired'
  if (error?.phase === 'configuration') return 'invalidConfiguration'
  if (/TURN_TIMEOUT|TIMED_OUT/i.test(description)) return 'timedOut'
  if (/ENOENT|executable.*not found/i.test(description)) return 'notInstalled'
  if (/\b(?:401|authentication|unauthorized|invalid[_ -]?(?:api[_ -]?)?key)\b|(?:not logged in|not authenticated|please (?:log|sign) in|log[- ]?in required|sign[- ]?in required|login required|未登录|尚未登录|请先登录|需要登录)/i.test(description)) return 'authenticationRequired'
  if (/\b429\b|rate[_ -]?limit|quota|insufficient[_ -]?credit/i.test(description)) return 'rateLimited'
  if (/model.{0,80}(?:not found|unavailable|not supported|does not exist)|model_not_found/i.test(description)) return 'modelUnavailable'
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|connection (?:refused|reset)|network error/i.test(description)) return 'networkError'
  return 'agentFailed'
}
