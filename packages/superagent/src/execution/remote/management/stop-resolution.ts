import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { lockSync } from 'proper-lockfile'
import { ExecutionLedgerStore } from '../../application/ledger.ts'
import type { AttemptRef } from '../../contracts/hosted.ts'
import { remoteWorkspaceDirectory } from '../workspace/git-worktree.ts'
import { expandAgentHostPath, resolveConfigPath } from './config.ts'
import { agentHostStatus } from './process-control.ts'
import { lockAgentHostState } from './state-lock.ts'

type Command = 'unconfirmed' | 'confirm-stopped'
interface Owner { stateDir: string; nodeId: string; configPath?: string }
interface Confirmation { attemptId: string; ticketId: string; fence: number; workspace: string; evidence: string }

function parse(command: Command, args: string[]) {
  const allowed = new Set(['--config', '--local-state-dir'])
  if (command === 'confirm-stopped') {
    for (const key of ['--attempt', '--ticket', '--fence', '--workspace', '--evidence']) allowed.add(key)
  }
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!, value = args[i + 1]
    if (!allowed.delete(key) || !value?.trim() || value.startsWith('-') || value.includes('\0')) {
      throw new Error(`${command} 参数无效，请检查缺失、重复或不支持的参数`)
    }
    values.set(key, value)
  }
  const local = values.get('--local-state-dir'), config = values.get('--config')
  if (!!local === !!config) throw new Error('请明确指定 --config 或 --local-state-dir，二者不能同时使用')
  let confirmation: Confirmation | undefined
  if (command === 'confirm-stopped') {
    const attemptId = values.get('--attempt'), ticketId = values.get('--ticket'), fence = values.get('--fence')
    const workspace = values.get('--workspace'), evidence = values.get('--evidence')?.trim()
    if (!attemptId || !ticketId || !fence || !workspace || !evidence) {
      throw new Error('confirm-stopped 需要 --attempt、--ticket、--fence、--workspace 和 --evidence')
    }
    if (!/^[1-9]\d*$/.test(fence) || !Number.isSafeInteger(Number(fence))) throw new Error('--fence 必须是正整数')
    if (!isAbsolute(workspace)) throw new Error('--workspace 请使用执行机上的绝对路径')
    if (evidence.length > 1000) throw new Error('--evidence 去除首尾空白后须为 1 至 1000 个字符')
    confirmation = { attemptId, ticketId, fence: Number(fence), workspace, evidence }
  }
  return { local, config, confirmation }
}

// The normal config reader can initialize a missing node ID. An offline check must never do that.
function ownerFor(local?: string, config?: string): Owner {
  if (local) return { nodeId: 'self', stateDir: expandAgentHostPath(local) }
  const configPath = resolveConfigPath(config)
  try {
    const value = JSON.parse(readFileSync(configPath, 'utf8')) as { stateDir?: string; nodeId?: string }
    const stateDir = expandAgentHostPath(value.stateDir?.trim() || dirname(configPath))
    const nodeId = value.nodeId?.trim() || readFileSync(join(stateDir, 'node-id'), 'utf8').trim()
    if (nodeId && nodeId !== 'self') return { stateDir, nodeId, configPath }
  } catch { /* JSON parse errors may include credentials from the configuration. */ }
  throw new Error('无法读取已有 AgentHost 配置或节点标识，请检查 --config')
}

function takeLock(owner: Owner) {
  if (owner.configPath) return lockAgentHostState(owner.stateDir)
  try { return lockSync(owner.stateDir, { stale: 30_000 }) }
  catch { throw new Error('无法独占状态目录，请停止使用该目录的 SuperAgent 插件后重试') }
}

interface Candidate extends Omit<AttemptRef, 'scope'> {
  ticketId: string; assignmentId: string; profileId: string | null; controllerId: string | null
  state: string; observed: string | null; directory: string | null; workspaceId: string | null; adapter: string
}

