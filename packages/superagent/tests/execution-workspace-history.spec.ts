import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authorizeRuntimeExecutionGateway } from '../src/app/remote-execution-authorization.ts'
import { workspacesView } from '../src/app/views/workspaces.ts'
import type { Ticket } from '@superagent-studio/core'
import { projectRemoteEvents } from '../src/execution/application/hosted/observations.ts'
import type { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
import type { AttemptObservation, AttemptRef, ExecutionGateway, ExecutionTarget, StartSpec } from '@superagent-studio/contracts/hosted'
import { cliCapabilities } from './fixtures/provider-probe.ts'

const owner = { controllerId: 'controller-a', profileId: 'project-a' }
const localPath = '/controller/work/task'
const remotePath = 'D:\\host\\work\\task'
const at = '2026-12-15T00:00:00.000Z'

let store: Store
let directory: string
let ledger: ExecutionLedgerStore
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'workspace-view-'))
  store = new Store(join(directory, 'store.sqlite'))
  ledger = store.execution
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

function saveAttempt(number: number, options: { nodeId?: string; providerId?: string; directory?: string; missingOwner?: boolean } = {}) {
  const { nodeId = 'win-01', providerId = 'codex', directory, missingOwner } = options
  const target: ExecutionTarget = {
    id: `target-${number}`, nodeId, providerId, runtimeId: providerId, configRevision: '1',
    placement: nodeId === 'self' ? 'local' : 'remote',
  }
  const createdAt = new Date(Date.parse(at) + number * 1000).toISOString()
  const scope = { ...owner, ticketId: 'task', assignmentId: `assignment-${number}`, nodeId,
    ...(missingOwner ? { controllerId: undefined } : {}) }
  const ref: AttemptRef = { scope, runId: `run-${number}`, attemptId: `attempt-${number}`, attemptNumber: number, fence: number }
  ledger.saveRun({ runId: ref.runId, scope, target, createdAt, configDigest: '1' })
  const spec: StartSpec = {
    target, effectiveConfigDigest: '1',
    // The dispatching controller cannot know the final worktree location on the execution node.
    workspace: { nodeId, workspaceId: 'task', directory: localPath, repository: null, verifiedAt: createdAt },
    brief: { title: 'Task', assignment: 'Update layout', acceptanceCriteria: [], skills: [],
      mandate: { digest: '1', policyVersion: '1', strength: 'explicit', scope: 'repo' },
      prompt: { revision: '1', digest: '1', content: [] } },
    requirements: { inputMode: 'next-turn', resume: 'none', requireConsumedEvidence: false,
      requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: false },
    negotiated: cliCapabilities(providerId)!, tools: { bindingId: 'tools', toolNames: [], schemaRevision: '1' },
    budget: { maxTurnMs: 1000 }, continuity: { kind: 'new', conversationKey: ref.attemptId },
  }
  const observation: AttemptObservation = { ref, nodeIncarnation: 'host', state: 'running', lastEventSeq: 0,
    ownedWork: 'active', ...(directory ? { workspaceDirectory: directory } : {}) }
  ledger.saveAttempt({ ...ref, nodeIncarnation: target.placement, createdAt, adapterVersion: '1', observation }, spec)
  return ref
}

