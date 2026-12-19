import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lockSync } from 'proper-lockfile'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DefaultAgentRegistry } from '../src/execution/agent-host/agent-registry.ts'
import { AgentHost } from '../src/execution/agent-host/host.ts'
import { ExecutionLedgerStore } from '../src/execution/application/ledger.ts'
import type { AttemptRef, ExecutionCommand, StartSpec } from '../src/execution/contracts/hosted.ts'
import { CODEX_CAPABILITIES } from '../src/execution/providers/codex/adapter.ts'
import { runAgentHostCommand } from '../src/execution/remote/management/commands.ts'
import { writeAgentHostConfig } from '../src/execution/remote/management/config.ts'
import { registerAgentHostProcess } from '../src/execution/remote/management/process-control.ts'
import { lockAgentHostState } from '../src/execution/remote/management/state-lock.ts'
import { remoteWorkspaceDirectory } from '../src/execution/remote/workspace/git-worktree.ts'

const cleanups: Array<() => void> = []
const evidence = '已核查执行机进程树和工作目录，无残留写入进程。'
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function fixture(mode: 'remote' | 'local' = 'remote', interrupted = false) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-stop-resolution-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const config = join(dir, 'node.json')
  const remote = mode === 'remote'
  const nodeId = remote ? 'node-a' : 'self'
  if (remote) writeAgentHostConfig({ nodeId, stateDir: dir, servers: [{ url: 'ws://host.test', token: 'secret-token' }] }, config)
  const db = new DatabaseSync(join(dir, remote ? 'agent-host.sqlite' : 'orchestrator.sqlite'))
  cleanups.push(() => db.close())
  const ledger = new ExecutionLedgerStore(db)
  const ref: AttemptRef = { runId: 'run-1', attemptId: 'att-1', attemptNumber: 2, fence: 3,
    scope: { controllerId: 'controller-a', profileId: 'profile-a', nodeId, ticketId: 'ticket-a', assignmentId: 'assignment-a' } }
  const control = join(dir, 'control', 'my-worktree')
  const workspace = remote ? remoteWorkspaceDirectory(dir, ref, control) : control
  mkdirSync(control, { recursive: true })
  if (!interrupted) mkdirSync(workspace, { recursive: true })
  const createdAt = new Date().toISOString()
  const spec: StartSpec = {
    target: { id: 'codex', placement: mode, nodeId, providerId: 'codex', runtimeId: 'codex', configRevision: '1' },
    workspace: { nodeId: 'self', workspaceId: control, directory: interrupted ? control : workspace, repository: null, verifiedAt: createdAt },
    runtimeOptions: { private: 'private-options' }, effectiveConfigDigest: '1',
    brief: { title: 'task', assignment: 'test', acceptanceCriteria: [], skills: [],
      mandate: { digest: 'd', policyVersion: '1', strength: 'explicit', scope: 'repo' },
      prompt: { revision: '1', digest: 'p', content: [] } },
    requirements: { inputMode: 'next-turn', resume: 'native-session', requireConsumedEvidence: false,
      requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: false },
    negotiated: CODEX_CAPABILITIES, tools: { bindingId: 'binding', toolNames: [], schemaRevision: '1' },
    budget: { maxTurnMs: 0 }, continuity: { kind: 'new', conversationKey: 'conversation' },
  }
  if (!remote) ledger.saveRun({ runId: ref.runId, scope: ref.scope, target: spec.target, createdAt, configDigest: '1' })
  const attempt = {
    ...ref, nodeIncarnation: 'old-instance', adapterVersion: interrupted ? 'interrupted' : '1', createdAt,
    observation: { ref, nodeIncarnation: 'old-instance', state: 'terminal' as const, ownedWork: 'unknown' as const, lastEventSeq: 0,
      ...(remote && !interrupted ? { workspaceDirectory: workspace } : {}) },
  }
  ledger.saveAttempt(attempt, spec)
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const args = remote ? ['--config', config] : ['--local-state-dir', dir]
  const cli = async (...argv: string[]) => {
    await runAgentHostCommand(argv, 'test', vi.fn(), vi.fn())
    return JSON.parse(log.mock.calls.at(-1)?.[0])
  }
  const check = ['--attempt', ref.attemptId, '--ticket', ref.scope.ticketId, '--fence', String(ref.fence), '--workspace', workspace, '--evidence', evidence]
  const list = () => cli('unconfirmed', ...args)
  const confirm = (...options: string[]) => cli('confirm-stopped', ...args, ...(options.length ? options : check))
  return { dir, config, ledger, ref, workspace, control, attempt, spec, args, check, cli, list, confirm, log }
}

