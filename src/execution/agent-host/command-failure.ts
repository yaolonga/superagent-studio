/** Converts command failures into durable, observable Attempt events without guessing that unknown work has stopped. */
import { randomUUID } from 'node:crypto'
import type { ExecutionLedgerStore } from '../application/ledger.ts'
import { permanent, structuredExecutionError, transient } from '../application/transient-error.ts'
import type {
  AgentSession,
  AttemptObservation,
  ExecutionCommand,
  ExecutionError,
} from '../contracts/hosted.ts'

export interface CommandFailureContext {
  readonly ledger: ExecutionLedgerStore
  readonly nodeIncarnation: string
  getSession(attemptId: string): AgentSession | undefined
  cancelSession(attemptId: string, reason: string): Promise<AttemptObservation | undefined>
  closeSession(attemptId: string): Promise<void>
}

function errorRecord(error: unknown): Record<string, unknown> | undefined {
  return error && typeof error === 'object' ? error as Record<string, unknown> : undefined
}

export function errorMessage(error: unknown): string {
  const record = errorRecord(error)
  const message = error instanceof Error ? error.message : String(error)
  const stderr = typeof record?.stderr === 'string' ? record.stderr : Buffer.isBuffer(record?.stderr) ? record.stderr.toString('utf8') : ''
  const combined = [message, stderr].filter(Boolean).join('\n')
  return combined
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(-3000)
}

function errorCode(error: unknown): unknown {
  return errorRecord(error)?.code
}

export function preparationFailure(error: unknown, command: ExecutionCommand): ExecutionError {
  const remoteError = structuredExecutionError(error)
  const processCode = errorCode(error)
  const message = errorMessage(error)
  const preparationDetails = { code: remoteError?.code ?? processCode, message: remoteError?.message ?? message }
  const permanentPreparationFailure = processCode === 'ENOENT' || processCode === 'EACCES'
    || /REMOTE_WORKSPACE_(?:INVALID|ORIGIN_MISMATCH)|CAPABILITY_UNSUPPORTED|CONFIG_MISMATCH/i.test(message)
    || permanent(preparationDetails)

  return {
    code: 'COMMAND_PREPARATION_FAILED',
    message: remoteError ? errorMessage(new Error(`${remoteError.code}: ${remoteError.message}`)) : message,
    phase: command.kind === 'submit' ? 'input' : command.kind === 'cancel' ? 'stop' : 'prepare',
    retryable: !permanentPreparationFailure && (remoteError?.retryable ?? transient(preparationDetails)),
    ...(remoteError?.code ? { providerCode: remoteError.code } : {}),
  }
}

export function commandFailure(error: unknown, command: ExecutionCommand): ExecutionError {
  const structured = structuredExecutionError(error)
  if (structured) return structured
  const processCode = errorCode(error)
  const message = errorMessage(error)
  return {
    code: command.kind === 'submit' ? 'SUBMIT_FAILED' : command.kind === 'cancel' ? 'CANCEL_FAILED' : 'START_FAILED',
    message,
    phase: command.kind === 'submit' ? 'input' : command.kind === 'cancel' ? 'stop' : 'start',
    retryable: transient({ code: processCode, message }),
    ...(typeof processCode === 'string' ? { providerCode: processCode } : {}),
  }
}

