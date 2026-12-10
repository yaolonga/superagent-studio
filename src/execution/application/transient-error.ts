/**
 * Shared transient failure detector for network, rate-limit, and upstream model-provider outages.
 */

const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up',
  'fetch failed', 'network error', 'stream disconnected', 'empty reply', 'model answered nothing', 'cut at its length',
  'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')

/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}
