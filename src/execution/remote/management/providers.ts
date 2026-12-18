/** Both the local management page and the remote registration use the node's own discovery. */
import { DefaultAgentRegistry } from '../../agent-host/agent-registry.ts'
import type { AgentRuntime, StartSpec } from '../../contracts/hosted.ts'
import type { RemoteProviderSnapshot, RuntimeProbeParams } from '../../contracts/remote-protocol.ts'
import { defaultLocalProviderCatalog, type LocalProviderCatalog } from '../../providers/registry.ts'
import { ProviderRuntimeInventory } from '../../providers/runtime-inventory.ts'
import { parseRuntimeOptions } from '../../providers/shared/agent-defaults.ts'
import type { LocalProviderStatus } from '../../providers/shared/registration.ts'
import type { NodeAgentConfigService } from './agent-config.ts'
import { DEFAULT_NODE_GIT_POLICY, type NodeGitPolicy } from '../../../infra/git-policy.ts'
import { createNodeGitStatusProbe, probeNodeGitStatus } from './git-status.ts'

export function bindProviders(stateDir: string, catalog: LocalProviderCatalog, gitPolicy: NodeGitPolicy = DEFAULT_NODE_GIT_POLICY) {
  const registry = new DefaultAgentRegistry()
  const host = { stateDir, gitPolicy, toolsForTicket: () => [], environmentForTicket: () => ({}) }
  for (const provider of catalog.list()) registry.register(provider.createAdapter(host))
  const descriptors = registry.list()
  return { registry, descriptors, inventory: new ProviderRuntimeInventory(catalog, descriptors, { stateDir }) }
}

/** Share the installed CLI and capabilities with operators; diagnostic text and settings stay on the node. */
function managementStatus(runtime: LocalProviderStatus) {
  const available = runtime.state === 'available' && !!runtime.binaryPath
  return {
    id: runtime.id, title: runtime.title, available, checkedAt: runtime.checkedAt, source: runtime.source,
    ...(runtime.binaryPath ? { binary: runtime.binaryPath } : {}),
    ...(runtime.binaryVersion ? { version: runtime.binaryVersion } : {}),
    ...(available ? { connection: runtime.connection, capabilities: runtime.capabilities }
      : { error: runtime.state === 'missing' ? '未找到 CLI' : 'CLI 检测失败' }),
  }
}

export async function discoverAgentHostProviders(stateDir: string, gitPolicy?: NodeGitPolicy) {
  const { inventory } = bindProviders(stateDir, defaultLocalProviderCatalog, gitPolicy)
  const [runtimes, gitStatus] = await Promise.all([inventory.list(), probeNodeGitStatus(gitPolicy)])
  return { gitStatus, providers: runtimes.map(runtime => ({ ...managementStatus(runtime),
    ...(defaultLocalProviderCatalog.get(runtime.id)?.configuration?.remoteDefaults?.length ? { configurable: true } : {}),
  })) }
}

/** Only settings exposed by the control plane may cross this boundary. CLI commands belong to the node. */
export function assertRemoteProviderOptions(spec: Pick<StartSpec, 'target' | 'runtimeOptions'>, catalog: LocalProviderCatalog = defaultLocalProviderCatalog): void {
  const provider = catalog.get(spec.target.providerId)
  if (!provider || !parseRuntimeOptions(provider.configuration, spec.runtimeOptions)) {
    throw new Error('CONFIG_MISMATCH: unsupported remote provider options. Configure the CLI on the AgentHost.')
  }
}

/** Register trusted adapters once. Refresh the executable bindings atomically after each scan. */
export function createRemoteProviders(nodeId: string, stateDir: string, catalog = defaultLocalProviderCatalog,
  gitPolicy: NodeGitPolicy = DEFAULT_NODE_GIT_POLICY) {
  const { registry, descriptors: registered, inventory } = bindProviders(stateDir, catalog, gitPolicy)
  const probeGit = createNodeGitStatusProbe(gitPolicy)
  const descriptors = new Map(registered.map(provider => [provider.id, provider]))
  let binaries = new Map<string, string>()

  const resolveRuntime = (id: string, { target: { providerId }, nodeRuntimeConfig }: StartSpec): AgentRuntime | undefined => {
    const connection = descriptors.get(providerId)?.connections[0]
    const installationRef = binaries.get(providerId)
    if (!connection || !installationRef) return undefined
    return { id, nodeId, providerId, connection, installationRef,
      configRevision: nodeRuntimeConfig?.revision ?? 'remote-default', options: nodeRuntimeConfig?.values ?? {},
    }
  }

  const scan = async (): Promise<RemoteProviderSnapshot[]> => {
    const providers = await inventory.list(true)
    const next = new Map<string, string>()
    const snapshots: RemoteProviderSnapshot[] = []
    for (const status of providers) {
      const descriptor = descriptors.get(status.id)
      const { binaryPath, homeDir, defaultModel, defaultEffort, models, configuration } = status
      if (status.state !== 'available' || !binaryPath || !descriptor?.capabilities) continue
      const { adapterVersion, capabilities } = descriptor
      next.set(status.id, binaryPath)
      snapshots.push({
        providerId: status.id, adapterVersion, binaryPath, source: status.source,
        ...(homeDir ? { homeDir } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(models?.length ? { models: [...models] } : {}),
        ...(configuration ? { configuration } : {}),
        probe: {
          runtimeId: catalog.get(status.id)?.discovery?.advertisedRuntimeId ?? `${status.id}-default`,
          state: 'available', adapterVersion, capabilities, checkedAt: status.checkedAt,
          ...(status.binaryVersion ? { binaryVersion: status.binaryVersion } : {}),
          configDigest: 'remote-default', authentication: status.authentication,
        },
      })
    }
    binaries = next
    return snapshots
  }

  // The listener, outbound clients and Hub can all start their handshakes together.
  let pending: Promise<RemoteProviderSnapshot[]> | undefined
  const probeRuntime = async ({ providerId }: RuntimeProbeParams = {}) => {
    const snapshots = await (pending ??= scan().finally(() => { pending = undefined }))
    return providerId ? snapshots.filter(snapshot => snapshot.providerId === providerId) : snapshots
  }
  return { registry, resolveRuntime, probeRuntime, probeGit, status: (id: string) => inventory.status(id),
    assertOptions: (spec: Pick<StartSpec, 'target' | 'runtimeOptions'>) => assertRemoteProviderOptions(spec, catalog),
  }
}
