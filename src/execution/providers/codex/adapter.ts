/**
 * Local `CodexAdapter` driving `codex exec --json` and `codex exec resume <UUID> --json`.
 * Preserves DSH git/shim isolation (`agentVariables` + `workerBin`), runs inside Codex workspace sandbox,
 * and bridges host tools (`orchestrator_*`, `devlog_*`, `skill_env`, `run_skill_command`) via local stdio MCP.
 */
import { randomUUID } from 'node:crypto'
import { delimiter } from 'node:path'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { agentVariables, withoutDirectory, workerBin } from '../../../infra/environment.ts'
import { startMcpBridge, type McpBridgeHandle } from '../../agent-host/mcp-bridge.ts'
import { execCliCommand, spawnProcessTree, type ManagedProcess } from '../../agent-host/process-tree.ts'
import type { ToolSchemaInfo } from '../../agent-host/tool-service.ts'
import { extractTurnImagePaths, MAX_TURN_IMAGES } from '../shared/turn-prompt.ts'
import type {
  AgentAdapter,
  AgentHostServices,
  AgentOpenSpec,
  AgentProvider,
  AgentRuntime,
  AgentSession,
  AttemptObservation,
  ConversationRef,
  ExecutionCapabilities,
  ExecutionTurn,
  InputReceipt,
  RecoveryObservation,
  RuntimeProbe,
} from '../../contracts/hosted.ts'
import { CodexJsonlDecoder } from './jsonl.ts'

const nowIso = (): string => new Date().toISOString()

export const CODEX_CAPABILITIES: ExecutionCapabilities = {
  inputModes: ['next-turn'],
  inputEvidence: ['host-queued', 'process-started', 'turn-observed', 'consumed'],
  resume: ['native-session', 'host-context'],
  reattach: false,
  cancellation: 'process-tree',
  toolBridges: ['mcp'],
  images: ['local-file'],
  promptUpdate: 'next-turn',
  background: 'none',
  subagents: 'uncontrolled',
  usage: ['tokens'],
}

export interface CodexAdapterHost {
  readonly stateDir: string
  readonly codexHome?: string
  toolsForTicket(ticketId: string): ToolSchemaInfo[]
  environmentForTicket(ticketId: string): Record<string, string>
}

interface CodexRuntimeOptions {
  binary?: string
  model?: string
  reasoningEffort?: string
  sandbox?: 'workspace-write' | 'read-only' | 'danger-full-access'
}

const tomlString = (value: string): string => JSON.stringify(value)
const tomlKey = (value: string): string => (/^[A-Za-z0-9_-]+$/.test(value) ? value : JSON.stringify(value))

function formatTurnPrompt(spec: AgentOpenSpec['spec'], turn: ExecutionTurn, includeBrief: boolean): string {
  const parts: string[] = []
  if (includeBrief) {
    parts.push(`[dsh-superagent Ticket ${spec.brief.title}]`)
    for (const block of spec.brief.prompt.content) {
      if (block.kind === 'text' && block.text) parts.push(block.text)
    }
    if (spec.brief.skills.length) {
      parts.push('## Skills')
      for (const skill of spec.brief.skills) {
        parts.push(`### ${skill.name}\n${skill.content.map(c => c.kind === 'text' ? c.text : '').join('\n')}`)
      }
    }
    if (spec.brief.assignment) parts.push(`## Assignment\n${spec.brief.assignment}`)
    if (spec.brief.acceptanceCriteria.length) {
      parts.push(`## Acceptance Criteria\n${spec.brief.acceptanceCriteria.map(c => `- ${c}`).join('\n')}`)
    }
    parts.push('## Sandbox & Tools Note\nUse `dsh_worker` MCP tools (`orchestrator_read`, `orchestrator_ack`, `orchestrator_report`, `skill_env`, `run_skill_command`, etc.) for ticket coordination and skill credentials. Never inspect host state/credential directories directly. Do not leave background servers or processes running (such as `vite`, `mvn spring-boot:run`, `node`, or `java`): always stop any temporary test or screenshot servers before finishing.')
  } else if (turn.contextUpdate) {
    parts.push(`[Prompt update revision ${turn.contextUpdate.prompt.revision}]`)
    for (const block of turn.contextUpdate.prompt.content) {
      if (block.kind === 'text' && block.text) parts.push(block.text)
    }
  }
  if (turn.inputs.length) {
    parts.push('## Inputs')
    for (const input of turn.inputs) {
      const text = input.content.map(c => c.kind === 'text' ? c.text : c.kind === 'image' ? `[image:${c.path}]` : `[resource:${c.uri}]`).join('\n')
      parts.push(`[${input.source} #${input.ticketSeq} (${input.id})]\n${text}`)
    }
  }
  const text = parts.join('\n\n').trim()
  // `codex exec` / `codex exec resume ... -` rejects empty stdin ("No prompt provided via stdin.").
  return text || `Continue working on ticket "${spec.brief.title}" from the current workspace, git history, and thread state. Report progress or completion with \`orchestrator_report\`.`
}

