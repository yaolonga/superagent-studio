import { registerCliProvider } from '../shared/registration.ts'
import { AcpAdapter } from './adapter.ts'
import type { AcpCliProvider } from './catalog.ts'
import { discoverAcpRuntime, resolveAcpBinary } from './discovery.ts'

export function registerAcpProvider<const Provider extends AcpCliProvider>(provider: Provider) {
  const configuration: Provider['executionConfiguration'] = provider.executionConfiguration
  return registerCliProvider({
    id: provider.id,
    modelTest: Boolean(provider.prepareModelTest),
    authenticationTerminal: provider.authenticationTerminal,
    configuration,
    connection: 'acp',
    createAdapter: host => new AcpAdapter(provider, host),
    findBinary: stateDir => resolveAcpBinary(provider, stateDir),
    discovery: { title: provider.title, probe: context => discoverAcpRuntime(provider, context) },
  })
}
