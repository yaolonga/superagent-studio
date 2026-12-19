export interface AgentModelTestRequest {
  model?: string
  sample?: 'reply' | 'reasoning'
}

export interface AgentModelTestResult {
  providerId: string
  model?: string
  modelSource: 'override' | 'execution-default' | 'cli-default'
  durationMs: number
  output?: string
  status: 'passed' | 'unexpectedReply' | 'failed' | 'timedOut'
  error?: { code: string; message: string }
}

export interface AgentModelTestProvider {
  providerId: string
  modelOverride: boolean
}

export interface AgentModelTestCapability {
  version: 1
  providers: AgentModelTestProvider[]
}
