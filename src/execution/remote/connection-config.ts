/** Shared interpretation of saved connection switches, with legacy mode compatibility. */
export interface RemoteConnectionConfig {
  enabled?: boolean
  mode?: 'server' | 'client'
  serverEnabled?: boolean
  clientEnabled?: boolean
  hub?: { enabled?: boolean }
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
