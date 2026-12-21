import { createCliAgentAdapters } from '../shared/cli-adapter.js'
import type { LocalAgentRuntimeDeps, LocalAgentStrategy } from '../types.js'
import { createClaudeCodeAgentAdapter } from './claude-code/adapter.js'
import { cliCatalog } from './catalog.js'
import { createCodexAgentAdapter } from './codex/adapter.js'

export function createLocalAgentStrategies(deps: LocalAgentRuntimeDeps): LocalAgentStrategy[] {
  const cliAgents = createCliAgentAdapters(deps, cliCatalog)
  return [createCodexAgentAdapter(deps), createClaudeCodeAgentAdapter(deps), ...cliAgents]
}
