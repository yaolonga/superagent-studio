/**
 * Local `ClaudeAdapter` driving Anthropic Claude Code CLI (`claude -p --verbose --output-format stream-json`).
 * Preserves DSH git/shim isolation (`agentVariables` + `workerBin`), passes per-attempt loopback MCP config via
 * temp `--mcp-config` file (never exposing bearer tokens on argv), and handles `--resume <session_id>`, process-tree cancel, and `consumed` evidence.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { agentVariables, withoutDirectory, workerBin } from '../../../infra/environment.ts'
import { startMcpBridge, type McpBridgeHandle } from '../../agent-host/mcp-bridge.ts'
import { execCliCommand, requireWorkerProcessTree, spawnProcessTree, type ManagedProcess } from '../../agent-host/process-tree.ts'
import type { ToolSchemaInfo } from '../../agent-host/tool-service.ts'
import { extractTurnImagePaths, formatCliExitFailure, formatExternalAgentTurnPrompt, MAX_TURN_IMAGES } from '../shared/turn-prompt.ts'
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
import { ClaudeStreamJsonDecoder } from './stream-json.ts'
import { resolveClaudeHome } from './discovery.ts'

const nowIso = (): string => new Date().toISOString()

export const CLAUDE_CAPABILITIES: ExecutionCapabilities = {
  inputModes: ['next-turn'],
  inputEvidence: ['host-queued', 'process-started', 'turn-observed', 'consumed'],
  resume: ['native-session', 'host-context'],
  reattach: false,
  cancellation: 'process-tree',
  toolBridges: ['mcp'],
  images: ['local-file'],
  promptUpdate: 'next-turn',
  background: 'none',
  subagents: 'bounded',
  usage: ['tokens'],
}

type ClaudeImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

/** Detects supported Anthropic multimodal image MIME types from magic bytes with extension fallback. */
export function detectClaudeImageMediaType(bytes: Buffer, filePath: string): ClaudeImageMediaType | undefined {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  return undefined
}

export interface ClaudeAdapterHost {
  readonly stateDir: string
  readonly claudeHome?: string
  toolsForTicket(ticketId: string): ToolSchemaInfo[]
  environmentForTicket(ticketId: string): Record<string, string>
}

export type ClaudePermissionMode = 'bypassPermissions' | 'acceptEdits' | 'dontAsk'

interface ClaudeRuntimeOptions {
  binary?: string
  model?: string
  effort?: string
  permissionMode?: ClaudePermissionMode
}

/** Strips trailing `/v1` from Anthropic-compatible base URLs so Claude Code CLI appends `/v1/messages` once. */
export function normalizeAnthropicBaseUrl(url: string): string {
  return url.trim().replace(/\/v1\/?$/i, '')
}

function writeNormalizedSettingsOverride(claudeHome: string, tempDir: string): string | undefined {
  const settingsFile = join(claudeHome, 'settings.json')
  if (!existsSync(settingsFile)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
    const rawEnv = parsed?.env
    if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return undefined
    const envRecord = rawEnv as Record<string, unknown>
    const rawBaseUrl = typeof envRecord.ANTHROPIC_BASE_URL === 'string' ? envRecord.ANTHROPIC_BASE_URL : ''
    if (!/\/v1\/?$/i.test(rawBaseUrl.trim())) return undefined
    const overridePath = join(tempDir, 'settings.json')
    writeFileSync(overridePath, JSON.stringify({
      env: {
        ...envRecord,
        ANTHROPIC_BASE_URL: normalizeAnthropicBaseUrl(rawBaseUrl),
      },
    }), { mode: 0o600 })
    return overridePath
  } catch {
    return undefined
  }
}

export function buildClaudeExecArgs(options: {
  permissionMode: ClaudePermissionMode
  model: string
  effort?: string
  inputFormat?: 'text' | 'stream-json'
  disallowedTools?: readonly string[]
  mcpConfigPath: string
  settingsPath?: string
  resumeSessionId?: string
}): string[] {
  const { permissionMode, model, effort, inputFormat, disallowedTools, mcpConfigPath, settingsPath, resumeSessionId } = options
  const args = [
    '-p',
    '--verbose',
    '--output-format',
    'stream-json',
    '--permission-mode',
    permissionMode,
    '--mcp-config',
    mcpConfigPath,
  ]
  if (inputFormat && inputFormat !== 'text') args.push('--input-format', inputFormat)
  if (disallowedTools?.length) args.push('--disallowedTools', disallowedTools.join(','))
  if (settingsPath) args.push('--settings', settingsPath)
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  if (resumeSessionId) args.push('--resume', resumeSessionId)
  return args
}

