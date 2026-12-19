/** Shared interpretation of saved connection switches, with legacy mode compatibility. */
export interface RemoteConnectionConfig {
  enabled?: boolean
  mode?: 'server' | 'client'
  serverEnabled?: boolean
  clientEnabled?: boolean
  clients?: readonly { url: string; token?: string; enabled?: boolean }[]
  endpointUrl?: string
  clientToken?: string
  hub?: { enabled?: boolean }
}

export interface RemoteClientEndpoint {
  url: string
  token: string
  enabled: boolean
}

/** The index refers to the saved list. No connection address or credential goes into status responses. */
export interface RemoteClientStatus {
  index: number
  state: 'connecting' | 'handshaking' | 'online' | 'retrying' | 'conflict'
  nodeId?: string
}

/** An explicitly empty list removes the last endpoint, even if a legacy value is still present. */
export function remoteClientEndpoints(config?: RemoteConnectionConfig): RemoteClientEndpoint[] {
  const legacyUrl = config?.endpointUrl?.trim()
  const clients = config?.clients ?? (legacyUrl ? [{ url: legacyUrl, token: config?.clientToken }] : [])
  return clients.map(client => ({ url: client.url.trim(), token: client.token?.trim() ?? '', enabled: client.enabled !== false }))
}

/** Match WebSocket URL semantics, including host casing and implicit default ports. */
export function remoteClientUrlKey(input: string): string | undefined {
  const url = input.trim()
  if (!/^wss?:\/\/[^/\s]/i.test(url) || /[\s#\\]/.test(url)) return undefined
  try {
    const parsed = new URL(url)
    if (!parsed.hostname || parsed.username || parsed.password || parsed.port === '0') return undefined
    return parsed.href
  } catch { return undefined }
}

export function remoteConnectionFlags(config: RemoteConnectionConfig | undefined): {
  server: boolean
  client: boolean
  hub: boolean
} {
  if (!config) return { server: false, client: false, hub: false }
  const independent = config.serverEnabled !== undefined || config.clientEnabled !== undefined
  if (independent) {
    return {
      server: config.serverEnabled === true,
      client: config.clientEnabled === true,
      hub: config.hub?.enabled === true,
    }
  }
  const enabled = config.enabled === true
  return {
    server: enabled && (config.mode ?? 'server') === 'server' && config.hub?.enabled !== true,
    client: enabled && config.mode === 'client' && config.hub?.enabled !== true,
    hub: enabled && config.hub?.enabled === true,
  }
}
