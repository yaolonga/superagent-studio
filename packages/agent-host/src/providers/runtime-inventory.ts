import type { AgentConnection, AgentProvider } from '@superagent-studio/contracts/hosted'
import type { LocalProviderCatalog } from './registry.ts'
import { RuntimeStatusCache, type ProviderRuntimeStatus } from './shared/discovery.ts'
import type { LocalProviderStatus, ProviderDiscovery, ProviderRegistrationView } from './shared/registration.ts'

export interface ProviderRuntimeFilter { id?: string; connection?: AgentConnection }

/** The same installed-provider inventory serves dispatch, the panel, and Agent Host advertisement. */
export class ProviderRuntimeInventory {
  private readonly entries = new Map<string, { discovery: ProviderDiscovery; cache: RuntimeStatusCache<ProviderRuntimeStatus> }>()
  private readonly descriptors: ReadonlyMap<string, AgentProvider>

  constructor(private readonly catalog: LocalProviderCatalog, descriptors: AgentProvider[], context: { stateDir: string; signal?: AbortSignal }) {
    this.descriptors = new Map(descriptors.map(provider => [provider.id, provider]))
    for (const { id, discovery } of catalog.list()) {
      if (!discovery) continue
      const cache = new RuntimeStatusCache<ProviderRuntimeStatus>(async () => {
        try {
          return await discovery.probe(context)
        } catch {
          return { state: 'misconfigured', source: 'none', authentication: 'unknown', checkedAt: new Date().toISOString() }
        }
      })
      this.entries.set(id, { discovery, cache })
    }
  }

  warm(): void {
    for (const { discovery, cache } of this.entries.values()) {
      if (discovery.warmOnStart) void cache.get()
    }
  }

  refreshIfStale(id: string): Promise<ProviderRuntimeStatus> | undefined {
    return this.entries.get(id)?.cache.fresh(60_000)
  }

  status(id: string): ProviderRuntimeStatus | undefined {
    return this.entries.get(id)?.cache.settled
  }

  registrations(): ProviderRegistrationView[] {
    return this.catalog.list().flatMap(({ id, configuration, discovery }) => {
      const descriptor = this.descriptors.get(id)
      if (!descriptor) return []
      const { providerId, settingsKey, snapshotVersion, defaults, editor } = configuration ?? {}
      return [{ id, title: discovery?.title ?? descriptor.title, capabilities: descriptor.capabilities,
        ...(providerId && settingsKey && snapshotVersion && defaults ? { configuration: { providerId, settingsKey, snapshotVersion, defaults, editor } } : {}),
      }]
    })
  }

  list(refresh = false, filter: ProviderRuntimeFilter = {}): Promise<LocalProviderStatus[]> {
    return Promise.all([...this.entries].flatMap(([id, { discovery, cache }]) => {
      const descriptor = this.descriptors.get(id)
      if ((filter.id && filter.id !== id) || (filter.connection && !descriptor?.connections.includes(filter.connection))) return []
      return [cache.get(refresh && !cache.pending).then(status => ({
        ...status, id, title: discovery.title, connection: descriptor?.connections[0], capabilities: descriptor?.capabilities,
      }))]
    }))
  }
}
