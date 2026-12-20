import { afterEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/app/store.ts'
import { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
import { AgentHost } from '@superagent-studio/agent-host/host'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { CODEX_CAPABILITIES } from '@superagent-studio/agent-host/providers/codex/adapter'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import { startRemoteAgentHost } from '@superagent-studio/agent-host/remote/cli'
import { manageStopResolution } from '@superagent-studio/agent-host/remote/management/stop-resolution'
import { recoverInterruptedAttempts } from '@superagent-studio/agent-host/remote/recover-interrupted'
import { remoteWorkspaceDirectory } from '@superagent-studio/agent-host/remote/workspace/git-worktree'
import type { AgentAdapter, AttemptObservation, ExecutionCommand, InputReceipt, StartSpec } from '@superagent-studio/contracts/hosted'

const createdAt = '2026-01-01T00:00:00.000Z'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

function remoteStart(nodeId = 'node') {
  const ref = {
    scope: { profileId: 'profile', controllerId: 'controller', nodeId, ticketId: 'ticket', assignmentId: 'assignment' },
    runId: 'run', attemptId: 'attempt', attemptNumber: 1, fence: 1,
  }
  const spec: StartSpec = {
    target: { id: 'codex', placement: 'remote', nodeId, providerId: 'codex', runtimeId: 'codex', configRevision: 'r1' },
    effectiveConfigDigest: 'r1',
    workspace: { nodeId: 'node', workspaceId: '/tmp/work', directory: '/tmp/work', repository: null, verifiedAt: createdAt },
    brief: { title: 'task', assignment: 'complete task', acceptanceCriteria: [], mandate: { digest: 'd', policyVersion: '1', strength: 'explicit', scope: 'repo' }, prompt: { revision: '1', digest: 'p', content: [] }, skills: [] },
    requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false, requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: true },
    negotiated: CODEX_CAPABILITIES,
    tools: { bindingId: 'binding', toolNames: [], schemaRevision: '1' },
    budget: { maxTurnMs: 0 },
    continuity: { kind: 'new', conversationKey: 'conversation' },
  }
  const initialTurn = { id: 'turn-1', mode: 'next-turn' as const, inputs: [{ id: 'input-1', ticketSeq: 1, source: 'request' as const, content: [{ kind: 'text' as const, text: 'start' }] }], providedThroughSeq: 1 }
  return { version: 1, commandId: 'start', ordinal: 1, ref, issuedAt: createdAt, kind: 'start', spec, initialTurn } satisfies ExecutionCommand
}

function interrupted(state?: AttemptObservation['state'], nodeId = 'node') {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'standalone-recovery-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(join(dir, 'agent-host.sqlite'))
  cleanups.push(() => db.close())
  const ledger = new ExecutionLedgerStore(db)
  const start = remoteStart(nodeId)
  const { kind, ordinal, ref, spec, initialTurn } = start
  const workspace = remoteWorkspaceDirectory(dir, ref, spec.workspace.workspaceId)
  const receipt = ledger.recordCommand(start, canonicalDigest({ kind, ordinal, ref, spec, initialTurn })).receipt
  const nodeIncarnation = 'old-host'
  if (state) {
    mkdirSync(workspace, { recursive: true })
    const observation: AttemptObservation = { ref, state, nodeIncarnation, lastEventSeq: 1, workspaceDirectory: workspace,
      ownedWork: state === 'idle' || state === 'terminal' ? 'confirmed-stopped' : 'active' }
    ledger.saveAttempt({ ...ref, nodeIncarnation, createdAt, adapterVersion: '1', observation },
      { ...spec, workspace: { ...spec.workspace, directory: workspace } })
    ledger.appendEvent(ref, 'status', { kind: 'attempt.status', observation })
    ledger.settleCommand(start.commandId)
  }
  const submit = { version: 1, commandId: 'submit', ordinal: 2, ref, issuedAt: createdAt, kind: 'submit',
    turn: { ...initialTurn, id: 'turn-2' } } satisfies ExecutionCommand
  const cancel = { version: 1, commandId: 'cancel', ordinal: 3, ref, issuedAt: createdAt, kind: 'cancel',
    reason: 'stop', deadline: createdAt } satisfies ExecutionCommand
  const recover = () => recoverInterruptedAttempts(db, ledger, 'node', 'new-host')
  return { dir, db, ledger, ref, start, receipt, submit, cancel, workspace, recover }
}

it.each(['accepted', 'executing', 'unknown'])('does not replay %s starts interrupted before opening a provider', async status => {
  const { dir, ledger, ref, start, receipt, workspace } = interrupted()
  if (status === 'executing') ledger.markCommandExecuting(start.commandId)
  if (status === 'unknown') ledger.markCommandUnknown(start.commandId)
  // No listeners, Hub, probes or peers. Exercise the real locked startup path on a temporary database.
  const daemon = await startRemoteAgentHost({ nodeId: 'node', stateDir: dir, servers: [] })
  await daemon.stop()
  expect(ledger.getAttempt(ref.attemptId)).toMatchObject({ cancelled: true, observation: {
    state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 1,
    exit: { kind: 'failure', error: { phase: 'recover', retryable: false } },
  } })
  expect(ledger.getAttempt(ref.attemptId)?.observation.workspaceDirectory).toBeUndefined()
  expect(existsSync(workspace)).toBe(false)
  expect(ledger.getCommandRecord(start.commandId)).toMatchObject({ status: 'failed', receipt, command: start })
  const prepareCommand = vi.fn(async (command: ExecutionCommand) => command)
  const host = new AgentHost({ ledger, registry: new DefaultAgentRegistry(), prepareCommand,
    toolService: { invoke: vi.fn(), revokeAttempt: vi.fn() } as never, resolveRuntime: () => undefined, resolveBinding: () => undefined })
  try {
    expect(host.accept(start)).toEqual(receipt)
    expect(prepareCommand).not.toHaveBeenCalled()
    expect((await host.readEvents(ref, 0, 10)).events).toMatchObject([{ seq: 1, payload: { kind: 'attempt.terminal' } }])
  } finally { await host.shutdown() }
})

it.each(['starting', 'running', 'stopping'] as const)('quarantines a %s standalone attempt once and allows offline stop verification', async state => {
  const { dir, ledger, ref, workspace, recover } = interrupted(state)
  recover()
  recover()
  const observation = ledger.getAttempt(ref.attemptId)?.observation
  expect(observation).toMatchObject({ state: 'terminal', ownedWork: 'unknown', workspaceDirectory: workspace, lastEventSeq: 2,
    exit: { kind: 'failure', error: { code: 'COMMAND_INTERRUPTED', retryable: false } } })
  expect(ledger.readEvents(ref, 1, 10).events).toMatchObject([{ seq: 2, payload: { kind: 'attempt.terminal', observation } }])
  const config = join(dir, 'test.json')
  writeFileSync(config, JSON.stringify({ nodeId: 'node', stateDir: dir, servers: [] }))
  expect(await manageStopResolution('unconfirmed', ['--config', config])).toMatchObject([{ attemptId: ref.attemptId, workspace }])
  await manageStopResolution('confirm-stopped', ['--config', config, '--attempt', ref.attemptId, '--ticket', ref.scope.ticketId,
    '--fence', String(ref.fence), '--workspace', workspace, '--evidence', 'No live worker remains in test workspace'])
  recover()
  expect(ledger.getAttempt(ref.attemptId)?.observation).toMatchObject({ ownedWork: 'confirmed-stopped', lastEventSeq: 3 })
})

it.each(['accepted', 'executing', 'unknown'] as const)('distinguishes %s submits from the previous idle turn even with a pending cancel', status => {
  const { ledger, submit, cancel, ref, recover } = interrupted('idle')
  ledger.recordCommand(submit, 'submit-digest')
  if (status === 'executing') ledger.markCommandExecuting(submit.commandId)
  if (status === 'unknown') ledger.markCommandUnknown(submit.commandId)
  ledger.recordCommand(cancel, 'cancel-digest')
  recover()
  expect(ledger.getAttempt(ref.attemptId)?.observation).toMatchObject({ state: 'terminal', lastEventSeq: 2,
    ownedWork: status === 'accepted' ? 'confirmed-stopped' : 'unknown', exit: { kind: 'failure', error: { retryable: false } } })
  expect(ledger.getCommandRecord(submit.commandId)).toMatchObject({ status: 'failed', command: submit })
  expect(ledger.getCommandRecord(cancel.commandId)).toMatchObject({ status: 'failed', command: cancel })
})

it('keeps a proven completed turn idle when the node crashed before command settlement', () => {
  const { ledger, submit, ref, recover } = interrupted('idle')
  ledger.recordCommand(submit, 'submit-digest')
  ledger.markCommandExecuting(submit.commandId)
  ledger.appendEvent(ref, 'ended', { kind: 'turn.ended', turnId: submit.turn.id, status: 'completed' })
  const observation = { ...ledger.getAttempt(ref.attemptId)!.observation, lastEventSeq: 3 }
  ledger.appendEvent(ref, 'idle', { kind: 'attempt.status', observation })
  ledger.updateAttemptObservation(ref.attemptId, observation)
  recover()
  expect(ledger.getCommandRecord(submit.commandId)?.status).toBe('settled')
  expect(ledger.getAttempt(ref.attemptId)).toMatchObject({ cancelled: false, observation })
  expect(ledger.readEvents(ref, 3, 10).events).toEqual([])
})

it('leaves other nodes, controller copies and clean idle or terminal work untouched', () => {
  const other = interrupted('running', 'another-node')
  const controller = interrupted('running')
  const { ref, start } = controller
  controller.ledger.saveRun({ runId: ref.runId, scope: ref.scope, target: start.spec.target, createdAt, configDigest: 'r1' })
  for (const item of [other, controller, interrupted('idle'), interrupted('terminal')]) {
    if (item === other || item === controller) item.ledger.recordCommand(item.submit, 'pending')
    const previous = item.ledger.getAttempt(item.ref.attemptId)
    item.recover()
    expect(item.ledger.getAttempt(item.ref.attemptId)).toEqual(previous)
    if (item === other || item === controller) expect(item.ledger.getCommandRecord('submit')?.status).toBe('accepted')
    expect(item.ledger.readEvents(item.ref, 1, 10).events).toEqual([])
  }
})

it('rolls back command retirement when writing the terminal event fails', () => {
  const { db, ledger, ref, submit, recover } = interrupted('running')
  ledger.recordCommand(submit, 'submit-digest')
  db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON execution_event BEGIN SELECT RAISE(ABORT, 'test write failure'); END")
  expect(recover).toThrow('test write failure')
  expect(ledger.getAttempt(ref.attemptId)).toMatchObject({ cancelled: false, observation: { state: 'running', ownedWork: 'active' } })
  expect(ledger.getCommandRecord('submit')?.status).toBe('accepted')
  db.exec('DROP TRIGGER fail_event')
  recover()
  expect(ledger.getAttempt(ref.attemptId)?.observation).toMatchObject({ state: 'terminal', ownedWork: 'unknown', lastEventSeq: 2 })
})

it('persists a remote submit as active before invoking the provider session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-host-submit-recovery-'))
  const store = new Store(join(dir, 'execution.sqlite'))
  const start = remoteStart()
  const { ref, spec } = start
  const runtime = { id: 'codex', nodeId: 'node', providerId: 'codex', connection: 'exec-jsonl' as const, installationRef: 'fake', configRevision: 'r1', options: {} }
  const submitEntered = Promise.withResolvers<void>()
  const submitResult = Promise.withResolvers<InputReceipt>()
  let submitCount = 0
  const adapter: AgentAdapter = {
    describe: () => ({ id: 'codex', title: 'fake codex', adapterVersion: '1', configSchemaVersion: 1, configSchema: {}, connections: ['exec-jsonl'], capabilities: CODEX_CAPABILITIES }),
    probe: async () => ({ runtimeId: 'codex', state: 'available', adapterVersion: '1', configDigest: 'r1', authentication: 'known-valid', capabilities: CODEX_CAPABILITIES, checkedAt: createdAt }),
    open: async (openSpec, services) => ({
      submit: async turn => {
        submitCount += 1
        if (submitCount === 1) {
          const conversation = { key: 'conversation', providerId: 'codex', nodeId: 'node', runtimeId: 'codex', continuity: 'native-session' as const, nativeThreadId: 'thread' }
          await services.emit({ localEventId: 'thread', payload: { kind: 'attempt.started', conversation } })
          await services.emit({ localEventId: 'first-turn-start', payload: { kind: 'turn.started', turnId: turn.id } })
          await services.emit({ localEventId: 'first-turn-end', payload: { kind: 'turn.ended', turnId: turn.id, status: 'completed' } })
          await services.emit({ localEventId: 'idle', payload: { kind: 'attempt.status', observation: {
            ref: openSpec.ref, nodeIncarnation: 'incarnation-1', state: 'idle', ownedWork: 'confirmed-stopped', lastEventSeq: 0, conversation,
          } } })
          return { turnId: turn.id, inputIds: turn.inputs.map(input => input.id), evidence: 'process-started', at: createdAt }
        }
        submitEntered.resolve()
        return submitResult.promise
      },
      cancel: async () => ({ ref: openSpec.ref, nodeIncarnation: 'incarnation-1', state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 0 }),
      inspect: async (): Promise<AttemptObservation> => ({ ref: openSpec.ref, nodeIncarnation: 'incarnation-1', state: 'running', ownedWork: 'active', lastEventSeq: 0 }),
      close: async () => {},
    }),
  }
  const registry = new DefaultAgentRegistry()
  registry.register(adapter)
  const toolService = { invoke: vi.fn(), revokeAttempt: vi.fn() } as never
  const makeHost = (nodeIncarnation: string) => new AgentHost({
    nodeId: 'node', nodeIncarnation, ledger: store.execution, registry, toolService,
    resolveRuntime: () => runtime,
    resolveBinding: (_attempt, bindingId) => ({ bindingId, toolNames: [], schemaRevision: '1' }),
  })
  const host = makeHost('incarnation-1')
  const restartedHost = makeHost('incarnation-2')
  try {
    store.execution.saveRun({ runId: ref.runId, scope: ref.scope, target: spec.target, createdAt, configDigest: 'r1' })
    await host.dispatch(start)
    const turn = { id: 'turn-2', mode: 'next-turn' as const, inputs: [{ id: 'input-2', ticketSeq: 2, source: 'request' as const, content: [{ kind: 'text' as const, text: 'continue' }] }], providedThroughSeq: 2 }
    const submit: ExecutionCommand = { version: 1, commandId: 'submit', ordinal: 2, ref, issuedAt: createdAt, kind: 'submit', turn }
    host.accept(submit)
    await submitEntered.promise

    expect(store.execution.getAttempt(ref.attemptId)?.observation).toMatchObject({ state: 'starting', ownedWork: 'active' })
    expect((await restartedHost.reconcile(ref)).disposition).toBe('orphaned')
  } finally {
    submitResult.resolve({ turnId: 'turn-2', inputIds: ['input-2'], evidence: 'process-started', at: createdAt })
    await Promise.allSettled([host.shutdown(), restartedHost.shutdown()])
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