describe('remote workspace history', () => {
  it('reads the workspace summary without materializing full ticket history or execution specs', () => {
    saveAttempt(1, { directory: remotePath })
    const ticket: Ticket = {
      id: 'task', title: 'Task', decisionId: 'decision', createdAt: at, updatedAt: at, channels: [],
      origin: { triggerId: 'origin', triggerIds: ['origin'] }, inputs: [], undelivered: [],
      mandate: { scope: 'repo', strength: 'explicit', policyVersion: '1', actor: { source: 'dingtalk', id: 'user' },
        basis: { via: 'addressed', sender: 'user', addressed: 'mention' } },
      assignments: [{ id: 'assignment-1', state: 'running', createdAt: at, startedAt: at }],
      execution: { name: 'task', assignment: 'Update layout', directory: localPath },
    }
    store.tickets.save(ticket)
    const all = vi.spyOn(store.tickets, 'list')
    const runs = vi.spyOn(ledger, 'listRunsForTickets')
    const attempts = vi.spyOn(ledger, 'listAttemptsForTickets')
    const runByTicket = vi.spyOn(ledger, 'listRunsForTicket')
    const attemptsByTicket = vi.spyOn(ledger, 'listAttemptsForTicket')

    const view = workspacesView(store, () => '')

    expect(view.items).toHaveLength(1)
    expect(view.items[0]?.directory).toBe(remotePath)
    expect(all).not.toHaveBeenCalled()
    expect(runs).not.toHaveBeenCalled()
    expect(attempts).not.toHaveBeenCalled()
    expect(runByTicket).not.toHaveBeenCalled()
    expect(attemptsByTicket).not.toHaveBeenCalled()
  })

  it('allows the original profile to read a stopped attempt after cancellation but rejects other or missing owners before RPC', async () => {
    const ref = saveAttempt(1, { directory: remotePath })
    ledger.markAttemptCancelled(ref, 'Cancelled all active workers')
    ledger.updateAttemptObservation(ref.attemptId, { ref, nodeIncarnation: 'host', state: 'terminal',
      ownedWork: 'confirmed-stopped', lastEventSeq: 5, exit: { kind: 'cancelled', at } })
    const saved = ledger.getAttempt(ref.attemptId)!
    expect(saved).toMatchObject({ scope: ref.scope, cancelled: true, observation: { state: 'terminal', workspaceDirectory: remotePath } })
    const unowned = saveAttempt(2, { missingOwner: true })
    const history = { entries: [{ id: 'message-1', at, role: 'assistant' as const, text: 'Updated layout' }] }
    const gateway: ExecutionGateway = {
      dispatch: vi.fn(), inspect: vi.fn(), reconcile: vi.fn(), readEvents: vi.fn(),
      readTranscript: vi.fn(async () => history),
    }
    const authorized = authorizeRuntimeExecutionGateway({ gateway, ledger, ...owner })
    const other = authorizeRuntimeExecutionGateway({ gateway, ledger, ...owner, profileId: 'project-b' })
    await expect(other.readTranscript(ref)).rejects.toThrow('PROFILE_NOT_AUTHORIZED')
    await expect(authorized.readTranscript(unowned)).rejects.toThrow('OWNERSHIP_NOT_FOUND')
    expect(gateway.readTranscript).not.toHaveBeenCalled()
    await expect(authorized.readTranscript(ref, 'before-5')).resolves.toEqual(history)
    expect(gateway.readTranscript).toHaveBeenCalledExactlyOnceWith(ref, 'before-5')
  })

  it.each(['Cancelled all active workers', 'dsh-superagent stopped', 'SuperAgent Studio stopped', 'AgentHost stopped'])(
    'keeps attempt locations and classifies confirmed versus unconfirmed shutdowns: %s', (message) => {
    const attempts = [saveAttempt(1, { nodeId: 'self', providerId: 'claude-code' }),
      saveAttempt(2, { directory: remotePath }), saveAttempt(3, { nodeId: 'win-02' })]
    for (const ref of attempts.slice(1)) {
      const observation = ledger.getAttempt(ref.attemptId)!.observation
      ledger.updateAttemptObservation(ref.attemptId, {
        ...observation, state: 'terminal', ownedWork: ref.attemptNumber === 3 ? 'confirmed-stopped' : 'unknown',
        exit: { kind: 'cancelled', at, error: { code: 'CANCELLED', message, phase: 'stop', retryable: false } },
      })
    }
    const ticket: Ticket = {
      id: 'task', title: 'Task', decisionId: 'decision', createdAt: at, updatedAt: at, channels: [],
      origin: { triggerId: 'origin', triggerIds: ['origin'] }, inputs: [], undelivered: [],
      mandate: { scope: 'repo', strength: 'explicit', policyVersion: '1', actor: { source: 'dingtalk', id: 'user' },
        basis: { via: 'addressed', sender: 'user', addressed: 'mention' } },
      assignments: attempts.map(({ scope }) => ({ id: scope.assignmentId, state: 'ended', createdAt: at })),
      execution: { name: 'task', assignment: 'Update layout', directory: localPath },
      ended: { outcome: 'merged', by: 'executor', at },
    }
    store.tickets.save(ticket)
    const summary = workspacesView(store, () => '').items[0]!
    expect(summary.sessionCount).toBe(3)
    expect(summary.sessions.map(s => s.id)).toEqual(['attempt-3'])
    const linked = workspacesView(store, () => '', { ticketId: 'task', attemptId: 'attempt-1' })
    expect(linked.items[0]?.sessions.map(s => s.id)).toEqual(['attempt-3', 'attempt-1'])
    const view = workspacesView(store, () => '', { expanded: 'task' })
    const remote = { kind: 'hosted-agent', providerId: 'codex', placement: 'remote' }
    expect(view.items[0]).toMatchObject({
      directory: '', nodeId: 'win-02', executor: remote,
      sessions: [
        { id: 'attempt-3', hostStop: 'confirmed', location: { directory: '', nodeId: 'win-02', executor: remote } },
        { id: 'attempt-2', hostStop: 'unconfirmed', location: { directory: remotePath, nodeId: 'win-01', executor: remote } },
        { id: 'attempt-1', location: { directory: localPath,
          executor: { kind: 'hosted-agent', providerId: 'claude-code', placement: 'local' } } },
      ],
    })
    const ref = attempts[2]!
    const observation = ledger.getAttempt(ref.attemptId)!.observation
    ledger.updateAttemptObservation(ref.attemptId, { ...observation,
      exit: { kind: 'failure', at, error: { code: 'PROCESS_FAILED', message, phase: 'stop', retryable: false } },
    })
    expect(workspacesView(store, () => '').items[0]?.sessions[0]).toMatchObject({ exitReason: message })
    expect(workspacesView(store, () => '').items[0]?.sessions[0]?.hostStop).toBeUndefined()
  })

  it('retains a directory first reported in the same event page as subsequent status and terminal observations', () => {
    const ref = saveAttempt(1)
    const first = ledger.getAttempt(ref.attemptId)!.observation
    ledger.appendEvent(ref, 'prepared', { kind: 'attempt.status', observation: { ...first, workspaceDirectory: remotePath } })
    ledger.appendEvent(ref, 'running', { kind: 'attempt.status', observation: first })
    ledger.appendEvent(ref, 'stopped', { kind: 'attempt.terminal', observation: {
      ...first, state: 'terminal', ownedWork: 'confirmed-stopped', exit: { kind: 'success', at },
    } })
    const { events } = ledger.readEvents(ref, 0, 100)
    expect(projectRemoteEvents(first, events)).toMatchObject({
      workspaceDirectory: remotePath, state: 'terminal', ownedWork: 'confirmed-stopped', lastEventSeq: 3,
    })
  })
})
