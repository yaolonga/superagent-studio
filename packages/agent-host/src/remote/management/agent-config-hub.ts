import { createHmac } from 'node:crypto'
import type { JsonRpcPeer } from '../json-rpc-peer.ts'
import {
  MAX_AGENT_CONFIG_BYTES, NODE_AGENT_CONFIG_VERSION, NodeAgentConfigError, configReadParams, nodeAgentConfigResponse,
  type AgentConfigAccess, type AgentConfigCapability,
} from './agent-config-protocol.ts'
import type { NodeAgentConfigService } from './agent-config.ts'

export function bindHubAgentConfig(peer: JsonRpcPeer, service: NodeAgentConfigService,
  access: AgentConfigAccess, endpoint: string, token: string, providerIds: readonly string[]) {
  const source = `hub:${createHmac('sha256', token).update(endpoint).digest('hex')}`
  const providers = providerIds.filter(id => service.supports(id)).slice(0, 32)
  const capability: AgentConfigCapability = { version: NODE_AGENT_CONFIG_VERSION, access, providers }
  let active = false
  let timer: ReturnType<typeof setInterval> | undefined
  const known = new Map<string, string>()

  function observe() {
    for (const providerId of providers) {
      try {
        const revision = service.revision(providerId)
        if (known.get(providerId) !== revision) {
          peer.notify('node.agentConfig.changed', { providerId, revision })
          known.set(providerId, revision)
        }
      } catch { /* A local transaction or disconnect can delay this notification; reads stay authoritative. */ }
    }
  }

  function register<T>(method: string, write: boolean, run: (input: unknown) => T) {
    peer.onRequest(`node.agentConfig.${method}`, input => nodeAgentConfigResponse(() => {
      if (!active || (write && access !== 'manage')) throw new NodeAgentConfigError('forbidden')
      if (!input || Buffer.byteLength(JSON.stringify(input)) > MAX_AGENT_CONFIG_BYTES) throw new NodeAgentConfigError('invalidRequest')
      const provider = configReadParams.safeParse({ providerId: (input as { providerId?: unknown }).providerId })
      if (!provider.success) throw new NodeAgentConfigError('invalidRequest')
      if (!providers.includes(provider.data.providerId)) throw new NodeAgentConfigError('unsupportedProvider')
      return run(input)
    }))
  }

  register('get', false, input => service.get(input))
  register('apply', true, input => service.apply(source, input))
  register('getOperation', true, input => service.operation(source, input))
  return {
    capability,
    start(version: unknown) {
      if (version !== NODE_AGENT_CONFIG_VERSION) return
      active = true
      observe()
      // The local UI may run in another process and write to the same SQLite file.
      timer = setInterval(observe, 2500)
      timer.unref()
    },
    close() { active = false; clearInterval(timer) },
  }
}