// Read only identifying fields, never the full specification, command, or audit note.
function candidates(db: DatabaseSync, owner: Owner, confirmation?: Confirmation) {
  const mode = owner.configPath ? 'remote' : 'local'
  return db.prepare(`SELECT a.attempt_id AS attemptId, a.run_id AS runId, a.attempt_number AS attemptNumber,
    a.ticket_id AS ticketId, a.assignment_id AS assignmentId, a.fence, a.profile_id AS profileId,
    a.controller_id AS controllerId, a.adapter_version AS adapter, a.observation_json ->> '$.state' AS state,
    a.observation_json ->> '$.workspaceDirectory' AS observed, a.start_spec_json ->> '$.workspace.directory' AS directory,
    a.start_spec_json ->> '$.workspace.workspaceId' AS workspaceId
    FROM execution_attempt a LEFT JOIN execution_run r ON a.run_id = r.run_id
    WHERE a.observation_json ->> '$.ownedWork' = 'unknown' AND a.node_id = ?
      AND a.start_spec_json ->> '$.target.placement' = ? AND a.start_spec_json ->> '$.target.nodeId' = a.node_id
      AND ((? = 'remote' AND r.run_id IS NULL AND trim(a.controller_id) <> '' AND trim(a.profile_id) <> '')
        OR (? = 'local' AND r.target_json ->> '$.placement' = 'local' AND r.target_json ->> '$.nodeId' = 'self'
          AND r.node_id = a.node_id AND r.ticket_id = a.ticket_id AND r.assignment_id = a.assignment_id
          AND r.controller_id IS a.controller_id AND r.profile_id IS a.profile_id))
      AND (? IS NULL OR (a.attempt_id = ? AND a.ticket_id = ? AND a.fence = ?))
    ORDER BY a.created_at, a.attempt_id`).all(owner.nodeId, mode, mode, mode,
    confirmation?.attemptId ?? null, confirmation?.attemptId ?? null, confirmation?.ticketId ?? null, confirmation?.fence ?? null) as unknown as Candidate[]
}

function reference(owner: Owner, row: Candidate): AttemptRef {
  const { runId, attemptId, attemptNumber, fence, ticketId, assignmentId, profileId, controllerId } = row
  return { runId, attemptId, attemptNumber, fence,
    scope: { ticketId, assignmentId, profileId: profileId ?? '', nodeId: owner.nodeId, ...(controllerId ? { controllerId } : {}) } }
}

function workspaceFor(owner: Owner, row: Candidate): string | null {
  try {
    const { directory, observed, workspaceId } = row
    if (!directory) return null
    const remote = !!owner.configPath
    // A start interrupted during preparation only has the controller's original path in its StartSpec.
    // Derive the *node* path without preparing, creating, or opening a Git worktree.
    const expected = remote ? remoteWorkspaceDirectory(realpathSync.native(owner.stateDir), reference(owner, row), workspaceId || directory) : directory
    if (!isAbsolute(expected) || !statSync(expected).isDirectory()) return null
    const actual = realpathSync.native(expected)
    if (remote && relative(expected, actual)) return null
    if (observed && (!isAbsolute(observed) || relative(actual, realpathSync.native(observed)))) return null
    if ((!remote || row.adapter !== 'interrupted') && (!isAbsolute(directory) || relative(actual, realpathSync.native(directory)))) return null
    return actual
  } catch { return null }
}

function inspectLedger(owner: Owner, file: string, confirmation?: Confirmation) {
  const db = new DatabaseSync(file, { readOnly: !confirmation })
  try {
    const rows = candidates(db, owner, confirmation)
    if (!confirmation) {
      return rows.map(row => ({ ...reference(owner, row).scope, attemptId: row.attemptId, fence: row.fence,
        state: row.state, workspace: workspaceFor(owner, row) }))
    }
    const row = rows[0]
    if (!row) throw new Error('未找到匹配的未核验记录，请检查节点、执行模式、工单、Attempt 和 fence，已确认的任务不能重复核验')
    const workspace = workspaceFor(owner, row)
    if (!workspace || relative(workspace, resolve(confirmation.workspace)) || relative(workspace, realpathSync.native(confirmation.workspace))) {
      throw new Error('无法核对 --workspace，请确认执行机上的实际工作区存在并与账本一致')
    }
    const ledger = new ExecutionLedgerStore(db)
    const result = ledger.resolveUnknownAttemptStopped(reference(owner, row), {
      operator: userInfo().username, evidence: confirmation.evidence, at: new Date().toISOString(),
    })
    return { ticketId: row.ticketId, attemptId: row.attemptId, fence: row.fence, nodeId: owner.nodeId, ownedWork: result.ownedWork }
  } finally { db.close() }
}

/** Local operator only. Never expose manual stop attestations as a remote or agent-callable operation. */
export async function manageStopResolution(command: Command, args: string[]) {
  const { local, config, confirmation } = parse(command, args)
  const owner = ownerFor(local, config)
  const file = join(owner.stateDir, owner.configPath ? 'agent-host.sqlite' : 'orchestrator.sqlite')
  const existingLedger = () => lstatSync(file, { throwIfNoEntry: false })?.isFile()
  if (!existingLedger()) throw new Error('该状态目录没有对应的执行账本，请核对配置和目录')
  if (owner.configPath && (await agentHostStatus(owner.configPath)).pid) throw new Error('请先停止该配置的 AgentHost')
  const release = takeLock(owner)
  try {
    if (!existingLedger()) throw new Error('执行账本已变更，请重新核对目录')
    return inspectLedger(owner, file, confirmation)
  } finally { release() }
}