/** Local AgentAdapter driving Anthropic Claude Code CLI via headless stream-json and loopback MCP tools. */
export class ClaudeAdapter implements AgentAdapter {
  constructor(private readonly host: ClaudeAdapterHost) {}

  describe(): AgentProvider {
    return {
      id: 'claude-code',
      title: 'Anthropic Claude Code CLI',
      adapterVersion: '1.0.0',
      configSchemaVersion: 1,
      configSchema: {
        type: 'object',
        properties: {
          model: { type: 'string' },
          effort: { type: 'string' },
          permissionMode: { type: 'string', enum: ['bypassPermissions', 'acceptEdits', 'dontAsk'] },
        },
      },
      connections: ['exec-jsonl'],
      capabilities: CLAUDE_CAPABILITIES,
    }
  }

  async probe(runtime: AgentRuntime, signal: AbortSignal): Promise<RuntimeProbe> {
    const opts = (runtime.options && typeof runtime.options === 'object' && !Array.isArray(runtime.options) ? runtime.options : {}) as ClaudeRuntimeOptions
    const binary = opts.binary?.trim() || runtime.installationRef || 'claude'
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
        capabilities: CLAUDE_CAPABILITIES,
        checkedAt,
      }
    } catch (error) {
      return {
        runtimeId: runtime.id,
        state: 'missing',
        adapterVersion: '1.0.0',
        configDigest: runtime.configRevision,
        authentication: 'unknown',
        capabilities: CLAUDE_CAPABILITIES,
        checkedAt,
        error: { code: 'CLAUDE_UNAVAILABLE', message: error instanceof Error ? error.message : String(error), phase: 'configuration', retryable: false },
      }
    }
  }

  async open(openSpec: AgentOpenSpec, services: AgentHostServices, signal: AbortSignal): Promise<AgentSession> {
    signal.throwIfAborted()
    requireWorkerProcessTree()
    const runtimeOpts = (openSpec.runtime.options && typeof openSpec.runtime.options === 'object' && !Array.isArray(openSpec.runtime.options) ? openSpec.runtime.options : {}) as ClaudeRuntimeOptions
    const specOpts = (openSpec.spec.runtimeOptions && typeof openSpec.spec.runtimeOptions === 'object' && !Array.isArray(openSpec.spec.runtimeOptions) ? openSpec.spec.runtimeOptions : {}) as ClaudeRuntimeOptions
    const opts: ClaudeRuntimeOptions = {
      ...runtimeOpts,
      ...(Object.fromEntries(Object.entries(specOpts).filter(([, v]) => v !== undefined && v !== '')) as Partial<ClaudeRuntimeOptions>),
    }
    const binary = opts.binary?.trim() || openSpec.runtime.installationRef || 'claude'
    const permissionMode: ClaudePermissionMode = opts.permissionMode ?? 'bypassPermissions'
    const model = opts.model?.trim() || ''
    const effort = opts.effort?.trim() || ''

    const ticketId = openSpec.ref.scope.ticketId
    const schemas = openSpec.spec.tools.toolSchemas?.map(schema => ({
      ...schema, parameters: (schema.parameters ?? {}) as Record<string, unknown>,
    })) ?? this.host.toolsForTicket(ticketId)
    const bridge: McpBridgeHandle = await startMcpBridge(
      openSpec.ref,
      schemas,
      (request, callSignal) => services.controlCall(request, callSignal),
      openSpec.spec.budget.maxTurnMs > 0 ? openSpec.spec.budget.maxTurnMs : 600_000,
      signal,
    )

    const mcpTempDir = mkdtempSync(join(tmpdir(), 'dsh-claude-mcp-'))
    const mcpConfigPath = join(mcpTempDir, 'mcp.json')
    writeFileSync(mcpConfigPath, JSON.stringify({
      mcpServers: {
        dsh_worker: {
          command: bridge.command,
          args: bridge.args,
          env: bridge.env,
        },
      },
    }), { mode: 0o600 })

    const cleanupBridgeAndTemp = async () => {
      await bridge.close()
      try { rmSync(mcpTempDir, { recursive: true, force: true }) } catch {}
    }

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
    const defaultClaudeHome = this.host.claudeHome
    const effectiveClaudeHome = openSpec.runtime.credentialRef || defaultClaudeHome || resolveClaudeHome()
    const settingsOverridePath = writeNormalizedSettingsOverride(effectiveClaudeHome, mcpTempDir)
    const hostEnv = () => this.host.environmentForTicket(ticketId)

    return {
      async submit(turn: ExecutionTurn, turnSignal: AbortSignal): Promise<InputReceipt> {
        if (closed || cancelling) throw new Error('Claude session is closed or cancelling')
        if (activeProcess?.isRunning()) throw new Error('Claude Code CLI turn already running')

        const promptText = formatExternalAgentTurnPrompt(openSpec.spec, turn, firstTurn)
        firstTurn = false

        const imagePaths = extractTurnImagePaths(turn.inputs)
        if (imagePaths.length > MAX_TURN_IMAGES) {
          throw new Error(`Claude turn ${turn.id} exceeds maximum of ${MAX_TURN_IMAGES} images (got ${imagePaths.length}).`)
        }
        const imageBlocks = imagePaths.map(filePath => {
          if (!existsSync(filePath)) {
            throw new Error(`Image attachment does not exist for Claude Code: ${filePath}`)
          }
          const bytes = readFileSync(filePath)
          const mediaType = detectClaudeImageMediaType(bytes, filePath)
          if (!mediaType) {
            throw new Error(`Unsupported image format for Claude Code (${filePath}); supported formats are PNG, JPEG, GIF, and WEBP.`)
          }
          return {
            type: 'image' as const,
            source: {
              type: 'base64' as const,
              media_type: mediaType,
              data: bytes.toString('base64'),
            },
          }
        })
        const useStreamJsonInput = imageBlocks.length > 0
        const stdinText = useStreamJsonInput
          ? JSON.stringify({
              type: 'user',
              message: {
                role: 'user',
                content: [
                  { type: 'text', text: promptText },
                  ...imageBlocks,
                ],
              },
            }) + '\n'
          : promptText

        const disallowedTools = openSpec.spec.requirements.allowInternalSubagents ? undefined : ['Agent', 'Task']
        const args = buildClaudeExecArgs({
          permissionMode,
          model,
          ...(effort ? { effort } : {}),
          ...(useStreamJsonInput ? { inputFormat: 'stream-json' } : {}),
          ...(disallowedTools ? { disallowedTools } : {}),
          mcpConfigPath,
          ...(settingsOverridePath ? { settingsPath: settingsOverridePath } : {}),
          resumeSessionId: conversation?.nativeSessionId ?? conversation?.nativeThreadId,
        })

        const stateDirBin = workerBin(stateDir)
        const scrubbed = scrubbedParentEnv()
        const claudeHome = openSpec.runtime.credentialRef || defaultClaudeHome
        const mergedEnv: Record<string, string | undefined> = {
          ...scrubbed,
          ...hostEnv(),
          ...agentVariables(stateDir),
          ...(claudeHome ? { CLAUDE_CONFIG_DIR: claudeHome } : {}),
          PATH: [stateDirBin, withoutDirectory(scrubbed.PATH ?? process.env.PATH ?? '', stateDirBin)].filter(Boolean).join(delimiter),
        }
        if (typeof mergedEnv.ANTHROPIC_BASE_URL === 'string' && /\/v1\/?$/i.test(mergedEnv.ANTHROPIC_BASE_URL.trim())) {
          mergedEnv.ANTHROPIC_BASE_URL = normalizeAnthropicBaseUrl(mergedEnv.ANTHROPIC_BASE_URL)
        }
        const env = mergedEnv

        state = 'running'
        ownedWork = 'active'
        const decoder = new ClaudeStreamJsonDecoder()
        let latestCandidateText = ''
        let turnFailedMessage: string | undefined
        let turnFailedCode: string | undefined
        let timedOut = false
        let consumedEmitted = false
        let threadEmitted = false
        let turnStartedEmitted = false
        let stderrText = ''
        let eventChain = Promise.resolve()

        const emitTurnStarted = async (nativeTurnId?: string) => {
          if (turnStartedEmitted) return
          turnStartedEmitted = true
          await services.emit({ localEventId: randomUUID(), payload: { kind: 'turn.started', turnId: turn.id, ...(nativeTurnId ? { nativeTurnId } : {}) } })
          await services.emit({
            localEventId: randomUUID(),
            payload: { kind: 'input.evidence', receipt: { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'turn-observed', at: nowIso() } },
          })
        }

        const emitConsumed = async () => {
          if (consumedEmitted) return
          consumedEmitted = true
          await services.emit({
            localEventId: randomUUID(),
            payload: { kind: 'input.evidence', receipt: { turnId: turn.id, inputIds: turn.inputs.map(i => i.id), evidence: 'consumed', at: nowIso() } },
          })
        }

        const enqueue = (ev: ReturnType<ClaudeStreamJsonDecoder['push']>[number]) => {
          eventChain = eventChain.then(() => handleNormalized(ev)).catch(() => {})
        }

        const proc = spawnProcessTree({
          command: binary,
          args,
          cwd: openSpec.workspace.directory,
          env,
          stdinText,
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

        const handleNormalized = async (ev: ReturnType<ClaudeStreamJsonDecoder['push']>[number]) => {
          if (closed) return
          if (ev.kind === 'thread') {
            const changed = conversation?.nativeSessionId !== ev.threadId
            conversation = {
              key: conversation?.key ?? (openSpec.spec.continuity.kind === 'new' ? openSpec.spec.continuity.conversationKey : openSpec.ref.runId),
              providerId: 'claude-code',
              nodeId: openSpec.spec.target.nodeId,
              runtimeId: openSpec.spec.target.runtimeId,
              continuity: 'native-session',
              nativeThreadId: ev.threadId,
              nativeSessionId: ev.threadId,
            }
            if (!threadEmitted || changed) {
              threadEmitted = true
              await services.emit({ localEventId: randomUUID(), payload: { kind: 'attempt.started', conversation } })
            }
          } else if (ev.kind === 'turn.started') {
            await emitTurnStarted(ev.nativeTurnId)
          } else if (ev.kind === 'assistant.text') {
            await emitTurnStarted()
            const duplicateOfLatest = latestCandidateText.trim() === ev.text.trim()
            latestCandidateText = ev.text
            await emitConsumed()
            if (!duplicateOfLatest) {
              await services.emit({
                localEventId: randomUUID(),
                payload: { kind: 'progress', text: ev.text, turnId: turn.id, ...(ev.nativeKind ? { nativeKind: ev.nativeKind } : {}) },
              })
            }
          } else if (ev.kind === 'progress') {
            await emitTurnStarted()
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
            await emitTurnStarted()
            await emitConsumed()
            if (ev.usage !== undefined) {
              await services.emit({ localEventId: randomUUID(), payload: { kind: 'usage', metricId: randomUUID(), basis: 'delta', tokens: ev.usage } })
            }
          } else if (ev.kind === 'turn.failed') {
            turnFailedMessage = ev.message
            turnFailedCode = ev.code
          } else if (ev.kind === 'warning') {
            await services.emit({ localEventId: randomUUID(), payload: { kind: 'warning', error: ev.error } })
          }
        }

        const maxTurnMs = openSpec.spec.budget.maxTurnMs
        const markTimeout = () => {
          if (timedOut || cancelling) return
          timedOut = true
          turnFailedMessage = `Claude turn timed out after ${maxTurnMs}ms`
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
            ? { code: 'OWNED_WORK_UNKNOWN', message: 'Claude Code exited with unconfirmed child processes still active in workspace', phase: 'stop' as const, retryable: false }
            : {
                code: timedOut ? 'CLAUDE_TURN_TIMEOUT' : 'CLAUDE_TURN_FAILED',
                message: formatCliExitFailure('claude', turnFailedMessage, stderrText, exitCode, [], spawnError),
                phase: 'observe' as const,
                retryable: true,
                ...(turnFailedCode ? { providerCode: turnFailedCode } : {}),
              }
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
        await cleanupBridgeAndTemp()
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
        await cleanupBridgeAndTemp()
      },
    }
  }

  async inspectRecovery(spec: AgentOpenSpec, observation: AttemptObservation): Promise<RecoveryObservation> {
    if (observation.state === 'starting' || observation.state === 'running' || observation.state === 'stopping') {
      return { ref: spec.ref, disposition: 'still-running', observation, evidence: ['active-observation'] }
    }
    if ((observation.conversation?.nativeSessionId || observation.conversation?.nativeThreadId) && observation.exit?.kind !== 'cancelled') {
      return { ref: spec.ref, disposition: 'native-resumable', observation, evidence: ['native-session-id'] }
    }
    return { ref: spec.ref, disposition: observation.state === 'terminal' ? 'terminal' : 'needs-context-rebuild', observation, evidence: ['no-native-session'] }
  }
}
