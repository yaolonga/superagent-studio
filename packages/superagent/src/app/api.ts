/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { ReviewEvidence } from './review-evidence.ts'
import type { TranscriptPage } from '@superagent-studio/contracts'
import type { RemoteNodeRecord } from '@superagent-studio/contracts/remote-protocol'
import type { HubNodeInventoryItem } from '@superagent-studio/agent-host/remote/hub-client'
import type { RemoteClientStatus } from '@superagent-studio/contracts/connection-config'
import type { LocalProviderStatus } from '@superagent-studio/agent-host/providers/shared/registration'
import type { CodexRuntimeStatus } from '@superagent-studio/agent-host/providers/codex/discovery'
import type { ClaudeRuntimeStatus } from '@superagent-studio/agent-host/providers/claude/discovery'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, SkillEnvPageView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { SkillEnvSaveItem } from './tools/skill-env.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { WorkspacesView } from './views/workspaces.ts'
import type { WorkspaceQuery } from './workspace-read.ts'
import type { ExecutionMonitorView } from './views/execution-monitor.ts'

export interface NetworkInterfaceOption {
  address: string
  label: string
  family: 'IPv4' | 'IPv6' | 'any'
}

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
export interface CliRuntimeProviderStatus {
  id: string
  title: string
  available: boolean
  binary?: string
  version?: string
  source?: LocalProviderStatus['source']
  error?: string
  checkedAt: string
  models?: LocalProviderStatus['models']
  defaultModel?: string
  configuration?: LocalProviderStatus['configuration']
}
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'GET execution/agent-defaults': { response: import('@superagent-studio/contracts/agent-defaults').AgentDefaultsView }
  'PUT execution/agent-defaults': { body: { revision: number; defaults: import('@superagent-studio/contracts/agent-defaults').AgentDefaultSnapshot[] }; response: { revision: number; restarting: boolean } }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'GET tickets/:id/review/:version': { response: ReviewEvidence }
  'GET tickets/:id/transcript': { query?: { cursor?: string; attemptId?: string }; response: TranscriptPage }
  'GET workspaces': { query?: WorkspaceQuery; response: WorkspacesView }
  'GET execution/monitor': { response: ExecutionMonitorView }
  'GET execution/provider-runtimes': { query?: { refresh?: string }; response: { providers: LocalProviderStatus[] } }
  'POST execution/dispatch-preview': { body: import('../execution/application/route-policy.ts').DispatchSample; response: import('@superagent-studio/core/model').TicketExecutionRoute }
  'GET execution/codex-runtime': { query?: { refresh?: string }; response: CodexRuntimeStatus }
  'GET execution/claude-runtime': { query?: { refresh?: string }; response: ClaudeRuntimeStatus }
  'GET execution/cli-runtimes': { query?: { refresh?: string }; response: { providers: CliRuntimeProviderStatus[] } }
  'GET execution/remote-nodes': { query?: { refresh?: string }; response: RemoteNodeRecord[] }
  'GET execution/direct-clients': { response: RemoteClientStatus[] }
  'GET execution/hub-nodes': { response: HubNodeInventoryItem[] }
  'GET execution/network-interfaces': { response: NetworkInterfaceOption[] }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST tickets/:id/review': { body: { decision: 'approve' | 'reject'; note?: string; reportVersion?: string; fingerprint?: string }; response: { reviewed: true } }
  'POST tickets/:id/artifact-deliveries/:receipt/retry': { response: { retried: boolean } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'POST master/recover': { response: { recovered: true; status: 'idle' | 'running' } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'GET skill-env': { response: SkillEnvPageView }
  'PUT skill-env': { body: { baseRevision: string; skills: Record<string, SkillEnvSaveItem[]> }; response: SkillEnvPageView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
