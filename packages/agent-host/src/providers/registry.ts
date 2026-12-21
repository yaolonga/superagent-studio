/** Composition point for trusted hosted execution providers. */
import type { AgentRuntime, JsonValue } from '@superagent-studio/contracts/hosted'
import { ACP_CLI_PROVIDERS } from './acp/catalog.ts'
import { registerAcpProvider } from './acp/provider.ts'
import { claudeProvider } from './claude/provider.ts'
import { codexProvider } from './codex/provider.ts'
import type { AgentOptionSettings, AgentOptionValues, AgentPlacement } from '@superagent-studio/contracts/agent-defaults'
import type { LocalProviderRegistration, LocalProviderRuntimeEnv } from './shared/registration.ts'

/** Registry of local execution providers, including native adapters and the trusted ACP command catalog. */
export class LocalProviderCatalog {
  private readonly providers = new Map<string, LocalProviderRegistration>()

  constructor(initial: readonly LocalProviderRegistration[] = []) {
    for (const entry of initial) this.register(entry)
  }

  register(entry: LocalProviderRegistration): this {
    if (this.providers.has(entry.id)) throw new Error(`Duplicate provider registration: ${entry.id}`)
    if (entry.configuration && entry.configuration.providerId !== entry.id) throw new Error(`Mismatched provider configuration: ${entry.id}`)
    this.providers.set(entry.id, entry)
    return this
  }

  get(providerId: string): LocalProviderRegistration | undefined {
    return this.providers.get(providerId)
  }

  list(): LocalProviderRegistration[] {
    return [...this.providers.values()]
  }

  resolveOptions(providerId: string, settings: AgentOptionSettings, placement: AgentPlacement = 'local'): JsonValue {
    return this.providers.get(providerId)?.optionsFromSettings(settings, placement) ?? {}
  }

  explicitOptions(providerId: string, settings: AgentOptionSettings): AgentOptionValues {
    const key = this.providers.get(providerId)?.configuration?.settingsKey
    return key ? (settings[key] as AgentOptionValues | undefined) ?? {} : {}
  }

  resolveRuntime(providerId: string, runtimeId: string, settings: AgentOptionSettings, env: LocalProviderRuntimeEnv): AgentRuntime | undefined {
    // Unknown provider IDs must fail closed rather than falling back to Codex.
    return this.providers.get(providerId)?.resolveRuntime(runtimeId, settings, env)
  }
}

export function createBuiltinLocalProviderCatalog(): LocalProviderCatalog {
  return new LocalProviderCatalog(builtinLocalProviders)
}

export const builtinLocalProviders = [codexProvider, claudeProvider, ...ACP_CLI_PROVIDERS.map(provider => registerAcpProvider({
  ...provider,
  executionConfiguration: 'executionConfiguration' in provider ? provider.executionConfiguration : undefined,
}))] as const
export const defaultLocalProviderCatalog = createBuiltinLocalProviderCatalog()
// Consumers can name the capability type returned by registered adapters.
export type { ExecutionCapabilities } from '@superagent-studio/contracts/hosted'
