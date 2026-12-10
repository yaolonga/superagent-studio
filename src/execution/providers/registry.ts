/**
 * Explicit local provider registration catalog: maps each Provider ID to its adapter factory,
 * settings-to-options extractor, and local CLI runtime resolver without hardcoded switch chains
 * or silent fallback to Codex for unknown providers (`R13`).
 */
import { createHash } from 'node:crypto'
import type { Settings } from '../../policy.ts'
import type { ToolSchemaInfo } from '../agent-host/tool-service.ts'
import type { AgentAdapter, AgentRuntime, JsonValue } from '../contracts/hosted.ts'
import { ClaudeAdapter } from './claude/adapter.ts'
import { claudeHomeOverride, resolveClaudeCandidates } from './claude/discovery.ts'
import { CodexAdapter } from './codex/adapter.ts'
import { codexHomeOverride, resolveCodexCandidates } from './codex/discovery.ts'

const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')

export interface LocalProviderAdapterHost {
  readonly stateDir: string
  toolsForTicket(ticketId: string): ToolSchemaInfo[]
  environmentForTicket(ticketId: string): Record<string, string>
}

export interface LocalProviderRuntimeEnv {
  readonly stateDir: string
  cachedBinaryPath?(providerId: string): string | undefined
  refreshRuntime?(providerId: string): void
}

export interface LocalProviderRegistration {
  readonly id: string
  createAdapter(host: LocalProviderAdapterHost): AgentAdapter
  optionsFromSettings(settings: Settings): JsonValue
  resolveRuntime(runtimeId: string, settings: Settings, env: LocalProviderRuntimeEnv): AgentRuntime | undefined
}

function resolveCliRuntime(params: {
  providerId: string
  runtimeId: string
  binary: string | undefined
  credentialRef: string | undefined
  publicOptions: JsonValue
}): AgentRuntime | undefined {
  if (!params.binary) return undefined
  const publicObj = (params.publicOptions && typeof params.publicOptions === 'object' && !Array.isArray(params.publicOptions))
    ? params.publicOptions as Record<string, JsonValue>
    : {}
  return {
    id: params.runtimeId,
    nodeId: 'self',
    providerId: params.providerId,
    connection: 'exec-jsonl',
    installationRef: params.binary,
    ...(params.credentialRef ? { credentialRef: params.credentialRef } : {}),
    configRevision: digestOf({ providerId: params.providerId, runtimeId: params.runtimeId, options: params.publicOptions }),
    options: {
      binary: params.binary,
      ...publicObj,
    },
  }
}

const codexRegistration: LocalProviderRegistration = {
  id: 'codex',
  createAdapter: host => {
    const codexHome = codexHomeOverride()
    return new CodexAdapter({
      ...host,
      ...(codexHome ? { codexHome } : {}),
    })
  },
  optionsFromSettings: settings => {
    const codex = settings.executor.codex
    return {
      model: codex?.model ?? '',
      reasoningEffort: codex?.reasoningEffort ?? '',
      sandbox: codex?.sandbox ?? 'workspace-write',
    }
  },
  resolveRuntime: (runtimeId, settings, env) => {
    let binary = env.cachedBinaryPath?.('codex')
    if (!binary) {
      binary = resolveCodexCandidates({ stateDir: env.stateDir })[0]?.path
      if (binary) env.refreshRuntime?.('codex')
    }
    return resolveCliRuntime({
      providerId: 'codex',
      runtimeId,
      binary,
      credentialRef: codexHomeOverride(),
      publicOptions: codexRegistration.optionsFromSettings(settings),
    })
  },
}

const claudeRegistration: LocalProviderRegistration = {
  id: 'claude-code',
  createAdapter: host => {
    const claudeHome = claudeHomeOverride()
    return new ClaudeAdapter({
      ...host,
      ...(claudeHome ? { claudeHome } : {}),
    })
  },
  optionsFromSettings: settings => {
    const claude = settings.executor.claude
    return {
      model: claude?.model ?? '',
      effort: claude?.effort ?? '',
      permissionMode: claude?.permissionMode ?? 'bypassPermissions',
    }
  },
  resolveRuntime: (runtimeId, settings, env) => {
    let binary = env.cachedBinaryPath?.('claude-code')
    if (!binary) {
      binary = resolveClaudeCandidates({ stateDir: env.stateDir })[0]?.path
      if (binary) env.refreshRuntime?.('claude-code')
    }
    return resolveCliRuntime({
      providerId: 'claude-code',
      runtimeId,
      binary,
      credentialRef: claudeHomeOverride(),
      publicOptions: claudeRegistration.optionsFromSettings(settings),
    })
  },
}

/** Registry of local execution providers (built-in Codex/Claude plus any custom test/extension registrations). */
export class LocalProviderCatalog {
  private readonly providers = new Map<string, LocalProviderRegistration>()

  constructor(initial: readonly LocalProviderRegistration[] = []) {
    for (const entry of initial) this.register(entry)
  }

  register(entry: LocalProviderRegistration): this {
    this.providers.set(entry.id, entry)
    return this
  }

  get(providerId: string): LocalProviderRegistration | undefined {
    return this.providers.get(providerId)
  }

  list(): LocalProviderRegistration[] {
    return [...this.providers.values()]
  }

  resolveOptions(providerId: string, settings: Settings): JsonValue {
    const reg = this.providers.get(providerId)
    if (reg) return reg.optionsFromSettings(settings)
    const extra = (settings.executor as Record<string, unknown>)[providerId]
    return extra && typeof extra === 'object' ? (extra as JsonValue) : {}
  }

  resolveRuntime(providerId: string, runtimeId: string, settings: Settings, env: LocalProviderRuntimeEnv): AgentRuntime | undefined {
    // Unknown provider IDs must fail closed rather than falling back to Codex.
    return this.providers.get(providerId)?.resolveRuntime(runtimeId, settings, env)
  }
}

export function createBuiltinLocalProviderCatalog(): LocalProviderCatalog {
  return new LocalProviderCatalog([codexRegistration, claudeRegistration])
}

export const defaultLocalProviderCatalog = createBuiltinLocalProviderCatalog()
