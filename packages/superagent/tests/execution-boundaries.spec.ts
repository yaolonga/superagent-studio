import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ticket, Trigger } from '@superagent-studio/core'
import { DshExecutor, type ExecutorHost } from '../src/executor/dsh.ts'
import { executionMatchesDeployment, executionRepository } from '../src/execution/application/repository-origin.ts'
import { ensureWorkspace } from '../src/executor/workspace.ts'

const github = { provider: 'github' as const, repository: 'old/repo' }
const gitea = { provider: 'gitea' as const, repository: 'new/repo', gitea: { baseUrl: 'https://git.example/code' } }
const trigger = (source: string): Trigger => ({
  id: 'request', source, threads: [{ source, id: '1' }], actor: { source, id: 'alice' }, human: true,
  at: '2026-12-04T00:00:00Z', text: 'Fix it', meta: {},
  ...(source === 'github' ? { url: 'https://github.com/old/repo/issues/1' } : {}),
})
const ticket = (source = 'github'): Ticket => ({
  id: 'ticket', title: 'Fix', decisionId: 'decision',
  mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'listed' }, actor: { source, id: 'alice' }, scope: '' },
  channels: [], origin: { triggerId: 'request', triggerIds: ['request'] },
  createdAt: '2026-12-04T00:00:00Z', updatedAt: '2026-12-04T00:00:00Z', inputs: [], undelivered: [],
  assignments: [{ id: 'assignment', state: 'pending', createdAt: '2026-12-04T00:00:00Z' }],
  execution: { name: 'fix-ticket', directory: 'unused', assignment: '', repositoryOrigin: executionRepository(github) },
})
function harness(stored: Ticket, source = 'github') {
  const handlers = new Map<string, (payload: any) => Promise<void>>()
  const engine = { assignmentStarted: vi.fn(), assignmentInterrupted: vi.fn(), inputsDelivered: vi.fn(), deliveryFailed: vi.fn(), report: vi.fn() }
  const host = {
    context: { agents: { get: vi.fn() } }, engine,
    store: { tickets: { open: () => [stored], get: () => stored }, triggers: { get: () => trigger(source) }, settings: () => ({ executor: { maxWorkers: 1 } }) },
    effects: { enqueue: vi.fn(), handle: (kind: string, handler: (payload: any) => Promise<void>) => handlers.set(kind, handler) },
    health: { get: () => undefined, set: vi.fn() }, machine: { stateDir: 'unused' }, deployment: gitea,
    lifetime: new AbortController().signal, sessions: { ensure: vi.fn(), prompt: vi.fn() }, closing: () => false, paused: () => false,
    environment: () => [], sourceLink: vi.fn(), repliedTo: vi.fn(),
  } as unknown as ExecutorHost
  return { host, handlers, executor: new DshExecutor(host) }
}

describe('frozen execution repository', () => {
  it('binds IM executions to the repository rather than their receiving source', () => {
    const stored = ticket('feishu')
    expect(executionMatchesDeployment(stored, trigger('feishu'), github)).toBe(true)
    expect(executionMatchesDeployment(stored, trigger('feishu'), gitea)).toBe(false)
    delete stored.execution!.repositoryOrigin
    expect(executionMatchesDeployment(stored, trigger('feishu'), github)).toBe(false)
    stored.execution!.repositoryOrigin = null
    expect(executionMatchesDeployment(stored, trigger('feishu'), github)).toBe(false)
  })
  it('rejects an old IM workspace at the final launch boundary', async () => {
    const { host, handlers } = harness(ticket('feishu'), 'feishu')
    await handlers.get('launch')!({ ticketId: 'ticket', assignmentId: 'assignment' })
    expect(host.sessions.ensure).not.toHaveBeenCalled()
    expect(host.sessions.prompt).not.toHaveBeenCalled()
    expect(host.health.set).toHaveBeenCalledWith(expect.objectContaining({ state: 'error', detail: expect.stringContaining('repository is unknown or differs') }))
  })
  it('does not deliver queued messages to a running old-repository worker', async () => {
    const stored = ticket()
    stored.assignments[0]!.state = 'running'
    stored.inputs = [{ id: 'input', kind: 'text', text: 'Continue old task', at: stored.updatedAt }]
    stored.undelivered = ['input']
    const { host, handlers } = harness(stored)
    await handlers.get('delivery')!({ ticketId: 'ticket' })
    expect(host.sessions.ensure).not.toHaveBeenCalled()
    expect(host.sessions.prompt).not.toHaveBeenCalled()
    expect(host.engine.inputsDelivered).not.toHaveBeenCalled()
  })
  it('keeps an embedded worker follow-up pending when its required file cannot be resolved', async () => {
    const stored = ticket('feishu')
    stored.assignments[0]!.state = 'running'
    stored.inputs = [{ id: 'input', kind: 'trigger', triggerId: 'request', human: true, at: stored.updatedAt }]
    stored.undelivered = ['input']
    stored.execution!.repositoryOrigin = executionRepository(gitea)
    const { host, handlers } = harness(stored, 'feishu')
    Object.assign(host, { resolveAttachments: async () => { throw new Error('private response') } })
    vi.mocked(host.context.agents.get).mockReturnValue({ status: 'running' } as never)
    await handlers.get('delivery')!({ ticketId: stored.id })
    expect(host.sessions.prompt).not.toHaveBeenCalled()
    expect(host.engine.inputsDelivered).not.toHaveBeenCalled()
    expect(host.engine.deliveryFailed).toHaveBeenCalledWith(stored.id, 'assignment', expect.stringContaining('必需附件'))
  })
  it('does not route interrupted mismatched assignments back into delivery', () => {
    const stored = ticket()
    stored.assignments[0]!.state = 'running'
    stored.assignments[0]!.report = { state: 'waiting', summary: 'Waiting', at: stored.updatedAt }
    const { executor, host } = harness(stored)
    executor.resume()
    expect(host.engine.assignmentInterrupted).not.toHaveBeenCalled()
  })
})

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
describe('existing workspace validation', () => {
  it('cannot bypass a rejected local credential helper by retrying an existing directory', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-boundary-'))
    directories.push(directory)
    const spawn = vi.fn(() => ({ done: Promise.resolve({ exitCode: 0 }), collected: {
      stdout: { readFrom: () => ({ text: 'local\0credential.helper\n!unsafe-helper\0' }) },
      stderr: { readFrom: () => ({ text: '' }) },
    } }))
    const stored = ticket()
    stored.execution!.directory = directory
    const host = { context: { subprocess: { spawn } }, lifetime: new AbortController().signal } as unknown as ExecutorHost
    await expect(ensureWorkspace(host, stored)).rejects.toThrow('sets credential.helper')
    await expect(ensureWorkspace(host, stored)).rejects.toThrow('sets credential.helper')
    expect(spawn).toHaveBeenCalledTimes(2)
  })
  it('validates safe existing directories every time, without rerunning prepare', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-safe-'))
    directories.push(directory)
    const spawn = vi.fn(() => ({ done: Promise.resolve({ exitCode: 1 }), collected: {
      stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) },
    } }))
    const stored = ticket()
    stored.execution!.directory = directory
    const host = { context: { subprocess: { spawn } }, lifetime: new AbortController().signal } as unknown as ExecutorHost
    await ensureWorkspace(host, stored)
    await ensureWorkspace(host, stored)
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(spawn.mock.calls.every(call => (call as unknown as [{ argv: string[] }])[0].argv[0] === 'git')).toBe(true)
  })
})
