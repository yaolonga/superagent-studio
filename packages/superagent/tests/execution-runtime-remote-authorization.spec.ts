import { describe, expect, it } from 'vitest'
import { vi } from 'vitest'
import type { AttemptRef, ExecutionAttempt, ExecutionGateway, ExecutionRun, StartSpec } from '@superagent-studio/contracts/hosted'
import {
  authorizeRuntimeExecutionGateway,
  authorizeRuntimeRemoteExecution,
  withRuntimeRemoteAuthorization,
} from '../src/app/remote-execution-authorization.ts'

const ref: AttemptRef = {
  scope: { profileId: 'profile-a', controllerId: 'controller-a', nodeId: 'node-a', ticketId: 'ticket-a', assignmentId: 'assignment-a' },
  runId: 'run-a',
  attemptId: 'attempt-a',
  attemptNumber: 1,
  fence: 3,
}

const attempt = {
  ...ref,
  scope: { ...ref.scope },
  nodeIncarnation: 'node-incarnation-a',
  createdAt: '2026-12-11T00:00:00.000Z',
  adapterVersion: 'test-adapter',
  observation: { ref, nodeIncarnation: 'node-incarnation-a', state: 'running', lastEventSeq: 0, ownedWork: 'active' },
  startSpec: {
    target: { id: 'target-a', placement: 'remote', nodeId: 'node-a', providerId: 'codex', runtimeId: 'runtime-a', configRevision: 'revision-a' },
  } as Pick<StartSpec, 'target'>,
} as ExecutionAttempt & { startSpec: Pick<StartSpec, 'target'> }

const remoteRun: ExecutionRun = {
  runId: ref.runId,
  currentAttemptId: ref.attemptId,
  scope: ref.scope,
  target: { id: 'target-a', placement: 'remote', nodeId: 'node-a', providerId: 'codex', runtimeId: 'runtime-a', configRevision: 'revision-a' },
  createdAt: '2026-12-11T00:00:00.000Z',
  configDigest: 'digest-a',
}

const authorizationInput = (overrides: Partial<Parameters<typeof authorizeRuntimeRemoteExecution>[0]> = {}) => ({
  controllerId: 'controller-a',
  nodeId: 'node-a',
  profileId: 'profile-a',
  attempt,
  ref,
  action: 'callback' as const,
  ...overrides,
})

