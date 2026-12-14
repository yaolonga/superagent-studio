/**
 * Controlled host-side ToolService for hosted agent attempts:
 * binds verified Ticket/Assignment/Attempt ownership, enforces guard/revocation/deadline checks
 * before and after awaits, and records deduplicated completion receipts in `ExecutionLedgerStore`.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { liveTicket, runningAssignment, type Ticket } from '../../core/index.ts'
import { defaultCredentialPaths, guardAllowPaths, guardDecision, repositoryCredentialPaths } from '../../app/guard.ts'
import type { Store } from '../../app/store.ts'
import { executorTools, type ExecutorToolsHost } from '../../app/tools/executor.ts'
import { skillEnvPendingDir, skillEnvTools } from '../../app/tools/skill-env.ts'
import type { Tool } from '../../app/tools/tool.ts'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { ExecutionLedgerStore } from '../application/ledger.ts'
import type {
  AttemptRef,
  ControlRequest,
  ControlResponse,
  ExecutionError,
  JsonValue,
  ToolBinding,
  ToolService,
  WorkerCallContext,
  WorkerControlCall,
} from '../contracts/hosted.ts'

export interface ControlToolHost {
  readonly store: Pick<Store, 'tickets' | 'settings' | 'execution'>
  readonly ledger: ExecutionLedgerStore
  readonly executorToolsHost: ExecutorToolsHost
  readonly stateDir: string
  readonly skillEnvFile: string
  readonly subprocess: Pick<SubprocessRuntime, 'spawn'>
  readonly lifetime: AbortSignal
  repositoryMatches?(ticket: Ticket): boolean
}

const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')

const toolError = (code: string, message: string, retryable = false): ExecutionError => ({
  code, message, phase: 'tool', retryable,
})

export interface ToolSchemaInfo {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** Host-side ToolService verifying attempt ownership, fences, guard policy, and deduplicated tool completion. */
export class ControlToolService implements ToolService {
  private readonly activeAborts = new Map<string, Set<AbortController>>()
  private readonly inFlight = new Map<string, Promise<ControlResponse>>()

  constructor(private readonly host: ControlToolHost) {}

  /** Builds the authorized tool definitions and JSON schemas for `ticket` (used both for MCP `tools/list` and invocation). */
  toolsFor(ticket: Ticket, remote = false, ref?: AttemptRef): { tools: Map<string, Tool>; schemas: ToolSchemaInfo[] } {
    const list: Tool[] = [
      ...executorTools(this.host.executorToolsHost, ticket, ref ? {
        ref, isCurrent: () => this.host.ledger.isCurrentAttempt(ref)
          && runningAssignment(this.host.store.tickets.get(ticket.id) ?? ticket)?.id === ref.scope.assignmentId,
      } : undefined),
      ...remote ? [] : skillEnvTools(
        { file: this.host.skillEnvFile, stateDir: this.host.stateDir, subprocess: this.host.subprocess, lifetime: this.host.lifetime },
        'worker',
        () => this.host.store.tickets.get(ticket.id)?.execution?.directory,
      ),
    ]
    const tools = new Map(list.map(t => [t.name, t]))
    const schemas: ToolSchemaInfo[] = list.map(t => ({
      name: t.name,
      description: t.description,
      parameters: z.toJSONSchema(t.schema) as Record<string, unknown>,
    }))
    return { tools, schemas }
  }

  /** Immediately revokes pending control calls and aborts in-flight invocations for `attemptId`. */
  revokeAttempt(attemptId: string): void {
    this.host.ledger.revokePendingControlCalls(attemptId)
    const set = this.activeAborts.get(attemptId)
    if (!set) return
    for (const controller of set) controller.abort(new Error('Attempt cancelled or superseded'))
    set.clear()
  }

  private validateOwnership(ref: AttemptRef, deadline: string): string | undefined {
    if (!this.host.ledger.isCurrentAttempt(ref)) return 'Attempt is cancelled, terminal, or superseded by a newer fence'
    const ticket = this.host.store.tickets.get(ref.scope.ticketId)
    if (!ticket || !liveTicket(ticket)) return 'Ticket ended; new work needs a new authorized ticket'
    if (runningAssignment(ticket)?.id !== ref.scope.assignmentId) return 'Assignment is no longer the active running assignment'
    if (this.host.repositoryMatches?.(ticket) === false) return 'Ticket repository is unknown or differs from this Profile'
    if (Date.now() > Date.parse(deadline)) return 'Control request exceeded its deadline'
    return undefined
  }

