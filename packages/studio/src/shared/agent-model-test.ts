import type {
  AgentModelTestCapability,
  AgentModelTestProvider,
  AgentModelTestResult as ContractAgentModelTestResult,
} from '@superagent-studio/contracts/agent-model-test'

export type { AgentModelTestCapability, AgentModelTestProvider }

export interface AgentModelTestRequest {
  model?: string
  sample?: 'reply' | 'reasoning'
}

export interface AgentModelTestResult extends Omit<ContractAgentModelTestResult, 'error'> {
  error?: { code: string; message: string }
}
