/**
 * Controlled host-side ToolService for hosted agent attempts:
 * binds verified Ticket/Assignment/Attempt ownership, enforces guard/revocation/deadline checks
 * before and after awaits, and records deduplicated completion receipts in `ExecutionLedgerStore`.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { liveTicket, runningAssignment, type Ticket } from '@superagent-studio/core'
import { defaultCredentialPaths, guardAllowPaths, guardDecision, repositoryCredentialPaths } from '../../app/guard.ts'
import type { Store } from '../../app/store.ts'
import { executorTools, type ExecutorToolsHost } from '../../app/tools/executor.ts'
import { requestToolApproval } from './approval.ts'
import { skillEnvPendingDir, skillEnvTools } from '../../app/tools/skill-env.ts'
import type { Tool } from '../../app/tools/tool.ts'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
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
} from '@superagent-studio/contracts/hosted'
import { ForgeChangeError } from '../../sources/repo/change-port.ts'

export interface ControlToolHost {
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'settings' | 'execution'>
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

import type { ToolSchemaInfo } from '@superagent-studio/contracts/hosted'
export type { ToolSchemaInfo }

/** Host-side ToolService verifying attempt ownership, fences, guard policy, and deduplicated tool completion. */
export class ControlToolService implements ToolService {
  private readonly activeAborts = new Map<string, Set<AbortController>>()
  private readonly inFlight = new Map<string, Promise<ControlResponse>>()

  constructor(private readonly host: ControlToolHost) {}

  /** Builds the authorized tool definitions and JSON schemas for `ticket` (used both for MCP `tools/list` and invocation). */
  toolsFor(ticket: Ticket, remote = false, ref?: AttemptRef, turnId?: string): { tools: Map<string, Tool>; schemas: ToolSchemaInfo[] } {
    const list: Tool[] = [
      ...executorTools(this.host.executorToolsHost, ticket, ref ? {
        ref, turnId, isCurrent: () => this.host.ledger.isCurrentAttempt(ref)
          && (!turnId || this.host.ledger.verifiedTurnInputs(ref, turnId) !== undefined)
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
    const { ref, deadline } = context
    const request: ControlRequest = { ...call, version: 1, ref, deadline }
    const preDenied = this.validateOwnership(ref, deadline)
    if (preDenied) {
      return { callId: call.callId, state: 'denied', error: toolError('ATTEMPT_INVALID', preDenied) }
    }
    if (call.kind === 'tool' && !binding.toolNames.includes(call.name)) {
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

    const execPromise = call.kind === 'approval' ? this.executeApproval(ref, deadline, call, signal) : this.executeAcquired(ref, deadline, call, signal)
    this.inFlight.set(call.callId, execPromise)
    try {
      return await execPromise
    } finally {
      if (this.inFlight.get(call.callId) === execPromise) this.inFlight.delete(call.callId)
    }
  }

  private async executeApproval(ref: AttemptRef, deadline: string, call: Extract<WorkerControlCall, { kind: 'approval' }>, signal: AbortSignal): Promise<ControlResponse> {
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, this.host.lifetime, AbortSignal.timeout(Math.max(1, Date.parse(deadline) - Date.now())), controller.signal])
    let active = this.activeAborts.get(ref.attemptId)
    if (!active) { active = new Set(); this.activeAborts.set(ref.attemptId, active) }
    active.add(controller)
    const valid = () => {
      if (combined.aborted || this.validateOwnership(ref, deadline)) return false
      const ids = call.turnId ? this.host.ledger.verifiedTurnInputs(ref, call.turnId) : undefined
      return !!call.turnId && !!ids && Array.isArray(call.inputIds) && ids.length === call.inputIds.length
        && ids.every((id, index) => id === call.inputIds?.[index])
    }
    let response: ControlResponse
    try {
      const approved = valid() && await requestToolApproval(this.host, ref, call, combined, valid)
      response = valid() ? { callId: call.callId, state: 'ok', result: { approved } }
        : { callId: call.callId, state: 'cancelled', error: toolError('APPROVAL_EXPIRED', 'Approval was cancelled, expired or superseded') }
    } catch {
      response = { callId: call.callId, state: combined.aborted ? 'cancelled' : 'error',
        error: toolError('APPROVAL_FAILED', 'Could not complete the scoped tool approval') }
    } finally {
      active.delete(controller)
      if (!active.size) this.activeAborts.delete(ref.attemptId)
    }
    const receipt = this.host.ledger.completeControlCall(call.callId, ref, deadline, response, digestOf(response))
    return receipt.state === 'rejected' ? { callId: call.callId, state: receipt.reason === 'revoked' ? 'cancelled' : 'error', error: receipt.error } : response
  }

  private async executeAcquired(
    ref: AttemptRef,
    deadline: string,
    call: Extract<WorkerControlCall, { kind: 'tool' }>,
    signal: AbortSignal,
  ): Promise<ControlResponse> {

    const ticket = this.host.store.tickets.get(ref.scope.ticketId)!
    const { tools } = this.toolsFor(ticket, !!ref.scope.nodeId && ref.scope.nodeId !== 'self', ref, call.turnId)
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

    const ids = call.turnId ? this.host.ledger.verifiedTurnInputs(ref, call.turnId) : undefined
    if ((call.turnId !== undefined || call.inputIds !== undefined) && (!ids || !Array.isArray(call.inputIds)
      || ids.length !== call.inputIds.length || ids.some((id, index) => id !== call.inputIds?.[index]))) {
      const resp: ControlResponse = { callId: call.callId, state: 'denied', error: toolError('STALE_TURN', 'Tool call does not match the dispatched turn') }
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
      combined.throwIfAborted()
      // A callback from the verified active turn can arrive before the submit receipt or the consumed event.
      // Only stamped inputs from this command may advance. Never infer consumption of a newer ticket input.
      if (call.turnId && ids?.length) {
        const { engine, store } = this.host.executorToolsHost
        const { assignmentId } = ref.scope, turnId = call.turnId
        const unread = ticket.inputs.flatMap(input => input.kind === 'trigger' && !input.readAt && ids.includes(input.id) ? [input.id] : [])
        if (unread.length) store.atomic(() => {
          const pending = unread.filter(id => ticket.undelivered.includes(id))
          if (pending.length) engine.inputsDelivered(ticket.id, assignmentId, pending)
          engine.inputsRead(ticket.id, unread, undefined, { assignmentId, turnId })
        })
      }
      const result = await selected.execute(parsedArgs, combined)
      // Re-verify ownership, revocation, and deadline AFTER await before recording completion!
      const postDenied = this.validateOwnership(ref, deadline)
        ?? (call.turnId && !this.host.ledger.verifiedTurnInputs(ref, call.turnId) ? 'Tool turn was superseded' : undefined)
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
      const forge = error instanceof ForgeChangeError ? error.executionError : undefined
      response = combined.aborted
        ? { callId: call.callId, state: 'cancelled', error: toolError('CALL_ABORTED', msg) }
        : { callId: call.callId, state: 'error', error: forge ?? toolError('TOOL_ERROR', msg) }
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