describe('本机核验未确认停止的执行任务', () => {
  it.each(['remote', 'local'] as const)('%s 核验精确到单次执行，保留失败与审计，拒绝二次确认', async mode => {
    const { list, confirm, ledger, ref, workspace, log } = fixture(mode)
    expect(await list()).toEqual([expect.objectContaining({ ...ref.scope, fence: ref.fence, attemptId: ref.attemptId, workspace })])
    expect(await confirm()).toMatchObject({ attemptId: ref.attemptId, fence: ref.fence, ownedWork: 'confirmed-stopped' })
    const audit = ledger.getStopResolution(ref.attemptId)
    expect(audit).toMatchObject({ operator: userInfo().username, evidence, at: expect.any(String) })
    expect(ledger.getAttempt(ref.attemptId)).toMatchObject({ cancelled: true, observation: { state: 'terminal', ownedWork: 'confirmed-stopped',
      exit: { kind: 'failure', error: { code: 'STOP_MANUALLY_CONFIRMED' } } } })
    expect(await list()).toEqual([])
    await expect(confirm()).rejects.toThrow(/重复核验/)
    expect(ledger.getStopResolution(ref.attemptId)).toEqual(audit)
    const publicData = JSON.stringify({ calls: log.mock.calls, events: ledger.readAllEvents(ref) })
    expect(publicData).not.toContain(evidence)
    expect(publicData).not.toMatch(/"operator"|secret-token|private-options/)
  })

  it('本机确认保留原始取消、命令回执和事件历史，重启后不重放命令或恢复旧会话', async () => {
    const { ledger, attempt, ref, spec, confirm, dir } = fixture('local')
    const conversation = { key: 'conversation', nodeId: 'self', providerId: 'codex', runtimeId: 'codex',
      continuity: 'native-session' as const, nativeThreadId: 'thread-before-stop' }
    const previous = { ...attempt.observation, state: 'running' as const, conversation }
    ledger.updateAttemptObservation(ref.attemptId, previous)
    // A crash can leave the observation cursor behind the event log.
    const history = ledger.appendEvent(ref, 'original-start', { kind: 'attempt.started', conversation })
    const base = { version: 1 as const, ref, issuedAt: attempt.createdAt }
    const turn = { id: 'turn-1', mode: 'next-turn' as const, inputs: [], providedThroughSeq: 0 }
    const reason = 'operator cancelled before restart'
    const commands: ExecutionCommand[] = [
      { ...base, commandId: 'start', ordinal: 1, kind: 'start', spec, initialTurn: turn },
      { ...base, commandId: 'submit', ordinal: 2, kind: 'submit', turn: { ...turn, id: 'turn-2' } },
      { ...base, commandId: 'cancel', ordinal: 3, kind: 'cancel', reason, deadline: attempt.createdAt },
    ]
    const receipts = commands.map(cmd => ledger.recordCommand(cmd, `digest-${cmd.commandId}`).receipt)
    ledger.markCommandExecuting('submit')
    ledger.markCommandUnknown('start')
    expect(commands.map(cmd => ledger.getCommandRecord(cmd.commandId)?.status)).toEqual(['unknown', 'executing', 'accepted'])
    await confirm()
    const audit = ledger.getStopResolution(ref.attemptId)
    expect(audit).toMatchObject({ operator: userInfo().username, evidence, at: expect.any(String) })
    await expect(confirm()).rejects.toThrow(/重复核验/)

    const reopened = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
    cleanups.push(() => reopened.close())
    const restored = new ExecutionLedgerStore(reopened)
    expect(restored.getStopResolution(ref.attemptId)).toEqual(audit)
    const saved = reopened.prepare(`SELECT cancel_reason, previous_observation_json FROM execution_attempt
      JOIN execution_stop_resolution USING (attempt_id) WHERE attempt_id = ?`).get(ref.attemptId)
    expect(saved?.cancel_reason).toBe(reason)
    expect(JSON.parse(String(saved?.previous_observation_json))).toEqual(previous)
    for (const [index, command] of commands.entries()) {
      const record = restored.getCommandRecord(command.commandId)!
      expect(record).toMatchObject({ status: 'failed', error: { code: 'STOP_MANUALLY_CONFIRMED' } })
      expect(record.command).toEqual(command)
      expect(record.receipt).toEqual(receipts[index])
      expect(restored.markCommandExecuting(command.commandId)).toBe(false)
    }
    const host = new AgentHost({ nodeId: 'self', nodeIncarnation: 'restarted', ledger: restored,
      registry: new DefaultAgentRegistry(), toolService: { invoke: vi.fn(), revokeAttempt: vi.fn() },
      resolveRuntime: () => undefined, resolveBinding: () => undefined })
    try {
      expect(await host.recoverCommands()).toEqual([])
      const { disposition, observation } = await host.reconcile(ref)
      expect(disposition).toBe('terminal')
      expect(observation).toMatchObject({ state: 'terminal', ownedWork: 'confirmed-stopped', conversation,
        lastEventSeq: history.seq + 1, exit: { kind: 'failure', error: { code: 'STOP_MANUALLY_CONFIRMED' } } })
      expect(restored.readAllEvents(ref)).toEqual([history, expect.objectContaining({
        seq: history.seq + 1, payload: { kind: 'attempt.terminal', observation },
      })])
    } finally { await host.shutdown() }
  })

  it('核对 AgentHost 进程登记和同一目录的其他配置锁', async () => {
    const { list, confirm, dir, config } = fixture()
    const registration = await registerAgentHostProcess(config)
    try { await expect(confirm()).rejects.toThrow(/先停止/) } finally { registration.release() }
    const release = lockAgentHostState(dir)
    try {
      await expect(list()).rejects.toThrow(/状态目录正在使用/)
      await expect(confirm()).rejects.toThrow(/状态目录正在使用/)
    } finally { release() }
    expect(await list()).toHaveLength(1)
  })

  it('本机插件运行期间不能核验，停机后仍拒绝控制面的远程任务', async () => {
    const { list, confirm, dir, ledger, attempt, spec, ref } = fixture('local')
    const release = lockSync(dir, { stale: 30_000 })
    try { await expect(confirm()).rejects.toThrow(/停止.*SuperAgent/) } finally { release() }
    const remote = { ...ref, runId: 'run-remote', attemptId: 'att-remote', scope: { ...ref.scope, assignmentId: 'asg-remote', nodeId: 'node-b' } }
    const target = { ...spec.target, placement: 'remote' as const, nodeId: 'node-b' }
    ledger.saveRun({ runId: remote.runId, scope: remote.scope, target, createdAt: attempt.createdAt, configDigest: '1' })
    ledger.saveAttempt({ ...attempt, ...remote, nodeIncarnation: 'remote', observation: { ...attempt.observation, ref: remote } }, { ...spec, target })
    expect((await list()).map((row: AttemptRef) => row.attemptId)).toEqual([ref.attemptId])
    await expect(confirm('--attempt', remote.attemptId, '--fence', String(remote.fence), '--ticket', remote.scope.ticketId,
      '--workspace', spec.workspace.directory, '--evidence', evidence)).rejects.toThrow(/执行模式/)
    expect(ledger.getAttempt(remote.attemptId)?.observation.ownedWork).toBe('unknown')
  })

  it('不显示或核验其他节点的任务，拒绝改换工单、fence 或实际工作区', async () => {
    const { list, confirm, check, dir, config, ledger, ref, control } = fixture()
    for (const [key, badValue] of [['--ticket', 'ticket-b'], ['--attempt', 'att-other'], ['--fence', '4'], ['--workspace', control]] as const) {
      await expect(confirm(...check.with(check.indexOf(key) + 1, badValue))).rejects.toThrow(/工作区|未核验/)
    }
    writeAgentHostConfig({ nodeId: 'node-b', stateDir: dir, servers: [] }, config)
    expect(await list()).toEqual([])
    await expect(confirm()).rejects.toThrow(/节点/)
    expect(ledger.getStopResolution(ref.attemptId)).toBeUndefined()
  })

  it('准备期间中断时只接受原控制面、Profile 和工单的真实本机目录', async () => {
    const { list, confirm, dir, control, workspace, ref, check } = fixture('remote', true)
    const other = { ...ref, scope: { ...ref.scope, controllerId: 'controller-b' } }
    mkdirSync(remoteWorkspaceDirectory(dir, other, control), { recursive: true })
    expect((await list())[0].workspace).toBeNull()
    await expect(confirm(...check.with(check.indexOf('--workspace') + 1, control))).rejects.toThrow(/工作区/)
    expect(existsSync(workspace)).toBe(false)
    mkdirSync(workspace, { recursive: true })
    expect((await list())[0].workspace).toBe(workspace)
    expect(await confirm()).toMatchObject({ ownedWork: 'confirmed-stopped' })
  })

  it('工作目录被替换为其他目录的链接时拒绝核验', async () => {
    const { list, confirm, control, workspace } = fixture('remote', true)
    mkdirSync(dirname(workspace), { recursive: true })
    symlinkSync(control, workspace, 'junction')
    expect((await list())[0].workspace).toBeNull()
    await expect(confirm()).rejects.toThrow(/工作区/)
  })

  it('不接受仍在执行的任务、参数缺失、重复、模式冲突、空白或过长证据', async () => {
    const { cli, list, confirm, check, args, dir, ledger, ref, attempt } = fixture()
    await expect(cli('unconfirmed')).rejects.toThrow(/--config/)
    await expect(cli('unconfirmed', ...args, '--local-state-dir', dir)).rejects.toThrow(/同时/)
    await expect(confirm(...check, '--ticket', 'other')).rejects.toThrow(/重复/)
    await expect(confirm(...check.slice(0, -2))).rejects.toThrow(/--evidence/)
    for (const bad of ['   ', 'x'.repeat(1001)]) await expect(confirm(...check.with(-1, bad))).rejects.toThrow()
    for (const bad of ['0', '3e0', '3.0', '9007199254740992']) {
      await expect(confirm(...check.with(check.indexOf('--fence') + 1, bad))).rejects.toThrow(/正整数/)
    }
    ledger.updateAttemptObservation(ref.attemptId, { ...attempt.observation, state: 'running', ownedWork: 'active' })
    expect(await list()).toEqual([])
    await expect(confirm()).rejects.toThrow(/未核验/)
    expect(ledger.getStopResolution(ref.attemptId)).toBeUndefined()
  })

  it('错误配置或状态目录不创建账本、节点身份、配置或工作区', async () => {
    const { cli, dir, config } = fixture()
    const missing = join(dir, 'absent')
    await expect(cli('unconfirmed', '--config', join(missing, 'node.json'))).rejects.toThrow(/配置/)
    await expect(cli('unconfirmed', '--local-state-dir', missing)).rejects.toThrow(/账本/)
    writeFileSync(config, JSON.stringify({ stateDir: missing }))
    await expect(cli('unconfirmed', '--config', config)).rejects.toThrow(/标识/)
    expect(existsSync(missing)).toBe(false)
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ stateDir: missing })
  })
})
