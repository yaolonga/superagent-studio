/**
 * Shared transient failure detector for network, rate-limit, and upstream model-provider outages.
 */
import type { ExecutionError } from '@superagent-studio/contracts/hosted'

const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'NODE_UNAVAILABLE', 'REQUEST_TIMEOUT', 'socket hang up',
  'fetch failed', 'network error', 'stream disconnected', 'remote transport closed', 'node unavailable', 'request timed out',
  'could not resolve', 'could not connect', 'connection timed out', 'timed out', 'timeout', 'temporarily unavailable', 'empty reply',
  'model answered nothing', 'cut at its length', 'overloaded', 'rate[_ -]?limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')

const PERMANENT = /(?:invalid[_ -]?api[_ -]?key|authentication[_ -]?error|authentication failed|not authenticated|auth(?:entication)? required|unauthorized|unauthenticated|permission denied|access denied|repository not found|could not read username|terminal prompts disabled|(?:insufficient|over)[_ -]?quota|quota (?:is )?(?:exceeded|exhausted)|billing (?:disabled|issue)|insufficient credits|model not found|unknown model|unsupported model|invalid model|invalid configuration|invalid parameter|reasoning effort .* not supported|\b(?:401|403)\b|\b(?:CONFIG_MISMATCH|CAPABILITY_UNSUPPORTED|ADAPTER_UNAVAILABLE|PROTOCOL_INCOMPATIBLE|UNAUTHORIZED)\b)/i

function details(error: unknown): { status?: unknown; text: string } {
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : undefined
  const status = value?.status
  const code = value?.code
  const providerCode = value?.providerCode
  const message = error instanceof Error ? error.message : typeof value?.message === 'string' ? value.message : String(error)
  return { status, text: `${String(code ?? '')} ${String(providerCode ?? '')} ${message}` }
}

export function structuredExecutionError(error: unknown): ExecutionError | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  const candidate = record.executionError ?? record.data
  if (!candidate || typeof candidate !== 'object') return undefined
  const value = candidate as Partial<ExecutionError>
  return typeof value.code === 'string' && typeof value.message === 'string'
    && typeof value.phase === 'string' && typeof value.retryable === 'boolean' ? value as ExecutionError : undefined
}

/** True for failures that need credentials, configuration, permissions, or quota changes before another attempt. */
export function permanent(error: unknown): boolean {
  const { status, text } = details(error)
  return status === 400 || status === 401 || status === 403 || PERMANENT.test(text)
}

/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const { status, text } = details(error)
  if (permanent(error)) return false
  if (typeof status === 'number') return status === 408 || status === 429 || (status >= 500 && status <= 599)
  return PASSING.test(text)
}
