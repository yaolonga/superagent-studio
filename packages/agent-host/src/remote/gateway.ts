/**
 * `RemoteExecutionGateway`: control-plane `ExecutionGateway` implementation forwarding
 * dispatch, inspect, readEvents, reconcile, and transcript reads over JSON-RPC 2.0.
 */
import type { TranscriptPage } from '@superagent-studio/contracts'
import { attemptReference, sameAttemptRef } from '@superagent-studio/contracts/hosted'
import type {
  AttemptObservation,
  AttemptRef,
  CommandReceipt,
  CommandRecord,
  EventPage,
  ExecutionCommand,
  ExecutionGateway,
  RecoveryObservation,
} from '@superagent-studio/contracts/hosted'
import { REMOTE_ERROR_CODES, type ControlToHostRequests, type RemoteProviderSnapshot, type RuntimeProbeParams } from '@superagent-studio/contracts/remote-protocol'
import { JsonRpcRemoteError } from './json-rpc-peer.ts'
import type { RemoteNodeRegistry } from './node-registry.ts'

function invalidResponse(message: string): never {
  throw new JsonRpcRemoteError({
    code: REMOTE_ERROR_CODES.PROTOCOL_INCOMPATIBLE,
    message,
    data: { code: 'INVALID_REMOTE_RESPONSE', message, phase: 'observe', retryable: true },
  })
}

function checkObservation(ref: AttemptRef, observation: AttemptObservation): void {
  if (!sameAttemptRef(ref, observation?.ref) || !Number.isSafeInteger(observation.lastEventSeq) || observation.lastEventSeq < 0
    || !['starting', 'running', 'idle', 'stopping', 'terminal', 'unknown'].includes(observation.state)
    || !['active', 'confirmed-stopped', 'unknown'].includes(observation.ownedWork)) {
    invalidResponse('Remote observation is invalid or belongs to a different attempt')
  }
}

/**
 * Implements `ExecutionGateway` for a remote `nodeId` by dispatching JSON-RPC 2.0 requests
 * through `RemoteNodeRegistry`, failing safely with `unknown` / `NODE_UNAVAILABLE` when offline.
 */
export class RemoteExecutionGateway implements ExecutionGateway {
  constructor(
    private readonly registry: RemoteNodeRegistry,
    private readonly nodeId: string,
    private readonly requestTimeoutMs = 30_000,
  ) {}

  private peerOrThrow() {
    const peer = this.registry.getPeer(this.nodeId)
    if (!peer) {
      throw new JsonRpcRemoteError({
        code: REMOTE_ERROR_CODES.NODE_UNAVAILABLE,
        message: `Remote node ${this.nodeId} is offline`,
        data: {
          code: 'NODE_UNAVAILABLE',
          message: `Remote node ${this.nodeId} is offline`,
          phase: 'observe',
          retryable: true,
        },
      })
    }
    return peer
  }

  async dispatch(command: ExecutionCommand): Promise<CommandReceipt> {
    const peer = this.registry.getPeer(this.nodeId)
    if (!peer) {
      return {
        commandId: command.commandId,
        ref: command.ref,
        requestDigest: 'unavailable',
        state: 'rejected',
        error: {
          code: 'NODE_UNAVAILABLE',
          message: `Remote node ${this.nodeId} is offline`,
          phase: command.kind === 'cancel' ? 'stop' : 'start',
          retryable: true,
        },
      }
    }
    if (command.kind === 'start' && command.spec.nodeOptionOverrides && this.registry.getNode(this.nodeId)?.nodeOptionOverridesVersion !== 1) {
      // Preserve the original command in the outbox if the node reconnects on an older version.
      return {
        commandId: command.commandId, ref: command.ref, requestDigest: 'unavailable', state: 'rejected',
        error: { code: 'NODE_UNAVAILABLE', phase: 'start', retryable: true, message: '节点当前连接不支持该启动命令的配置版本。' },
      }
    }
    try {
      return await peer.request<ControlToHostRequests['gateway.dispatch']['params'], ControlToHostRequests['gateway.dispatch']['result']>(
        'gateway.dispatch',
        command,
        this.requestTimeoutMs,
      )
    } catch (error) {
      if (error instanceof JsonRpcRemoteError && error.executionError) {
        return {
          commandId: command.commandId,
          ref: command.ref,
          requestDigest: 'rpc-error',
          state: 'rejected',
          error: error.executionError,
        }
      }
      throw error
    }
  }

