/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { networkInterfaces } from 'node:os'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type NetworkInterfaceOption, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion, type RoleModel } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { heldReport, latestAssignment, latestReport, UserError, type Engine, type EngineForPeople, type Ticket } from '@superagent-studio/core'
import { reportNeedsUpdate } from './cards.ts'
import { resultRelay } from './notices.ts'
import { currentDeliveryWait } from './watchdog/queues.ts'
import type { Watchdog } from './watchdog.ts'
import { currentDiagnosis } from './watchdog/semantic.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { ExecutionService } from '../execution/application/execution-service.ts'
import { ExecutionReadDenied } from './remote-execution-authorization.ts'
import { JsonRpcRemoteError } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import type { RemoteNodeRecord } from '@superagent-studio/contracts/remote-protocol'
import type { ManagementActionQuery, ManagementPreviewQuery, ManagementReply } from '@superagent-studio/contracts/management-preview'
import { serveManagementPreview } from '@superagent-studio/agent-host/remote/management/preview-http'
import type { HubNodeInventoryItem } from '@superagent-studio/agent-host/remote/hub-client'
import type { ProviderRuntimeFilter } from '@superagent-studio/agent-host/providers/runtime-inventory'
import type { ProviderRegistrationView } from '@superagent-studio/agent-host/providers/shared/registration'
import { agentConfigurations } from '@superagent-studio/agent-host/providers/configurations'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import { environmentOf, type Variable } from './execution-environment.ts'
import { readSkillEnvView, saveSkillManifest, SkillEnvConflict } from './tools/skill-env.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { STUDIO_HANDOFF_BYTES } from '@superagent-studio/contracts/studio-handoff'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, reportDeliveries, ticketDetail, ticketList } from './views/tickets.ts'
import { executionMonitor } from './views/execution-monitor.ts'
import { ticketExecutorMeta, workspacesView } from './views/workspaces.ts'

import { listReportArtifacts, reportArtifact } from './report-artifacts.ts'
import type { ArtifactStore } from '@superagent-studio/agent-host/remote/artifacts/store'
import { needsReviewEvidence, readReviewEvidence, verifyReviewEvidence, type ReviewEvidenceHost } from './review-evidence.ts'

