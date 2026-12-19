import { describe, expect, it } from 'vitest'
import type { AttemptRef } from '../src/execution/contracts/hosted.ts'
import {
  authorizeRemoteExecution,
  type AuthenticatedExecutionConnection,
  type PersistedExecutionOwnership,
  type RemoteExecutionAction,
} from '../src/execution/remote/ownership.ts'

const ref: AttemptRef = {
  scope: { profileId: 'profile-a', controllerId: 'controller-a', nodeId: 'node-a', ticketId: 'ticket-1', assignmentId: 'assignment-1' },
  runId: 'run-1',
  attemptId: 'attempt-1',
  attemptNumber: 2,
  fence: 7,
}

const connection: AuthenticatedExecutionConnection = {
  controllerId: 'controller-a',
  nodeId: 'node-a',
  authorizedProfileIds: ['profile-a', 'profile-b'],
}

const ownership: PersistedExecutionOwnership = {
  controllerId: 'controller-a',
  nodeId: 'node-a',
  ref,
}

const authorize = (
  action: RemoteExecutionAction = 'read',
  overrides: {
    connection?: AuthenticatedExecutionConnection | undefined
    ownership?: PersistedExecutionOwnership | undefined
    ref?: AttemptRef
  } = {},
) => authorizeRemoteExecution({
  action,
  connection: Object.hasOwn(overrides, 'connection') ? overrides.connection : connection,
  ownership: Object.hasOwn(overrides, 'ownership') ? overrides.ownership : ownership,
  ref: overrides.ref ?? ref,
})

describe('remote execution ownership authorization', () => {
  it.each<RemoteExecutionAction>(['read', 'callback', 'dispatch', 'cancel'])('allows an owned %s operation', action => {
    expect(authorize(action)).toEqual({ allowed: true, action })
  })

  it('rejects a different controller even if it claims the same node and profile', () => {
    const result = authorize('read', {
      connection: { ...connection, controllerId: 'controller-b' },
    })
    expect(result).toMatchObject({ allowed: false, code: 'CONTROLLER_MISMATCH' })
  })

  it('rejects a profile outside the authenticated connection grant', () => {
    const result = authorize('callback', {
      connection: { ...connection, authorizedProfileIds: ['profile-b'] },
    })
    expect(result).toMatchObject({ allowed: false, code: 'PROFILE_NOT_AUTHORIZED' })
  })

  it('rejects a profile that differs from the persisted owner', () => {
    const result = authorize('cancel', {
      ref: { ...ref, scope: { ...ref.scope, profileId: 'profile-b' } },
    })
    expect(result).toMatchObject({ allowed: false, code: 'PROFILE_MISMATCH' })
  })

  it('rejects a different node instead of routing to a matching online peer', () => {
    const result = authorize('read', {
      connection: { ...connection, nodeId: 'node-b' },
    })
    expect(result).toMatchObject({ allowed: false, code: 'NODE_MISMATCH' })
  })

  it('rejects when the owning connection is lost instead of falling back to another connection', () => {
    const result = authorize('callback', { connection: undefined })
    expect(result).toMatchObject({ allowed: false, code: 'CONNECTION_REQUIRED' })
  })

  it.each([
    ['runId', { runId: 'run-2' }],
    ['attemptId', { attemptId: 'attempt-2' }],
    ['fence', { fence: ref.fence + 1 }],
    ['attemptNumber', { attemptNumber: ref.attemptNumber + 1 }],
    ['controllerId', { scope: { ...ref.scope, controllerId: 'controller-b' } }],
    ['nodeId', { scope: { ...ref.scope, nodeId: 'node-b' } }],
    ['ticketId', { scope: { ...ref.scope, ticketId: 'ticket-2' } }],
    ['assignmentId', { scope: { ...ref.scope, assignmentId: 'assignment-2' } }],
  ] as const)('rejects a reused bare ID with a different %s', (_field, changed) => {
    const result = authorize('cancel', { ref: { ...ref, ...changed } })
    expect(result).toMatchObject({ allowed: false, code: 'ATTEMPT_REF_MISMATCH' })
  })

  it('rejects missing persisted ownership', () => {
    const result = authorize('read', { ownership: undefined })
    expect(result).toMatchObject({ allowed: false, code: 'OWNERSHIP_NOT_FOUND' })
  })
})
