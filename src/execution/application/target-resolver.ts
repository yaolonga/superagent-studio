/**
 * `TargetResolver` and capability negotiation helpers (`R07`, `R10`):
 * resolves configured hosted execution targets, checks compatibility against declared
 * `ExecutionCapabilities`, and computes deterministic config digests across run/start/runtime.
 */
import { createHash } from 'node:crypto'
import type { Ticket } from '../../core/index.ts'
import type { Settings } from '../../policy.ts'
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
  Placement,
} from '../contracts/hosted.ts'

export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = canonicalizeJson(v)
    }
    return out
  }
  return value
}

export function canonicalDigest(value: unknown): Digest {
  return createHash('sha256').update(JSON.stringify(canonicalizeJson(value ?? null))).digest('hex')
}

export type CapabilityNegotiationResult =
  | { ok: true; negotiated: ExecutionCapabilities }
  | { ok: false; error: ExecutionError }

/** Validates that a provider's declared capabilities satisfy every mandatory host requirement before start. */
export function negotiateCapabilities(
  requirements: CapabilityRequirements,
  capabilities: ExecutionCapabilities,
): CapabilityNegotiationResult {
  const reject = (message: string): CapabilityNegotiationResult => ({
    ok: false,
    error: { code: 'CAPABILITY_UNSUPPORTED', message, phase: 'configuration', retryable: false },
  })
  if (!capabilities.inputModes.includes(requirements.inputMode)) {
    return reject(`Input mode ${requirements.inputMode} is not supported by adapter (${capabilities.inputModes.join(', ') || 'none'})`)
  }
  if (!capabilities.resume.includes(requirements.resume)) {
    return reject(`Resume mode ${requirements.resume} is not supported by adapter (${capabilities.resume.join(', ') || 'none'})`)
  }
  if (requirements.requireConsumedEvidence && !capabilities.inputEvidence.includes('consumed')) {
    return reject('Adapter does not provide consumed input evidence required by ticket policy')
  }
  if (requirements.requireImages && capabilities.images.length === 0) {
    return reject('Adapter does not support image attachments required by ticket policy')
  }
  if (requirements.requireOwnedCancellation && capabilities.cancellation === 'none') {
    return reject('Adapter does not support owned cancellation required by host')
  }
  if (!requirements.allowInternalSubagents && capabilities.subagents === 'uncontrolled') {
    return reject('Adapter permits uncontrolled internal subagents, violating allowInternalSubagents=false')
  }
  return { ok: true, negotiated: capabilities }
}

export interface ResolvedTargetPlan {
  target: ExecutionTarget
  runtimeOptions: JsonValue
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
  readonly defaultProviderId?: string
  readonly defaultPlacement?: Placement
  readonly defaultNodeId?: string
  readonly defaultBudget?: ExecutionBudget
  readonly defaultRequirements?: Partial<CapabilityRequirements>
  resolveProviderOptions?(providerId: string, settings: Settings): JsonValue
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

function defaultOptionsForProvider(providerId: string, settings: Settings): JsonValue {
  if (providerId === 'codex') {
    const codex = settings.executor.codex
    return {
      model: codex?.model ?? '',
      reasoningEffort: codex?.reasoningEffort ?? '',
      sandbox: codex?.sandbox ?? 'workspace-write',
    }
  }
  if (providerId === 'claude-code') {
    const claude = settings.executor.claude
    return {
      model: claude?.model ?? '',
      effort: claude?.effort ?? '',
      permissionMode: claude?.permissionMode ?? 'bypassPermissions',
    }
  }
  const extra = (settings.executor as Record<string, unknown>)[providerId]
  return extra && typeof extra === 'object' ? (extra as JsonValue) : {}
}

/** Provider-agnostic resolver pairing registered adapter metadata, settings, capabilities, and config digests. */
export class DefaultTargetResolver implements TargetResolver {
  constructor(private readonly config: DefaultTargetResolverConfig = {}) {}

  resolve(input: TargetResolutionInput): TargetResolutionResult {
    const { settings, promptDigest, skillsDigest, priorTarget } = input
    const providers = this.config.registry?.list() ?? []
    const requestedDriver = settings.executor.driver && settings.executor.driver !== 'embedded-dsh'
      ? settings.executor.driver
      : undefined
    const matchedByPrior = priorTarget ? providers.find(p => p.id === priorTarget.providerId) : undefined
    const matchedBySetting = requestedDriver ? providers.find(p => p.id === requestedDriver) : undefined
    const provider: AgentProvider | undefined = matchedByPrior ?? matchedBySetting ?? providers[0]
    const providerId = priorTarget?.providerId ?? provider?.id ?? requestedDriver ?? this.config.defaultProviderId ?? 'codex'
    const placement: Placement = priorTarget?.placement ?? this.config.defaultPlacement ?? 'local'
    const nodeId = priorTarget?.nodeId ?? this.config.defaultNodeId ?? 'self'
    const runtimeId = priorTarget?.runtimeId ?? `${placement}-${providerId}`
    const targetId = priorTarget?.id ?? runtimeId

    const caps = provider?.capabilities ?? FALLBACK_CAPABILITIES
    const requirements: CapabilityRequirements = {
      inputMode: this.config.defaultRequirements?.inputMode ?? (caps.inputModes.includes('next-turn') ? 'next-turn' : caps.inputModes[0] ?? 'next-turn'),
      resume: this.config.defaultRequirements?.resume ?? (caps.resume.includes('native-session') ? 'native-session' : caps.resume[0] ?? 'none'),
      requireConsumedEvidence: this.config.defaultRequirements?.requireConsumedEvidence ?? false,
      requireImages: this.config.defaultRequirements?.requireImages ?? false,
      requireOwnedCancellation: this.config.defaultRequirements?.requireOwnedCancellation ?? (caps.cancellation !== 'none'),
      allowInternalSubagents: this.config.defaultRequirements?.allowInternalSubagents ?? true,
    }

    const negotiation = negotiateCapabilities(requirements, caps)
    if (!negotiation.ok) return negotiation

    const runtimeOptions = this.config.resolveProviderOptions
      ? this.config.resolveProviderOptions(providerId, settings)
      : defaultOptionsForProvider(providerId, settings)
    const runtimeConfigRevision = canonicalDigest({ providerId, runtimeId, options: runtimeOptions })
    const effectiveConfigDigest = canonicalDigest({
      targetId,
      placement,
      nodeId,
      providerId,
      runtimeId,
      runtimeConfigRevision,
      promptDigest,
      skillsDigest,
      blockedCommands: settings.executor.blockedCommands,
    })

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
        runtimeConfigRevision,
        effectiveConfigDigest,
        requirements,
        negotiated: negotiation.negotiated,
        budget: this.config.defaultBudget ?? { maxTurnMs: 600_000 },
      },
    }
  }
}