export interface HttpHost {
  readonly artifacts?: ArtifactStore
  readonly commands?: ReviewEvidenceHost['commands']
  retryArtifact?(ticketId: string, receiptId: string): boolean
  readonly store: Store
  readonly monitorActivity: Pick<import('./monitor-activity.ts').MonitorActivity, 'recent'>
  runningTicketIds(): string[]
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery' | 'relay'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople & Pick<Engine, 'reviewTicketFromPanel' | 'approveClosedReport'>
  readonly executor: Pick<ExecutionService, 'activeCount' | 'workerRef' | 'reader' | 'isHostedTicket' | 'readAttemptTranscript'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  readonly lastPassAt: string | null
  readonly watchdog: Pick<Watchdog, 'summary'>
  recoverMasterSession?(): Promise<{ recovered: true; status: 'idle' | 'running' }>
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
  dshDefaultModel?(): RoleModel | null
  previewDispatch?: import('../execution/application/route-policy.ts').ExecutionRouter['preview']
  executionProviders?(): ProviderRegistrationView[]
  providerRuntimes?(refresh?: boolean, filter?: ProviderRuntimeFilter): Promise<ApiResponse<'GET execution/provider-runtimes'>>
  remoteNodes?(refresh?: boolean): Promise<RemoteNodeRecord[]> | RemoteNodeRecord[]
  readManagementPreview?(query: ManagementPreviewQuery, signal: AbortSignal): Promise<unknown>
  actOnManagement?(query: ManagementActionQuery, signal: AbortSignal): Promise<ManagementReply>
  directClients?(): ApiResponse<'GET execution/direct-clients'>
  hubNodes?(): HubNodeInventoryItem[]
  ingestStudio?(headers: IncomingHttpHeaders, rawBody: Buffer): Promise<{ status: number; body: Record<string, unknown> }>
  streamStudio?(headers: IncomingHttpHeaders, url: URL, res: ServerResponse): { status: number; body: Record<string, unknown> } | 'streaming'
  ackStudioStream?(headers: IncomingHttpHeaders, rawBody: Buffer): { status: number; body: Record<string, unknown> }
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404 | 429, message: string) { super(message) } }
async function readRawBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Buffer> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  const bytes = await readRawBody(req, maxBytes)
  try { return JSON.parse(bytes.toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
function isLoopbackSocket(req: Pick<IncomingMessage, 'socket'>): boolean {
  const address = req.socket?.remoteAddress
  return address === undefined || LOOPBACK_ADDRS.has(address)
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
function localOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers.origin === undefined || req.headers.origin === `http://${host}`
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  return req.headers['x-orchestrator-request'] === '1' && localOrigin(req, port)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof ExecutionReadDenied) return [403, { error: error.message, executionCode: error.code }]
  if (error instanceof JsonRpcRemoteError && error.executionError) {
    const { code } = error.executionError
    const status = code === 'UNAUTHORIZED' ? 403 : code === 'NODE_UNAVAILABLE' ? 503 : code === 'REQUEST_TIMEOUT' ? 504 : 502
    return [status, { error: error.message, executionCode: code }]
  }
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict || error instanceof SkillEnvConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health,
    watchdog: { intervalMinutes: settings.executor.watchdogMinutes, ...runtime.watchdog.summary },
    lastPassAt: runtime.configured() ? runtime.lastPassAt : null }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links(),
  workerRef: id => runtime.executor.workerRef(id) })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  const assignment = latestAssignment(ticket)
  const evidence: { reportVersion?: string; artifacts?: ReturnType<typeof listReportArtifacts> } = {
    reportVersion: assignment?.report?.version, artifacts: assignment?.report ? listReportArtifacts(runtime.artifacts, ticket) : [],
  }
  const update = reportNeedsUpdate(ticket)
  // The detail view omits readyReports. Include only the exact snapshot held for an incoming follow-up.
  const held = heldReport(assignment)
  const wait = currentDeliveryWait(runtime.store, ticket)
  const diagnosis = currentDiagnosis(runtime.store, ticket, { controllerId: runtime.masterId, profileId: runtime.machine.profileId })
  const delivery: Partial<ReturnType<typeof reportDeliveries>> = reportDeliveries(runtime.store, ticket, update)
  return { ...detail, ...evidence, ...delivery, ...(update && { reportNeedsUpdate: update }),
    ...(ticket.coverage?.items.length ? { coverage: ticket.coverage } : {}),
    ...(held?.coverage?.length ? { heldCoverage: { version: held.version, assignmentId: held.assignmentId,
      at: held.at, items: held.coverage } } : {}),
    ...(diagnosis ? { diagnosis } : {}),
    ...(ticket.reportReviews?.length ? { reportReviews: ticket.reportReviews } : {}),
    ...(detail.actions.review && runtime.store.settings().executor.manualReviewOnly ? { manualReviewOnly: true } : {}),
    ...(detail.actions.review && needsReviewEvidence(ticket, runtime.store) ? { reviewEvidenceRequired: true } : {}),
    ...(wait ? { deliveryWait: { nodeId: wait.nodeId, since: wait.since } } : {}), executor: ticketExecutorMeta(runtime.store, id),
    environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

function skillEnvPage(runtime: HttpHost) {
  const manifest = readSkillEnvView(runtime.machine.skillEnvFile)
  const execution = runtime.configured()
    ? environmentOf({ deployment: runtime.deployment, sources: runtime.sources, settings: runtime.store.settings() })
    : []
  return { ...manifest, execution }
}
export type SkillEnvPageView = ReturnType<typeof skillEnvPage>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
  signal?: AbortSignal
}
const DispatchSample = z.object({ request: z.string().trim().min(1).max(6000), source: z.string().trim().min(1).max(120),
  strength: z.enum(['explicit', 'inferred']), requireImages: z.boolean() }).strict()
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const WorkspacesQuery = z.object({ offset, limit: limit(20, 100), driver: z.string().optional(),
  ticketId: z.string().optional(), attemptId: z.string().optional(), expanded: z.string().optional() })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

