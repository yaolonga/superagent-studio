import { randomUUID } from 'node:crypto'
import type { NodeGitStatus, RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import { PREVIEW_PAGE_BYTES, previewRequest, projectPreviewItems, type ManagementPreviewPage,
  type ManagementPreviewResource } from '@superagent-studio/contracts/management-preview'
import type { ProviderRuntimeStatus } from '../../providers/shared/discovery.ts'
import type { ProviderRegistrationView } from '../../providers/shared/registration.ts'
import type { EndpointOwner } from '../endpoint-ownership.ts'
import type { JsonRpcPeer } from '../json-rpc-peer.ts'
import { listAgentHostWorkspaces } from './workspaces.ts'

interface PreviewSource {
  nodeId: string
  hostname: string
  platform: string
  arch: string
  agentHostVersion: string
  stateDir: string
  runningCount(): number
  probeGit(): Promise<NodeGitStatus>
  registrations(): ProviderRegistrationView[]
  status(id: string): ProviderRuntimeStatus | undefined
}
export type BindManagementPreview = (peer: JsonRpcPeer, transport: RemoteTransport, scope: {
  kind: 'project' | 'hub'
  allows(owner: EndpointOwner): boolean
  current(): boolean
}) => void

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

export function createManagementPreview(source: PreviewSource): BindManagementPreview {
  // One disk scan at a time across all connections; never spawn a CLI, install or rewrite managed homes.
  let scanning = false
  return (peer, transport, scope) => {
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
          return [{ id, title, capabilities, available: status.state === 'available' && !!status.binaryPath,
            version: status.binaryVersion, authentication: status.authentication, defaultModel: status.defaultModel, checkedAt: status.checkedAt }]
        })
        return { resource, items: projectPreviewItems(resource, providers) }
      }
      const { nodeId, hostname, agentHostVersion, platform, arch } = source
      const { git, lfs, checkedAt } = await source.probeGit()
      return { resource, items: projectPreviewItems(resource, [{ nodeId, hostname, agentHostVersion, platform, arch,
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