  async inspect(ref: AttemptRef): Promise<AttemptObservation> {
    const observation: AttemptObservation = await this.peerOrThrow().request('gateway.inspect', { ref: attemptReference(ref) }, this.requestTimeoutMs)
    checkObservation(ref, observation)
    return observation
  }

  async readEvents(ref: AttemptRef, afterSeq: number, limit: number): Promise<EventPage> {
    const page: EventPage = await this.peerOrThrow().request('gateway.readEvents', { ref: attemptReference(ref), afterSeq, limit }, this.requestTimeoutMs)
    // The watcher advances its cursor before projecting events. Reject the whole page on any mismatch.
    if (!sameAttemptRef(ref, page?.ref) || !Array.isArray(page.events) || typeof page.hasMore !== 'boolean'
      || (page.hasMore && !page.events.length) || !Number.isSafeInteger(page.firstAvailableSeq)
      || page.firstAvailableSeq < 0 || page.firstAvailableSeq > afterSeq + 1) {
      invalidResponse('Remote event page is invalid or belongs to a different attempt')
    }
    let cursor = afterSeq
    for (const event of page.events) {
      if (!sameAttemptRef(ref, event?.ref) || event.version !== 1 || typeof event.payload?.kind !== 'string'
        || !Number.isSafeInteger(event.seq) || event.seq !== cursor + 1) {
        invalidResponse('Remote event is invalid, out of order or belongs to a different attempt')
      }
      if (event.payload.kind === 'attempt.status' || event.payload.kind === 'attempt.terminal') {
        checkObservation(ref, event.payload.observation)
      }
      cursor = event.seq
    }
    if (page.throughSeq !== cursor) invalidResponse('Remote event page cursor does not match its events')
    return page
  }

  async reconcile(ref: AttemptRef): Promise<RecoveryObservation> {
    const peer = this.registry.getPeer(this.nodeId)
    const node = this.registry.getNode(this.nodeId)
    if (!peer) {
      return {
        ref,
        disposition: 'unknown',
        observation: {
          ref,
          nodeIncarnation: node?.nodeIncarnation ?? 'unknown',
          state: 'unknown',
          lastEventSeq: 0,
          ownedWork: 'unknown',
        },
        evidence: [`Remote node ${this.nodeId} is offline; keeping ownedWork unknown`],
      }
    }
    try {
      return await peer.request('gateway.reconcile', { ref }, this.requestTimeoutMs)
    } catch {
      return {
        ref,
        disposition: 'unknown',
        observation: {
          ref,
          nodeIncarnation: node?.nodeIncarnation ?? 'unknown',
          state: 'unknown',
          lastEventSeq: 0,
          ownedWork: 'unknown',
        },
        evidence: [`Remote node ${this.nodeId} reconcile RPC failed; keeping ownedWork unknown`],
      }
    }
  }

  readTranscript(ref: AttemptRef, cursor?: string): Promise<TranscriptPage> {
    return this.peerOrThrow().request('gateway.readTranscript', { ref: attemptReference(ref), ...(cursor ? { cursor } : {}) }, this.requestTimeoutMs)
  }

  async getCommand(commandId: string): Promise<CommandRecord | undefined> {
    const res = await this.peerOrThrow().request<
      ControlToHostRequests['gateway.getCommand']['params'],
      ControlToHostRequests['gateway.getCommand']['result']
    >('gateway.getCommand', { commandId }, this.requestTimeoutMs)
    return res ?? undefined
  }

  probeRuntime(params: RuntimeProbeParams = {}): Promise<RemoteProviderSnapshot[]> {
    return this.peerOrThrow().request('runtime.probe', params, this.requestTimeoutMs)
  }
}