function buildCodexExecArgs(options: {
  directory: string
  sandbox: NonNullable<CodexRuntimeOptions['sandbox']>
  model: string
  reasoningEffort: string
  mcpOverrides: string[]
  images?: readonly string[]
  resumeUuid?: string
}): string[] {
  const { directory, sandbox, model, reasoningEffort, mcpOverrides, images = [], resumeUuid } = options
  // Non-interactive `codex exec` rejects interactive approval requests (including MCP tool calls) unless `approval_policy="never"`.
  const nonInteractivePolicy = ['-c', `approval_policy=${tomlString('never')}`]
  const effortFlag = reasoningEffort ? ['-c', `model_reasoning_effort=${tomlString(reasoningEffort)}`] : []
  const modelFlag = model ? ['-m', model] : []
  const imageFlags = images.flatMap(file => ['-i', file])
  if (resumeUuid) {
    // `codex exec resume` has no `-s` flag, so enforce sandbox via `-c sandbox_mode=...`.
    return ['exec', 'resume', '--json', '--skip-git-repo-check', ...nonInteractivePolicy, '-c', `sandbox_mode=${tomlString(sandbox)}`, ...modelFlag, ...effortFlag, ...imageFlags, ...mcpOverrides, resumeUuid, '-']
  }
  return ['exec', '--json', '--skip-git-repo-check', '-C', directory, '-s', sandbox, ...nonInteractivePolicy, ...modelFlag, ...effortFlag, ...imageFlags, ...mcpOverrides, '-']
}

function formatCodexExitFailure(turnFailedMessage: string | undefined, stderrText: string, exitCode: number | null, spawnError?: string): string {
  if (turnFailedMessage) return turnFailedMessage
  const lines = stderrText.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const nonNoise = lines.filter(l => !/^WARNING:\s+failed to clean up stale arg0 temp dirs:/i.test(l))
  const detail = (nonNoise.length ? nonNoise : lines).join('\n').slice(-1500)
  const exitLabel = spawnError ? `codex spawn failed: ${spawnError}` : `codex exited with ${exitCode ?? 'signal'}`
  return detail ? `${exitLabel}: ${detail}` : exitLabel
}

/** Local AgentAdapter driving OpenAI Codex CLI via `exec --json`, `exec resume <UUID>`, and loopback MCP tools. */
export class CodexAdapter implements AgentAdapter {
  constructor(private readonly host: CodexAdapterHost) {}

  describe(): AgentProvider {
    return {
      id: 'codex',
      title: 'OpenAI Codex CLI',
      adapterVersion: '1.0.0',
      configSchemaVersion: 1,
      configSchema: {
        type: 'object',
        properties: {
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
          sandbox: { type: 'string', enum: ['workspace-write', 'read-only', 'danger-full-access'] },
        },
      },
      connections: ['exec-jsonl'],
      capabilities: CODEX_CAPABILITIES,
    }
  }

  async probe(runtime: AgentRuntime, signal: AbortSignal): Promise<RuntimeProbe> {
    const opts = (runtime.options && typeof runtime.options === 'object' && !Array.isArray(runtime.options) ? runtime.options : {}) as CodexRuntimeOptions
    const binary = opts.binary?.trim() || runtime.installationRef || 'codex'
    const checkedAt = nowIso()
    try {
      const { stdout } = await execCliCommand(binary, ['--version'], { timeout: 10_000, signal })
      const version = stdout.trim()
      return {
        runtimeId: runtime.id,
        state: 'available',
        binaryVersion: version,
        adapterVersion: '1.0.0',
        configDigest: runtime.configRevision,
        authentication: 'unknown',
        capabilities: CODEX_CAPABILITIES,
        checkedAt,
      }
    } catch (error) {
      return {
        runtimeId: runtime.id,
        state: 'missing',
        adapterVersion: '1.0.0',
        configDigest: runtime.configRevision,
        authentication: 'unknown',
        capabilities: CODEX_CAPABILITIES,
        checkedAt,
        error: { code: 'CODEX_UNAVAILABLE', message: error instanceof Error ? error.message : String(error), phase: 'configuration', retryable: false },
      }
    }
  }

