export interface PortForwardSettings {
  enabled: boolean
  listenHost: string
  targetHost: string
  startPort: number
  endPort: number
}

export interface PortForwardSettingsResponse {
  saved: PortForwardSettings | null
  defaults: PortForwardSettings
  active: Omit<PortForwardSettings, 'enabled'> | null
  activePorts: number[]
  failures: Array<{ port: number; message: string }>
  startupError?: string
  warning?: string
  overrides: string[]
  pendingRestart: boolean
  interfaces: Array<{ name: string; address: string }>
}
