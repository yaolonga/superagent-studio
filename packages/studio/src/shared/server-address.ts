import type { StudioServerSettings } from './types.js'

export function formatServerAddress({ host, port }: StudioServerSettings): string {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
}

export function localServerUrl({ host, port }: StudioServerSettings): string {
  const local = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
  return `http://${formatServerAddress({ host: local, port })}`
}
