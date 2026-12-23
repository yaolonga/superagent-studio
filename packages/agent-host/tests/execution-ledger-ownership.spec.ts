import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { ExecutionLedgerStore } from '../src/ledger.ts'
import type { AttemptRef, ExecutionAttempt, ExecutionRun, StartSpec } from '@superagent-studio/contracts/hosted'

const target = { id: 'remote-codex', placement: 'remote' as const, nodeId: 'node-a', providerId: 'codex', runtimeId: 'codex-a', configRevision: 'r1' }
const startSpec = { target } as unknown as StartSpec
const now = '2026-12-11T00:00:00.000Z'

function makeScope(overrides: Partial<ExecutionRun['scope']> = {}): ExecutionRun['scope'] {
  return {
    profileId: 'profile-a',
    controllerId: 'controller-a',
    nodeId: 'node-a',
    ticketId: 'ticket-a',
    assignmentId: 'assignment-a',
    ...overrides,
  }
}

function makeRun(scope = makeScope()): ExecutionRun {
  return { runId: 'run-a', scope, target, configDigest: 'digest-a', createdAt: now }
}

function makeAttempt(run: ExecutionRun, scope = run.scope, suffix = 'a'): ExecutionAttempt {
  const attemptId = `attempt-${suffix}`
  return {
    scope,
    runId: run.runId,
    attemptId,
    attemptNumber: 1,
    fence: 1,
    nodeIncarnation: 'inc-a',
    adapterVersion: 'adapter-a',
    createdAt: now,
    observation: {
      ref: { scope, runId: run.runId, attemptId, attemptNumber: 1, fence: 1 },
      nodeIncarnation: 'inc-a',
      state: 'starting',
      lastEventSeq: 0,
      ownedWork: 'active',
    },
  }
}

