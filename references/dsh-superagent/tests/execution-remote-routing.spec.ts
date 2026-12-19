import { describe, expect, it } from 'vitest'
import type { AttemptRef } from '../src/execution/contracts/hosted.ts'
import {
  bindRemoteAttemptEndpoint,
  remoteAttemptRouteKey,
  resolveRemoteAttemptBridge,
  resolveRemoteAttemptEndpoint,
} from '../src/execution/remote/cli.ts'

function attemptRef(overrides: Partial<AttemptRef> = {}): AttemptRef {
  return {
    scope: { profileId: 'shared-profile', ticketId: 'ticket-1', assignmentId: 'assignment-1' },
    runId: 'run-1',
    attemptId: 'attempt-reused',
    attemptNumber: 1,
    fence: 4,
    ...overrides,
  }
}

describe('remote execution endpoint routing', () => {
  it('uses the full AttemptRef so a newer fence cannot reuse an old endpoint mapping', () => {
    const oldRef = attemptRef()
    const newFenceRef = attemptRef({ fence: oldRef.fence + 1 })
    const routes = new Map([[remoteAttemptRouteKey(oldRef), 'controller-a']])

    expect(resolveRemoteAttemptEndpoint(oldRef, routes)).toBe('controller-a')
    expect(resolveRemoteAttemptEndpoint(newFenceRef, routes)).toBeUndefined()
  })

  it('does not route an unbound ref to the only available bridge', () => {
    const routes = new Map<string, string>()
    const bridges = new Map([['controller-a', { id: 'only-online-bridge' }]])

    expect(resolveRemoteAttemptBridge(attemptRef(), routes, bridges)).toBeUndefined()
  })

  it('does not route an offline owner to another controller bridge', () => {
    const ref = attemptRef()
    const routes = new Map([[remoteAttemptRouteKey(ref), 'controller-a']])
    const bridges = new Map([['controller-b', { id: 'other-controller-bridge' }]])

    expect(resolveRemoteAttemptBridge(ref, routes, bridges)).toBeUndefined()
  })

  it('rejects a second controller claiming the same profile and exact AttemptRef', () => {
    const ref = attemptRef()
    const routes = new Map<string, string>()

    expect(bindRemoteAttemptEndpoint(ref, 'controller-a', routes)).toBe(true)
    expect(bindRemoteAttemptEndpoint(ref, 'controller-b', routes)).toBe(false)
    expect(resolveRemoteAttemptEndpoint(ref, routes)).toBe('controller-a')
  })

  it('keeps mappings for distinct profiles separate even when other IDs match', () => {
    const profileA = attemptRef()
    const profileB = attemptRef({
      scope: { ...profileA.scope, profileId: 'other-profile' },
    })
    const routes = new Map<string, string>()

    expect(bindRemoteAttemptEndpoint(profileA, 'controller-a', routes)).toBe(true)
    expect(bindRemoteAttemptEndpoint(profileB, 'controller-b', routes)).toBe(true)
    expect(resolveRemoteAttemptEndpoint(profileA, routes)).toBe('controller-a')
    expect(resolveRemoteAttemptEndpoint(profileB, routes)).toBe('controller-b')
  })

  it('includes assignment, ticket, run, attempt number and fence in route identity', () => {
    const ref = attemptRef()
    const changed = [
      attemptRef({ scope: { ...ref.scope, ticketId: 'ticket-2' } }),
      attemptRef({ scope: { ...ref.scope, assignmentId: 'assignment-2' } }),
      attemptRef({ runId: 'run-2' }),
      attemptRef({ attemptNumber: ref.attemptNumber + 1 }),
      attemptRef({ fence: ref.fence + 1 }),
    ]

    expect(new Set([remoteAttemptRouteKey(ref), ...changed.map(remoteAttemptRouteKey)]).size).toBe(changed.length + 1)
  })
})
