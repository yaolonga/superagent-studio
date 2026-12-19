import type { CapabilityRequirements, ExecutionCapabilities, ExecutionError, RuntimeProbe } from './hosted.js'

export type RouteExclusion =
  | 'offline'
  | 'unavailable'
  | 'missing'
  | 'misconfigured'
  | 'login'
  | 'restricted'
  | 'incompatible'
  | 'images'
  | 'probe-timeout'
  | 'probe-failed'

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

export function targetRequirements(caps: ExecutionCapabilities, settings: { executor: { allowInternalSubagents?: boolean } }, overrides: Partial<CapabilityRequirements> = {}): CapabilityRequirements {
  return {
    inputMode: overrides.inputMode ?? (caps.inputModes.includes('next-turn') ? 'next-turn' : caps.inputModes[0] ?? 'next-turn'),
    resume: overrides.resume ?? (caps.resume.includes('native-session') ? 'native-session' : caps.resume[0] ?? 'none'),
    requireConsumedEvidence: overrides.requireConsumedEvidence ?? false,
    requireImages: overrides.requireImages ?? false,
    requireOwnedCancellation: overrides.requireOwnedCancellation ?? (caps.cancellation !== 'none'),
    allowInternalSubagents: overrides.allowInternalSubagents ?? settings.executor.allowInternalSubagents ?? true,
  }
}

/** Pure check shared by the panel and dispatch. Task-specific requirements only apply when known. */
export function routeEligibility(local: ExecutionCapabilities | undefined, caps: ExecutionCapabilities | undefined,
  runtime: Pick<RuntimeProbe, 'state' | 'authentication'> | undefined, allowInternalSubagents = true, requireImages = false): RouteExclusion | 'available' {
  if (!runtime) return 'unavailable'
  if (runtime.state === 'missing' || runtime.state === 'misconfigured' || runtime.state === 'incompatible') return runtime.state
  if (runtime.state !== 'available') return 'unavailable'
  if (runtime.authentication === 'required') return 'login'
  if (!local || !caps || !Array.isArray(caps.inputModes) || !Array.isArray(caps.resume) || !Array.isArray(caps.images)
    || !['native-with-owned-work', 'process-tree', 'none'].includes(caps.cancellation)
    || !['none', 'bounded', 'uncontrolled'].includes(caps.subagents)
    || !Array.isArray(caps.toolBridges) || !caps.toolBridges.some(bridge => local.toolBridges.includes(bridge))) return 'incompatible'
  if (!allowInternalSubagents && [local.subagents, caps.subagents].includes('uncontrolled')) return 'restricted'
  if (requireImages && !local.images.some(mode => caps.images.includes(mode))) return 'images'
  const required = targetRequirements(local, { executor: { allowInternalSubagents } }, { requireImages })
  return negotiateCapabilities(required, local).ok && negotiateCapabilities(required, caps).ok ? 'available' : 'incompatible'
}
