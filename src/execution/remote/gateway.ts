/**
 * `RemoteExecutionGateway`: control-plane `ExecutionGateway` implementation forwarding
 * dispatch, inspect, readEvents, reconcile, and transcript reads over JSON-RPC 2.0.
 */
import type { TranscriptPage } from '../contracts/index.ts'
import type {
  AttemptObservation,
  AttemptRef,
  CommandReceipt,
  CommandRecord,
  EventPage,
  ExecutionCommand,
  ExecutionGateway,
  RecoveryObservation,
} from '../contracts/hosted.ts'
import { REMOTE_ERROR_CODES, type ControlToHostRequests, type RemoteProviderSnapshot, type RuntimeProbeParams } from '../contracts/remote-protocol.ts'
import { JsonRpcRemoteError } from './json-rpc-peer.ts'
import type { RemoteNodeRegistry } from './node-registry.ts'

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

  inspect(ref: AttemptRef): Promise<AttemptObservation> {
    return this.peerOrThrow().request('gateway.inspect', { ref }, this.requestTimeoutMs)
  }

  readEvents(ref: AttemptRef, afterSeq: number, limit: number): Promise<EventPage> {
    return this.peerOrThrow().request('gateway.readEvents', { ref, afterSeq, limit }, this.requestTimeoutMs)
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
    return this.peerOrThrow().request('gateway.readTranscript', { ref, ...(cursor ? { cursor } : {}) }, this.requestTimeoutMs)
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
