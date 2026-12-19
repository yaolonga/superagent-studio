/** AgentHost authentication terminal capability and short-lived session protocol. */

export const AGENT_AUTH_TERMINAL_VERSION = 1

export type AgentCredentialCompatibility = 'independent' | 'conflicts' | 'unknown'

export interface AgentAuthTerminalProvider {
  providerId: string
  credentialCompatibility: AgentCredentialCompatibility
}

export interface AgentAuthTerminalCapability {
  version: typeof AGENT_AUTH_TERMINAL_VERSION
  providers: AgentAuthTerminalProvider[]
}

export interface AgentAuthTerminalLaunch {
  args: readonly string[]
  instructions: string
  /** Maps the provider's private configuration root into the CLI-native environment variable. */
  configHome?: { from: string; to: string }
}

export type AgentAuthTerminalEvent =
  | { type: 'output'; data: string }
  | { type: 'exit'; exitCode: number; signal: number }
  | { type: 'error'; message: string }

/** Keep PTY frames below 8 KiB even when terminal control characters need JSON escaping. */
export function splitAgentAuthTerminalOutput(data: string): string[] {
  const chunks: string[] = []
  let chunk = ''
  let codepoints = 0
  for (const character of data) {
    chunk += character
    codepoints++
    if (codepoints >= 1024) {
      chunks.push(chunk)
      chunk = ''
      codepoints = 0
    }
  }
  if (chunk) chunks.push(chunk)
  return chunks
}

export function isAgentAuthTerminalCapability(value: unknown): value is AgentAuthTerminalCapability {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  if (item.version !== AGENT_AUTH_TERMINAL_VERSION || !Array.isArray(item.providers) || item.providers.length > 32) return false
  const ids = new Set<string>()
  return item.providers.every(provider => {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return false
    const entry = provider as Record<string, unknown>
    if (typeof entry.providerId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(entry.providerId)
      || ids.has(entry.providerId)
      || (entry.credentialCompatibility !== 'independent' && entry.credentialCompatibility !== 'conflicts'
        && entry.credentialCompatibility !== 'unknown')) return false
    ids.add(entry.providerId)
    return true
  })
}