  async invoke(context: WorkerCallContext, binding: ToolBinding, call: WorkerControlCall, signal: AbortSignal): Promise<ControlResponse> {
    if (context.kind !== 'agent-host') {
      return { callId: call.callId, state: 'denied', error: toolError('INVALID_CONTEXT', 'Hosted ToolService requires agent-host context') }
    }
    if (call.kind !== 'tool') {
      return { callId: call.callId, state: 'denied', error: toolError('UNSUPPORTED_CONTROL_CALL', `Unsupported control call kind: ${call.kind}`) }
    }
    const { ref, deadline } = context
    const request: ControlRequest = { ...call, version: 1, ref, deadline }
    const preDenied = this.validateOwnership(ref, deadline)
    if (preDenied) {
      return { callId: call.callId, state: 'denied', error: toolError('ATTEMPT_INVALID', preDenied) }
    }
    if (!binding.toolNames.includes(call.name)) {
      return { callId: call.callId, state: 'denied', error: toolError('TOOL_NOT_BOUND', `Tool ${call.name} is not in binding ${binding.bindingId}`) }
    }

    const begun = this.host.ledger.beginControlCall(request)
    if (begun.status === 'revoked') {
      return { callId: call.callId, state: 'cancelled', error: toolError('CALL_REVOKED', begun.reason) }
    }
    if (begun.status === 'conflict') {
      return { callId: call.callId, state: 'error', error: toolError('CALL_CONFLICT', begun.reason) }
    }
    if (begun.status === 'unknown') {
      return { callId: call.callId, state: 'unknown', error: toolError('CALL_UNRESOLVED', begun.reason) }
    }
    if (begun.status === 'settled') return begun.response
    if (begun.status === 'in-flight') {
      const active = this.inFlight.get(call.callId)
      if (!active) {
        return { callId: call.callId, state: 'unknown', error: toolError('CALL_IN_FLIGHT', `Control call ${call.callId} is pending without an active handler`) }
      }
      if (signal.aborted) {
        return { callId: call.callId, state: 'cancelled', error: toolError('CALL_ABORTED', 'Control call wait aborted') }
      }
      return await new Promise<ControlResponse>(resolve => {
        const onAbort = () => resolve({ callId: call.callId, state: 'cancelled', error: toolError('CALL_ABORTED', 'Control call wait aborted') })
        signal.addEventListener('abort', onAbort, { once: true })
        void active.then(
          res => { signal.removeEventListener('abort', onAbort); resolve(res) },
          err => { signal.removeEventListener('abort', onAbort); resolve({ callId: call.callId, state: 'error', error: toolError('TOOL_ERROR', String(err)) }) },
        )
      })
    }

    const execPromise = this.executeAcquired(ref, deadline, call, signal)
    this.inFlight.set(call.callId, execPromise)
    try {
      return await execPromise
    } finally {
      if (this.inFlight.get(call.callId) === execPromise) this.inFlight.delete(call.callId)
    }
  }

  private async executeAcquired(
    ref: AttemptRef,
    deadline: string,
    call: Extract<WorkerControlCall, { kind: 'tool' }>,
    signal: AbortSignal,
  ): Promise<ControlResponse> {

    const ticket = this.host.store.tickets.get(ref.scope.ticketId)!
    const { tools } = this.toolsFor(ticket, !!ref.scope.nodeId && ref.scope.nodeId !== 'self', ref)
    const selected = tools.get(call.name)
    if (!selected) {
      const resp: ControlResponse = { callId: call.callId, state: 'denied', error: toolError('UNKNOWN_TOOL', `Unknown tool ${call.name}`) }
      this.host.ledger.completeControlCall(call.callId, ref, deadline, resp, digestOf(resp))
      return resp
    }

    // Apply guardDecision (protected skill-env manifest, blockedCommands, credential files, repo exports).
    const settings = this.host.store.settings()
    const skillCredentialPaths = [this.host.skillEnvFile, skillEnvPendingDir(this.host.skillEnvFile)]
    const guardReason = guardDecision(
      { name: call.name, arguments: call.arguments, role: 'worker', cwd: ticket.execution?.directory ?? this.host.stateDir },
      {
        protectedPaths: [this.host.stateDir, ...skillCredentialPaths],
        allowPaths: guardAllowPaths(settings, this.host.stateDir),
        credentialPaths: [...defaultCredentialPaths(), ...repositoryCredentialPaths(this.host.stateDir), ...skillCredentialPaths],
        blockedCommands: settings.executor.blockedCommands,
      },
    )
    if (guardReason) {
      const resp: ControlResponse = { callId: call.callId, state: 'denied', error: toolError('GUARD_DENIED', guardReason) }
      this.host.ledger.completeControlCall(call.callId, ref, deadline, resp, digestOf(resp))
      return resp
    }

    let parsedArgs: unknown
    try {
      parsedArgs = selected.schema.parse(call.arguments)
    } catch (error) {
      const resp: ControlResponse = { callId: call.callId, state: 'error', error: toolError('INVALID_ARGUMENTS', error instanceof Error ? error.message : String(error)) }
      this.host.ledger.completeControlCall(call.callId, ref, deadline, resp, digestOf(resp))
      return resp
    }

    const controller = new AbortController()
    const remainingMs = Math.max(1, Date.parse(deadline) - Date.now())
    const timer = AbortSignal.timeout(remainingMs)
    const combined = AbortSignal.any([signal, this.host.lifetime, timer, controller.signal])
    let activeSet = this.activeAborts.get(ref.attemptId)
    if (!activeSet) { activeSet = new Set(); this.activeAborts.set(ref.attemptId, activeSet) }
    activeSet.add(controller)

    let response: ControlResponse
    try {
      const result = await selected.execute(parsedArgs, combined)
      // Re-verify ownership, revocation, and deadline AFTER await before recording completion!
      const postDenied = this.validateOwnership(ref, deadline)
      if (combined.aborted || postDenied) {
        response = {
          callId: call.callId,
          state: 'unknown',
          error: toolError('POST_AWAIT_REVOKED', postDenied ?? 'Control call aborted or expired while waiting'),
        }
      } else {
        response = { callId: call.callId, state: 'ok', result: (result ?? null) as JsonValue }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      response = combined.aborted
        ? { callId: call.callId, state: 'cancelled', error: toolError('CALL_ABORTED', msg) }
        : { callId: call.callId, state: 'error', error: toolError('TOOL_ERROR', msg) }
    } finally {
      activeSet.delete(controller)
      if (!activeSet.size) this.activeAborts.delete(ref.attemptId)
    }

    const receipt = this.host.ledger.completeControlCall(call.callId, ref, deadline, response, digestOf(response))
    if (receipt.state === 'rejected') {
      return { callId: call.callId, state: receipt.reason === 'revoked' ? 'cancelled' : 'error', error: receipt.error }
    }
    return response
  }
}