describe('control-plane remote authorization boundary', () => {
  it('allows a callback only for the persisted node, profile and complete AttemptRef', () => {
    expect(authorizeRuntimeRemoteExecution({
      controllerId: 'controller-a',
      nodeId: 'node-a',
      profileId: 'profile-a',
      attempt,
      ref,
      action: 'callback',
    })).toEqual({ allowed: true, action: 'callback' })
  })

  it('rejects another node before any control-plane work can be selected', () => {
    expect(authorizeRuntimeRemoteExecution({
      controllerId: 'controller-a',
      nodeId: 'node-b',
      profileId: 'profile-a',
      attempt,
      ref,
      action: 'callback',
    })).toMatchObject({ allowed: false, code: 'NODE_MISMATCH' })
  })

  it('rejects an omitted profile instead of falling back to default', () => {
    expect(authorizeRuntimeRemoteExecution({
      controllerId: 'controller-a',
      nodeId: 'node-a',
      profileId: undefined,
      attempt,
      ref,
      action: 'read',
    })).toMatchObject({ allowed: false, code: 'OWNERSHIP_NOT_FOUND' })
  })

  it('rejects a self or local attempt on the remote callback boundary', () => {
    const localAttempt = { ...attempt, startSpec: { target: { ...attempt.startSpec.target, nodeId: 'self' } } }
    expect(authorizeRuntimeRemoteExecution({
      controllerId: 'controller-a',
      nodeId: 'node-a',
      profileId: 'profile-a',
      attempt: localAttempt,
      ref,
      action: 'read',
    })).toMatchObject({ allowed: false, code: 'OWNERSHIP_NOT_FOUND' })
  })

  it('rejects a changed reference even when the bare attempt id is reused', () => {
    expect(authorizeRuntimeRemoteExecution({
      controllerId: 'controller-a',
      nodeId: 'node-a',
      profileId: 'profile-a',
      attempt,
      ref: { ...ref, fence: 4 },
      action: 'read',
    })).toMatchObject({ allowed: false, code: 'ATTEMPT_REF_MISMATCH' })
  })

  it('requires persisted controller and node ownership fields', () => {
    expect(authorizeRuntimeRemoteExecution(authorizationInput({
      attempt: { ...attempt, scope: { ...attempt.scope, controllerId: undefined } },
    }))).toMatchObject({ allowed: false, code: 'OWNERSHIP_NOT_FOUND' })
    expect(authorizeRuntimeRemoteExecution(authorizationInput({
      attempt: { ...attempt, scope: { ...attempt.scope, nodeId: undefined } },
    }))).toMatchObject({ allowed: false, code: 'OWNERSHIP_NOT_FOUND' })
    expect(authorizeRuntimeRemoteExecution(authorizationInput({
      attempt: { ...attempt, scope: { ...attempt.scope, nodeId: 'node-b' } },
    }))).toMatchObject({ allowed: false, code: 'OWNERSHIP_NOT_FOUND' })
  })

  it('rejects persisted owner metadata that disagrees with the recorded target or observation ref', () => {
    expect(authorizeRuntimeRemoteExecution(authorizationInput({
      attempt: { ...attempt, startSpec: { target: { ...attempt.startSpec.target, nodeId: 'node-b' } } },
    }))).toMatchObject({ allowed: false, code: 'OWNERSHIP_NOT_FOUND' })
    expect(authorizeRuntimeRemoteExecution(authorizationInput({
      attempt: { ...attempt, observation: { ...attempt.observation, ref: { ...ref, fence: ref.fence + 1 } } },
    }))).toMatchObject({ allowed: false, code: 'OWNERSHIP_NOT_FOUND' })
  })

  it('does not invoke a control tool when the authenticated remote node is not the owner', async () => {
    const invokeTool = vi.fn(async () => 'called')
    const result = await withRuntimeRemoteAuthorization(
      authorizationInput({ nodeId: 'node-b' }),
      invokeTool,
      decision => `denied:${decision.code}`,
    )
    expect(result).toBe('denied:NODE_MISMATCH')
    expect(invokeTool).not.toHaveBeenCalled()
  })

  it('does not read an artifact when the request reference has a stale fence', async () => {
    const readArtifact = vi.fn(async () => 'file bytes')
    await expect(withRuntimeRemoteAuthorization(
      authorizationInput({ ref: { ...ref, fence: ref.fence + 1 }, action: 'read' }),
      readArtifact,
      decision => { throw new Error(decision.code) },
    )).rejects.toThrow('ATTEMPT_REF_MISMATCH')
    expect(readArtifact).not.toHaveBeenCalled()
  })

  it('blocks starts and new turns when the mandate is withdrawn but still dispatches cancellation', async () => {
    const dispatch = vi.fn(async () => ({ state: 'durably-accepted' as const }))
    const guarded = authorizeRuntimeExecutionGateway({
      gateway: { dispatch } as unknown as ExecutionGateway,
      ledger: { getAttempt: () => attempt, getRunByAssignment: () => remoteRun },
      controllerId: 'controller-a', profileId: 'profile-a', dispatchIssue: () => 'Mandate withdrawn',
    })
    const common = { version: 1 as const, ref, issuedAt: '2026-12-11T00:00:00.000Z' }
    const turn = { id: 'turn-a', mode: 'next-turn' as const, inputs: [], providedThroughSeq: 0 }
    const denied = { state: 'rejected', error: { code: 'MANDATE_INVALID', retryable: false } }
    expect(await guarded.dispatch({ ...common, kind: 'start', commandId: 'start', ordinal: 1,
      spec: { target: remoteRun.target } as StartSpec, initialTurn: turn })).toMatchObject(denied)
    expect(await guarded.dispatch({ ...common, kind: 'submit', commandId: 'submit', ordinal: 2, turn })).toMatchObject(denied)
    expect(dispatch).not.toHaveBeenCalled()
    const cancel = { ...common, kind: 'cancel' as const, commandId: 'stop', ordinal: 3,
      reason: 'authorizationHeld', deadline: '2026-12-11T00:01:00.000Z' }
    expect(await guarded.dispatch(cancel)).toMatchObject({ state: 'durably-accepted' })
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(cancel)
  })

  it('prevents a superseded remote attempt accepting a queued turn while allowing the original owner to stop it', async () => {
    const dispatch = vi.fn(async () => ({ state: 'durably-accepted' as const }))
    let run = remoteRun
    const guarded = authorizeRuntimeExecutionGateway({
      gateway: { dispatch } as unknown as ExecutionGateway,
      ledger: { getAttempt: () => attempt, getRunByAssignment: () => run },
      controllerId: 'controller-a', profileId: 'profile-a',
    })
    const common = { version: 1 as const, ref, issuedAt: '2026-12-11T00:00:00.000Z' }
    const turn = { id: 'turn-a', mode: 'next-turn' as const, inputs: [], providedThroughSeq: 0 }
    const submit = { ...common, kind: 'submit' as const, commandId: 'submit', ordinal: 2, turn }
    expect(await guarded.dispatch(submit)).toMatchObject({ state: 'durably-accepted' })
    run = { ...remoteRun, currentAttemptId: 'attempt-b' }
    expect(await guarded.dispatch(submit)).toMatchObject({ state: 'rejected', error: { code: 'ATTEMPT_INVALID' } })
    const cancel = { ...common, kind: 'cancel' as const, commandId: 'stop', ordinal: 3,
      reason: 'superseded', deadline: '2026-12-11T00:01:00.000Z' }
    expect(await guarded.dispatch(cancel)).toMatchObject({ state: 'durably-accepted' })
    expect(dispatch.mock.calls).toEqual([[submit], [cancel]])
  })

  it('gates remote cancellation and recovery reads against the persisted AttemptRef', async () => {
    const gateway = {
      dispatch: vi.fn(async command => ({
        commandId: command.commandId,
        ref: command.ref,
        requestDigest: 'digest',
        state: 'durably-accepted' as const,
        recordedAt: '2026-12-11T00:00:00.000Z',
      })),
      inspect: vi.fn(async () => attempt.observation),
      readEvents: vi.fn(async () => ({ ref, firstAvailableSeq: 0, throughSeq: 0, hasMore: false, events: [] })),
      reconcile: vi.fn(async () => ({ ref, disposition: 'still-running' as const, observation: attempt.observation, evidence: [] })),
      readTranscript: vi.fn(async () => ({}) as never),
      getCommand: vi.fn(async () => undefined),
    } as unknown as ExecutionGateway
    const ledger = {
      getAttempt: vi.fn((attemptId: string) => attemptId === ref.attemptId ? attempt : undefined),
      getRunByAssignment: vi.fn((assignmentId: string) => assignmentId === ref.scope.assignmentId ? remoteRun : undefined),
    }
    const authorized = authorizeRuntimeExecutionGateway({ gateway, ledger, controllerId: 'controller-a', profileId: 'profile-a' })
    const cancel = {
      version: 1 as const,
      commandId: 'cancel-attempt-a',
      ordinal: 99,
      ref,
      issuedAt: '2026-12-11T00:00:00.000Z',
      kind: 'cancel' as const,
      reason: 'test',
      deadline: '2026-12-11T00:01:00.000Z',
    }
    await authorized.dispatch(cancel)
    expect(gateway.dispatch).toHaveBeenCalledTimes(1)

    const staleRef = { ...ref, fence: ref.fence + 1 }
    const rejected = await authorized.dispatch({ ...cancel, commandId: 'cancel-stale', ref: staleRef })
    expect(rejected).toMatchObject({ state: 'rejected', error: { code: 'ATTEMPT_REF_MISMATCH' } })
    expect(gateway.dispatch).toHaveBeenCalledTimes(1)

    const recovery = await authorized.reconcile(staleRef)
    expect(recovery).toMatchObject({ disposition: 'unknown', evidence: ['ATTEMPT_REF_MISMATCH: The request does not match the persisted execution attempt'] })
    expect(gateway.reconcile).not.toHaveBeenCalled()
  })

  it('does not let a remote start bypass ownership when its Run is missing or targets another node', async () => {
    const gateway = {
      dispatch: vi.fn(async () => ({}) as never),
      inspect: vi.fn(),
      readEvents: vi.fn(),
      reconcile: vi.fn(),
      readTranscript: vi.fn(),
    } as unknown as ExecutionGateway
    const startCommand = (target: ExecutionRun['target']) => ({
      version: 1,
      commandId: 'start-attempt-a',
      ordinal: 1,
      ref,
      issuedAt: '2026-12-11T00:00:00.000Z',
      kind: 'start',
      spec: { target },
      initialTurn: { id: 'turn-a', mode: 'next-turn', inputs: [], providedThroughSeq: 0 },
    }) as never
    const missingRun = authorizeRuntimeExecutionGateway({
      gateway,
      ledger: {
        getAttempt: () => attempt,
        getRunByAssignment: () => undefined,
      },
      controllerId: 'controller-a',
      profileId: 'profile-a',
    })

    const noOwner = await missingRun.dispatch(startCommand(remoteRun.target))
    expect(noOwner).toMatchObject({ state: 'rejected', error: { code: 'REMOTE_TARGET_MISMATCH' } })
    expect(gateway.dispatch).not.toHaveBeenCalled()

    const mismatchedRun = authorizeRuntimeExecutionGateway({
      gateway,
      ledger: {
        getAttempt: () => attempt,
        getRunByAssignment: () => remoteRun,
      },
      controllerId: 'controller-a',
      profileId: 'profile-a',
    })
    const otherNodeTarget = { ...remoteRun.target, nodeId: 'node-b' }
    const wrongTarget = await mismatchedRun.dispatch(startCommand(otherNodeTarget))
    expect(wrongTarget).toMatchObject({ state: 'rejected', error: { code: 'REMOTE_TARGET_MISMATCH' } })
    expect(gateway.dispatch).not.toHaveBeenCalled()
  })

  it('never falls back to the local gateway when a non-start command has no persisted Run', async () => {
    const gateway = {
      dispatch: vi.fn(async () => ({}) as never),
      inspect: vi.fn(async () => attempt.observation),
      readEvents: vi.fn(),
      reconcile: vi.fn(),
      readTranscript: vi.fn(),
    } as unknown as ExecutionGateway
    const guarded = authorizeRuntimeExecutionGateway({
      gateway,
      ledger: { getAttempt: () => attempt, getRunByAssignment: () => undefined },
      controllerId: 'controller-a',
      profileId: 'profile-a',
    })
    const cancel = {
      version: 1 as const,
      commandId: 'cancel-without-run',
      ordinal: 1,
      ref,
      issuedAt: '2026-12-11T00:00:00.000Z',
      kind: 'cancel' as const,
      reason: 'test',
      deadline: '2026-12-11T00:01:00.000Z',
    }

    expect(await guarded.dispatch(cancel)).toMatchObject({ state: 'rejected' })
    expect(await guarded.inspect(ref)).toMatchObject({ state: 'unknown', ownedWork: 'unknown' })
    expect(gateway.dispatch).not.toHaveBeenCalled()
    expect(gateway.inspect).not.toHaveBeenCalled()
  })
})
