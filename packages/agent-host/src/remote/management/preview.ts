import { randomUUID } from 'node:crypto'
import type { NodeGitStatus, RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import { PREVIEW_PAGE_BYTES, previewRequest, projectPreviewItems, type ManagementGrant, type ManagementPreviewPage,
  type ManagementPreviewResource } from '@superagent-studio/contracts/management-preview'
import type { ProviderRuntimeStatus } from '../../providers/shared/discovery.ts'
import type { ProviderRegistrationView } from '../../providers/shared/registration.ts'
import type { EndpointOwner } from '../endpoint-ownership.ts'
import type { JsonRpcPeer } from '../json-rpc-peer.ts'
import { listAgentHostWorkspaces } from './workspaces.ts'
import { createManagementActions } from './actions.ts'
import { providerManagementInfo, type ProviderOperationSource } from './provider-operations.ts'

interface PreviewSource extends Pick<ProviderOperationSource, 'nodeId' | 'stateDir' | 'runningCount'> {
  hostname: string
  platform: string
  arch: string
  agentHostVersion: string
  probeGit(): Promise<NodeGitStatus>
  registrations(): ProviderRegistrationView[]
  status(id: string): ProviderRuntimeStatus | undefined
}
export interface ManagementScope {
  kind: 'project' | 'hub'
  allows(owner: EndpointOwner): boolean
  current(): boolean
  policy?: ManagementGrant & { actor: string }
}
export type BindManagementPreview = (peer: JsonRpcPeer, transport: RemoteTransport, scope: ManagementScope) => void

export function withManagementAccess(bind: BindManagementPreview, policy: NonNullable<ManagementScope['policy']>): BindManagementPreview | undefined {
  if (policy.access === 'none') return undefined
  return (peer, transport, scope) => bind(peer, transport, { ...scope, policy })
}

/** A cursor can only be consumed once, on the connection which created the snapshot. */
function nextPage(snapshot: ManagementPreviewPage, pending: Map<string, ManagementPreviewPage>): ManagementPreviewPage {
  let remaining = PREVIEW_PAGE_BYTES - 512
  const items: unknown[] = []
  for (const row of snapshot.items) {
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1
    if (remaining < 0) break
    items.push(row)
  }
  if (items.length === snapshot.items.length) return snapshot
  if (!items.length || pending.size >= 4) throw new Error('Preview capacity exceeded')
  const cursor = randomUUID()
  pending.set(cursor, { ...snapshot, items: snapshot.items.slice(items.length) })
  setTimeout(() => pending.delete(cursor), 30_000).unref()
  return { resource: snapshot.resource, items, cursor }
}

export function createManagementPreview(source: PreviewSource | (PreviewSource & ProviderOperationSource)): BindManagementPreview {
  // Reading a snapshot never launches an agent. Mutations require an explicit per-connection grant.
  let scanning = false
  const bindActions = 'nodeAgentConfig' in source ? createManagementActions(source) : undefined
  return (peer, transport, scope) => {
    const { access: requested = 'read', secure = false, defaults = true, modelTest = true } = scope.policy ?? {}
    if (requested === 'none') return
    const access = bindActions ? requested : 'read'
    const writable = access === 'agents' || access === 'full'
    if (writable) bindActions?.(peer, transport, scope)
    const pending = new Map<string, ManagementPreviewPage>()
    transport.onClose(() => pending.clear())
    async function read(resource: ManagementPreviewResource, signal: AbortSignal): Promise<ManagementPreviewPage> {
      if (resource === 'workspaces') {
        if (scanning) throw new Error('Workspace scan busy')
        scanning = true
        try {
          const { workspaces, truncated, ledgerAvailable } = await listAgentHostWorkspaces(source.stateDir, { allows: scope.allows, signal })
          return { resource, items: projectPreviewItems(resource, workspaces), truncated, ledgerAvailable }
        } finally { scanning = false }
      }
      if (resource === 'providers') {
        const providers = source.registrations().flatMap(({ id, title, capabilities }) => {
          const status = source.status(id)
          if (!status) return []
          const info = writable ? providerManagementInfo(source.stateDir, id, status) : undefined
          return [{ id, title, capabilities, available: status.state === 'available' && !!status.binaryPath,
            version: status.binaryVersion, authentication: status.authentication, defaultModel: status.defaultModel, checkedAt: status.checkedAt,
            ...info, configurable: defaults ? info?.configurable : undefined, modelTestSupported: modelTest ? info?.modelTestSupported : undefined,
            authSupported: secure ? info?.authSupported : undefined, providerConfig: secure ? info?.providerConfig : undefined }]
        })
        return { resource, items: projectPreviewItems(resource, providers) }
      }
      const { nodeId, hostname, agentHostVersion, platform, arch } = source
      const { git, lfs, checkedAt } = await source.probeGit()
      return { resource, items: projectPreviewItems(resource, [{ nodeId, hostname, agentHostVersion, platform, arch,
        access, ...(writable ? { secure, defaults, modelTest } : {}),
        scope: scope.kind, runningCount: source.runningCount(), git, lfs, checkedAt }]) }
    }
    peer.onRequest<unknown, ManagementPreviewPage>('node.management.read', async (params, signal) => {
      const parsed = previewRequest.safeParse(params)
      if (!parsed.success || !scope.current()) throw new Error('Invalid preview request')
      const { resource, cursor } = parsed.data
      try {
        signal.throwIfAborted()
        const snapshot = cursor ? pending.get(cursor) : await read(resource, signal)
        if (!snapshot || resource !== snapshot.resource || !scope.current() || signal.aborted) throw new Error()
        if (cursor) pending.delete(cursor)
        return nextPage(snapshot, pending)
      } catch { throw new Error('Preview data unavailable') }
    })
  }
}
