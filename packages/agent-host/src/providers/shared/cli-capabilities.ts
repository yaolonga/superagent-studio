import type { ExecutionCapabilities } from '@superagent-studio/contracts/hosted'

function nativeCapabilities(subagents: ExecutionCapabilities['subagents']): ExecutionCapabilities {
  return {
    inputModes: ['next-turn'],
    inputEvidence: ['host-queued', 'process-started', 'turn-observed', 'consumed'],
    resume: ['native-session', 'host-context'],
    reattach: false,
    cancellation: 'process-tree',
    toolBridges: ['mcp'],
    images: ['local-file'],
    promptUpdate: 'next-turn',
    background: 'none',
    subagents,
    usage: ['tokens'],
  }
}

export const CODEX_CAPABILITIES = nativeCapabilities('uncontrolled')
export const CLAUDE_CAPABILITIES = nativeCapabilities('bounded')

/** Native resume is a session-level fact confirmed by initialize, never promised during discovery. */
export const ACP_CAPABILITIES: ExecutionCapabilities = {
  inputModes: ['next-turn'], inputEvidence: ['host-queued', 'process-started', 'turn-observed', 'consumed'],
  resume: ['host-context'], reattach: false, cancellation: 'process-tree', toolBridges: ['mcp'], images: [],
  promptUpdate: 'next-turn', background: 'none', subagents: 'uncontrolled', usage: [],
}
