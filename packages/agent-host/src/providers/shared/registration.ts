import type { ToolSchemaInfo } from '@superagent-studio/contracts/hosted'
import type { AgentAdapter, AgentRuntime, AttemptRef, ExecutionCapabilities, JsonValue } from '@superagent-studio/contracts/hosted'
import { resolveAgentOptions, type AgentExecutionConfiguration, type AgentOptionDefinition, type AgentOptionSettings, type AgentPlacement } from '@superagent-studio/contracts/agent-defaults'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import type { ProviderRuntimeStatus } from './discovery.ts'
import type { AgentAuthTerminalLaunch, AgentCredentialCompatibility } from '@superagent-studio/contracts/agent-auth-terminal'
import type { NodeGitPolicy } from '@superagent-studio/contracts/git-policy'

export interface LocalProviderAdapterHost {
  readonly stateDir: string
  /** Present for remote AgentHost adapters; omitted for local Profile adapters. */
  readonly gitPolicy?: NodeGitPolicy
  toolsForTicket(ticketId: string): ToolSchemaInfo[]
  environmentForTicket(ticketId: string): Record<string, string>
  /** Optional per-Attempt environment overrides (e.g. managed-scoped Git broker lease). */
  environmentForAttempt?(ref: AttemptRef): Record<string, string | undefined>
}

export interface LocalProviderRuntimeEnv {
  readonly stateDir: string
  /** Undefined means unprobed. Null means the last probe did not confirm an executable. */
  cachedBinaryPath?(providerId: string): string | undefined | null
}

export interface ProviderDiscovery {
  readonly title: string
  readonly warmOnStart?: boolean
  readonly advertisedRuntimeId?: string
  probe(context: { stateDir: string; signal?: AbortSignal }): Promise<ProviderRuntimeStatus>
}

export interface LocalProviderStatus extends ProviderRuntimeStatus {
  readonly id: string
  readonly title: string
  readonly connection?: AgentRuntime['connection']
  readonly capabilities?: ExecutionCapabilities
}

export interface ProviderRegistrationView {
  readonly id: string
  readonly title: string
  readonly capabilities?: ExecutionCapabilities
  readonly configuration?: AgentOptionDefinition
}

export interface LocalProviderRegistration {
  readonly id: string
  readonly modelTest?: boolean
  /** Optional provider-owned native login flow; no arbitrary command comes from Manager. */
  readonly authenticationTerminal?: {
    readonly credentialCompatibility: AgentCredentialCompatibility
    createLaunch(environment: NodeJS.ProcessEnv): AgentAuthTerminalLaunch
  }
  readonly configuration?: AgentExecutionConfiguration
  readonly discovery?: ProviderDiscovery
  createAdapter(host: LocalProviderAdapterHost): AgentAdapter
  optionsFromSettings(settings: AgentOptionSettings, placement?: AgentPlacement): JsonValue
  resolveRuntime(runtimeId: string, settings: AgentOptionSettings, env: LocalProviderRuntimeEnv): AgentRuntime | undefined
}

interface CliProviderStrategy extends Pick<LocalProviderRegistration, 'id' | 'configuration' | 'createAdapter' | 'modelTest' | 'authenticationTerminal'> {
  readonly connection: AgentRuntime['connection']
  readonly discovery: ProviderDiscovery
  findBinary(stateDir: string): string | undefined
  credentialRef?(): string | undefined
}

export function registerCliProvider<const Strategy extends CliProviderStrategy>({ connection, findBinary, credentialRef, ...strategy }: Strategy) {
  const { id, configuration } = strategy
  const optionsFromSettings = (settings: AgentOptionSettings, placement?: AgentPlacement) =>
    configuration ? resolveAgentOptions(configuration, settings, placement) : {}
  return {
    ...strategy,
    optionsFromSettings,
    resolveRuntime(runtimeId: string, settings: AgentOptionSettings, env: LocalProviderRuntimeEnv): AgentRuntime | undefined {
      const cached = env.cachedBinaryPath?.(id)
      const binary = cached === undefined ? findBinary(env.stateDir) : cached
      if (!binary) return undefined
      const publicOptions = optionsFromSettings(settings)
      const credentials = credentialRef?.()
      return {
        id: runtimeId, nodeId: 'self', providerId: id, connection, installationRef: binary,
        ...(credentials ? { credentialRef: credentials } : {}),
        configRevision: canonicalDigest({ providerId: id, runtimeId, options: publicOptions }),
        options: { ...publicOptions, binary },
      }
    },
  }
}