export async function recordPreparationFailure(
  context: CommandFailureContext,
  command: ExecutionCommand,
  error: ExecutionError,
): Promise<void> {
  if (command.kind === 'start') {
    if (context.ledger.getAttempt(command.ref.attemptId)) return
    const observation: AttemptObservation = {
      ref: command.ref,
      nodeIncarnation: context.nodeIncarnation,
      state: 'terminal',
      lastEventSeq: 0,
      ownedWork: 'confirmed-stopped',
      exit: { kind: 'failure', at: new Date().toISOString(), error },
    }
    context.ledger.saveAttempt({
      ...command.ref,
      nodeIncarnation: context.nodeIncarnation,
      createdAt: new Date().toISOString(),
      adapterVersion: 'preparation-failed',
      observation,
    }, command.spec)
    const event = context.ledger.appendEvent(command.ref, randomUUID(), { kind: 'attempt.terminal', observation })
    context.ledger.updateAttemptObservation(command.ref.attemptId, { ...observation, lastEventSeq: event.seq })
    return
  }

  if (command.kind === 'cancel') {
    await recordCommandFailure(context, command, error)
    return
  }
  if (command.kind !== 'submit') return
  const current = context.ledger.getAttempt(command.ref.attemptId)
  const ended = context.ledger.appendEvent(command.ref, randomUUID(), {
    kind: 'turn.ended', turnId: command.turn.id, status: 'failed', error,
  })
  if (current) {
    const session = context.getSession(command.ref.attemptId)
    const observed = session ? await session.inspect().catch(() => undefined) : current.observation
    const safelyIdle = observed?.state === 'idle' && observed.ownedWork === 'confirmed-stopped'
    const observation: AttemptObservation = safelyIdle
      ? { ...(observed ?? current.observation), lastEventSeq: ended.seq }
      : {
          ...(observed ?? current.observation),
          ref: command.ref,
          nodeIncarnation: context.nodeIncarnation,
          state: 'terminal',
          ownedWork: 'unknown',
          lastEventSeq: ended.seq,
          exit: { kind: 'failure', at: new Date().toISOString(), error: { ...error, retryable: false } },
        }
    const status = context.ledger.appendEvent(command.ref, randomUUID(), { kind: 'attempt.status', observation })
    context.ledger.updateAttemptObservation(command.ref.attemptId, { ...observation, lastEventSeq: status.seq })
    return
  }

  const observation: AttemptObservation = {
    ref: command.ref,
    nodeIncarnation: context.nodeIncarnation,
    state: 'terminal',
    ownedWork: 'unknown',
    lastEventSeq: ended.seq,
    exit: { kind: 'failure', at: new Date().toISOString(), error: { ...error, retryable: false } },
  }
  context.ledger.saveAttempt({
    ...command.ref,
    nodeIncarnation: context.nodeIncarnation,
    createdAt: new Date().toISOString(),
    adapterVersion: 'preparation-failed',
    observation,
  })
  const terminal = context.ledger.appendEvent(command.ref, randomUUID(), { kind: 'attempt.terminal', observation })
  context.ledger.updateAttemptObservation(command.ref.attemptId, { ...observation, lastEventSeq: terminal.seq })
}

export async function recordCommandFailure(
  context: CommandFailureContext,
  command: ExecutionCommand,
  error: ExecutionError,
): Promise<void> {
  const ref = command.ref
  const current = context.ledger.getAttempt(ref.attemptId)
  const active = context.getSession(ref.attemptId)
  let observed = active ? await active.inspect().catch(() => undefined) : current?.observation
  if (active && (command.kind === 'cancel'
    || observed?.ownedWork !== 'confirmed-stopped'
    || observed.state === 'running'
    || observed.state === 'starting')) {
    observed = await context.cancelSession(ref.attemptId, `Command failed: ${error.code}`).catch(() => undefined)
      ?? await active.inspect().catch(() => undefined)
  }
  const safelyStopped = (command.kind === 'start' && !current)
    || (command.kind === 'start' && !active && error.code === 'WORKER_PROCESS_SUPERVISION_UNAVAILABLE')
    || (command.kind === 'cancel' && !active && current?.observation.ownedWork === 'confirmed-stopped')
    || (observed?.ownedWork === 'confirmed-stopped' && (observed.state === 'idle' || observed.state === 'terminal'))

  if (command.kind === 'submit') {
    context.ledger.appendEvent(ref, randomUUID(), {
      kind: 'turn.ended', turnId: command.turn.id, status: 'failed', error,
    })
  }

  const observation: AttemptObservation = {
    ...(observed ?? {
      ref,
      nodeIncarnation: context.nodeIncarnation,
      state: 'unknown' as const,
      lastEventSeq: 0,
      ownedWork: 'unknown' as const,
    }),
    ref,
    nodeIncarnation: context.nodeIncarnation,
    state: 'terminal',
    ownedWork: safelyStopped ? 'confirmed-stopped' : 'unknown',
    exit: {
      kind: command.kind === 'cancel' && safelyStopped ? 'cancelled' : 'failure',
      at: new Date().toISOString(),
      error: { ...error, retryable: error.retryable && safelyStopped },
    },
  }
  if (!current) {
    context.ledger.saveAttempt({
      ...ref,
      nodeIncarnation: context.nodeIncarnation,
      createdAt: new Date().toISOString(),
      adapterVersion: command.kind === 'start' ? 'start-failed' : 'command-failed',
      observation,
    }, command.kind === 'start' ? command.spec : undefined)
  }
  const event = context.ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation })
  context.ledger.updateAttemptObservation(ref.attemptId, { ...observation, lastEventSeq: event.seq })
  if (safelyStopped && active) await context.closeSession(ref.attemptId)
}
