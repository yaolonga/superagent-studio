/** Settings validation uses the definitions supplied by the registered execution providers. */
import { builtinLocalProviders } from './registry.ts'
import { createAgentConfigurationRegistry } from '@superagent-studio/contracts/agent-defaults'

type BuiltinConfiguration = NonNullable<typeof builtinLocalProviders[number]['configuration']>

export const agentConfigurations = createAgentConfigurationRegistry(builtinLocalProviders.flatMap<BuiltinConfiguration>(
  ({ configuration }) => configuration ? [configuration] : [],
))
