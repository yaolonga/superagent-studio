/** Persists the controller and Profile pinned to each direct or Hub route. */
import type { DatabaseSync } from 'node:sqlite'
import type { AttemptRef, ExecutionCommand, ExecutionError, ExecutionGateway } from '@superagent-studio/contracts/hosted'
import { REMOTE_ERROR_CODES, type WorkspaceRemoveParams, type WorkspaceRemoveResult } from '@superagent-studio/contracts/remote-protocol'
import type { ExecutionLedgerStore } from '../ledger.ts'
import { JsonRpcRemoteError } from './json-rpc-peer.ts'
import { sameAttemptRef } from './ownership.ts'
import { removeRemoteWorkspaceDirectory } from './management/workspaces.ts'

export interface EndpointOwner {
  readonly controllerId: string
  readonly profileId: string
}

export function hubRoute(hub: string, clientId: string, owner: EndpointOwner): string {
  return JSON.stringify(['hub', hub, clientId, owner.controllerId, owner.profileId])
}

export function parseHubRoute(endpoint: string, owner: EndpointOwner): { hub: string; clientId: string } | undefined {
  if (!endpoint.startsWith('[')) return undefined
  const route = JSON.parse(endpoint)
  if (!Array.isArray(route) || typeof route[1] !== 'string' || typeof route[2] !== 'string'
    || hubRoute(route[1], route[2], owner) !== endpoint) return undefined
  return { hub: route[1], clientId: route[2] }
}

