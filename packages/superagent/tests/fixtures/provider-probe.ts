import type { ProviderRuntimeStatus } from '@superagent-studio/agent-host/providers/shared/discovery'
import { createBuiltinLocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'

export const missingProviderRuntime = {
  state: 'missing', source: 'none', authentication: 'unknown', checkedAt: '2026-12-14T08:00:00Z',
} as const satisfies ProviderRuntimeStatus

export function installedProviderRuntime(binaryPath: string, binaryVersion?: string): ProviderRuntimeStatus {
  return { ...missingProviderRuntime, state: 'available', source: 'system-path', binaryPath, binaryVersion }
}

const catalog = createBuiltinLocalProviderCatalog()
const host = { stateDir: '/fixture', toolsForTicket: () => [], environmentForTicket: () => ({}) }
export function cliCapabilities(id: string) {
  return catalog.get(id)?.createAdapter(host).describe().capabilities
}
