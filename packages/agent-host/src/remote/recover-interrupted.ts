/** Close interrupted work on the standalone node, before accepting any connection. */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ExecutionLedgerStore } from '../ledger.ts'
import { attemptReference, sameAttemptRef, type AttemptObservation, type CommandRecord, type ExecutionError } from '@superagent-studio/contracts/hosted'

const pending = "status IN ('accepted', 'executing', 'unknown')"

/** An idle snapshot alone can predate a submit on hosts that did not persist `starting` before spawning. */
function completedTurn(db: DatabaseSync, record: CommandRecord): boolean {
  const command = record.command
  if (record.status === 'accepted' || !command || command.kind === 'cancel') return false
  const turn = command.kind === 'start' ? command.initialTurn : command.turn
  return !!db.prepare(`SELECT 1 FROM execution_event e WHERE e.attempt_id = ?
    AND e.payload_json ->> '$.kind' = 'turn.ended' AND e.payload_json ->> '$.turnId' = ?
    AND EXISTS (SELECT 1 FROM execution_event s WHERE s.attempt_id = e.attempt_id AND s.seq > e.seq
      AND s.payload_json ->> '$.kind' = 'attempt.status' AND s.payload_json ->> '$.observation.state' = 'idle'
      AND s.payload_json ->> '$.observation.ownedWork' = 'confirmed-stopped') LIMIT 1`).get(record.attemptId, turn.id)
}

function recoverAttempt(db: DatabaseSync, ledger: ExecutionLedgerStore, nodeId: string, incarnation: string, attemptId: string) {
  const stored = ledger.getAttempt(attemptId)
  const commands = db.prepare(`SELECT command_id FROM execution_command WHERE attempt_id = ? AND ${pending}`)
    .all(attemptId).map(row => ledger.getCommandRecord(String(row.command_id))!)
  const start = commands.find(record => record.command?.kind === 'start')?.command
  const ref = stored ? attemptReference(stored) : start && attemptReference(start.ref)
  // Standalone hosts have no execution_run. Never retire the controller outbox or another node's commands.
  if (!ref || ref.attemptId !== attemptId || ref.scope.nodeId !== nodeId || !ref.scope.controllerId?.trim()
    || !ref.scope.profileId?.trim() || ledger.getRun(ref.runId) || stored?.nodeIncarnation === 'remote'
    || (stored && !sameAttemptRef(stored.observation.ref, ref))) return
  const target = stored?.startSpec?.target ?? (start?.kind === 'start' ? start.spec.target : undefined)
  if (target ? target.placement !== 'remote' || target.nodeId !== nodeId : stored?.adapterVersion !== 'tombstone') return
  if (commands.some(({ command, receipt }) => !sameAttemptRef(receipt.ref, ref)
    || (command && !sameAttemptRef(command.ref, ref))
    || (command?.kind === 'start' && (command.spec.target.nodeId !== nodeId || command.spec.target.placement !== 'remote')))) return

  const previous = stored?.observation
  const idle = previous?.state === 'idle' && previous.ownedWork === 'confirmed-stopped'
  const unfinished = commands.filter(record => {
    if (!idle || !completedTurn(db, record)) return true
    ledger.settleCommand(record.commandId)
    return false
  })
  if (idle && !unfinished.length) return

  // handleStart persists the Attempt before adapter.open. Without it, even an executing
  // start never reached the provider. Do not create a worktree or publish the controller path.
  const stopped = !stored || (idle && unfinished.every(record => record.status === 'accepted' || record.kind === 'cancel'))
  const error: ExecutionError = {
    code: 'COMMAND_INTERRUPTED', phase: 'recover', retryable: false,
    message: stopped
      ? 'AgentHost restarted before the command completed. No worker is running. Retry the Ticket to continue.'
      : 'AgentHost restarted during execution. The previous worker may still be writing. Verify the process tree and workspace on the original node before retrying.',
  }
  const at = new Date().toISOString()
  const last = db.prepare(`SELECT seq, payload_json ->> '$.kind' AS kind FROM execution_event
    WHERE attempt_id = ? ORDER BY seq DESC LIMIT 1`).get(attemptId)
  const terminal = previous?.state === 'terminal' && previous.ownedWork !== 'active'
  const observation: AttemptObservation = {
    ...previous, ref, nodeIncarnation: previous?.nodeIncarnation ?? incarnation, state: 'terminal',
    ownedWork: terminal ? previous.ownedWork : stopped ? 'confirmed-stopped' : 'unknown',
    lastEventSeq: Number(last?.seq ?? 0) + 1,
    exit: terminal && previous.exit ? previous.exit : { kind: 'failure', at, error },
  }
  if (!stored) ledger.saveAttempt({ ...ref, nodeIncarnation: incarnation, createdAt: at, adapterVersion: 'interrupted', observation })
  ledger.retireAttempt(ref, observation.exit?.error ?? error)
  if (terminal && last?.kind === 'attempt.terminal') return
  ledger.appendEvent(ref, randomUUID(), { kind: 'attempt.terminal', observation }, at)
  ledger.updateAttemptObservation(attemptId, observation)
}

/** Requires the exclusive AgentHost state lock. No command is replayed against a missing session. */
export function recoverInterruptedAttempts(db: DatabaseSync, ledger: ExecutionLedgerStore, nodeId: string, incarnation: string): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const candidates = db.prepare(`SELECT attempt_id FROM execution_attempt WHERE node_id = ?
      AND (observation_json ->> '$.state' NOT IN ('terminal', 'idle') OR observation_json ->> '$.ownedWork' = 'active'
        OR (observation_json ->> '$.state' = 'idle' AND observation_json ->> '$.ownedWork' = 'unknown'))
      UNION SELECT attempt_id FROM execution_command WHERE ${pending} AND receipt_json ->> '$.ref.scope.nodeId' = ?`).all(nodeId, nodeId)
    for (const row of candidates) recoverAttempt(db, ledger, nodeId, incarnation, String(row.attempt_id))
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
