/** Builds strict remote execution ownership checks at the control-plane boundary. */
import type {
  AttemptObservation,
  AttemptRef,
  ExecutionAttempt,
  ExecutionGateway,
  ExecutionRun,
  ExecutionCommand,
  CommandReceipt,
  EventPage,
  RecoveryObservation,
  ExecutionTarget,
} from '../execution/contracts/hosted.ts'
import {
  authorizeRemoteExecution,
  sameAttemptRef,
  type RemoteExecutionAction,
  type RemoteOwnershipDecision,
} from '../execution/remote/ownership.ts'

/** The profile identity must come from deployment configuration; no default is inferred here. */
export interface RuntimeRemoteAuthorizationInput {
  controllerId: string
  nodeId: string
  profileId?: string
  attempt: (ExecutionAttempt & { startSpec?: { target?: ExecutionTarget } }) | undefined
  ref: AttemptRef
  action: RemoteExecutionAction
}

/**
 * Authorizes a callback or artifact read against the attempt persisted by this control plane.
 * An attempt without a persisted remote target, or a runtime without an explicit profile, is
 * denied. In particular, this helper never selects another connected node as a fallback.
 */
export function authorizeRuntimeRemoteExecution(input: RuntimeRemoteAuthorizationInput): RemoteOwnershipDecision {
  const profileId = input.profileId?.trim()
  const target = input.attempt?.startSpec?.target
  const targetNodeId = target?.nodeId
  const attempt = input.attempt
  const ownership = attempt
    && profileId
    && target?.placement === 'remote'
    && targetNodeId
    && targetNodeId !== 'self'
    && attempt.scope.controllerId
    && attempt.scope.nodeId === targetNodeId
    && sameAttemptRef(attempt, attempt.observation.ref)
    ? {
        controllerId: attempt.scope.controllerId,
        nodeId: targetNodeId,
        ref: attempt,
      }
    : undefined

  return authorizeRemoteExecution({
    action: input.action,
    connection: {
      controllerId: input.controllerId,
      nodeId: input.nodeId,
      authorizedProfileIds: profileId ? [profileId] : [],
    },
    ownership,
    ref: input.ref,
  })
}

function sameExecutionTarget(left: ExecutionTarget, right: ExecutionTarget): boolean {
  return left.id === right.id
    && left.placement === right.placement
    && left.nodeId === right.nodeId
    && left.providerId === right.providerId
    && left.runtimeId === right.runtimeId
    && left.configRevision === right.configRevision
}

/** Runs a side effect only after the persisted execution owner authorizes the request. */
export async function withRuntimeRemoteAuthorization<T>(
  input: RuntimeRemoteAuthorizationInput,
  run: () => Promise<T>,
  reject: (decision: Extract<RemoteOwnershipDecision, { allowed: false }>) => T | Promise<T>,
): Promise<T> {
  const decision = authorizeRuntimeRemoteExecution(input)
  if (!decision.allowed) return reject(decision)
  return run()
}

export interface RuntimeRemoteExecutionLedger {
  getAttempt(attemptId: string): RuntimeRemoteAuthorizationInput['attempt']
  getRunByAssignment(assignmentId: string): ExecutionRun | undefined
}

type PersistedRoute =
  | { kind: 'local' }
  | { kind: 'remote'; nodeId: string }
  | { kind: 'invalid'; message: string }
  | { kind: 'missing' }

/**
 * Adds a control-plane authorization boundary to remote gateway operations. The gateway's node
 * route is derived from the persisted Run; every operation is then checked against the complete
 * persisted AttemptRef before it can reach that node. Local execution remains unchanged.
 */
