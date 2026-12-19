/** Trusted local registry of external `AgentAdapter` providers (such as Codex). */
import type { AgentAdapter, AgentConnection, AgentProvider, AgentRegistry } from '@superagent-studio/contracts/hosted'

/** Trusted in-memory registry mapping external provider/connection pairs to AgentAdapter implementations. */
export class DefaultAgentRegistry implements AgentRegistry {
  private readonly adapters = new Map<string, AgentAdapter>()

  register(adapter: AgentAdapter): void {
    const provider = adapter.describe()
    for (const connection of provider.connections) {
      this.adapters.set(`${provider.id}:${connection}`, adapter)
    }
  }

  get(providerId: string, connection: AgentConnection): AgentAdapter | undefined {
    return this.adapters.get(`${providerId}:${connection}`)
  }

  list(): AgentProvider[] {
    const unique = new Set<AgentAdapter>(this.adapters.values())
    return [...unique].map(adapter => adapter.describe())
  }
}
