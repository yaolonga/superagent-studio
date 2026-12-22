import { MANAGEMENT_ACTION_BYTES, managementCommand, managementDenied, managementTimeout,
  type ManagementReply, type ManagementCommand } from '@superagent-studio/contracts/management-preview'
import { createLoginChannel } from './login-channel.ts'
import { ProviderOperationError, runProviderOperation, type ProviderOperationSource } from './provider-operations.ts'
import { listAgentHostWorkspaces, removeRemoteWorkspaceDirectory } from './workspaces.ts'
import type { BindManagementPreview, ManagementScope } from './preview.ts'
import type { ProviderRuntimeStatus } from '../../providers/shared/discovery.ts'

async function removeWorkspace(stateDir: string, id: string, scope: ManagementScope, signal: AbortSignal) {
  // Never take a path, an owner or a force flag from a browser. Re-evaluate ownership at removal time.
  const inventory = await listAgentHostWorkspaces(stateDir, { allows: scope.allows, signal })
  const entry = inventory.workspaces.find(item => item.id === id)
  if (!entry?.exists || !entry.controllerId || !entry.profileId || !entry.ticketId || entry.state !== 'terminal'
    || entry.ownedWork !== 'confirmed-stopped' || !['clean', 'not-git'].includes(entry.git?.kind ?? '')) {
    throw new ProviderOperationError('只能清理当前连接下已结束且没有未提交改动的工作区。')
  }
  const { controllerId, profileId, ticketId } = entry
  const owner = { controllerId, profileId, ticketId }
  const current = () => !signal.aborted && scope.current() && scope.allows(owner)
  if (!current()) throw new ProviderOperationError('工作区归属已变化，请刷新后重试。')
  const result = await removeRemoteWorkspaceDirectory(stateDir, entry.directory, { owner, current })
  if (!result.removed) throw new ProviderOperationError('工作区不可清理，请确认任务状态和本地改动后刷新。')
  return { ok: true, removed: true }
}

/** The connection, not the browser, selects the grant and the actor for durable config receipts. */
export function createManagementActions(source: ProviderOperationSource & { status(id: string): ProviderRuntimeStatus | undefined }): BindManagementPreview {
  let updating = false
  const logins = createLoginChannel()
  return (peer, transport, scope) => {
    const policy = scope.policy
    if (!policy) return
    const login = logins.bind(transport, source, scope.current)
    const execute = async (command: ManagementCommand, signal: AbortSignal) => {
      if (command.action === 'workspace.remove') return removeWorkspace(source.stateDir, command.body.id, scope, signal)
      if (command.action === 'providers.refresh') {
        await source.refresh()
        return { ok: true }
      }
      if (command.action.startsWith('auth.')) return login(command, signal)
      return runProviderOperation(source, policy.actor, command, signal)
    }
    peer.onRequest<unknown, ManagementReply>('node.management.act', async (raw, signal) => {
      const parsed = managementCommand.safeParse(raw)
      if (!parsed.success || Buffer.byteLength(JSON.stringify(raw)) > MANAGEMENT_ACTION_BYTES) {
        return { ok: false, code: 'invalid', message: '节点管理请求无效。' }
      }
      const { action } = parsed.data
      const denied = managementDenied(policy, action)
      if (denied || !scope.current()) return { ok: false, code: 'denied', message: denied ?? '连接已更换。' }
      const exclusive = action.startsWith('cli.') || action === 'workspace.remove' || action === 'modelProvider.save'
      if ((updating && (!action.startsWith('auth.') || action === 'auth.open')) || ((exclusive || action === 'auth.open') && logins.active(parsed.data))) {
        return { ok: false, code: 'busy', message: '节点正在管理智能体，请在当前操作结束后重试。' }
      }
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(managementTimeout(action))])
      if (exclusive) updating = true
      try {
        deadline.throwIfAborted()
        const value = await execute(parsed.data, deadline)
        deadline.throwIfAborted()
        const reply = { ok: true, value } as const
        if (!scope.current() || Buffer.byteLength(JSON.stringify(reply)) > MANAGEMENT_ACTION_BYTES) throw new Error()
        return reply
      } catch (error) {
        return { ok: false, code: 'failed', message: error instanceof ProviderOperationError ? error.message : '节点未确认操作结果，请刷新后检查。' }
      } finally {
        if (exclusive) updating = false
      }
    })
  }
}