/** Creates the pre-identity ledger schema so constructor migrations are exercised. */
function makeLegacyLedgerDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE execution_run (
      run_id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL UNIQUE,
      target_json TEXT NOT NULL,
      config_digest TEXT NOT NULL,
      current_attempt_id TEXT,
      conversation_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE execution_attempt (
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
      created_at TEXT NOT NULL
    );
    INSERT INTO execution_run (
      run_id, ticket_id, assignment_id, target_json, config_digest, created_at
    ) VALUES (
      'legacy-run', 'legacy-ticket', 'legacy-assignment', '${JSON.stringify(target)}', 'legacy-digest', '${now}'
    );
  `)
  return db
}

describe('execution ledger identity persistence', () => {
  it('groups batched run and attempt reads while preserving order and empty Tickets', () => {
    const db = new DatabaseSync(':memory:')
    const ledger = new ExecutionLedgerStore(db)
    const first = makeRun()
    const secondScope = makeScope({ ticketId: 'ticket-b', assignmentId: 'assignment-b' })
    const second = { ...makeRun(secondScope), runId: 'run-b' }
    ledger.saveRun(first)
    ledger.saveRun(second)
    ledger.saveAttempt(makeAttempt(first), startSpec)
    ledger.saveAttempt(makeAttempt(second, second.scope, 'b'), startSpec)

    const runs = ledger.listRunsForTickets(['ticket-b', 'ticket-a', 'ticket-empty', 'ticket-a'])
    const attempts = ledger.listAttemptsForTickets(['ticket-a', 'ticket-b', 'ticket-empty'])
    expect([...runs.keys()]).toEqual(['ticket-b', 'ticket-a', 'ticket-empty'])
    expect(runs.get('ticket-a')?.map(run => run.runId)).toEqual(['run-a'])
    expect(runs.get('ticket-b')?.map(run => run.runId)).toEqual(['run-b'])
    expect(runs.get('ticket-empty')).toEqual([])
    expect(attempts.get('ticket-a')?.map(attempt => attempt.attemptId)).toEqual(['attempt-a'])
    expect(attempts.get('ticket-b')?.map(attempt => attempt.attemptId)).toEqual(['attempt-b'])
    expect(attempts.get('ticket-empty')).toEqual([])
    db.close()
  })

  it('reads workspace history across multiple SQLite parameter batches', () => {
    const db = new DatabaseSync(':memory:')
    const ledger = new ExecutionLedgerStore(db)
    const ticketIds = Array.from({ length: 1001 }, (_, index) => `ticket-${index}`)
    for (const index of [0, 400, 1000]) {
      const scope = makeScope({ ticketId: ticketIds[index]!, assignmentId: `assignment-${index}` })
      const run: ExecutionRun = { ...makeRun(scope), runId: `run-${index}` }
      ledger.saveRun(run)
      ledger.saveAttempt({ ...makeAttempt(run, scope, String(index)), attemptNumber: index + 1, fence: index + 1 }, startSpec)
    }

    const runs = ledger.listRunsForTickets(ticketIds)
    const attempts = ledger.listAttemptsForTickets(ticketIds)

    expect(runs.size).toBe(ticketIds.length)
    expect(attempts.size).toBe(ticketIds.length)
    for (const index of [0, 400, 1000]) {
      expect(runs.get(ticketIds[index]!)?.[0]?.runId).toBe(`run-${index}`)
      expect(attempts.get(ticketIds[index]!)?.[0]?.attemptId).toBe(`attempt-${index}`)
    }
    db.close()
  })

  it('round-trips profile, controller, and node identities for runs and attempts', () => {
    const db = new DatabaseSync(':memory:')
    const ledger = new ExecutionLedgerStore(db)
    const scope = makeScope()
    const run = makeRun(scope)
    ledger.saveRun(run)
    expect(ledger.getRun(run.runId)?.scope).toEqual(scope)

    const attempt = makeAttempt(run)
    ledger.saveAttempt(attempt, startSpec)
    const saved = ledger.getAttempt(attempt.attemptId)
    expect(saved?.scope).toEqual(scope)
    expect(saved?.observation.ref).toEqual({ ...attempt.observation.ref, scope })
    db.close()
  })

  it('preserves a legitimate default Profile on a newly saved local scope', () => {
    const db = new DatabaseSync(':memory:')
    const ledger = new ExecutionLedgerStore(db)
    const localTarget = { ...target, id: 'local-codex', placement: 'local' as const, nodeId: 'self' }
    const scope = makeScope({ profileId: 'default', controllerId: undefined, nodeId: 'self' })
    const run: ExecutionRun = { ...makeRun(scope), target: localTarget }

    ledger.saveRun(run)

    expect(ledger.getRun(run.runId)?.scope).toEqual(scope)
    db.close()
  })

  it('keeps identities unknown when migrating a schema that did not persist them', () => {
    const db = makeLegacyLedgerDb()
    const ledger = new ExecutionLedgerStore(db)

    const migrated = ledger.getRun('legacy-run')
    expect(migrated?.scope).toEqual({
      profileId: '',
      ticketId: 'legacy-ticket',
      assignmentId: 'legacy-assignment',
    })
    // The target can name a node, but it is not proof of which host owned an old Run.
    expect(migrated?.target.nodeId).toBe('node-a')
    expect(migrated?.scope.nodeId).toBeUndefined()

    const attemptScope = makeScope({ ticketId: 'legacy-ticket', assignmentId: 'legacy-assignment' })
    const attempt = makeAttempt(migrated!, attemptScope)
    expect(() => ledger.saveAttempt(attempt, startSpec)).toThrow('ATTEMPT_SCOPE_IDENTITY_UNKNOWN')
    db.close()
  })

  it('does not upgrade an unknown legacy Run when recording a cancel tombstone', () => {
    const db = makeLegacyLedgerDb()
    const ledger = new ExecutionLedgerStore(db)
    const ref: AttemptRef = {
      scope: makeScope({ ticketId: 'legacy-ticket', assignmentId: 'legacy-assignment' }),
      runId: 'legacy-run',
      attemptId: 'legacy-attempt',
      attemptNumber: 1,
      fence: 1,
    }

    ledger.markAttemptCancelled(ref, 'cancel before start')

    const tombstone = ledger.getAttempt(ref.attemptId)
    expect(tombstone?.cancelled).toBe(true)
    expect(tombstone?.scope).toEqual({
      profileId: '',
      ticketId: 'legacy-ticket',
      assignmentId: 'legacy-assignment',
    })
    expect(tombstone?.observation.ref.scope).toEqual(tombstone?.scope)
    db.close()
  })

  it('rejects an Attempt whose identity conflicts with the persisted Run', () => {
    const db = new DatabaseSync(':memory:')
    const ledger = new ExecutionLedgerStore(db)
    const run = makeRun()
    ledger.saveRun(run)
    const attempt = makeAttempt(run, makeScope({ controllerId: 'other-controller' }))

    expect(() => ledger.saveAttempt(attempt, startSpec)).toThrow('ATTEMPT_SCOPE_IDENTITY_MISMATCH')
    db.close()
  })
})
