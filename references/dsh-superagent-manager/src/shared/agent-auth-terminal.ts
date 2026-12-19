export const AGENT_AUTH_TERMINAL_VERSION = 1

export type AgentCredentialCompatibility = 'independent' | 'conflicts' | 'unknown'

export interface AgentAuthTerminalProvider {
  providerId: string
  credentialCompatibility: AgentCredentialCompatibility
}

export interface AgentAuthTerminalCapability {
  version: typeof AGENT_AUTH_TERMINAL_VERSION
  providers: AgentAuthTerminalProvider[]
}

export interface RemoteAgentAuthTerminalStart {
  sessionId: string
  instructions: string
}

export type AgentAuthTerminalEvent =
  | { type: 'output'; data: string }
  | { type: 'exit'; exitCode: number; signal: number }
  | { type: 'error'; message: string }
