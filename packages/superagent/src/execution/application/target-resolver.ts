/**
 * `TargetResolver` and capability negotiation helpers (`R07`, `R10`):
 * resolves configured hosted execution targets, checks compatibility against declared
 * `ExecutionCapabilities`, and computes deterministic config digests across run/start/runtime.
 */
import type { Ticket } from '@superagent-studio/core'
import type { Settings } from '../../policy.ts'
import { routeTarget } from './route-policy.ts'
import { negotiateCapabilities, targetRequirements } from '@superagent-studio/contracts/eligibility'
import { defaultLocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'
import { canonicalDigest, canonicalizeJson } from '@superagent-studio/contracts/canonical-digest'
import type {
  AgentProvider,
  AgentRegistry,
  CapabilityRequirements,
  Digest,
  ExecutionBudget,
  ExecutionCapabilities,
  ExecutionError,
  ExecutionTarget,
  JsonValue,
} from '@superagent-studio/contracts/hosted'

export { canonicalDigest, canonicalizeJson }
export { negotiateCapabilities, targetRequirements, type CapabilityNegotiationResult } from '@superagent-studio/contracts/eligibility'

export interface ResolvedTargetPlan {
  target: ExecutionTarget
  runtimeOptions: JsonValue
  nodeOptionOverrides?: NonNullable<import('@superagent-studio/contracts/hosted').StartSpec['nodeOptionOverrides']>
  runtimeConfigRevision: Digest
  effectiveConfigDigest: Digest
  requirements: CapabilityRequirements
  negotiated: ExecutionCapabilities
  budget: ExecutionBudget
}

export interface TargetResolutionInput {
  settings: Settings
  ticket: Ticket
  promptRevision: string
  promptDigest: Digest
  skillsDigest: Digest
  priorTarget?: ExecutionTarget
}

export type TargetResolutionResult =
  | { ok: true; plan: ResolvedTargetPlan }
  | { ok: false; error: ExecutionError }

export interface TargetResolver {
  resolve(input: TargetResolutionInput): TargetResolutionResult
}

export interface DefaultTargetResolverConfig {
  readonly registry?: Pick<AgentRegistry, 'list'>
  readonly defaultBudget?: ExecutionBudget
  readonly defaultRequirements?: Partial<CapabilityRequirements>
  supportsNodeOptionOverrides?(nodeId: string): boolean
  resolveProviderOptions?(providerId: string, settings: Settings, placement: 'local' | 'remote'): JsonValue
  resolveProviderOverrides?(providerId: string, settings: Settings): NonNullable<ResolvedTargetPlan['nodeOptionOverrides']>['values']
}

const FALLBACK_CAPABILITIES: ExecutionCapabilities = {
  inputModes: ['next-turn'],
  inputEvidence: ['host-queued', 'process-started'],
  resume: ['host-context'],
  reattach: false,
  cancellation: 'process-tree',
  toolBridges: ['mcp'],
  images: [],
  promptUpdate: 'next-turn',
  background: 'none',
  subagents: 'bounded',
  usage: [],
}

export function hostedDestination({ settings, ticket, priorTarget }: Pick<TargetResolutionInput, 'settings' | 'ticket' | 'priorTarget'>) {
  if (priorTarget) return priorTarget
  const saved = ticket.executionRoute
  if (saved) return saved.kind === 'hosted-agent' && saved.nodeId && saved.providerId
    ? { id: saved.targetId, nodeId: saved.nodeId, providerId: saved.providerId } : undefined
  const target = routeTarget(settings.executor.routing)
  return target.kind === 'hosted-agent' ? target : undefined
}

/** Provider-agnostic resolver pairing registered adapter metadata, settings, capabilities, and config digests. */
export class DefaultTargetResolver implements TargetResolver {
  constructor(private readonly config: DefaultTargetResolverConfig = {}) {}

  resolve(input: TargetResolutionInput): TargetResolutionResult {
    const { settings, promptDigest, skillsDigest, priorTarget } = input
    const destination = hostedDestination(input)
    if (!destination) return { ok: false, error: {
      code: 'ADAPTER_UNAVAILABLE', message: 'The selected route does not specify a hosted agent.', phase: 'configuration', retryable: false,
    } }
    const { providerId, nodeId, id: targetId } = destination
    const provider: AgentProvider | undefined = this.config.registry?.list().find(p => p.id === providerId)
    if (this.config.registry && !provider) {
      return {
        ok: false,
        error: {
          code: 'ADAPTER_UNAVAILABLE',
          message: `Provider "${providerId}" is unavailable or not registered.`,
          phase: 'configuration',
          retryable: false,
        },
      }
    }
    const placement = priorTarget?.placement ?? (nodeId === 'self' ? 'local' : 'remote')
    const runtimeId = priorTarget?.runtimeId ?? `${placement}-${providerId}`

    const caps = provider?.capabilities ?? FALLBACK_CAPABILITIES
    const requirements = targetRequirements(caps, settings, this.config.defaultRequirements)

    const negotiation = negotiateCapabilities(requirements, caps)
    if (!negotiation.ok) return negotiation

    const optionsPlacement = placement === 'remote' ? 'remote' : 'local'
    const runtimeOptions = this.config.resolveProviderOptions
      ? this.config.resolveProviderOptions(providerId, settings, optionsPlacement)
      : defaultLocalProviderCatalog.resolveOptions(providerId, settings.executor, optionsPlacement)
    const nodeOptionOverrides = optionsPlacement === 'remote' && this.config.supportsNodeOptionOverrides?.(nodeId) ? {
      version: 1 as const,
      values: this.config.resolveProviderOverrides?.(providerId, settings)
        ?? defaultLocalProviderCatalog.explicitOptions(providerId, settings.executor),
    } : undefined
    const runtimeConfigRevision = canonicalDigest({ providerId, runtimeId, options: runtimeOptions,
      ...(nodeOptionOverrides ? { overrides: nodeOptionOverrides } : {}),
    })
    const effectiveConfigDigest = canonicalDigest({
      targetId,
      placement,
      nodeId,
      providerId,
      runtimeId,
      runtimeConfigRevision,
      promptDigest,
      skillsDigest,
      allowInternalSubagents: requirements.allowInternalSubagents,
      blockedCommands: settings.executor.blockedCommands,
    })

    const envTimeoutRaw = process.env.DSH_SUPERAGENT_TURN_TIMEOUT_MINUTES?.trim()
    const envTimeoutMinutes = envTimeoutRaw !== undefined && envTimeoutRaw !== '' && /^\d+$/.test(envTimeoutRaw)
      ? Number(envTimeoutRaw)
      : undefined
    const maxTurnMs = settings.executor.turnTimeoutMinutes !== undefined
      ? settings.executor.turnTimeoutMinutes * 60_000
      : envTimeoutMinutes !== undefined
        ? envTimeoutMinutes * 60_000
        : (this.config.defaultBudget?.maxTurnMs ?? 3_600_000)

    return {
      ok: true,
      plan: {
        target: {
          id: targetId,
          placement,
          nodeId,
          providerId,
          runtimeId,
          configRevision: runtimeConfigRevision,
        },
        runtimeOptions,
        ...(nodeOptionOverrides ? { nodeOptionOverrides } : {}),
        runtimeConfigRevision,
        effectiveConfigDigest,
        requirements,
        negotiated: negotiation.negotiated,
        budget: { maxTurnMs },
      },
    }
  }
}
