/** Checks that a remote request's authenticated connection owns the referenced execution. */
import { sameAttemptRef, type AttemptRef } from '@superagent-studio/contracts/hosted'
export { sameAttemptRef }

export type RemoteExecutionAction = 'read' | 'callback' | 'dispatch' | 'cancel'

/** Identity authenticated for the transport that delivered the current request. */
export interface AuthenticatedExecutionConnection {
  controllerId: string
  nodeId: string
  authorizedProfileIds: readonly string[]
}

/** Ownership persisted when a controller first accepts an execution attempt. */
export interface PersistedExecutionOwnership {
  controllerId: string
  nodeId: string
  ref: AttemptRef
}

export type OwnershipRejectionCode =
  | 'CONNECTION_REQUIRED'
  | 'OWNERSHIP_NOT_FOUND'
  | 'CONTROLLER_MISMATCH'
  | 'NODE_MISMATCH'
  | 'PROFILE_NOT_AUTHORIZED'
  | 'PROFILE_MISMATCH'
  | 'REMOTE_TARGET_MISMATCH'
  | 'ATTEMPT_REF_MISMATCH'

export type RemoteOwnershipDecision =
  | { allowed: true; action: RemoteExecutionAction }
  | { allowed: false; action: RemoteExecutionAction; code: OwnershipRejectionCode; message: string }

export interface AuthorizeRemoteExecutionInput {
  /** Must be the identity bound to this request's transport; never select another online connection. */
  connection: AuthenticatedExecutionConnection | undefined
  ownership: PersistedExecutionOwnership | undefined
  ref: AttemptRef
  action: RemoteExecutionAction
}

function reject(
  action: RemoteExecutionAction,
  code: OwnershipRejectionCode,
  message: string,
): RemoteOwnershipDecision {
  return { allowed: false, action, code, message }
}

/**
 * Authorizes a remote read, tool callback, or cancellation against the connection identity
 * and ownership saved with the attempt. The caller must pass the request's own connection;
 * this function deliberately has no lookup or single-connection fallback behavior.
 */
export function authorizeRemoteExecution(input: AuthorizeRemoteExecutionInput): RemoteOwnershipDecision {
  const { action, connection, ownership, ref } = input
  if (!connection) return reject(action, 'CONNECTION_REQUIRED', 'The request is not bound to an authenticated connection')
  if (!ownership) return reject(action, 'OWNERSHIP_NOT_FOUND', 'No persisted execution ownership exists for this request')
  if (connection.controllerId !== ownership.controllerId) {
    return reject(action, 'CONTROLLER_MISMATCH', 'The authenticated controller does not own this execution')
  }
  if (connection.nodeId !== ownership.nodeId) {
    return reject(action, 'NODE_MISMATCH', 'The authenticated node does not own this execution')
  }
  if (!connection.authorizedProfileIds.includes(ref.scope.profileId)) {
    return reject(action, 'PROFILE_NOT_AUTHORIZED', 'The authenticated connection is not authorized for this profile')
  }
  if (ownership.ref.scope.profileId !== ref.scope.profileId) {
    return reject(action, 'PROFILE_MISMATCH', 'The request profile does not match the persisted execution owner')
  }
  if (!sameAttemptRef(ownership.ref, ref)) {
    return reject(action, 'ATTEMPT_REF_MISMATCH', 'The request does not match the persisted execution attempt')
  }
  return { allowed: true, action }
}