function listBindableInterfaces(): NetworkInterfaceOption[] {
  const out: NetworkInterfaceOption[] = [
    { address: '0.0.0.0', label: '0.0.0.0 (All interfaces)', family: 'any' },
    { address: '127.0.0.1', label: '127.0.0.1 (Loopback)', family: 'IPv4' },
  ]
  const seen = new Set(out.map(o => o.address))
  const nics = networkInterfaces()
  for (const [name, entries] of Object.entries(nics)) {
    for (const entry of entries ?? []) {
      if (seen.has(entry.address)) continue
      seen.add(entry.address)
      out.push({
        address: entry.address,
        label: `${entry.address} (${name})`,
        family: entry.family === 'IPv6' ? 'IPv6' : 'IPv4',
      })
    }
  }
  return out
}

function wantsRefresh(query: { refresh?: string }) { return query.refresh === '1' || query.refresh === 'true' }

/** Preserve the two older client response shapes without making the Runtime aware of their URLs. */
async function nativeRuntimeView(runtime: HttpHost, id: string, homeKey: string, refresh: boolean) {
  const inventory = await runtime.providerRuntimes?.(refresh, { id })
  const { id: _id, title: _title, capabilities: _caps, connection: _connection, configuration: _config, homeDir, ...status } =
    inventory?.providers[0] ?? { state: 'missing' as const, source: 'none' as const, authentication: 'unknown' as const, checkedAt: '' }
  return { ...status, ...(homeDir ? { [homeKey]: homeDir } : {}) }
}