export function authorizeRuntimeExecutionGateway(input: {
  gateway: ExecutionGateway
  ledger: RuntimeRemoteExecutionLedger
  controllerId: string
  profileId?: string
}): ExecutionGateway {
  const { gateway, ledger, controllerId, profileId } = input
  const routeFor = (ref: AttemptRef): PersistedRoute => {
    const run = ledger.getRunByAssignment(ref.scope.assignmentId)
    if (!run) return { kind: 'missing' }
    if (run.runId !== ref.runId
      || run.scope.ticketId !== ref.scope.ticketId
      || run.scope.assignmentId !== ref.scope.assignmentId
      || run.scope.profileId !== ref.scope.profileId
      || run.scope.controllerId !== ref.scope.controllerId
      || run.scope.nodeId !== ref.scope.nodeId) {
      return { kind: 'invalid', message: 'The AttemptRef does not belong to the persisted execution Run' }
    }
    if (run.target.placement === 'remote') {
      return run.target.nodeId !== 'self'
        ? { kind: 'remote', nodeId: run.target.nodeId }
        : { kind: 'invalid', message: 'A remote execution Run cannot target the local node' }
    }
    return run.target.placement === 'local' || run.target.placement === 'embedded'
      ? { kind: 'local' }
      : { kind: 'invalid', message: 'The persisted execution Run has an unsupported placement' }
  }
  const authorize = (ref: AttemptRef, nodeId: string, action: RemoteExecutionAction) => authorizeRuntimeRemoteExecution({
    controllerId,
    nodeId,
    profileId,
    attempt: ledger.getAttempt(ref.attemptId),
    ref,
    action,
  })
  const deniedError = (decision: Extract<RemoteOwnershipDecision, { allowed: false }>) => new Error(`${decision.code}: ${decision.message}`)
  const deniedObservation = (ref: AttemptRef): AttemptObservation => ({
    ref,
    nodeIncarnation: 'unknown',
    state: 'unknown',
    lastEventSeq: 0,
    ownedWork: 'unknown',
  })
  const deniedRecovery = (ref: AttemptRef, decision: Extract<RemoteOwnershipDecision, { allowed: false }>): RecoveryObservation => ({
    ref,
    disposition: 'unknown',
    observation: deniedObservation(ref),
    evidence: [`${decision.code}: ${decision.message}`],
  })
  const authorizeRead = (ref: AttemptRef, route: Extract<PersistedRoute, { kind: 'remote' }>) => authorize(ref, route.nodeId, 'read')
  const rejectDispatch = (command: ExecutionCommand, message: string): CommandReceipt => ({
    commandId: command.commandId,
    ref: command.ref,
    requestDigest: 'authorization-denied',
    state: 'rejected',
    error: {
      code: 'REMOTE_TARGET_MISMATCH',
      message,
      phase: command.kind === 'cancel' ? 'stop' : 'recover',
      retryable: false,
    },
  })

  return {
    async dispatch(command: ExecutionCommand): Promise<CommandReceipt> {
      const run = ledger.getRunByAssignment(command.ref.scope.assignmentId)
      const route = routeFor(command.ref)
      if (route.kind === 'missing') return rejectDispatch(command, 'No persisted execution Run owns this command')
      if (route.kind === 'invalid') return rejectDispatch(command, route.message)
      if (command.kind === 'start') {
        const requestsRemote = command.spec.target.placement === 'remote' && command.spec.target.nodeId !== 'self'
        const runIsRemote = route.kind === 'remote'
        if (requestsRemote !== runIsRemote) {
          return rejectDispatch(command, 'The start command placement does not match the persisted execution Run')
        }
        if (!sameExecutionTarget(run!.target, command.spec.target)) {
          return rejectDispatch(command, 'The start command target does not match the persisted execution Run')
        }
        if (requestsRemote) {
          const attempt = ledger.getAttempt(command.ref.attemptId)
          const attemptTarget = attempt?.startSpec?.target
          if (!attemptTarget || !sameExecutionTarget(attemptTarget, command.spec.target)) {
            return rejectDispatch(command, 'The start command target does not match the persisted Attempt')
          }
        }
      }
      if (route.kind === 'local') return gateway.dispatch(command)
      const decision = authorize(command.ref, route.nodeId, command.kind === 'cancel' ? 'cancel' : 'dispatch')
      if (!decision.allowed) {
        return {
          commandId: command.commandId,
          ref: command.ref,
          requestDigest: 'authorization-denied',
          state: 'rejected',
          error: {
            code: decision.code,
            message: decision.message,
            phase: command.kind === 'cancel' ? 'stop' : 'recover',
            retryable: false,
          },
        }
      }
      return gateway.dispatch(command)
    },
    async inspect(ref: AttemptRef): Promise<AttemptObservation> {
      const route = routeFor(ref)
      if (route.kind === 'missing' || route.kind === 'invalid') return deniedObservation(ref)
      if (route.kind === 'local') return gateway.inspect(ref)
      const decision = authorizeRead(ref, route)
      if (decision && !decision.allowed) return deniedObservation(ref)
      return gateway.inspect(ref)
    },
    async readEvents(ref: AttemptRef, afterSeq: number, limit: number): Promise<EventPage> {
      const route = routeFor(ref)
      if (route.kind === 'missing') throw new Error('EXECUTION_RUN_NOT_FOUND: No persisted execution Run owns this event read')
      if (route.kind === 'invalid') throw new Error(`EXECUTION_ROUTE_INVALID: ${route.message}`)
      if (route.kind === 'local') return gateway.readEvents(ref, afterSeq, limit)
      const decision = authorizeRead(ref, route)
      if (!decision.allowed) throw deniedError(decision)
      return gateway.readEvents(ref, afterSeq, limit)
    },
    async reconcile(ref: AttemptRef): Promise<RecoveryObservation> {
      const route = routeFor(ref)
      if (route.kind === 'missing') return {
        ref, disposition: 'unknown', observation: deniedObservation(ref), evidence: ['EXECUTION_RUN_NOT_FOUND: No persisted execution Run owns this AttemptRef'],
      }
      if (route.kind === 'invalid') return {
        ref, disposition: 'unknown', observation: deniedObservation(ref), evidence: [`EXECUTION_ROUTE_INVALID: ${route.message}`],
      }
      if (route.kind === 'local') return gateway.reconcile(ref)
      const decision = authorize(ref, route.nodeId, 'read')
      if (!decision.allowed) return deniedRecovery(ref, decision)
      return gateway.reconcile(ref)
    },
    async readTranscript(ref: AttemptRef, cursor?: string) {
      const route = routeFor(ref)
      if (route.kind === 'missing') throw new Error('EXECUTION_RUN_NOT_FOUND: No persisted execution Run owns this transcript read')
      if (route.kind === 'invalid') throw new Error(`EXECUTION_ROUTE_INVALID: ${route.message}`)
      if (route.kind === 'local') return gateway.readTranscript(ref, cursor)
      const decision = authorizeRead(ref, route)
      if (!decision.allowed) throw deniedError(decision)
      return gateway.readTranscript(ref, cursor)
    },
    getCommand(commandId: string) {
      return gateway.getCommand?.(commandId) ?? Promise.resolve(undefined)
    },
  }
}
