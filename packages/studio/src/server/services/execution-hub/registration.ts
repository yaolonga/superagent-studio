import { remoteNodeLoad } from '@superagent-studio/contracts/remote-protocol'
import type { ExecutionHubCapabilities, ExecutionHubModel, ExecutionHubNode, ExecutionHubProvider } from '../../../shared/types.js'
import { isIP } from 'node:net'
import type { AgentAuthTerminalCapability, AgentCredentialCompatibility } from '../../../shared/agent-auth-terminal.js'

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object')
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected nonempty string')
  return value.trim()
}

function optionalText(value: unknown): string | undefined {
  if (value !== undefined && typeof value !== 'string') throw new Error('Expected string')
  return value
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected array')
  return value
}

function choice<Value extends string>(value: unknown, ...allowed: Value[]): Value {
  const match = allowed.find(item => item === value)
  if (!match) throw new Error('Invalid registration field')
  return match
}

function choices<Value extends string>(value: unknown, ...allowed: Value[]): Value[] {
  return list(value).map(item => choice(item, ...allowed))
}

function capabilities(value: unknown): ExecutionHubCapabilities {
  const data = record(value)
  if (typeof data.reattach !== 'boolean') throw new Error('Expected boolean')
  return {
    inputModes: choices(data.inputModes, 'next-turn', 'live-queue', 'live-steer', 'context-inject'),
    inputEvidence: choices(data.inputEvidence, 'host-queued', 'process-started', 'turn-observed', 'provider-accepted', 'consumed'),
    resume: choices(data.resume, 'none', 'host-context', 'native-session'),
    reattach: data.reattach,
    cancellation: choice(data.cancellation, 'native-with-owned-work', 'process-tree', 'none'),
    toolBridges: choices(data.toolBridges, 'dsh-tools', 'mcp', 'native-callback'),
    images: choices(data.images, 'local-file', 'content-block', 'url'),
    promptUpdate: choice(data.promptUpdate, 'next-model-request', 'next-turn', 'next-run'),
    background: choice(data.background, 'none', 'owned', 'explicit-handoff'),
    subagents: choice(data.subagents, 'none', 'bounded', 'uncontrolled'),
    usage: choices(data.usage, 'tokens', 'estimated-cost'),
  }
}

function model(value: unknown): ExecutionHubModel {
  const data = record(value)
  return {
    slug: text(data.slug),
    displayName: optionalText(data.displayName),
    description: optionalText(data.description),
    defaultReasoningLevel: optionalText(data.defaultReasoningLevel),
    supportedReasoningLevels: data.supportedReasoningLevels === undefined ? undefined : list(data.supportedReasoningLevels).map(text),
    defaultEffortLevel: optionalText(data.defaultEffortLevel),
    supportedEffortLevels: data.supportedEffortLevels === undefined ? undefined : list(data.supportedEffortLevels).map(text),
  }
}

function configuration(value: unknown): NonNullable<ExecutionHubProvider['configuration']> {
  const data = record(value)
  if (typeof data.model !== 'boolean') throw new Error('Expected boolean')
  const values = (value: unknown) => {
    const entries = list(value)
    if (entries.length > 64) throw new Error('Too many configuration options')
    return entries.map(entry => {
      const option = text(entry)
      if (option.length > 200) throw new Error('Configuration option too long')
      return option
    })
  }
  return {
    model: data.model,
    sandbox: values(data.sandbox),
    approvalMode: values(data.approvalMode),
    ...(data.reasoningEffort === undefined ? {} : { reasoningEffort: values(data.reasoningEffort) }),
    ...(data.effort === undefined ? {} : { effort: values(data.effort) }),
    ...(data.permissionMode === undefined ? {} : { permissionMode: values(data.permissionMode) }),
  }
}

function provider(value: unknown): ExecutionHubProvider {
  const data = record(value)
  const probe = record(data.probe)
  return {
    providerId: text(data.providerId),
    adapterVersion: text(data.adapterVersion),
    binaryPath: optionalText(data.binaryPath),
    source: data.source === undefined ? undefined : choice(data.source, 'env-override', 'system-path', 'default-install', 'none'),
    homeDir: optionalText(data.homeDir),
    defaultModel: optionalText(data.defaultModel),
    defaultEffort: optionalText(data.defaultEffort),
    models: data.models === undefined ? undefined : list(data.models).map(model),
    ...(data.configuration === undefined ? {} : { configuration: configuration(data.configuration) }),
    probe: {
      runtimeId: text(probe.runtimeId),
      state: choice(probe.state, 'available', 'missing', 'incompatible', 'misconfigured', 'unknown'),
      adapterVersion: text(probe.adapterVersion),
      configDigest: text(probe.configDigest),
      binaryVersion: optionalText(probe.binaryVersion),
      authentication: choice(probe.authentication, 'known-valid', 'required', 'unknown'),
      capabilities: capabilities(probe.capabilities),
      checkedAt: text(probe.checkedAt),
    },
  }
}

export function registrationInfo(value: unknown): ExecutionHubNode['node'] {
  const data = record(value)
  const providers = list(data.providers).map(provider)
  if (new Set(providers.map(item => item.providerId)).size !== providers.length) throw new Error('Duplicate provider')
  const rawIp = optionalText(data.ip)
  const ip = rawIp && isIP(rawIp) !== 0 ? rawIp : undefined
  return {
    nodeIncarnation: text(data.nodeIncarnation),
    hostname: text(data.hostname),
    ...(ip ? { ip } : {}),
    platform: text(data.platform),
    arch: text(data.arch),
    agentHostVersion: text(data.agentHostVersion),
    ...remoteNodeLoad(data),
    stateDir: optionalText(data.stateDir),
    providers,
  }
}

export function readSelfUpdateCapability(value: unknown): { version: 1; packageName: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const data = value as Record<string, unknown>
  if (data.version !== 1 || typeof data.packageName !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(data.packageName)) return undefined
  return { version: 1, packageName: data.packageName }
}

export function readAgentAuthTerminalCapability(value: unknown, providerIds: string[]): AgentAuthTerminalCapability | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const data = value as Record<string, unknown>
  if (data.version !== 1 || !Array.isArray(data.providers) || data.providers.length > 32) return undefined
  const seen = new Set<string>()
  const providers = data.providers.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const item = entry as Record<string, unknown>
    const providerId = typeof item.providerId === 'string' ? item.providerId : ''
    const compatibility = item.credentialCompatibility
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(providerId) || !providerIds.includes(providerId) || seen.has(providerId)
      || (compatibility !== 'independent' && compatibility !== 'conflicts' && compatibility !== 'unknown')) return []
    seen.add(providerId)
    return [{ providerId, credentialCompatibility: compatibility as AgentCredentialCompatibility }]
  })
  return providers.length ? { version: 1, providers } : undefined
}
