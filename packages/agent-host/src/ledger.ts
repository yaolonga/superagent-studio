/**
 * SQLite-backed durable execution ledger stored inside `orchestrator.sqlite`.
 * Tracks HostedAgent runs, monotonic Attempt ownership/fencing, command idempotency and cancel tombstones,
 * ordered event streams, input delivery evidence, and control-call completion deduplication.
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { eventFromRow, LedgerReplay } from './ledger-replay.ts'
import { LedgerTranscript } from './ledger-transcript.ts'
// Keep inferred consumer declarations nameable through this public API subpath.
export type { ExecutionAttempt, StartSpec } from '@superagent-studio/contracts/hosted'
import { attemptReference, sameAttemptRef } from '@superagent-studio/contracts/hosted'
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
} from '@superagent-studio/contracts/hosted'

const nowIso = (): string => new Date().toISOString()

// Keep admission and heartbeat reads proportional to outstanding work, including after a restart.
const occupiedAttempt = `observation_json ->> '$.ownedWork' IS NOT 'confirmed-stopped'
  OR observation_json ->> '$.state' NOT IN ('idle', 'terminal')`
const reservedCommand = "kind IN ('start', 'submit') AND status IN ('accepted', 'executing', 'unknown')"

/** Different control planes can assign identical Ticket and Input IDs to the same host. */
function inputOwner(owner: string | AttemptRef): string {
  if (typeof owner === 'string') return owner
  const { controllerId, profileId, nodeId, ticketId } = owner.scope
  return nodeId && nodeId !== 'self' && controllerId && profileId
    ? JSON.stringify([controllerId, profileId, nodeId, ticketId]) : ticketId
}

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