/** Pins each controller and Profile to one authenticated route for command authorization and callbacks. */
export class EndpointOwnership {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS remote_endpoint_owner (
        endpoint TEXT PRIMARY KEY,
        controller_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        UNIQUE(controller_id, profile_id)
      );
    `)
  }

  endpointFor(ref: AttemptRef): string | undefined {
    if (!ref.scope.controllerId) return undefined
    const row = this.db.prepare('SELECT endpoint FROM remote_endpoint_owner WHERE controller_id = ? AND profile_id = ?')
      .get(ref.scope.controllerId, ref.scope.profileId)
    return row?.endpoint as string | undefined
  }

  pin(endpoint: string, owner: EndpointOwner): boolean {
    if (!owner.controllerId?.trim() || !owner.profileId?.trim()) return false
    this.db.prepare('INSERT OR IGNORE INTO remote_endpoint_owner VALUES (?, ?, ?)').run(endpoint, owner.controllerId, owner.profileId)
    return this.matches(endpoint, owner)
  }

  pinHub(hub: string, clientId: string, owner: EndpointOwner): string | undefined {
    if (!clientId?.trim() || !owner.controllerId?.trim() || !owner.profileId?.trim()) return undefined
    const route = hubRoute(hub, clientId, owner)
    const previous = this.db.prepare('SELECT endpoint FROM remote_endpoint_owner WHERE controller_id = ? AND profile_id = ?')
      .get(owner.controllerId, owner.profileId)?.endpoint as string | undefined
    if (previous === route) return route
    // The URL comes from local config. Retain the same Manager client and owner on address changes.
    // Pre-v2 entries had no client identity and may only upgrade on the exact original Hub URL.
    if (previous) {
      if (previous !== hub && parseHubRoute(previous, owner)?.clientId !== clientId) return undefined
      this.db.prepare(`UPDATE OR IGNORE remote_endpoint_owner SET endpoint = ?
        WHERE endpoint = ? AND controller_id = ? AND profile_id = ?`)
        .run(route, previous, owner.controllerId, owner.profileId)
      return this.matches(route, owner) ? route : undefined
    }
    return this.pin(route, owner) ? route : undefined
  }

  belongsToHub(hub: string, owner: EndpointOwner): boolean {
    const endpoint = this.db.prepare('SELECT endpoint FROM remote_endpoint_owner WHERE controller_id = ? AND profile_id = ?')
      .get(owner.controllerId, owner.profileId)?.endpoint
    return typeof endpoint === 'string' && parseHubRoute(endpoint, owner)?.hub === hub
  }

  matches(endpoint: string, owner: EndpointOwner): boolean {
    return !!this.db.prepare('SELECT 1 FROM remote_endpoint_owner WHERE endpoint = ? AND controller_id = ? AND profile_id = ?')
      .get(endpoint, owner.controllerId, owner.profileId)
  }
}

interface NodeGatewayOptions {
  readonly endpoint: string | (() => string | undefined)
  readonly nodeId: string
  readonly ownership: EndpointOwnership
  readonly ledger: ExecutionLedgerStore
  readonly local: ExecutionGateway
  readonly ready: () => boolean
  readonly accept: (command: ExecutionCommand) => Awaited<ReturnType<ExecutionGateway['dispatch']>>
}

export function createEndpointWorkspaceRemover(options: {
  readonly endpoint: string | (() => string | undefined)
  readonly ownership: EndpointOwnership
  readonly ready: () => boolean
  readonly stateDir: string
}) {
  return async (params: WorkspaceRemoveParams): Promise<WorkspaceRemoveResult> => {
    const controllerId = params?.controllerId?.trim() ?? ''
    const profileId = params?.profileId?.trim() ?? ''
    const ticketId = params?.ticketId?.trim() ?? ''
    const directory = params?.directory?.trim() ?? ''
    if (!controllerId || !profileId || !ticketId || !directory) {
      return { removed: false, directory, reason: 'forbidden', message: 'Invalid workspace cleanup parameters' }
    }
    const route = typeof options.endpoint === 'string' ? options.endpoint : options.endpoint()
    if (!options.ready() || !route || !options.ownership.matches(route, { controllerId, profileId })) {
      return { removed: false, directory, reason: 'forbidden', message: 'The connection does not own this workspace' }
    }
    return removeRemoteWorkspaceDirectory(options.stateDir, directory, {
      force: params.force,
      owner: { controllerId, profileId, ticketId },
    })
  }
}

export function createEndpointGateway(options: NodeGatewayOptions): ExecutionGateway {
  const { endpoint, nodeId, ownership, ledger, local } = options
  const knownRef = (attemptId: string) => ledger.getAttempt(attemptId) ?? ledger.getAcceptedAttemptRef(attemptId)
  const canAccess = (ref: AttemptRef) => {
    const owner = { controllerId: ref?.scope?.controllerId ?? '', profileId: ref?.scope?.profileId ?? '' }
    if (!options.ready() || ref?.scope?.nodeId !== nodeId || !owner.controllerId || !owner.profileId) return false
    const route = typeof endpoint === 'string' ? endpoint : endpoint()
    return !!route && ownership.matches(route, owner)
  }
  const denied = (phase: ExecutionError['phase']): ExecutionError => ({
    code: 'UNAUTHORIZED', phase, retryable: false, message: 'The connection does not own this execution reference',
  })
  const requireRead = (ref: AttemptRef) => {
    const allowed = canAccess(ref)
    const stored = allowed && knownRef(ref.attemptId)
    if (!allowed || (stored && !sameAttemptRef(stored, ref))) {
      const error = denied('observe')
      throw new JsonRpcRemoteError({ code: REMOTE_ERROR_CODES.UNAUTHORIZED, message: error.message, data: error })
    }
  }
  return {
    async dispatch(command) {
      const { ref } = command
      const stored = knownRef(ref.attemptId)
      const priorCommand = ledger.getCommandRecord(command.commandId)
      const claimed = ledger.getRun(ref.runId)
      const canEstablish = command.kind !== 'submit' || !!stored
      if (!canEstablish || (stored && !sameAttemptRef(stored, ref))
        || (priorCommand && !sameAttemptRef(priorCommand.receipt.ref, ref))
        || (claimed && (claimed.scope.profileId !== ref.scope.profileId || claimed.scope.controllerId !== ref.scope.controllerId
          || claimed.scope.nodeId !== ref.scope.nodeId || claimed.scope.ticketId !== ref.scope.ticketId || claimed.scope.assignmentId !== ref.scope.assignmentId))
        || !canAccess(ref)) {
        return { commandId: command.commandId, ref, requestDigest: 'unauthorized', state: 'rejected',
          error: denied(command.kind === 'cancel' ? 'stop' : command.kind === 'submit' ? 'input' : 'start') }
      }
      return options.accept(command)
    },
    async inspect(ref) { requireRead(ref); return local.inspect(ref) },
    async readEvents(ref, afterSeq, limit) { requireRead(ref); return local.readEvents(ref, afterSeq, limit) },
    async reconcile(ref) { requireRead(ref); return local.reconcile(ref) },
    async readTranscript(ref, cursor) { requireRead(ref); return local.readTranscript(ref, cursor) },
    async getCommand(commandId) {
      const record = ledger.getCommandRecord(commandId)
      return record && canAccess(record.receipt.ref) ? record : undefined
    },
  }
}