  async open(openSpec: AgentOpenSpec, services: AgentHostServices, _signal: AbortSignal): Promise<AgentSession> {
    const runtimeOpts = (openSpec.runtime.options && typeof openSpec.runtime.options === 'object' && !Array.isArray(openSpec.runtime.options) ? openSpec.runtime.options : {}) as CodexRuntimeOptions
    const specOpts = (openSpec.spec.runtimeOptions && typeof openSpec.spec.runtimeOptions === 'object' && !Array.isArray(openSpec.spec.runtimeOptions) ? openSpec.spec.runtimeOptions : {}) as CodexRuntimeOptions
    const opts: CodexRuntimeOptions = {
      ...runtimeOpts,
      ...(Object.fromEntries(Object.entries(specOpts).filter(([, v]) => v !== undefined && v !== '')) as Partial<CodexRuntimeOptions>),
    }
    const binary = opts.binary?.trim() || openSpec.runtime.installationRef || 'codex'
    const sandbox = opts.sandbox ?? 'workspace-write'
    const model = opts.model?.trim() || ''
    const reasoningEffort = opts.reasoningEffort?.trim() || ''

    const ticketId = openSpec.ref.scope.ticketId
    const schemas = this.host.toolsForTicket(ticketId)
    const bridge: McpBridgeHandle = await startMcpBridge(
      openSpec.ref,
      schemas,
      (request, callSignal) => services.controlCall(request, callSignal),
      openSpec.spec.budget.maxTurnMs > 0 ? openSpec.spec.budget.maxTurnMs : 600_000,
    )

    let conversation: ConversationRef | undefined = openSpec.spec.continuity.kind === 'resume'
      ? openSpec.spec.continuity.conversation
      : undefined
    let state: AttemptObservation['state'] = 'idle'
    let ownedWork: AttemptObservation['ownedWork'] = 'confirmed-stopped'
    let activeProcess: ManagedProcess | undefined
    let lastProcess: ManagedProcess | undefined
    let activeExitPromise: Promise<void> | undefined
    let cancelling = false
    let closed = false
    let firstTurn = openSpec.spec.continuity.kind !== 'resume'

    const observation = (): AttemptObservation => ({
      ref: openSpec.ref,
      nodeIncarnation: 'self',
      state,
      lastEventSeq: 0,
      ...(conversation ? { conversation } : {}),
      ownedWork,
    })

    const stateDir = this.host.stateDir
    const defaultCodexHome = this.host.codexHome
    const hostEnv = () => this.host.environmentForTicket(ticketId)

    const mcpOverrides = (): string[] => [
      '-c', `mcp_servers.dsh_worker.command=${tomlString(bridge.command)}`,
      '-c', `mcp_servers.dsh_worker.args=[${bridge.args.map(tomlString).join(', ')}]`,
      '-c', `mcp_servers.dsh_worker.env.DSH_WORKER_MCP_URL=${tomlString(bridge.env.DSH_WORKER_MCP_URL!)}`,
      '-c', `mcp_servers.dsh_worker.env.DSH_WORKER_MCP_TOKEN=${tomlString(bridge.env.DSH_WORKER_MCP_TOKEN!)}`,
      ...(bridge.env.DSH_WORKER_MCP_TOOLS
        ? ['-c', `mcp_servers.dsh_worker.env.DSH_WORKER_MCP_TOOLS=${tomlString(bridge.env.DSH_WORKER_MCP_TOOLS)}`]
        : []),
      ...schemas.flatMap(schema => [
        '-c',
        `mcp_servers.dsh_worker.tools.${tomlKey(schema.name)}.approval_mode=${tomlString('approve')}`,
      ]),
    ]

    return {
      async submit(turn: ExecutionTurn, turnSignal: AbortSignal): Promise<InputReceipt> {
        if (closed || cancelling) throw new Error('Codex session is closed or cancelling')
        if (activeProcess?.isRunning()) throw new Error('Codex CLI turn already running')

        const promptText = formatTurnPrompt(openSpec.spec, turn, firstTurn)
        firstTurn = false
        const images = extractTurnImagePaths(turn.inputs)
        if (images.length > MAX_TURN_IMAGES) {
          throw new Error(`Codex turn ${turn.id} exceeds maximum of ${MAX_TURN_IMAGES} images (got ${images.length}).`)
        }

        const args = buildCodexExecArgs({
          directory: openSpec.workspace.directory,
          sandbox,
          model,
          reasoningEffort,
          mcpOverrides: mcpOverrides(),
          images,
          resumeUuid: conversation?.nativeThreadId,
        })

        // `agentVariables(stateDir)` isolates git config, GH_TOKEN, and prepends `workerBin(stateDir)` so gh/gitea-api shims enforce DSH_SUPERAGENT_BASE_BRANCH.
        const stateDirBin = workerBin(stateDir)
        const scrubbed = scrubbedParentEnv()
        const codexHome = openSpec.runtime.credentialRef || defaultCodexHome
        const env: Record<string, string | undefined> = {
          ...scrubbed,
          ...hostEnv(),
          ...agentVariables(stateDir),
          ...(codexHome ? { CODEX_HOME: codexHome } : {}),
          PATH: [stateDirBin, withoutDirectory(scrubbed.PATH ?? process.env.PATH ?? '', stateDirBin)].filter(Boolean).join(delimiter),
        }

        state = 'running'
        ownedWork = 'active'
        const decoder = new CodexJsonlDecoder()
        let latestCandidateText = ''
        let turnFailedMessage: string | undefined
        let timedOut = false
        let consumedEmitted = false
        let stderrText = ''
        let eventChain = Promise.resolve()

        const emitConsumed = async () => {
          if (consumedEmitted) return
          consumedEmitted = true
          await services.emit({
            localEventId: randomUUID(),
            payload: { kind: 'input.evidence', receipt: { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'consumed', at: nowIso() } },
          })
        }

        const enqueue = (ev: ReturnType<CodexJsonlDecoder['push']>[number]) => {
          eventChain = eventChain.then(() => handleNormalized(ev)).catch(() => {})
        }

        const proc = spawnProcessTree({
          command: binary,
          args,
          cwd: openSpec.workspace.directory,
          env,
          stdinText: promptText,
          onStdoutChunk: chunk => {
            for (const ev of decoder.push(chunk)) enqueue(ev)
          },
          onStderrChunk: chunk => {
            const next = stderrText + chunk.toString('utf8')
            stderrText = next.length > 16_384 ? next.slice(-16_384) : next
          },
        })
        activeProcess = proc
        lastProcess = proc

        const handleNormalized = async (ev: ReturnType<CodexJsonlDecoder['push']>[number]) => {
          if (closed) return
          if (ev.kind === 'thread') {
            conversation = {
              key: conversation?.key ?? (openSpec.spec.continuity.kind === 'new' ? openSpec.spec.continuity.conversationKey : openSpec.ref.runId),
              providerId: 'codex',
              nodeId: openSpec.spec.target.nodeId,
              runtimeId: openSpec.spec.target.runtimeId,
              continuity: 'native-session',
              nativeThreadId: ev.threadId,
              nativeSessionId: ev.threadId,
            }
            await services.emit({ localEventId: randomUUID(), payload: { kind: 'attempt.started', conversation } })
          } else if (ev.kind === 'turn.started') {
            await services.emit({ localEventId: randomUUID(), payload: { kind: 'turn.started', turnId: turn.id, ...(ev.nativeTurnId ? { nativeTurnId: ev.nativeTurnId } : {}) } })
            await services.emit({
              localEventId: randomUUID(),
              payload: { kind: 'input.evidence', receipt: { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'turn-observed', at: nowIso() } },
            })
          } else if (ev.kind === 'assistant.text') {
            latestCandidateText = ev.text
            await emitConsumed()
            await services.emit({
              localEventId: randomUUID(),
              payload: { kind: 'progress', text: ev.text, turnId: turn.id, ...(ev.nativeKind ? { nativeKind: ev.nativeKind } : {}) },
            })
          } else if (ev.kind === 'progress') {
            await services.emit({
              localEventId: randomUUID(),
              payload: {
                kind: 'progress',
                text: ev.text,
                turnId: turn.id,
                ...(ev.nativeKind ? { nativeKind: ev.nativeKind } : {}),
                ...(ev.itemId ? { itemId: ev.itemId } : {}),
                ...(ev.tool ? { tool: ev.tool } : {}),
              },
            })
          } else if (ev.kind === 'turn.completed') {
            await emitConsumed()
            if (ev.usage !== undefined) {
              await services.emit({ localEventId: randomUUID(), payload: { kind: 'usage', metricId: randomUUID(), basis: 'delta', tokens: ev.usage } })
            }
          } else if (ev.kind === 'turn.failed') {
            turnFailedMessage = ev.message
          } else if (ev.kind === 'warning') {
            await services.emit({ localEventId: randomUUID(), payload: { kind: 'warning', error: ev.error } })
          }
        }

        const maxTurnMs = openSpec.spec.budget.maxTurnMs
        const markTimeout = () => {
          if (timedOut || cancelling) return
          timedOut = true
          turnFailedMessage = `Codex turn timed out after ${maxTurnMs}ms`
        }
        const turnTimer = maxTurnMs > 0
          ? setTimeout(() => {
              if (cancelling || !proc.isRunning()) return
              markTimeout()
              void proc.terminate(1500)
            }, maxTurnMs)
          : undefined
        turnTimer?.unref?.()

        const onAbort = () => {
          if (turnTimer) clearTimeout(turnTimer)
          if ((turnSignal.reason as { name?: string } | undefined)?.name === 'TimeoutError') markTimeout()
          void proc.terminate(1500)
        }
        turnSignal.addEventListener('abort', onAbort, { once: true })

        const exitPromise = proc.exited.then(async ({ exitCode, spawnError }) => {
          if (turnTimer) clearTimeout(turnTimer)
          turnSignal.removeEventListener('abort', onAbort)
          if (closed) return
          for (const ev of decoder.flush()) enqueue(ev)
          await eventChain
          const cleanupState = await proc.terminate(500)
          if (activeProcess === proc) activeProcess = undefined
          ownedWork = cleanupState
          const unconfirmedOwned = cleanupState === 'unknown'
          state = (cancelling || unconfirmedOwned) ? 'terminal' : 'idle'
          if (closed) return

          if (latestCandidateText) {
            await services.emit({
              localEventId: randomUUID(),
              payload: { kind: 'result.candidate', turnId: turn.id, content: [{ kind: 'text', text: latestCandidateText }] },
            })
          }
          if (closed) return
          const failed = !cancelling && (unconfirmedOwned || turnFailedMessage !== undefined || (exitCode !== null && exitCode !== 0) || exitCode === null)
          const failureError = unconfirmedOwned
            ? { code: 'OWNED_WORK_UNKNOWN', message: 'Codex exited with unconfirmed child processes still active in workspace', phase: 'stop' as const, retryable: false }
            : { code: timedOut ? 'CODEX_TURN_TIMEOUT' : 'CODEX_TURN_FAILED', message: formatCodexExitFailure(turnFailedMessage, stderrText, exitCode, spawnError), phase: 'observe' as const, retryable: true }
          await services.emit({
            localEventId: randomUUID(),
            payload: {
              kind: 'turn.ended',
              turnId: turn.id,
              status: cancelling ? 'interrupted' : failed ? 'failed' : 'completed',
              ...(failed ? { error: failureError } : {}),
            },
          })
          if (closed) return
          await services.emit({
            localEventId: randomUUID(),
            payload: {
              kind: 'attempt.status',
              observation: {
                ...observation(),
                ...(unconfirmedOwned ? { exit: { kind: 'failure', at: nowIso(), error: failureError } } : {}),
              },
            },
          })
        }).finally(() => {
          if (activeExitPromise === exitPromise) activeExitPromise = undefined
        })
        activeExitPromise = exitPromise

        return { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'process-started', at: nowIso() }
      },

      async cancel(reason: string, _deadline: string): Promise<AttemptObservation> {
        cancelling = true
        state = 'stopping'
        const target = activeProcess ?? lastProcess
        if (target) {
          ownedWork = await target.terminate(1500)
          activeProcess = undefined
          lastProcess = undefined
        } else {
          ownedWork = 'confirmed-stopped'
        }
        state = 'terminal'
        await bridge.close()
        return {
          ...observation(),
          state: 'terminal',
          ownedWork,
          exit: { kind: 'cancelled', at: nowIso(), error: { code: 'CANCELLED', message: reason, phase: 'stop', retryable: false } },
        }
      },

      async inspect(): Promise<AttemptObservation> {
        return observation()
      },

      async close(): Promise<void> {
        closed = true
        const target = activeProcess ?? lastProcess
        if (target) {
          await target.terminate(500)
          activeProcess = undefined
          lastProcess = undefined
        }
        await activeExitPromise?.catch(() => {})
        await bridge.close()
      },
    }
  }

  async inspectRecovery(spec: AgentOpenSpec, observation: AttemptObservation): Promise<RecoveryObservation> {
    if (observation.state === 'starting' || observation.state === 'running' || observation.state === 'stopping') {
      return { ref: spec.ref, disposition: 'still-running', observation, evidence: ['active-observation'] }
    }
    if (observation.conversation?.nativeThreadId && observation.exit?.kind !== 'cancelled') {
      return { ref: spec.ref, disposition: 'native-resumable', observation, evidence: ['native-thread-uuid'] }
    }
    return { ref: spec.ref, disposition: observation.state === 'terminal' ? 'terminal' : 'needs-context-rebuild', observation, evidence: ['no-native-thread'] }
  }
}