/** A cancel command ID is idempotent for the same Attempt; its reason is first-writer diagnostic text. */
function isSameCancellationIntent(stored: ExecutionCommand | undefined, incoming: ExecutionCommand): boolean {
  if (stored?.kind !== 'cancel' || incoming.kind !== 'cancel') return false
  const left = stored.ref
  const right = incoming.ref
  return stored.version === incoming.version
    && stored.ordinal === incoming.ordinal
    && left.runId === right.runId
    && left.attemptId === right.attemptId
    && left.attemptNumber === right.attemptNumber
    && left.fence === right.fence
    && JSON.stringify(canonicalize(left.scope)) === JSON.stringify(canonicalize(right.scope))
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

/** Local audit data, never part of a wire observation or event. */
export interface StopResolution {
  operator: string
  evidence: string
  at: string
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
  private replayReader?: LedgerReplay
  private transcriptReader?: LedgerTranscript

  readTranscript(ref: AttemptRef, cursor?: string) {
    return (this.transcriptReader ??= new LedgerTranscript(this.db)).read(ref, cursor)
  }

  transcriptReceipts(ref: AttemptRef, turnIds: readonly string[]) {
    const positions = this.transcriptReader?.receiptSeqs(ref.attemptId, turnIds, this.latestEventSeq(ref.attemptId))
    return this.replay.turnReceipts(ref, turnIds, positions)
  }

  get replay(): LedgerReplay {
    return this.replayReader ??= new LedgerReplay(this.db)
  }

  constructor(private readonly db: DatabaseSync, private readonly maxConcurrentAttempts?: number) {
    if (maxConcurrentAttempts !== undefined && (!Number.isSafeInteger(maxConcurrentAttempts) || maxConcurrentAttempts < 1)) {
      throw new RangeError('maxConcurrentAttempts 必须是正整数')
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS execution_run (
        run_id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL UNIQUE,
        profile_id TEXT,
        controller_id TEXT,
        node_id TEXT,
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
        profile_id TEXT,
        controller_id TEXT,
        node_id TEXT,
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
      CREATE INDEX IF NOT EXISTS execution_attempt_unconfirmed ON execution_attempt(attempt_id)
        WHERE observation_json ->> '$.ownedWork' = 'unknown';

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

      CREATE TABLE IF NOT EXISTS execution_stop_resolution (
        attempt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        fence INTEGER NOT NULL,
        operator TEXT NOT NULL,
        evidence TEXT NOT NULL,
        previous_observation_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS execution_control_attempt ON execution_control_call(attempt_id);
    `)
    const cols = (this.db.prepare('PRAGMA table_info(execution_control_call)').all() as Array<{ name: string }>).map(c => c.name)
    if (!cols.includes('request_digest')) {
      this.db.exec('ALTER TABLE execution_control_call ADD COLUMN request_digest TEXT')
    }
    const runCols = (this.db.prepare('PRAGMA table_info(execution_run)').all() as Array<{ name: string }>).map(c => c.name)
    if (!runCols.includes('profile_id')) this.db.exec('ALTER TABLE execution_run ADD COLUMN profile_id TEXT')
    if (!runCols.includes('controller_id')) this.db.exec('ALTER TABLE execution_run ADD COLUMN controller_id TEXT')
    if (!runCols.includes('node_id')) this.db.exec('ALTER TABLE execution_run ADD COLUMN node_id TEXT')
    const attemptCols = this.db.prepare('PRAGMA table_info(execution_attempt)').all() as Array<{ name: string }>
    if (!attemptCols.some(c => c.name === 'profile_id')) this.db.exec('ALTER TABLE execution_attempt ADD COLUMN profile_id TEXT')
    if (!attemptCols.some(c => c.name === 'controller_id')) this.db.exec('ALTER TABLE execution_attempt ADD COLUMN controller_id TEXT')
    if (!attemptCols.some(c => c.name === 'node_id')) this.db.exec('ALTER TABLE execution_attempt ADD COLUMN node_id TEXT')
    if (!attemptCols.some(c => c.name === 'remote_submit_ordinal')) {
      this.db.exec('ALTER TABLE execution_attempt ADD COLUMN remote_submit_ordinal INTEGER NOT NULL DEFAULT 1')
    }
    const cmdCols = (this.db.prepare('PRAGMA table_info(execution_command)').all() as Array<{ name: string }>).map(c => c.name)
    if (!cmdCols.includes('status')) this.db.exec("ALTER TABLE execution_command ADD COLUMN status TEXT NOT NULL DEFAULT 'settled'")
    if (!cmdCols.includes('command_json')) this.db.exec('ALTER TABLE execution_command ADD COLUMN command_json TEXT')
    if (!cmdCols.includes('error_json')) this.db.exec('ALTER TABLE execution_command ADD COLUMN error_json TEXT')
    if (!cmdCols.includes('updated_at')) this.db.exec('ALTER TABLE execution_command ADD COLUMN updated_at TEXT')
    if (maxConcurrentAttempts !== undefined) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS execution_attempt_occupied ON execution_attempt(attempt_id) WHERE ${occupiedAttempt};
        CREATE INDEX IF NOT EXISTS execution_command_reserved ON execution_command(attempt_id) WHERE ${reservedCommand};`)
    }
  }

  /** Standalone hosts own a dedicated ledger. The embedded controller uses its own WorkerSlots. */
  nodeRunningCount(): number | undefined {
    if (this.maxConcurrentAttempts === undefined) return undefined
    return this.nodeOccupancy().total
  }

  private nodeOccupancy(attemptId?: string) {
    return this.db.prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE attempt_id = ?) AS held FROM (
      SELECT attempt_id FROM execution_attempt WHERE ${occupiedAttempt}
      UNION SELECT attempt_id FROM execution_command WHERE ${reservedCommand}
    )`).get(attemptId ?? null) as { total: number; held: number }
  }

  saveRun(run: ExecutionRun): void {
    this.db.prepare(`
      INSERT INTO execution_run (run_id, ticket_id, assignment_id, profile_id, controller_id, node_id, target_json, config_digest, current_attempt_id, conversation_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        current_attempt_id = excluded.current_attempt_id,
        conversation_json = excluded.conversation_json
    `).run(
      run.runId,
      run.scope.ticketId,
      run.scope.assignmentId,
      run.scope.profileId || null,
      run.scope.controllerId ?? null,
      run.scope.nodeId ?? run.target.nodeId,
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
      scope: {
        profileId: String(row.profile_id ?? ''),
        ticketId: String(row.ticket_id),
        assignmentId: String(row.assignment_id),
        ...(row.controller_id ? { controllerId: String(row.controller_id) } : {}),
        ...(row.node_id ? { nodeId: String(row.node_id) } : {}),
      },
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

  /** Reads execution runs for a workspace list without one SQLite round-trip per Ticket. */
  listRunsForTickets(ticketIds: readonly string[]): Map<string, ExecutionRun[]> {
    const result = new Map<string, ExecutionRun[]>([...new Set(ticketIds)].map(id => [id, []] as const))
    const ids = [...result.keys()]
    for (let offset = 0; offset < ids.length; offset += 400) {
      const batch = ids.slice(offset, offset + 400)
      const rows = this.db.prepare(`SELECT * FROM execution_run WHERE ticket_id IN (${batch.map(() => '?').join(',')})
        ORDER BY ticket_id ASC, created_at ASC`).all(...batch) as Record<string, unknown>[]
      for (const row of rows) {
        const run = this.rowToRun(row)
        result.get(run.scope.ticketId)?.push(run)
      }
    }
    return result
  }

  updateRunConversation(runId: string, conversation: ConversationRef): void {
    this.db.prepare('UPDATE execution_run SET conversation_json = ? WHERE run_id = ?').run(JSON.stringify(conversation), runId)
  }

  updateRunConfig(runId: string, target: ExecutionRun['target'], configDigest: Digest): void {
    const current = this.getRun(runId)
    if (current && current.target.nodeId !== target.nodeId) {
      throw new Error(`RUN_TARGET_NODE_IMMUTABLE: ${current.target.nodeId} != ${target.nodeId}`)
    }
    this.db.prepare('UPDATE execution_run SET target_json = ?, config_digest = ? WHERE run_id = ?').run(
      JSON.stringify(target),
      configDigest,
      runId,
    )
  }

  /** Keeps Run ownership authoritative; an Attempt cannot add identities to a legacy Run. */
  private scopeForAttempt(
    scope: ExecutionRun['scope'],
    run?: ExecutionRun,
    startSpec?: StartSpec,
  ): ExecutionRun['scope'] {
    if (run && (scope.ticketId !== run.scope.ticketId || scope.assignmentId !== run.scope.assignmentId)) {
      throw new Error('ATTEMPT_SCOPE_OWNER_MISMATCH: ticketId or assignmentId does not match the persisted Run')
    }
    const choose = (key: 'profileId' | 'controllerId' | 'nodeId', candidate: string | undefined, fallback: string | undefined): string | undefined => {
      const value = candidate?.trim() || undefined
      const persisted = fallback?.trim() || undefined
      if (value && persisted && value !== persisted) {
        throw new Error(`ATTEMPT_SCOPE_IDENTITY_MISMATCH: ${key} does not match the persisted Run`)
      }
      if (run && value && !persisted) {
        throw new Error(`ATTEMPT_SCOPE_IDENTITY_UNKNOWN: ${key} is unknown for the persisted Run`)
      }
      return value ?? persisted
    }
    const targetNodeId = startSpec?.target.nodeId ?? run?.target.nodeId
    const nodeFallback = run ? run.scope.nodeId : targetNodeId
    const nodeId = choose('nodeId', scope.nodeId, nodeFallback)
    if (nodeId && targetNodeId && nodeId !== targetNodeId) {
      throw new Error('ATTEMPT_SCOPE_IDENTITY_MISMATCH: nodeId does not match the execution target')
    }
    const profileId = choose('profileId', scope.profileId, run?.scope.profileId)
    const controllerId = choose('controllerId', scope.controllerId, run?.scope.controllerId)
    return {
      profileId: profileId ?? '',
      ticketId: scope.ticketId,
      assignmentId: scope.assignmentId,
      ...(controllerId ? { controllerId } : {}),
      ...(nodeId ? { nodeId } : {}),
    }
  }

  /** Computes the next strictly monotonic attemptNumber and fence for `ticketId`. */
  nextAttemptNumbers(ticketId: string): { attemptNumber: number; fence: number } {
    const row = this.db.prepare('SELECT COALESCE(MAX(attempt_number), 0) AS max_num, COALESCE(MAX(fence), 0) AS max_fence FROM execution_attempt WHERE ticket_id = ?')
      .get(ticketId) as { max_num: number; max_fence: number }
    return { attemptNumber: row.max_num + 1, fence: row.max_fence + 1 }
  }

  saveAttempt(attempt: ExecutionAttempt, startSpec?: StartSpec): void {
    const run = this.getRun(attempt.runId)
    const scope = this.scopeForAttempt(attempt.scope, run, startSpec)
    const observation: AttemptObservation = {
      ...attempt.observation,
      ref: { ...attempt.observation.ref, scope },
    }
    this.db.prepare(`
      INSERT INTO execution_attempt (
        attempt_id, run_id, ticket_id, assignment_id, profile_id, controller_id, node_id, attempt_number, fence,
        node_incarnation, adapter_version, binary_version, cancelled, observation_json, start_spec_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(attempt_id) DO UPDATE SET
        binary_version = excluded.binary_version,
        observation_json = excluded.observation_json,
        start_spec_json = COALESCE(excluded.start_spec_json, execution_attempt.start_spec_json)
    `).run(
      attempt.attemptId,
      attempt.runId,
      attempt.scope.ticketId,
      attempt.scope.assignmentId,
      scope.profileId || null,
      scope.controllerId ?? null,
      scope.nodeId ?? null,
      attempt.attemptNumber,
      attempt.fence,
      attempt.nodeIncarnation,
      attempt.adapterVersion,
      attempt.binaryVersion ?? null,
      JSON.stringify(observation),
      startSpec ? JSON.stringify(startSpec) : null,
      attempt.createdAt,
    )
    this.db.prepare('UPDATE execution_run SET current_attempt_id = ? WHERE run_id = ?').run(attempt.attemptId, attempt.runId)
  }

  private rowToAttemptRef(row: Record<string, unknown>): AttemptRef {
    const scope: ExecutionRun['scope'] = {
      profileId: String(row.profile_id ?? ''),
      ticketId: String(row.ticket_id),
      assignmentId: String(row.assignment_id),
      ...(row.controller_id ? { controllerId: String(row.controller_id) } : {}),
      ...(row.node_id ? { nodeId: String(row.node_id) } : {}),
    }
    return {
      runId: String(row.run_id),
      attemptId: String(row.attempt_id),
      attemptNumber: Number(row.attempt_number),
      fence: Number(row.fence),
      scope,
    }
  }

  private rowToAttempt(row: Record<string, unknown>): ExecutionAttempt & { cancelled: boolean; startSpec?: StartSpec } {
    const ref = this.rowToAttemptRef(row)
    const storedObservation = JSON.parse(String(row.observation_json)) as AttemptObservation
    return {
      ...ref,
      nodeIncarnation: String(row.node_incarnation),
      adapterVersion: String(row.adapter_version),
      ...(row.binary_version ? { binaryVersion: String(row.binary_version) } : {}),
      observation: { ...storedObservation, ref: { ...storedObservation.ref, scope: ref.scope } },
      createdAt: String(row.created_at),
      cancelled: Number(row.cancelled) === 1,
      ...(row.start_spec_json ? { startSpec: JSON.parse(String(row.start_spec_json)) as StartSpec } : {}),
    }
  }

  getAttempt(attemptId: string): (ExecutionAttempt & { cancelled: boolean; startSpec?: StartSpec }) | undefined {
    const row = this.db.prepare('SELECT * FROM execution_attempt WHERE attempt_id = ?').get(attemptId) as Record<string, unknown> | undefined
    return row ? this.rowToAttempt(row) : undefined
  }

  /** Match the requested Ticket before reading its transcript. Don't load every historic start spec on each poll. */
  transcriptAttempt(ticketId: string, attemptId?: string): { ref: AttemptRef; createdAt: string } | undefined {
    const select = `SELECT run_id, attempt_id, attempt_number, fence, ticket_id, assignment_id, profile_id, controller_id, node_id, created_at
      FROM execution_attempt WHERE ticket_id = ?`
    const row = attemptId === undefined
      ? this.db.prepare(`${select} ORDER BY fence DESC, rowid DESC LIMIT 1`).get(ticketId)
      : this.db.prepare(`${select} AND attempt_id = ?`).get(ticketId, attemptId)
    if (row) return { ref: this.rowToAttemptRef(row), createdAt: String(row.created_at) }
  }

  /** Only old or resumed turns lacking a user message need this fallback. */
  transcriptBrief(ref: AttemptRef) {
    const row = this.db.prepare(`SELECT start_spec_json ->> '$.brief.title' AS title,
      start_spec_json ->> '$.brief.assignment' AS assignment FROM execution_attempt
      WHERE ticket_id = ? AND attempt_id = ?`).get(ref.scope.ticketId, ref.attemptId)
    return { title: String(row?.title ?? ''), assignment: String(row?.assignment ?? '') }
  }

  listAttemptsForTicket(ticketId: string): Array<ExecutionAttempt & { cancelled: boolean; startSpec?: StartSpec }> {
    const rows = this.db.prepare('SELECT * FROM execution_attempt WHERE ticket_id = ? ORDER BY fence ASC').all(ticketId) as Record<string, unknown>[]
    return rows.map(row => this.rowToAttempt(row))
  }

  /** Only locally recorded streams have evidence to replay. Do not decode old prompts or attachments. */
  recordedAttempts(ticketId: string, assignmentId: string): AttemptRef[] {
    const rows = this.db.prepare(`SELECT run_id, attempt_id, attempt_number, fence, ticket_id, assignment_id, profile_id, controller_id, node_id
      FROM execution_attempt AS a WHERE ticket_id = ? AND assignment_id = ? AND EXISTS (
        SELECT 1 FROM execution_event AS e WHERE e.attempt_id = a.attempt_id AND e.seq > 0
      ) ORDER BY fence`).all(ticketId, assignmentId)
    return rows.map(row => this.rowToAttemptRef(row))
  }

  /** Reads attempt history for a workspace list without one SQLite round-trip per Ticket. */
  listAttemptsForTickets(ticketIds: readonly string[]): Map<string, Array<ExecutionAttempt & { cancelled: boolean; startSpec?: StartSpec }>> {
    const result = new Map<string, Array<ExecutionAttempt & { cancelled: boolean; startSpec?: StartSpec }>>([
      ...new Set(ticketIds),
    ].map(id => [id, []] as const))
    const ids = [...result.keys()]
    for (let offset = 0; offset < ids.length; offset += 400) {
      const batch = ids.slice(offset, offset + 400)
      const rows = this.db.prepare(`SELECT * FROM execution_attempt WHERE ticket_id IN (${batch.map(() => '?').join(',')})
        ORDER BY ticket_id ASC, fence ASC`).all(...batch) as Record<string, unknown>[]
      for (const row of rows) {
        const attempt = this.rowToAttempt(row)
        result.get(attempt.scope.ticketId)?.push(attempt)
      }
    }
    return result
  }

  updateAttemptObservation(attemptId: string, observation: AttemptObservation): void {
    const previous = this.getAttempt(attemptId)?.observation
    observation = { ...observation,
      ...(previous?.workspaceHeadBranch ? { workspaceHeadBranch: previous.workspaceHeadBranch } : {}),
      ...(previous?.workspaceBaseBranch ? { workspaceBaseBranch: previous.workspaceBaseBranch } : {}) }
    // The workspace binding is fixed for an Attempt. Adapter observations may omit it.
    this.db.prepare(`
      UPDATE execution_attempt SET observation_json = CASE
        WHEN json_extract(observation_json, '$.workspaceDirectory') IS NOT NULL
        THEN json_set(?, '$.workspaceDirectory', json_extract(observation_json, '$.workspaceDirectory'))
        ELSE ?
      END WHERE attempt_id = ?
    `).run(JSON.stringify(observation), JSON.stringify(observation), attemptId)
    if (observation.conversation && this.getRun(observation.ref.runId)?.currentAttemptId === attemptId) {
      this.updateRunConversation(observation.ref.runId, observation.conversation)
    }
  }

  /**
   * Locally records an operator's explicit stop verification for one exact orphaned Attempt.
   * This never marks the Ticket successful; it only releases the workspace safety lock.
   */
  resolveUnknownAttemptStopped(
    ref: AttemptRef,
    resolution: StopResolution,
  ): AttemptObservation {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.getAttempt(ref.attemptId)
      if (!current || !sameAttemptRef(current, ref) || !sameAttemptRef(current.observation.ref, ref)) {
        throw new Error('STOP_RESOLUTION_ATTEMPT_MISMATCH: attempt identity or fence does not match the local ledger')
      }
      if (current.observation.ownedWork !== 'unknown' || this.getStopResolution(ref.attemptId)) {
        throw new Error('STOP_RESOLUTION_NOT_REQUIRED: attempt does not have unknown workspace ownership')
      }
      const operator = resolution.operator.trim()
      const evidence = resolution.evidence.trim()
      if (!operator || !evidence || evidence.length > 1000 || !Number.isFinite(Date.parse(resolution.at))) {
        throw new Error('STOP_RESOLUTION_EVIDENCE_REQUIRED: operator, timestamp and 1–1000 characters of evidence are required')
      }
      this.db.prepare(`INSERT INTO execution_stop_resolution
        (attempt_id, run_id, fence, operator, evidence, previous_observation_json, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(ref.attemptId, ref.runId, ref.fence, operator, evidence, JSON.stringify(current.observation), resolution.at)
      const error = executionError('STOP_MANUALLY_CONFIRMED', 'An operator verified that the previous worker process tree is stopped', 'recover')
      const observation: AttemptObservation = {
        ...current.observation, ref: attemptReference(current), state: 'terminal', ownedWork: 'confirmed-stopped',
        lastEventSeq: this.latestEventSeq(ref.attemptId) + 1, exit: { kind: 'failure', at: resolution.at, error },
      }
      this.retireAttempt(current, error)
      this.appendEvent(observation.ref, `manual-stop-resolution:${ref.attemptId}:${ref.fence}`, { kind: 'attempt.terminal', observation }, resolution.at)
      this.updateAttemptObservation(ref.attemptId, observation)
      this.db.exec('COMMIT')
      return observation
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getStopResolution(attemptId: string): StopResolution | undefined {
    const row = this.db.prepare('SELECT operator, evidence, recorded_at FROM execution_stop_resolution WHERE attempt_id = ?').get(attemptId)
    return row ? { operator: String(row.operator), evidence: String(row.evidence), at: String(row.recorded_at) } : undefined
  }

  /** Prevent replay of interrupted commands while preserving their original payload and receipt. */
  retireAttempt(ref: AttemptRef, error: ExecutionError): void {
    const attempt = this.getAttempt(ref.attemptId)
    if (!attempt || !sameAttemptRef(attempt, ref)) throw new Error('ATTEMPT_REF_MISMATCH: cannot retire another attempt')
    if (!attempt.cancelled) this.markAttemptCancelled(ref, error.code)
    this.revokePendingControlCalls(ref.attemptId)
    this.db.prepare(`UPDATE execution_command SET status = 'failed', error_json = ?, updated_at = ?
      WHERE attempt_id = ? AND status IN ('accepted', 'executing', 'unknown')`)
      .run(JSON.stringify(error), nowIso(), ref.attemptId)
  }

  /** Marks an attempt cancelled (tombstone) even if `start` has not arrived yet, and returns whether it is now cancelled. */
  markAttemptCancelled(ref: AttemptRef, reason: string): void {
    const existing = this.getAttempt(ref.attemptId)
    if (!existing) {
      const run = this.getRun(ref.runId)
      // A tombstone records the Run's known owner only. It never upgrades a
      // legacy Run with identities supplied by a current caller.
      if (run && (ref.scope.ticketId !== run.scope.ticketId || ref.scope.assignmentId !== run.scope.assignmentId)) {
        throw new Error('ATTEMPT_SCOPE_OWNER_MISMATCH: ticketId or assignmentId does not match the persisted Run')
      }
      if (run) {
        for (const key of ['profileId', 'controllerId', 'nodeId'] as const) {
          const supplied = ref.scope[key]?.trim()
          const persisted = run.scope[key]?.trim()
          if (supplied && persisted && supplied !== persisted) {
            throw new Error(`ATTEMPT_SCOPE_IDENTITY_MISMATCH: ${key} does not match the persisted Run`)
          }
        }
      }
      const scope: ExecutionRun['scope'] = run
        ? {
            profileId: run.scope.profileId,
            ticketId: run.scope.ticketId,
            assignmentId: run.scope.assignmentId,
            ...(run.scope.controllerId ? { controllerId: run.scope.controllerId } : {}),
            ...(run.scope.nodeId ? { nodeId: run.scope.nodeId } : {}),
          }
        : ref.scope
      const normalizedRef: AttemptRef = { ...ref, scope }
      const obs: AttemptObservation = {
        ref: normalizedRef,
        nodeIncarnation: 'self',
        state: 'terminal',
        lastEventSeq: 0,
        ownedWork: 'confirmed-stopped',
        exit: { kind: 'cancelled', at: nowIso(), error: executionError('CANCELLED', reason, 'stop') },
      }
      this.db.prepare(`
        INSERT INTO execution_attempt (
          attempt_id, run_id, ticket_id, assignment_id, profile_id, controller_id, node_id, attempt_number, fence,
          node_incarnation, adapter_version, cancelled, cancel_reason, observation_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'self', 'tombstone', 1, ?, ?, ?)
      `).run(ref.attemptId, ref.runId, scope.ticketId, scope.assignmentId, scope.profileId || null, scope.controllerId ?? null, scope.nodeId ?? null, ref.attemptNumber, ref.fence, reason, JSON.stringify(obs), nowIso())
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
    if (ref.fence < this.maxFence(ref)) return false
    const attempt = this.getAttempt(ref.attemptId)
    if (attempt?.cancelled) return false
    return !attempt || attempt.fence === ref.fence
  }

  private maxFence(ref: AttemptRef): number {
    const { ticketId, profileId, controllerId } = ref.scope
    const row = this.db.prepare(`
      SELECT COALESCE(MAX(fence), 0) AS max_fence FROM execution_attempt
      WHERE ticket_id = ? AND COALESCE(profile_id, '') = ? AND controller_id IS ?
    `).get(ticketId, profileId, controllerId ?? null) as { max_fence: number }
    return row.max_fence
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

  /** Validate early tool callbacks against the last dispatched turn, even before its input evidence arrives. */
  verifiedTurnInputs(ref: AttemptRef, turnId: string): string[] | undefined {
    const attempt = this.getAttempt(ref.attemptId)
    if (!attempt || !sameAttemptRef(attempt, ref) || !this.isCurrentAttempt(ref)) return undefined
    const turn = this.latestDispatchedTurn(ref)
    return turn && turn.id === turnId ? turn.inputs.map(input => input.id) : undefined
  }

  /** Recovery also needs the last command after a terminal transition has closed tool access. */
  latestDispatchedTurn(ref: AttemptRef) {
    const row = this.db.prepare(`SELECT * FROM execution_command WHERE attempt_id = ? AND kind IN ('start', 'submit')
      AND status != 'rejected' ORDER BY ordinal DESC LIMIT 1`).get(ref.attemptId) as Record<string, unknown> | undefined
    if (!row) return undefined
    const { command, status } = this.rowToCommandRecord(row)
    if (!command || !['executing', 'unknown', 'settled'].includes(status)) return undefined
    if (!sameAttemptRef(command.ref, ref)) {
      // Legacy embedded commands omitted nodeId. Only the persisted local Run can supply 'self'.
      if (command.ref.scope.nodeId !== undefined || ref.scope.nodeId !== 'self') return undefined
      const run = this.getRun(ref.runId)
      if (run?.target.placement !== 'local' || run.scope.nodeId !== 'self' || run.target.nodeId !== 'self'
        || !sameAttemptRef({ ...command.ref, scope: { ...command.ref.scope, nodeId: 'self' } }, ref)) return undefined
    }
    return command.kind === 'start' ? command.initialTurn : command.kind === 'submit' ? command.turn : undefined
  }

  /** Use the attempt index for queued replays; do not parse other tickets' persisted prompts and attachments. */
  pendingStart(attemptId: string): CommandRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM execution_command WHERE attempt_id = ? AND kind = 'start'
      AND status IN ('accepted', 'unknown') ORDER BY ordinal DESC LIMIT 1`).get(attemptId) as Record<string, unknown> | undefined
    return row ? this.rowToCommandRecord(row) : undefined
  }

  /** The controller serializes submissions per attempt and resumes the same command after restart. */
  pendingSubmit(attemptId: string): CommandRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM execution_command WHERE attempt_id = ? AND kind = 'submit'
      AND status IN ('accepted', 'executing', 'unknown') ORDER BY ordinal LIMIT 1`).get(attemptId) as Record<string, unknown> | undefined
    return row ? this.rowToCommandRecord(row) : undefined
  }

  /** Ownership exists as soon as the start is accepted, before workspace preparation finishes. */
  getAcceptedAttemptRef(attemptId: string): AttemptRef | undefined {
    const row = this.db.prepare(`
      SELECT receipt_json FROM execution_command WHERE attempt_id = ? AND status != 'rejected' ORDER BY recorded_at LIMIT 1
    `).get(attemptId)
    return row ? (JSON.parse(String(row.receipt_json)) as CommandReceipt).ref : undefined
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
   * A cancel replay also matches by its complete Attempt identity; the first stored reason remains authoritative.
   * Other digest changes, stale fences, out-of-order ordinals, and starts/submits after a cancel tombstone are rejected.
   */
  recordCommand(command: ExecutionCommand, requestDigest: Digest): {
    duplicate: boolean
    status: CommandExecutionStatus
    receipt: CommandReceipt
    command?: ExecutionCommand
  } {
    const existing = this.getCommandRecord(command.commandId)
    if (existing) {
      if (existing.requestDigest === requestDigest || isSameCancellationIntent(existing.command, command)) {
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
    const maxFence = this.maxFence(command.ref)
    const maxOrdRow = this.db.prepare(
      "SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM execution_command WHERE attempt_id = ? AND status != 'rejected' AND kind != 'cancel'",
    ).get(command.ref.attemptId) as { max_ord: number }

    let rejected: ExecutionError | undefined
    if (command.ref.fence < maxFence) {
      rejected = executionError('STALE_FENCE', `Attempt fence ${command.ref.fence} is superseded by ${maxFence}`, 'start')
    } else if (command.kind !== 'cancel' && attempt?.cancelled) {
      rejected = executionError('ATTEMPT_CANCELLED', 'Attempt already cancelled by tombstone', command.kind === 'submit' ? 'input' : 'start')
    } else if (command.kind === 'submit' && (!attempt || attempt.observation.state === 'terminal')) {
      rejected = executionError('ATTEMPT_TERMINAL', 'Cannot submit turn to missing or terminal attempt', 'input')
    } else if (command.kind !== 'cancel' && command.ordinal <= maxOrdRow.max_ord) {
      rejected = executionError('ORDINAL_CONFLICT', `Command ordinal ${command.ordinal} must exceed prior ${maxOrdRow.max_ord}`, command.kind === 'submit' ? 'input' : 'start')
    }

    // All routes share the locked node ledger. Check and insert synchronously, after replay and
    // fence validation, before any async workspace preparation. A refusal consumes no ordinal.
    if (!rejected && command.kind !== 'cancel' && this.maxConcurrentAttempts !== undefined) {
      const { total, held } = this.nodeOccupancy(command.ref.attemptId)
      const needsNextTurn = command.kind === 'submit' && command.turn.mode === 'next-turn'
      if (command.kind === 'start' && (attempt || maxOrdRow.max_ord > 0)) {
        rejected = executionError('COMMAND_CONFLICT', 'Attempt already has a start command', 'start')
      } else if (held ? needsNextTurn : total >= this.maxConcurrentAttempts) {
        const phase = command.kind === 'submit' ? 'input' : 'start'
        const error = held
          ? executionError('ATTEMPT_BUSY', '上一轮尚未确认结束，请稍后重试', 'input', true)
          : executionError('NODE_CAPACITY_EXHAUSTED', 'AgentHost 已达到共享并发上限，请稍后重试', phase, true)
        return { duplicate: false, status: 'rejected', receipt: {
          commandId: command.commandId, ref: command.ref, requestDigest, state: 'rejected', error,
        } }
      }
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
      "UPDATE execution_command SET status = 'executing', error_json = NULL, updated_at = ? WHERE command_id = ? AND status = 'accepted'",
    ).run(nowIso(), commandId)
    return res.changes > 0
  }

  /** The controller may requeue an explicitly unadmitted command, never an ambiguous or cancelled send. */
  deferCommandForCapacity(commandId: string, error: ExecutionError): boolean {
    if (!error.retryable || !['NODE_CAPACITY_EXHAUSTED', 'ATTEMPT_BUSY'].includes(error.code)) return false
    const res = this.db.prepare(
      "UPDATE execution_command SET status = 'accepted', error_json = ?, updated_at = ? WHERE command_id = ? AND status = 'executing' AND kind IN ('start','submit')",
    ).run(JSON.stringify(error), nowIso(), commandId)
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

  latestEventSeq(attemptId: string): number {
    const seqRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM execution_event WHERE attempt_id = ?')
      .get(attemptId) as { max_seq: number }
    return seqRow.max_seq
  }

  appendEvent(ref: AttemptRef, eventId: string, payload: ExecutionEventPayload, occurredAt = nowIso(), nativeEventId?: string): ExecutionEvent {
    const seq = this.latestEventSeq(ref.attemptId) + 1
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
    const events = pageRows.map(row => eventFromRow(ref, row))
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

  recordInput(owner: string | AttemptRef, inputId: string, ticketSeq: number, turnId: string | undefined, evidence: EvidenceLevel, nativeMessageId?: string): void {
    this.db.prepare(`
      INSERT INTO execution_input (ticket_id, input_id, ticket_seq, turn_id, evidence, native_message_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticket_id, input_id) DO UPDATE SET
        turn_id = COALESCE(excluded.turn_id, execution_input.turn_id),
        evidence = excluded.evidence,
        native_message_id = COALESCE(excluded.native_message_id, execution_input.native_message_id),
        updated_at = excluded.updated_at
    `).run(inputOwner(owner), inputId, ticketSeq, turnId ?? null, evidence, nativeMessageId ?? null, nowIso())
  }

  getInput(owner: string | AttemptRef, inputId: string): { evidence: EvidenceLevel; turnId?: string; nativeMessageId?: string } | undefined {
    const row = this.db.prepare('SELECT evidence, turn_id, native_message_id FROM execution_input WHERE ticket_id = ? AND input_id = ?')
      .get(inputOwner(owner), inputId) as { evidence: EvidenceLevel; turn_id: string | null; native_message_id: string | null } | undefined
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
