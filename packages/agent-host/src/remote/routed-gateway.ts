/**
 * `RoutedExecutionGateway`: routes `ExecutionGateway` calls either to the local `AgentHost`
 * (`LocalExecutionGateway`) or to a remote node (`RemoteExecutionGateway`) based on `ExecutionTarget`.
 */
import type { ExecutionLedgerStore } from '../ledger.ts'
import type { TranscriptPage } from '@superagent-studio/contracts'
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
import { RemoteExecutionGateway } from './gateway.ts'
import type { RemoteNodeRegistry } from './node-registry.ts'

/**
 * Composite `ExecutionGateway` inspecting each command/attempt's `ExecutionTarget` in the ledger
 * and dispatching to either the local `ExecutionGateway` or a `RemoteExecutionGateway` for `target.nodeId`.
 */
export class RoutedExecutionGateway implements ExecutionGateway {
  private readonly remoteGateways = new Map<string, RemoteExecutionGateway>()

  constructor(
    private readonly local: ExecutionGateway,
    private readonly registry: RemoteNodeRegistry,
    private readonly ledger: Pick<ExecutionLedgerStore, 'getRunByAssignment'>,
  ) {}

  private remoteFor(nodeId: string): RemoteExecutionGateway {
    let gw = this.remoteGateways.get(nodeId)
    if (!gw) {
      gw = new RemoteExecutionGateway(this.registry, nodeId)
      this.remoteGateways.set(nodeId, gw)
    }
    return gw
  }

  private gatewayForRef(ref: AttemptRef): ExecutionGateway {
    const run = this.ledger.getRunByAssignment(ref.scope.assignmentId)
    const target = run?.target
    if (target && target.placement === 'remote' && target.nodeId && target.nodeId !== 'self') {
      return this.remoteFor(target.nodeId)
    }
    return this.local
  }

  dispatch(command: ExecutionCommand): Promise<CommandReceipt> {
    if (command.kind === 'start' && command.spec.target.placement === 'remote' && command.spec.target.nodeId !== 'self') {
      return this.remoteFor(command.spec.target.nodeId).dispatch(command)
    }
    return this.gatewayForRef(command.ref).dispatch(command)
  }

  inspect(ref: AttemptRef): Promise<AttemptObservation> {
    return this.gatewayForRef(ref).inspect(ref)
  }

  readEvents(ref: AttemptRef, afterSeq: number, limit: number): Promise<EventPage> {
    return this.gatewayForRef(ref).readEvents(ref, afterSeq, limit)
  }

  reconcile(ref: AttemptRef): Promise<RecoveryObservation> {
    return this.gatewayForRef(ref).reconcile(ref)
  }

  readTranscript(ref: AttemptRef, cursor?: string): Promise<TranscriptPage> {
    return this.gatewayForRef(ref).readTranscript(ref, cursor)
  }

  getCommand(commandId: string): Promise<CommandRecord | undefined> {
    return this.local.getCommand?.(commandId) ?? Promise.resolve(undefined)
  }
}
