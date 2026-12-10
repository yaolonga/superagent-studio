/**
 * SQLite-backed durable execution ledger stored inside `orchestrator.sqlite`.
 * Tracks HostedAgent runs, monotonic Attempt ownership/fencing, command idempotency and cancel tombstones,
 * ordered event streams, input delivery evidence, and control-call completion deduplication.
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AttemptObservation,
  AttemptRef,
  CommandExecutionStatus,
  CommandReceipt,
  CommandRecord,
  ControlCompletionReceipt,
  ControlRequest,
  ControlResponse,
  ConversationRef,
  Digest,
  EventPage,
  EvidenceLevel,
  ExecutionAttempt,
  ExecutionCommand,
  ExecutionError,
  ExecutionEvent,
  ExecutionEventPayload,
  ExecutionRun,
  StartSpec,
} from '../contracts/hosted.ts'

const nowIso = (): string => new Date().toISOString()

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

function requestDigestOf(request: ControlRequest): Digest {
  return createHash('sha256').update(JSON.stringify(canonicalize({
    ticketId: request.ref.scope.ticketId,
    attemptId: request.ref.attemptId,
    fence: request.ref.fence,
    kind: request.kind,
    name: request.kind === 'tool' ? request.name : request.category,
    payload: request.kind === 'tool'
      ? request.arguments
      : { description: request.description, details: request.details },
  }))).digest('hex')
}

export type BeginControlCallResult =
  | { status: 'acquired' }
  | { status: 'in-flight' }
  | { status: 'settled'; response: ControlResponse }
  | { status: 'revoked'; reason: string }
  | { status: 'conflict'; reason: string }
  | { status: 'unknown'; reason: string }

function executionError(
  code: string,
  message: string,
  phase: ExecutionError['phase'],
  retryable = false,
): ExecutionError {
  return { code, message, phase, retryable }
}

/** SQLite-backed durable execution ledger storing runs, fenced attempts, commands, events, inputs, and control calls. */
export class ExecutionLedgerStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS execution_run (
        run_id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL UNIQUE,
        target_json TEXT NOT NULL,
        config_digest TEXT NOT NULL,
        current_attempt_id TEXT,
        conversation_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS execution_run_ticket ON execution_run(ticket_id);

      CREATE TABLE IF NOT EXISTS execution_attempt (
        attempt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        fence INTEGER NOT NULL,
        node_incarnation TEXT NOT NULL,
        adapter_version TEXT NOT NULL,
        binary_version TEXT,
        cancelled INTEGER NOT NULL DEFAULT 0,
        cancel_reason TEXT,
        observation_json TEXT NOT NULL,
        start_spec_json TEXT,
        remote_submit_ordinal INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS execution_attempt_ticket ON execution_attempt(ticket_id, fence);

      CREATE TABLE IF NOT EXISTS execution_command (
        command_id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        request_digest TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'settled',
        receipt_json TEXT NOT NULL,
        command_json TEXT,
        error_json TEXT,
        recorded_at TEXT NOT NULL,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS execution_command_attempt ON execution_command(attempt_id, ordinal);

      CREATE TABLE IF NOT EXISTS execution_event (
        event_id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        native_event_id TEXT,
        payload_json TEXT NOT NULL,
        UNIQUE(attempt_id, seq)
      );

      CREATE TABLE IF NOT EXISTS execution_input (
        ticket_id TEXT NOT NULL,
        input_id TEXT NOT NULL,
        ticket_seq INTEGER NOT NULL,
        turn_id TEXT,
        evidence TEXT NOT NULL,
        native_message_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (ticket_id, input_id)
      );

      CREATE TABLE IF NOT EXISTS execution_control_call (
        call_id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL,
        fence INTEGER NOT NULL,
        deadline TEXT NOT NULL,
        state TEXT NOT NULL,
        request_digest TEXT,
        response_digest TEXT,
        response_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS execution_control_attempt ON execution_control_call(attempt_id);
    `)
    const cols = (this.db.prepare('PRAGMA table_info(execution_control_call)').all() as Array<{ name: string }>).map(c => c.name)
    if (!cols.includes('request_digest')) {
      this.db.exec('ALTER TABLE execution_control_call ADD COLUMN request_digest TEXT')
    }
    const attemptCols = this.db.prepare('PRAGMA table_info(execution_attempt)').all() as Array<{ name: string }>
    if (!attemptCols.some(c => c.name === 'remote_submit_ordinal')) {
      this.db.exec('ALTER TABLE execution_attempt ADD COLUMN remote_submit_ordinal INTEGER NOT NULL DEFAULT 1')
    }
    const cmdCols = (this.db.prepare('PRAGMA table_info(execution_command)').all() as Array<{ name: string }>).map(c => c.name)
    if (!cmdCols.includes('status')) this.db.exec("ALTER TABLE execution_command ADD COLUMN status TEXT NOT NULL DEFAULT 'settled'")
    if (!cmdCols.includes('command_json')) this.db.exec('ALTER TABLE execution_command ADD COLUMN command_json TEXT')
    if (!cmdCols.includes('error_json')) this.db.exec('ALTER TABLE execution_command ADD COLUMN error_json TEXT')
    if (!cmdCols.includes('updated_at')) this.db.exec('ALTER TABLE execution_command ADD COLUMN updated_at TEXT')
  }

  saveRun(run: ExecutionRun): void {
    this.db.prepare(`
      INSERT INTO execution_run (run_id, ticket_id, assignment_id, target_json, config_digest, current_attempt_id, conversation_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        current_attempt_id = excluded.current_attempt_id,
        conversation_json = excluded.conversation_json
    `).run(
      run.runId,
      run.scope.ticketId,
      run.scope.assignmentId,
      JSON.stringify(run.target),
      run.configDigest,
      run.currentAttemptId ?? null,
      run.conversation ? JSON.stringify(run.conversation) : null,
      run.createdAt,
    )
  }

  private rowToRun(row: Record<string, unknown>): ExecutionRun {
    return {
      runId: String(row.run_id),
      scope: { profileId: 'default', ticketId: String(row.ticket_id), assignmentId: String(row.assignment_id) },
      target: JSON.parse(String(row.target_json)) as ExecutionRun['target'],
      configDigest: String(row.config_digest),
      ...(row.current_attempt_id ? { currentAttemptId: String(row.current_attempt_id) } : {}),
      ...(row.conversation_json ? { conversation: JSON.parse(String(row.conversation_json)) as ConversationRef } : {}),
      createdAt: String(row.created_at),
    }
  }

  getRun(runId: string): ExecutionRun | undefined {
    const row = this.db.prepare('SELECT * FROM execution_run WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined
    return row ? this.rowToRun(row) : undefined
  }

  getRunByAssignment(assignmentId: string): ExecutionRun | undefined {
    const row = this.db.prepare('SELECT * FROM execution_run WHERE assignment_id = ?').get(assignmentId) as Record<string, unknown> | undefined
    return row ? this.rowToRun(row) : undefined
  }

  listRunsForTicket(ticketId: string): ExecutionRun[] {
    const rows = this.db.prepare('SELECT * FROM execution_run WHERE ticket_id = ? ORDER BY created_at ASC').all(ticketId) as Record<string, unknown>[]
    return rows.map(row => this.rowToRun(row))
  }

  updateRunConversation(runId: string, conversation: ConversationRef): void {
    this.db.prepare('UPDATE execution_run SET conversation_json = ? WHERE run_id = ?').run(JSON.stringify(conversation), runId)
  }

  updateRunConfig(runId: string, target: ExecutionRun['target'], configDigest: Digest): void {
    this.db.prepare('UPDATE execution_run SET target_json = ?, config_digest = ? WHERE run_id = ?').run(
      JSON.stringify(target),
      configDigest,
      runId,
    )
  }

  /** Computes the next strictly monotonic attemptNumber and fence for `ticketId`. */
  nextAttemptNumbers(ticketId: string): { attemptNumber: number; fence: number } {
    const row = this.db.prepare('SELECT COALESCE(MAX(attempt_number), 0) AS max_num, COALESCE(MAX(fence), 0) AS max_fence FROM execution_attempt WHERE ticket_id = ?')
      .get(ticketId) as { max_num: number; max_fence: number }
    return { attemptNumber: row.max_num + 1, fence: row.max_fence + 1 }
  }

  saveAttempt(attempt: ExecutionAttempt, startSpec?: StartSpec): void {
    this.db.prepare(`
      INSERT INTO execution_attempt (
        attempt_id, run_id, ticket_id, assignment_id, attempt_number, fence,
        node_incarnation, adapter_version, binary_version, cancelled, observation_json, start_spec_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(attempt_id) DO UPDATE SET
        binary_version = excluded.binary_version,
        observation_json = excluded.observation_json,
        start_spec_json = COALESCE(excluded.start_spec_json, execution_attempt.start_spec_json)
    `).run(
      attempt.attemptId,
      attempt.runId,
      attempt.scope.ticketId,
      attempt.scope.assignmentId,
      attempt.attemptNumber,
      attempt.fence,
      attempt.nodeIncarnation,
      attempt.adapterVersion,
      attempt.binaryVersion ?? null,
      JSON.stringify(attempt.observation),
      startSpec ? JSON.stringify(startSpec) : null,
      attempt.createdAt,
    )
    this.db.prepare('UPDATE execution_run SET current_attempt_id = ? WHERE run_id = ?').run(attempt.attemptId, attempt.runId)
  }

  private rowToAttempt(row: Record<string, unknown>): ExecutionAttempt & { cancelled: boolean; startSpec?: StartSpec } {
    return {
      runId: String(row.run_id),
      attemptId: String(row.attempt_id),
      attemptNumber: Number(row.attempt_number),
      fence: Number(row.fence),
      scope: { profileId: 'default', ticketId: String(row.ticket_id), assignmentId: String(row.assignment_id) },
      nodeIncarnation: String(row.node_incarnation),
      adapterVersion: String(row.adapter_version),
      ...(row.binary_version ? { binaryVersion: String(row.binary_version) } : {}),
      observation: JSON.parse(String(row.observation_json)) as AttemptObservation,
      createdAt: String(row.created_at),
      cancelled: Number(row.cancelled) === 1,
      ...(row.start_spec_json ? { startSpec: JSON.parse(String(row.start_spec_json)) as StartSpec } : {}),
    }
  }

  getAttempt(attemptId: string): (ExecutionAttempt & { cancelled: boolean; startSpec?: StartSpec }) | undefined {
    const row = this.db.prepare('SELECT * FROM execution_attempt WHERE attempt_id = ?').get(attemptId) as Record<string, unknown> | undefined
    return row ? this.rowToAttempt(row) : undefined
  }

  listAttemptsForTicket(ticketId: string): Array<ExecutionAttempt & { cancelled: boolean; startSpec?: StartSpec }> {
    const rows = this.db.prepare('SELECT * FROM execution_attempt WHERE ticket_id = ? ORDER BY fence ASC').all(ticketId) as Record<string, unknown>[]
    return rows.map(row => this.rowToAttempt(row))
  }

  updateAttemptObservation(attemptId: string, observation: AttemptObservation): void {
    this.db.prepare('UPDATE execution_attempt SET observation_json = ? WHERE attempt_id = ?').run(JSON.stringify(observation), attemptId)
    if (observation.conversation) {
      this.updateRunConversation(observation.ref.runId, observation.conversation)
    }
  }

  /** Marks an attempt cancelled (tombstone) even if `start` has not arrived yet, and returns whether it is now cancelled. */
  markAttemptCancelled(ref: AttemptRef, reason: string): void {
    const existing = this.getAttempt(ref.attemptId)
    if (!existing) {
      const obs: AttemptObservation = {
        ref,
        nodeIncarnation: 'self',
        state: 'terminal',
        lastEventSeq: 0,
        ownedWork: 'confirmed-stopped',
        exit: { kind: 'cancelled', at: nowIso(), error: executionError('CANCELLED', reason, 'stop') },
      }
      this.db.prepare(`
        INSERT INTO execution_attempt (
          attempt_id, run_id, ticket_id, assignment_id, attempt_number, fence,
          node_incarnation, adapter_version, cancelled, cancel_reason, observation_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'self', 'tombstone', 1, ?, ?, ?)
      `).run(ref.attemptId, ref.runId, ref.scope.ticketId, ref.scope.assignmentId, ref.attemptNumber, ref.fence, reason, JSON.stringify(obs), nowIso())
      return
    }
    this.db.prepare('UPDATE execution_attempt SET cancelled = 1, cancel_reason = ? WHERE attempt_id = ?').run(reason, ref.attemptId)
  }

  /** Validates whether `ref` holds current, non-cancelled ownership for the ticket. */
  isCurrentAttempt(ref: AttemptRef): boolean {
    if (!this.isCurrentFence(ref)) return false
    const attempt = this.getAttempt(ref.attemptId)
    return !attempt || (attempt.fence === ref.fence && attempt.observation.state !== 'terminal')
  }

  /** Validates whether `ref` still belongs to the latest non-cancelled fence (even after transitioning to `terminal`). */
  isCurrentFence(ref: AttemptRef): boolean {
    const row = this.db.prepare('SELECT COALESCE(MAX(fence), 0) AS max_fence FROM execution_attempt WHERE ticket_id = ?').get(ref.scope.ticketId) as { max_fence: number }
    if (ref.fence < row.max_fence) return false
    const attempt = this.getAttempt(ref.attemptId)
    if (attempt?.cancelled) return false
    return !attempt || attempt.fence === ref.fence
  }

  /** Computes the next local command ordinal, or reserves one for a remote submit whose command is recorded on the node. */
  nextCommandOrdinal(attemptId: string): number {
    const remote = this.db.prepare(`
      UPDATE execution_attempt SET remote_submit_ordinal = remote_submit_ordinal + 1
      WHERE attempt_id = ? AND node_incarnation = 'remote' RETURNING remote_submit_ordinal
    `).get(attemptId) as { remote_submit_ordinal: number } | undefined
    if (remote) return remote.remote_submit_ordinal // Remote start already used ordinal 1.
    const row = this.db.prepare(
      "SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM execution_command WHERE attempt_id = ? AND status != 'rejected' AND kind != 'cancel'",
    ).get(attemptId) as { max_ord: number }
    return row.max_ord + 1
  }

  private rowToCommandRecord(row: Record<string, unknown>): CommandRecord {
    return {
      commandId: String(row.command_id),
      attemptId: String(row.attempt_id),
      kind: String(row.kind) as ExecutionCommand['kind'],
      ordinal: Number(row.ordinal),
      requestDigest: String(row.request_digest),
      status: (row.status ? String(row.status) : 'settled') as CommandExecutionStatus,
      receipt: JSON.parse(String(row.receipt_json)) as CommandReceipt,
      ...(row.command_json ? { command: JSON.parse(String(row.command_json)) as ExecutionCommand } : {}),
      ...(row.error_json ? { error: JSON.parse(String(row.error_json)) as ExecutionError } : {}),
      recordedAt: String(row.recorded_at),
      updatedAt: String(row.updated_at ?? row.recorded_at),
    }
  }

  getCommandRecord(commandId: string): CommandRecord | undefined {
    const row = this.db.prepare('SELECT * FROM execution_command WHERE command_id = ?').get(commandId) as Record<string, unknown> | undefined
    return row ? this.rowToCommandRecord(row) : undefined
  }

  listRecoverableCommands(): CommandRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM execution_command WHERE status IN ('accepted', 'unknown') ORDER BY recorded_at ASC, ordinal ASC",
    ).all() as Record<string, unknown>[]
    return rows.map(row => this.rowToCommandRecord(row))
  }

  /**
   * Durably records a command by `commandId`.
   * Replaying the same `commandId` with the same `requestDigest` returns `{ duplicate: true, receipt, status, command }`.
   * Replaying with a different digest, sending against a stale fence, out-of-order ordinal, or starting/submitting after a cancel tombstone returns a rejected receipt.
   */
  recordCommand(command: ExecutionCommand, requestDigest: Digest): {
    duplicate: boolean
    status: CommandExecutionStatus
    receipt: CommandReceipt
    command?: ExecutionCommand
  } {
    const existing = this.getCommandRecord(command.commandId)
    if (existing) {
      if (existing.requestDigest === requestDigest) {
        return { duplicate: true, status: existing.status, receipt: existing.receipt, command: existing.command }
      }
      return {
        duplicate: false,
        status: 'rejected',
        receipt: {
          commandId: command.commandId,
          ref: command.ref,
          requestDigest,
          state: 'rejected',
          error: executionError('COMMAND_CONFLICT', `commandId ${command.commandId} reused with different payload`, 'start'),
        },
      }
    }

    const attempt = this.getAttempt(command.ref.attemptId)
    const maxRow = this.db.prepare('SELECT COALESCE(MAX(fence), 0) AS max_fence FROM execution_attempt WHERE ticket_id = ?')
      .get(command.ref.scope.ticketId) as { max_fence: number }
    const maxOrdRow = this.db.prepare(
      "SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM execution_command WHERE attempt_id = ? AND status != 'rejected' AND kind != 'cancel'",
    ).get(command.ref.attemptId) as { max_ord: number }

    let rejected: ExecutionError | undefined
    if (command.ref.fence < maxRow.max_fence) {
      rejected = executionError('STALE_FENCE', `Attempt fence ${command.ref.fence} is superseded by ${maxRow.max_fence}`, 'start')
    } else if (command.kind !== 'cancel' && attempt?.cancelled) {
      rejected = executionError('ATTEMPT_CANCELLED', 'Attempt already cancelled by tombstone', command.kind === 'submit' ? 'input' : 'start')
    } else if (command.kind === 'submit' && (!attempt || attempt.observation.state === 'terminal')) {
      rejected = executionError('ATTEMPT_TERMINAL', 'Cannot submit turn to missing or terminal attempt', 'input')
    } else if (command.kind !== 'cancel' && command.ordinal <= maxOrdRow.max_ord) {
      rejected = executionError('ORDINAL_CONFLICT', `Command ordinal ${command.ordinal} must exceed prior ${maxOrdRow.max_ord}`, command.kind === 'submit' ? 'input' : 'start')
    }

    if (command.kind === 'cancel' && !rejected) {
      this.markAttemptCancelled(command.ref, command.reason)
    }

    const now = nowIso()
    const receipt: CommandReceipt = rejected
      ? { commandId: command.commandId, ref: command.ref, requestDigest, state: 'rejected', error: rejected }
      : { commandId: command.commandId, ref: command.ref, requestDigest, state: 'durably-accepted', recordedAt: now }
    const status: CommandExecutionStatus = rejected ? 'rejected' : 'accepted'

    this.db.prepare(`
      INSERT INTO execution_command (command_id, attempt_id, kind, ordinal, request_digest, status, receipt_json, command_json, error_json, recorded_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      command.commandId,
      command.ref.attemptId,
      command.kind,
      command.ordinal,
      requestDigest,
      status,
      JSON.stringify(receipt),
      JSON.stringify(command),
      rejected ? JSON.stringify(rejected) : null,
      now,
      now,
    )

    return { duplicate: false, status, receipt, command }
  }

  markCommandExecuting(commandId: string): boolean {
    const res = this.db.prepare(
      "UPDATE execution_command SET status = 'executing', updated_at = ? WHERE command_id = ? AND status = 'accepted'",
    ).run(nowIso(), commandId)
    return res.changes > 0
  }

  settleCommand(commandId: string): void {
    this.db.prepare(
      "UPDATE execution_command SET status = 'settled', error_json = NULL, updated_at = ? WHERE command_id = ?",
    ).run(nowIso(), commandId)
  }

  failCommand(commandId: string, error: ExecutionError): void {
    this.db.prepare(
      "UPDATE execution_command SET status = 'failed', error_json = ?, updated_at = ? WHERE command_id = ?",
    ).run(JSON.stringify(error), nowIso(), commandId)
  }

  markCommandUnknown(commandId: string, error?: ExecutionError): void {
    this.db.prepare(
      "UPDATE execution_command SET status = 'unknown', error_json = COALESCE(?, error_json), updated_at = ? WHERE command_id = ?",
    ).run(error ? JSON.stringify(error) : null, nowIso(), commandId)
  }

  markExecutingCommandsUnknown(): number {
    const res = this.db.prepare(
      "UPDATE execution_command SET status = 'unknown', error_json = COALESCE(error_json, ?), updated_at = ? WHERE status = 'executing'",
    ).run(
      JSON.stringify(executionError('COMMAND_INTERRUPTED', 'Host terminated while command was executing', 'recover', true)),
      nowIso(),
    )
    return Number(res.changes ?? 0)
  }

  appendEvent(ref: AttemptRef, eventId: string, payload: ExecutionEventPayload, occurredAt = nowIso(), nativeEventId?: string): ExecutionEvent {
    const seqRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM execution_event WHERE attempt_id = ?')
      .get(ref.attemptId) as { max_seq: number }
    const seq = seqRow.max_seq + 1
    const recordedAt = nowIso()
    const event: ExecutionEvent = { version: 1, eventId, ref, seq, occurredAt, recordedAt, ...(nativeEventId ? { nativeEventId } : {}), payload }
    this.db.prepare(`
      INSERT INTO execution_event (event_id, attempt_id, seq, occurred_at, recorded_at, native_event_id, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(eventId, ref.attemptId, seq, occurredAt, recordedAt, nativeEventId ?? null, JSON.stringify(payload))
    return event
  }

  readEvents(ref: AttemptRef, afterSeq: number, limit: number): EventPage {
    const bounded = Math.max(1, Math.min(500, limit))
    const rows = this.db.prepare('SELECT * FROM execution_event WHERE attempt_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(ref.attemptId, afterSeq, bounded + 1) as Record<string, unknown>[]
    const hasMore = rows.length > bounded
    const pageRows = rows.slice(0, bounded)
    const firstRow = this.db.prepare('SELECT COALESCE(MIN(seq), 0) AS first_seq FROM execution_event WHERE attempt_id = ?')
      .get(ref.attemptId) as { first_seq: number }
    const events: ExecutionEvent[] = pageRows.map(row => ({
      version: 1,
      eventId: String(row.event_id),
      ref,
      seq: Number(row.seq),
      occurredAt: String(row.occurred_at),
      recordedAt: String(row.recorded_at),
      ...(row.native_event_id ? { nativeEventId: String(row.native_event_id) } : {}),
      payload: JSON.parse(String(row.payload_json)) as ExecutionEventPayload,
    }))
    const throughSeq = events.at(-1)?.seq ?? afterSeq
    return { ref, firstAvailableSeq: firstRow.first_seq, throughSeq, hasMore, events }
  }

  /** Reads the full ordered event log for `ref` across all 500-event pages without truncating large streams. */
  readAllEvents(ref: AttemptRef): ExecutionEvent[] {
    const all: ExecutionEvent[] = []
    let afterSeq = 0
    while (true) {
      const page = this.readEvents(ref, afterSeq, 500)
      all.push(...page.events)
      if (!page.hasMore || page.events.length === 0 || page.throughSeq <= afterSeq) break
      afterSeq = page.throughSeq
    }
    return all
  }

  recordInput(ticketId: string, inputId: string, ticketSeq: number, turnId: string | undefined, evidence: EvidenceLevel, nativeMessageId?: string): void {
    this.db.prepare(`
      INSERT INTO execution_input (ticket_id, input_id, ticket_seq, turn_id, evidence, native_message_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticket_id, input_id) DO UPDATE SET
        turn_id = COALESCE(excluded.turn_id, execution_input.turn_id),
        evidence = excluded.evidence,
        native_message_id = COALESCE(excluded.native_message_id, execution_input.native_message_id),
        updated_at = excluded.updated_at
    `).run(ticketId, inputId, ticketSeq, turnId ?? null, evidence, nativeMessageId ?? null, nowIso())
  }

  getInput(ticketId: string, inputId: string): { evidence: EvidenceLevel; turnId?: string; nativeMessageId?: string } | undefined {
    const row = this.db.prepare('SELECT evidence, turn_id, native_message_id FROM execution_input WHERE ticket_id = ? AND input_id = ?')
      .get(ticketId, inputId) as { evidence: EvidenceLevel; turn_id: string | null; native_message_id: string | null } | undefined
    if (!row) return undefined
    return {
      evidence: row.evidence,
      ...(row.turn_id ? { turnId: row.turn_id } : {}),
      ...(row.native_message_id ? { nativeMessageId: row.native_message_id } : {}),
    }
  }

  /**
   * Begins or retrieves a durable control call: enforces strict `acquired`/`in-flight`/`settled`/`conflict`/`unknown`
   * transitions and binds host attempt identity plus canonical request digest before executing handlers.
   */
  beginControlCall(request: ControlRequest): BeginControlCallResult {
    const reqDigest = requestDigestOf(request)
    const existing = this.db.prepare(
      'SELECT attempt_id, fence, state, request_digest, response_json FROM execution_control_call WHERE call_id = ?',
    ).get(request.callId) as {
      attempt_id: string
      fence: number
      state: string
      request_digest: string | null
      response_json: string | null
    } | undefined

    if (existing) {
      if (existing.attempt_id !== request.ref.attemptId || existing.fence !== request.ref.fence) {
        return { status: 'conflict', reason: `Control call ${request.callId} belongs to a different attempt or fence` }
      }
      if (existing.request_digest && existing.request_digest !== reqDigest) {
        return { status: 'conflict', reason: `Control call ${request.callId} reused with different tool or arguments` }
      }
      if (existing.state === 'revoked') return { status: 'revoked', reason: 'Control call was cancelled or revoked' }
      if (existing.state === 'pending') return { status: 'in-flight' }
      if (existing.state === 'unknown') return { status: 'unknown', reason: 'Control call outcome is unknown after interruption' }
      if (existing.response_json) {
        return { status: 'settled', response: JSON.parse(existing.response_json) as ControlResponse }
      }
      return { status: 'unknown', reason: `Control call ${request.callId} is in state ${existing.state} without response` }
    }
    this.db.prepare(`
      INSERT INTO execution_control_call (call_id, attempt_id, fence, deadline, state, request_digest, updated_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)
    `).run(request.callId, request.ref.attemptId, request.ref.fence, request.deadline, reqDigest, nowIso())
    return { status: 'acquired' }
  }

  /** Marks crash-orphaned `pending` control calls as `unknown` so restarted hosts never blindly re-run them. */
  markPendingControlCallsUnknown(attemptId?: string): number {
    const sql = attemptId
      ? "UPDATE execution_control_call SET state = 'unknown', updated_at = ? WHERE state = 'pending' AND attempt_id = ?"
      : "UPDATE execution_control_call SET state = 'unknown', updated_at = ? WHERE state = 'pending'"
    const result = attemptId ? this.db.prepare(sql).run(nowIso(), attemptId) : this.db.prepare(sql).run(nowIso())
    return Number(result.changes ?? 0)
  }

  completeControlCall(
    callId: string,
    ref: AttemptRef,
    deadline: string,
    response: ControlResponse,
    responseDigest: Digest,
  ): ControlCompletionReceipt {
    const row = this.db.prepare('SELECT attempt_id, fence, state, response_digest FROM execution_control_call WHERE call_id = ?')
      .get(callId) as { attempt_id: string; fence: number; state: string; response_digest: string | null } | undefined
    if (!row) {
      return {
        callId, state: 'rejected', reason: 'conflict',
        error: executionError('UNKNOWN_CALL', `Unknown control call ${callId}`, 'tool'),
      }
    }
    if (row.state === 'revoked' || !this.isCurrentAttempt(ref) || row.attempt_id !== ref.attemptId || row.fence !== ref.fence) {
      return {
        callId, state: 'rejected', reason: 'revoked',
        error: executionError('CALL_REVOKED', `Control call ${callId} revoked or attempt fence invalidated`, 'tool'),
      }
    }
    if (Date.now() > Date.parse(deadline)) {
      return {
        callId, state: 'rejected', reason: 'expired',
        error: executionError('CALL_EXPIRED', `Control call ${callId} exceeded deadline ${deadline}`, 'tool'),
      }
    }
    if (row.state !== 'pending') {
      if (row.response_digest === responseDigest) {
        return { callId, state: 'duplicate', responseDigest }
      }
      return {
        callId, state: 'rejected', reason: 'conflict',
        error: executionError('CALL_CONFLICT', `Control call ${callId} completed with conflicting result`, 'tool'),
      }
    }
    this.db.prepare(`
      UPDATE execution_control_call SET state = ?, response_digest = ?, response_json = ?, updated_at = ? WHERE call_id = ?
    `).run(response.state, responseDigest, JSON.stringify(response), nowIso(), callId)
    return { callId, state: 'recorded', responseDigest }
  }

  revokePendingControlCalls(attemptId: string): void {
    this.db.prepare(`
      UPDATE execution_control_call SET state = 'revoked', updated_at = ? WHERE attempt_id = ? AND state = 'pending'
    `).run(nowIso(), attemptId)
  }
}
