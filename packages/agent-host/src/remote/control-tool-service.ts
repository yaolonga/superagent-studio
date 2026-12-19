/** Forwards AgentHost tool calls to the control plane and ties request cancellation to an Attempt. */
import type {
  ControlRequest,
  ControlResponse,
  ExecutionError,
  ToolService,
  WorkerCallContext,
} from '@superagent-studio/contracts/hosted'
import type { ToolBinding, WorkerControlCall } from '@superagent-studio/contracts/hosted'
import { PUBLISH_ARTIFACT } from './artifacts/protocol.ts'
import type { ArtifactSender } from './artifacts/sender.ts'

export interface RemoteControlBridge {
  readonly artifacts?: ArtifactSender
  controlCall(request: ControlRequest, timeoutMs?: number, signal?: AbortSignal): Promise<ControlResponse>
}

const error = (code: string, message: string, retryable = false): ExecutionError => ({
  code,
  message,
  phase: 'tool',
  retryable,
})

const cancelled = (callId: string, message = 'Attempt cancelled'): ControlResponse => ({
  callId,
  state: 'cancelled',
  error: error('CALL_ABORTED', message),
})

function remoteFailure(errorValue: unknown): ExecutionError {
  const structured = (errorValue as { executionError?: ExecutionError } | undefined)?.executionError
  if (structured && typeof structured.code === 'string' && typeof structured.message === 'string') return structured
  return error('CONTROL_FORWARD_FAILED', errorValue instanceof Error ? errorValue.message : String(errorValue), true)
}

/** Creates the remote AgentHost's control service without depending on control-plane tool implementations. */
export function createRemoteControlToolService(
  resolveBridge: (context: WorkerCallContext) => RemoteControlBridge | undefined,
  publish?: (context: Extract<WorkerCallContext, { kind: 'agent-host' }>, input: unknown, signal: AbortSignal) => Promise<{ artifactId: string }>,
): ToolService {
  const active = new Map<string, Set<AbortController>>()

  const remove = (attemptId: string, controller: AbortController) => {
    const calls = active.get(attemptId)
    calls?.delete(controller)
    if (calls?.size === 0) active.delete(attemptId)
  }

  return {
    async invoke(context: WorkerCallContext, binding: ToolBinding, call: WorkerControlCall, signal: AbortSignal): Promise<ControlResponse> {
      if (context.kind !== 'agent-host') {
        return { callId: call.callId, state: 'denied', error: error('INVALID_CONTEXT', 'Remote tool forwarding requires an AgentHost attempt') }
      }
      if (signal.aborted) return cancelled(call.callId, 'Attempt was cancelled before the control call started')
      const bridge = resolveBridge(context)
      const isPublish = call.kind === 'tool' && call.name === PUBLISH_ARTIFACT
      if (isPublish && (!publish || !binding.toolNames.includes(call.name))) {
        return { callId: call.callId, state: 'denied', error: error('TOOL_NOT_BOUND', 'Artifact publishing is not bound') }
      }
      if (!bridge && !isPublish) {
        return { callId: call.callId, state: 'error', error: error('TOOL_FORWARD_REQUIRED', 'No active control-plane WebSocket bridge', true) }
      }

      const controller = new AbortController()
      const calls = active.get(context.ref.attemptId) ?? new Set<AbortController>()
      calls.add(controller)
      active.set(context.ref.attemptId, calls)
      const linkedSignal = AbortSignal.any([signal, controller.signal])
      const request: ControlRequest = {
        ...call,
        version: 1,
        ref: context.ref,
        deadline: context.deadline || new Date(Date.now() + 60_000).toISOString(),
      }

      try {
        if (isPublish && call.kind === 'tool' && publish) {
          const remaining = Date.parse(request.deadline) - Date.now()
          const signal = AbortSignal.any([linkedSignal, AbortSignal.timeout(Math.max(0, Math.min(remaining || 0, 300_000)))])
          return { callId: call.callId, state: 'ok', result: await publish(context, call.arguments, signal) }
        }
        return await bridge!.controlCall(request, 60_000, linkedSignal)
      } catch (failure) {
        return linkedSignal.aborted
          ? cancelled(call.callId, 'Control call was cancelled with its Attempt')
          : { callId: call.callId, state: 'error', error: remoteFailure(failure) }
      } finally {
        remove(context.ref.attemptId, controller)
      }
    },

    revokeAttempt(attemptId: string): void {
      const calls = active.get(attemptId)
      if (!calls) return
      active.delete(attemptId)
      for (const controller of calls) controller.abort(new Error('Attempt cancelled or superseded'))
    },
  }
}