function routes(runtime: HttpHost): Routes {
  let previewing = false
  const { store } = runtime
  const reviewHost = (): ReviewEvidenceHost => {
    if (!runtime.commands || !runtime.configured()) throw new RouteError(400, 'Repository review is unavailable until setup completes')
    return { store, commands: runtime.commands, artifacts: runtime.artifacts }
  }
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem,
      { controllerId: runtime.masterId, profileId: runtime.machine.profileId }),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir,
      runtime.executionProviders?.(), runtime.dshDefaultModel?.()),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'GET tickets/:id/review/:version': ({ params }) => readReviewEvidence(reviewHost(), ticket(params.id), params.version, AbortSignal.timeout(30_000)),
    'GET tickets/:id/transcript': ({ params, query }) =>
      runtime.executor.readAttemptTranscript({ kind: 'control', subjectKey: runtime.masterId }, ticket(params.id), query.attemptId || undefined, query.cursor),
    'GET execution/monitor': () => executionMonitor({ store, activity: runtime.monitorActivity,
      runningTicketIds: runtime.runningTicketIds, owner: { controllerId: runtime.masterId, profileId: runtime.machine.profileId },
      sources: runtime.sources, health: runtime.health,
      setup: { problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem },
      remoteNodes: () => {
        const nodes = runtime.remoteNodes?.(false)
        return Array.isArray(nodes) ? nodes : []
      } }),
    'GET workspaces': ({ query }) => workspacesView(runtime.store, id => runtime.executor.workerRef(id), WorkspacesQuery.parse(query)),
    'GET execution/provider-runtimes': ({ query }) => runtime.providerRuntimes?.(wantsRefresh(query)) ?? { providers: [] },
    'POST execution/dispatch-preview': async ({ body, signal }) => {
      if (!runtime.previewDispatch) throw new RouteError(404, 'Dispatch preview is unavailable')
      const sample = DispatchSample.parse(await body(40 * 1024))
      if (previewing) throw new RouteError(429, 'Dispatch preview already in progress')
      previewing = true
      try { return await runtime.previewDispatch(sample, signal) }
      finally { previewing = false }
    },
    'GET execution/codex-runtime': ({ query }) => nativeRuntimeView(runtime, 'codex', 'codexHome', wantsRefresh(query)),
    'GET execution/claude-runtime': ({ query }) => nativeRuntimeView(runtime, 'claude-code', 'claudeHome', wantsRefresh(query)),
    'GET execution/cli-runtimes': async ({ query }) => {
      const { providers } = await runtime.providerRuntimes?.(wantsRefresh(query), { connection: 'acp' }) ?? { providers: [] }
      return { providers: providers.map(({ id, title, state, binaryPath, binaryVersion, source, detail, checkedAt, models, defaultModel, configuration }) => ({
        id, title, available: state === 'available', binary: binaryPath, version: binaryVersion,
        source: source === 'none' ? undefined : source, error: detail, checkedAt, models, defaultModel, configuration,
      })) }
    },
    'GET execution/remote-nodes': ({ query }) => runtime.remoteNodes?.(query.refresh === '1' || query.refresh === 'true') ?? [],
    'GET execution/direct-clients': () => runtime.directClients?.() ?? [],
    'GET execution/hub-nodes': () => runtime.hubNodes?.() ?? [],
    'GET execution/network-interfaces': () => listBindableInterfaces(),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST tickets/:id/review': async ({ params, body }) => {
      const id = ticket(params.id)
      const { decision, note, reportVersion, fingerprint } = z.object({ decision: z.enum(['approve', 'reject']), note: z.string().optional(),
        reportVersion: z.string().optional(), fingerprint: z.string().max(256).optional() }).strict().parse(await body())
      const current = store.tickets.get(id)
      if (!current) throw new RouteError(404, 'Ticket not found')
      if (latestReport(current)?.version !== reportVersion) throw new UserError('reviewVersionStale')
      let verifiedFingerprint: string | undefined
      if (decision === 'approve' && (needsReviewEvidence(current, store) || fingerprint)) {
        if (!reportVersion || !fingerprint) throw new UserError('reviewEvidenceRequired')
        try { verifiedFingerprint = await verifyReviewEvidence(reviewHost(), id, reportVersion, fingerprint, AbortSignal.timeout(30_000)) }
        catch { throw new UserError('reviewEvidenceRequired') }
      }
      const reviewed = store.tickets.get(id)
      if (!reviewed || latestReport(reviewed)?.version !== reportVersion || !!reviewed.ended !== !!current.ended) {
        throw new UserError('reviewVersionStale')
      }
      if (reviewed.ended) {
        if (decision !== 'approve' || !reportVersion) throw new UserError('ticketEnded')
        runtime.engine.approveClosedReport(id, reportVersion, note, verifiedFingerprint)
      } else store.atomic(() => {
        const updated = runtime.engine.reviewTicketFromPanel(id, decision, note, reportVersion, verifiedFingerprint)
        // The original relay was consumed while waiting for a person. An open PR may produce no end notice.
        if (decision !== 'approve' || !store.settings().executor.manualReviewOnly) return
        const report = latestReport(updated)
        if (report?.state !== 'ready') return
        const relay = resultRelay(updated, report.state, report.summary, report.answerTo)
        runtime.sessions.relay(`panel-approved:${relay.id}`, relay.text)
      })
      return { reviewed: true }
    },
    'POST tickets/:id/artifact-deliveries/:receipt/retry': ({ params }) => ({ retried: runtime.retryArtifact?.(ticket(params.id), params.receipt) ?? false }),
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'POST master/recover': async () => {
      if (!runtime.recoverMasterSession) throw new RouteError(404, 'Master recovery unavailable')
      return runtime.recoverMasterSession()
    },
    'GET execution/agent-defaults': () => {
      const { executor } = store.settings()
      return { revision: store.blockRevision('executor'), supported: agentConfigurations.supportedVersions,
        defaults: executor.managerAgentDefaults ?? [], overrides: agentConfigurations.overrides(executor) }
    },
    'PUT execution/agent-defaults': async ({ body }) => {
      const request = z.strictObject({ revision: z.number().int().nonnegative(), defaults: agentConfigurations.snapshots }).parse(await body())
      const { remoteServer: _connection, ...executor } = store.settings().executor
      const defaults = new Map(executor.managerAgentDefaults?.map(snapshot => [snapshot.agentId, snapshot]))
      for (const snapshot of request.defaults) {
        if (Object.keys(snapshot.values).length) defaults.set(snapshot.agentId, snapshot)
        else defaults.delete(snapshot.agentId)
      }
      const next = [...defaults.values()].sort((a, b) => a.agentId.localeCompare(b.agentId))
      return runtime.settings.save('executor', { ...executor,
        ...(next.length || executor.managerAgentDefaults ? { managerAgentDefaults: next } : {}) }, request.revision, 'panel')
    },
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'GET skill-env': () => skillEnvPage(runtime),
    'PUT skill-env': async ({ body }) => {
      try {
        const saved = saveSkillManifest(runtime.machine.skillEnvFile, await body())
        const execution = runtime.configured()
          ? environmentOf({ deployment: runtime.deployment, sources: runtime.sources, settings: runtime.store.settings() })
          : []
        return { ...saved, execution }
      } catch (error) {
        if (error instanceof SkillEnvConflict) throw error
        throw new RouteError(400, error instanceof Error ? error.message : String(error))
      }
    },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname === '/orchestrator/preview' && runtime.readManagementPreview) {
        const site = req.headers['sec-fetch-site']
        if (!localOrigin(req, ctx.webServer.port) || (site && site !== 'same-origin' && site !== 'none')) {
          json(res, 403, { error: 'Same-origin management request required' }); return
        }
        await serveManagementPreview(req, res, url, runtime.readManagementPreview, runtime.actOnManagement)
        return
      }
      if (url.pathname === '/orchestrator/sources/studio/ingest' && req.method === 'POST') {
        if (!localOrigin(req, ctx.webServer.port) || !isLoopbackSocket(req)) {
          json(res, 403, { error: 'Loopback request required' }); return
        }
        try {
          await runtime.ready
          const rawBody = await readRawBody(req, STUDIO_HANDOFF_BYTES)
          const outcome = runtime.ingestStudio
            ? await runtime.ingestStudio(req.headers, rawBody)
            : { status: 404, body: { error: 'Studio source ingress unavailable' } }
          json(res, outcome.status, outcome.body)
        } catch (error) {
          if (res.destroyed) return
          if (res.headersSent) res.destroy(); else json(res, ...failure(error))
        }
        return
      }
      if (url.pathname === '/orchestrator/sources/studio/stream' && req.method === 'GET') {
        if (!localOrigin(req, ctx.webServer.port) || !isLoopbackSocket(req)) {
          json(res, 403, { error: 'Loopback request required' }); return
        }
        try {
          await runtime.ready
          const outcome = runtime.streamStudio
            ? runtime.streamStudio(req.headers, url, res)
            : { status: 404, body: { error: 'Studio source stream unavailable' } }
          if (outcome !== 'streaming') json(res, outcome.status, outcome.body)
        } catch (error) {
          if (res.destroyed) return
          if (res.headersSent) res.destroy(); else json(res, ...failure(error))
        }
        return
      }
      if (url.pathname === '/orchestrator/sources/studio/stream/ack' && req.method === 'POST') {
        if (!localOrigin(req, ctx.webServer.port) || !isLoopbackSocket(req)) {
          json(res, 403, { error: 'Loopback request required' }); return
        }
        try {
          await runtime.ready
          const rawBody = await readRawBody(req, 16 * 1024)
          const outcome = runtime.ackStudioStream
            ? runtime.ackStudioStream(req.headers, rawBody)
            : { status: 404, body: { error: 'Studio source stream ack unavailable' } }
          json(res, outcome.status, outcome.body)
        } catch (error) {
          if (res.destroyed) return
          if (res.headersSent) res.destroy(); else json(res, ...failure(error))
        }
        return
      }
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await runtime.ready
        const segments = url.pathname.slice('/orchestrator/api/'.length).split('/')
        if (req.method === 'GET' && segments.length === 4 && segments[0] === 'tickets' && segments[2] === 'artifacts') {
          const ticket = runtime.store.tickets.get(decoded(segments[1]!))
          const artifact = ticket && latestReport(ticket)?.version === url.searchParams.get('version')
            ? reportArtifact(runtime.artifacts, ticket, decoded(segments[3]!)) : undefined
          if (!artifact || !await runtime.artifacts?.verified(artifact.artifactId, AbortSignal.timeout(30_000))) {
            throw new RouteError(404, 'Artifact missing or damaged in this report version')
          }
          const file = await open(artifact.path, 'r')
          const current = runtime.store.tickets.get(ticket!.id)
          if (!current || latestReport(current)?.version !== url.searchParams.get('version')) {
            await file.close()
            throw new UserError('reviewVersionStale')
          }
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': artifact.size,
            'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
          await pipeline(file.createReadStream(), res)
          return
        }
        const route = match(table, req.method ?? 'GET', segments)
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        const controller = new AbortController()
        const cancel = () => controller.abort()
        res.once?.('close', cancel)
        try {
          const result = await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes), signal: controller.signal })
          if (!res.destroyed) json(res, 200, result)
        } finally { res.off?.('close', cancel) }
      } catch (error) { if (res.destroyed) return; if (res.headersSent) res.destroy(); else json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
