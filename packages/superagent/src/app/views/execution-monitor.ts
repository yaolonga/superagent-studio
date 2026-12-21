/** Metadata only: never inspect a transcript, contact an AgentHost, or probe providers while polling. */
import { latestAssignment, ticketStage, type ThreadFacts, type Ticket } from '@superagent-studio/core'
import { KV } from '../../kv.ts'
import type { RemoteNodeRecord } from '@superagent-studio/contracts/remote-protocol'
import { hostedObservations, type HostedObservation } from '../../execution/application/hosted/observations.ts'
import { agentConfigurations } from '@superagent-studio/agent-host/providers/configurations'
import type { SourceRegistry } from '../../sources/registry.ts'
import type { ActivityKind, ActivitySignal, MonitorActivity } from '../monitor-activity.ts'
import type { Store } from '../store.ts'
import { currentWriter, type Owner } from '../watchdog/evidence.ts'
import type { FindingKind } from '../watchdog/incidents.ts'
import { currentDiagnosis } from '../watchdog/semantic.ts'
import { awaitingEval, dayAgo, ownersOf, threadTitle, type ThreadStage } from './records.ts'
import { sourceHealth, sourceState, type HealthMap, type SetupState, type SourceState } from './sources.ts'
import { attribute, preview } from './text.ts'

export type MonitorWorkerState = 'starting' | 'running' | 'idle' | 'stopping' | 'unknown'
export type MonitorEventKind = ActivityKind | 'dispatch' | 'result' | 'artifact' | 'approval' | 'review' | 'waiting'
export type MonitorPlacement = 'embedded' | 'local' | 'remote'
export interface MonitorEvent extends Omit<ActivitySignal, 'kind'> {
  kind: MonitorEventKind
  title?: string
  providerId?: string
  placement?: MonitorPlacement
  nodeId?: string
  tool?: string
}
export interface MonitorWorker {
  ticketId: string
  title: string
  source: string
  providerId: string
  placement: MonitorPlacement
  nodeId?: string
  nodeName?: string
  state: MonitorWorkerState
  last?: MonitorEvent
}
export interface MonitorTarget {
  id: string
  providerId: string
  placement: MonitorPlacement
  nodeId?: string
  nodeName?: string
  model?: string
  isDefault: boolean
  strategyKind: 'fixed' | 'natural-language'
  online?: boolean
}
export interface MonitorSource {
  id: string
  provider?: string
  title: { zh: string; en: string }
  enabled: boolean
  state: SourceState
  received24h: number
  filtered24h: number
  lastAt?: string
}
export type MonitorPersonAction = 'delivery' | 'answer' | 'review' | 'blocked' | 'failed'
export interface MonitorThreadSummary {
  key: string
  source: string
  title: string
  stage: ThreadStage
  pending: number
  subscribed: boolean
  evaluating: boolean
  facts?: ThreadFacts
  latestPreview?: string
  pollError?: string
  tickets: { id: string; title: string }[]
  updatedAt: string
}
export interface MonitorRuleSummary {
  id: string
  targetId: string
  sources?: string[]
  mandateStrength?: 'explicit' | 'inferred'
}
export interface MonitorTicketSummary {
  id: string
  title: string
  source: string
  stage: 'working' | 'queued' | 'idle' | 'review' | 'person'
  action?: MonitorPersonAction
  providerId?: string
  placement?: MonitorPlacement
  nodeName?: string
}
export interface MonitorWatchdogIncident {
  id: string
  kind: FindingKind
  level: number
  firstSeenAt: string
  lastSeenAt: string
  nodeId?: string
  ticket?: { id: string; title: string }
  thread?: { key: string; title: string }
}
export interface MonitorWatchdogDiagnosis {
  id: string
  title: string
  at: string
  category: 'diverged' | 'stalled' | 'insufficient'
}
export interface MonitorWatchdogSummary {
  enabled: boolean
  intervalMinutes: number
  semanticEnabled: boolean
  lastPatrolAt?: string
  activeCount: number
  incidents: MonitorWatchdogIncident[]
  diagnoses: MonitorWatchdogDiagnosis[]
}
export interface MonitorArchitecture {
  threads: {
    activeCount: number
    subscribedCount: number
    evaluatingCount: number
    received24h: number
    items: MonitorThreadSummary[]
  }
  eval: {
    mode: 'off' | 'observe' | 'auto'
    model?: string
    enabledRules: number
    judged24h: number
    accepted24h: number
    evaluatingCount: number
    overdueCount: number
  }
  routing: {
    defaultTargetId?: string
    ruleCount: number
    aiTargetCount: number
    rules: MonitorRuleSummary[]
  }
  delivery: {
    reviewGate: boolean
    pendingReview: number
    pendingAnswer: number
    pendingAttention?: number
    pendingBlockedOrFailed?: number
    failingReplies: number
    dropped24h: number
  }
  attention: {
    pendingTicketCount?: number
    pendingTickets: { id: string; title: string; action: MonitorPersonAction }[]
    sourceErrors: { id: string; title: { zh: string; en: string } }[]
    failingReplies: number
    evalOverdue: number
    watchdogIncidents?: number
  }
  watchdog?: MonitorWatchdogSummary
  openTickets: MonitorTicketSummary[]
}
export interface ExecutionMonitorView {
  capturedAt: string
  paused: boolean
  capacity: { active: number; max: number; queued: number; idle: number; review: number; open: number; evaluating: number }
  sources?: MonitorSource[]
  targets?: MonitorTarget[]
  architecture?: MonitorArchitecture
  workers: MonitorWorker[]
  events: MonitorEvent[]
}
export interface ExecutionMonitorHost {
  store: Store
  owner: Owner
  activity: Pick<MonitorActivity, 'recent'>
  runningTicketIds: () => string[]
  remoteNodes?: () => readonly RemoteNodeRecord[]
  sources?: SourceRegistry
  health?: HealthMap
  setup?: SetupState
}

function hostedEvent(attemptId: string, item: HostedObservation): MonitorEvent | undefined {
  const base = { id: `${attemptId}:${item.seq}`, at: item.at }
  switch (item.type) {
    case 'user.input': return { ...base, kind: 'input' }
    case 'progress': {
      const status = item.status
      return item.tool ? { ...base, kind: 'tool', tool: item.tool,
        ...(status === 'running' || status === 'done' || status === 'error' ? { status } : {}) } : { ...base, kind: 'assistant' }
    }
    case 'result.candidate': return { ...base, kind: 'result' }
    case 'artifact': return { ...base, kind: 'artifact' }
    case 'control.pending': return { ...base, kind: 'approval' }
    case 'warning': return { ...base, kind: 'warning' }
    case 'turn.started': case 'turn.ended': return { ...base, kind: item.status === 'failed' ? 'warning' : 'turn' }
    // A heartbeat, usage update or input receipt isn't another message.
    default: return undefined
  }
}

function executionTarget(ticket: Ticket) {
  const route = ticket.executionRoute
  const placement: MonitorPlacement = route?.kind !== 'hosted-agent' ? 'embedded' : route.nodeId === 'self' ? 'local' : 'remote'
  return { ticketId: ticket.id, title: ticket.title, source: ticket.channels[0]?.source ?? ticket.mandate.actor.source,
    providerId: route?.providerId ?? 'dsh', placement,
    ...(route?.nodeId ? { nodeId: route.nodeId } : {}), ...(route?.nodeName ? { nodeName: route.nodeName } : {}) }
}

/** Event rows carry routing metadata only. Ticket titles stay on the worker card and never enter the activity stream. */
function eventTarget(target: ReturnType<typeof executionTarget>) {
  const { title: _title, ...metadata } = target
  return metadata
}

const rank: Record<MonitorWorkerState, number> = { running: 0, starting: 1, stopping: 2, unknown: 3, idle: 4 }
const newest = (a: MonitorEvent, b: MonitorEvent) => b.at.localeCompare(a.at)

export function executionMonitor({ store, owner, activity, runningTicketIds, remoteNodes, sources, health, setup }: ExecutionMonitorHost): ExecutionMonitorView {
  const settings = store.settings()
  const active = new Set(runningTicketIds())
  const tickets = store.tickets.open()
  const targets = new Map(tickets.map(ticket => [ticket.id, executionTarget(ticket)]))
  const remoteList = remoteNodes?.() ?? []
  const remoteById = new Map(remoteList.map(node => [node.nodeId, node]))
  const ticketNodeNames = new Map<string, string>()
  for (const target of targets.values()) {
    if (target.nodeId && target.nodeName) ticketNodeNames.set(target.nodeId, target.nodeName)
  }
  const routing = settings.executor?.routing
  const enabledTargets: MonitorTarget[] = routing?.targets?.length
    ? routing.targets.map(target => {
        const isDefault = target.id === routing.defaultTargetId
        const strategyKind = target.strategy?.kind ?? 'fixed'
        if (target.kind === 'embedded-dsh') {
          const model = settings.executor.model?.model
          return { id: target.id, providerId: 'dsh', placement: 'embedded', ...(model ? { model } : {}), isDefault, strategyKind }
        }
        const placement: MonitorPlacement = target.nodeId === 'self' ? 'local' : 'remote'
        const remote = placement === 'remote' ? remoteById.get(target.nodeId) : undefined
        const nodeName = remote?.ip ?? remote?.hostname ?? (placement === 'remote' ? ticketNodeNames.get(target.nodeId) : undefined)
        const configuredModel = agentConfigurations.resolve(target.providerId, settings.executor, placement)?.model
        const remoteModel = remote?.providers?.find(provider => provider.providerId === target.providerId)?.defaultModel
        const model = (typeof configuredModel === 'string' && configuredModel.trim()) || (typeof remoteModel === 'string' && remoteModel.trim()) || undefined
        return {
          id: target.id,
          providerId: target.providerId,
          placement,
          nodeId: target.nodeId,
          ...(nodeName ? { nodeName } : {}),
          ...(model ? { model } : {}),
          ...(placement === 'remote' && remoteNodes ? { online: remote?.status === 'online' } : {}),
          isDefault,
          strategyKind,
        }
      })
    : []

  const since = dayAgo()
  const triggerStats = store.read?.triggerStats?.(since) ?? {}
  const monitorSources: MonitorSource[] | undefined = sources
    ? sources.instances().map(instance => {
        const named = sourceHealth(sources, instance, health ?? {})
        const state = sourceState(instance, named.health, setup ?? {})
        const stat = triggerStats[instance.id]
        const rawProvider = settings.sources?.[instance.id]?.config?.provider
        const provider = typeof rawProvider === 'string' && rawProvider.trim() ? rawProvider.trim() : undefined
        return {
          id: instance.id,
          ...(provider ? { provider } : {}),
          title: named.title,
          enabled: instance.enabled,
          state,
          received24h: stat?.received ?? 0,
          filtered24h: stat?.filtered ?? 0,
          ...(stat?.lastAt ? { lastAt: stat.lastAt } : {}),
        }
      })
    : undefined

  const workers: MonitorWorker[] = []
  const events: MonitorEvent[] = []
  const openTickets: MonitorTicketSummary[] = []
  const pendingTickets: MonitorArchitecture['attention']['pendingTickets'] = []
  const capturedAt = new Date().toISOString()
  const cutoff = Date.parse(capturedAt) - 30 * 60_000
  let queued = 0, idle = 0, review = 0, pendingAnswer = 0, pendingBlockedOrFailed = 0
  for (const signal of activity.recent()) {
    const target = signal.ticketId ? targets.get(signal.ticketId) : undefined
    events.push({ ...(target ? eventTarget(target) : {}), ...signal })
  }
  for (const ticket of tickets) {
    const stage = ticketStage(ticket)
    const isReview = ticket.review?.state === 'pending' || (stage.stage === 'person' && stage.action === 'review')
    if (stage.stage === 'working' && stage.action === 'queued') queued++
    if (stage.stage === 'idle') idle++
    if (isReview) review++
    if (stage.stage === 'person' && stage.action === 'answer') pendingAnswer++
    if (stage.stage === 'person' && (stage.action === 'blocked' || stage.action === 'failed' || stage.action === 'delivery')) pendingBlockedOrFailed++
    const personAction: MonitorPersonAction | undefined = stage.stage === 'person'
      ? stage.action
      : isReview ? 'review' : undefined
    if (personAction) pendingTickets.push({ id: ticket.id, title: ticket.title, action: personAction })
    const target = targets.get(ticket.id)!
    const summaryStage: MonitorTicketSummary['stage'] = isReview
      ? 'review'
      : stage.stage === 'working' && stage.action === 'queued'
        ? 'queued'
        : stage.stage === 'idle'
          ? 'idle'
          : stage.stage === 'person'
            ? 'person'
            : 'working'
    openTickets.push({
      id: ticket.id,
      title: ticket.title,
      source: target.source,
      stage: summaryStage,
      ...(personAction ? { action: personAction } : {}),
      providerId: target.providerId,
      placement: target.placement,
      ...(target.nodeName ? { nodeName: target.nodeName } : {}),
    })
    const assignment = latestAssignment(ticket)
    if (!assignment) continue
    const mark = (at: string | undefined, kind: MonitorEventKind) => {
      if (at) events.push({ ...eventTarget(target), id: `${assignment.id}:${kind}:${at}`, at, kind })
    }
    mark(assignment.startedAt, 'dispatch')
    const report = assignment.report
    if (report) {
      if (report.state === 'ready') mark(report.at, 'result')
      if (report.state === 'progress') mark(report.at, 'assistant')
      if (report.state === 'waiting') mark(report.at, 'waiting')
      if (report.state === 'blocked' || report.state === 'failed') mark(report.at, 'warning')
    }
    if (ticket.review) mark(ticket.review.at, 'review')
    if (assignment.state === 'ended') continue
    const busy = active.has(ticket.id)
    if (!busy && (assignment.state === 'pending' || stage.stage === 'person' || report?.state === 'ready')) continue
    // Working includes reviews, and an open Assignment alone is not proof of a running turn.
    let state: MonitorWorkerState = busy ? 'running' : stage.stage === 'idle' ? 'idle' : 'unknown'
    const run = store.execution.getRunByAssignment(assignment.id)
    const hosted = target.placement !== 'embedded' || (!ticket.executionRoute && !!run)
    if (hosted) {
      const writer = currentWriter(store, ticket, owner)
      const attempt = writer?.attempt
      if (!attempt) {
        state = busy && !run?.currentAttemptId ? 'starting' : 'unknown'
      } else {
        const { observation, attemptId } = attempt
        target.placement = run!.target.placement
        target.providerId = run!.target.providerId
        target.nodeId = run!.target.nodeId
        if (writer.offline || observation.state === 'terminal') state = 'unknown'
        else if (observation.state !== 'running' || busy) state = observation.state
        // Remote watcher records are already reduced to event type, category, status and digest. The local ledger can expose
        // a longer tail, so read it by its own cursor instead of the remote observation cursor.
        const records = target.placement === 'remote' ? hostedObservations(store, attempt.attemptId) : localActivity(store, attempt)
        for (const record of records) {
          const event = hostedEvent(attemptId, record)
          if (event) events.push({ ...eventTarget(target), ...event })
        }
      }
    }
    workers.push({ ...target, state })
  }
  const recent = events.filter(event => Date.parse(event.at) >= cutoff && event.at <= capturedAt).reverse().sort(newest)
  const last = new Map<string, MonitorEvent>()
  for (const event of recent) if (event.ticketId && !last.has(event.ticketId)) last.set(event.ticketId, event)
  for (const worker of workers) {
    const event = last.get(worker.ticketId)
    if (event) worker.last = event
  }
  workers.sort((a, b) => rank[a.state] - rank[b.state] || (b.last?.at ?? '').localeCompare(a.last?.at ?? ''))

  const openById = new Map(tickets.map(ticket => [ticket.id, ticket]))
  const activeThreads = store.threads.active()
  const subscribedThreads = store.read?.subscribedThreads?.() ?? []
  const threadMap = new Map<string, (typeof activeThreads)[number]>()
  for (const thread of activeThreads) threadMap.set(thread.key, thread)
  for (const thread of subscribedThreads) if (!threadMap.has(thread.key)) threadMap.set(thread.key, thread)
  const owners = store.triggers ? ownersOf(store) : undefined
  const threadItems: MonitorThreadSummary[] = [...threadMap.values()]
    .map(thread => {
      const liveTickets = thread.subscriptions
        .map(id => openById.get(id))
        .filter((ticket): ticket is Ticket => Boolean(ticket))
        .map(ticket => ({ id: ticket.id, title: ticket.title }))
      const pollError = attribute(thread.meta?.pollError)
      const pending = owners && store.triggers
        ? awaitingEval({ store, owners }, thread).length
        : (thread.pending?.length ?? 0)
      const stage: ThreadStage = pollError
        ? 'error'
        : thread.evaluating
          ? 'evaluating'
          : pending > 0
            ? 'queued'
            : liveTickets.length > 0
              ? 'subscribed'
              : thread.subscriptions.length > 0
                ? 'dormant'
                : 'unsubscribed'
      const rawFacts = thread.meta?.facts as ThreadFacts | undefined
      const facts = rawFacts && Object.keys(rawFacts).length > 0 ? rawFacts : undefined
      const firstFact = facts
        ? Object.values(facts).map(fact => typeof fact.value === 'string' ? fact.value.trim() : (fact.value.zh || fact.value.en || '').trim()).find(Boolean)
        : undefined
      const resolvedTitle = typeof store.read?.firstTrigger === 'function'
        ? threadTitle(store, thread)
        : (attribute(thread.meta?.label) ?? thread.key)
      const title = resolvedTitle === thread.key
        ? (liveTickets[0]?.title ?? firstFact ?? thread.key)
        : resolvedTitle
      const latestTrigger = store.read?.threadTriggers?.(thread.key, 1)?.[0]
      const latestRaw = latestTrigger ? preview(latestTrigger.text, 90) : undefined
      const latestPreview = latestRaw && latestRaw !== title ? latestRaw : undefined
      return {
        key: thread.key,
        source: thread.ref.source,
        title,
        stage,
        pending,
        subscribed: liveTickets.length > 0,
        evaluating: Boolean(thread.evaluating),
        ...(facts ? { facts } : {}),
        ...(latestPreview ? { latestPreview } : {}),
        ...(pollError ? { pollError } : {}),
        tickets: liveTickets,
        updatedAt: thread.lastAt ?? thread.createdAt,
      }
    })
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  const subscribedCount = threadItems.filter(item => item.subscribed).length
  const evaluatingThreads = activeThreads.filter(thread => thread.evaluating)
  const evaluatingCount = evaluatingThreads.length
  const overdueCount = evaluatingThreads.filter(thread => thread.evaluating!.deadline < capturedAt).length
  const received24h = Object.values(triggerStats).reduce((sum, item) => sum + item.received, 0)
  const flow24h = store.read?.flow?.(since) ?? { judged: 0, accepted: 0 }
  const failingReplies = store.read?.failingReplies?.().length ?? 0
  const dropped24h = store.read?.droppedSince?.(since) ?? 0
  const sourceErrors = (monitorSources ?? [])
    .filter(source => source.enabled && (source.state === 'error' || source.state === 'setup'))
    .map(({ id, title }) => ({ id, title }))
  const rules: MonitorRuleSummary[] = routing?.rules
    ? [...routing.rules]
        .sort((left, right) => right.priority - left.priority)
        .map(rule => ({
          id: rule.id,
          targetId: rule.targetId,
          ...(rule.match.sources?.length ? { sources: rule.match.sources } : {}),
          ...(rule.match.mandateStrength ? { mandateStrength: rule.match.mandateStrength } : {}),
        }))
    : []

  const watchdogMinutes = settings.executor?.watchdogMinutes ?? 0
  const semanticEnabled = Boolean(settings.executor?.semanticWatchdog?.enabled && watchdogMinutes > 0)
  const watchdogState = typeof store.get === 'function' ? store.get(KV.watchdog.incidents) : undefined
  const activeIncidents: MonitorWatchdogIncident[] = (watchdogState?.active ?? []).map(item => {
    const ticket = item.ticketId ? (openById.get(item.ticketId) ?? store.tickets.get?.(item.ticketId)) : undefined
    const thread = item.threadKey ? (threadMap.get(item.threadKey) ?? store.threads.get?.(item.threadKey)) : undefined
    const resolvedThreadTitle = thread
      ? (typeof store.read?.firstTrigger === 'function' ? threadTitle(store, thread) : (attribute(thread.meta?.label) ?? thread.key))
      : undefined
    return {
      id: item.id,
      kind: item.kind,
      level: item.level,
      firstSeenAt: item.firstSeenAt,
      lastSeenAt: item.lastSeenAt,
      ...(item.nodeId ? { nodeId: item.nodeId } : {}),
      ...(ticket ? { ticket: { id: ticket.id, title: ticket.title } } : {}),
      ...(thread ? { thread: { key: thread.key, title: resolvedThreadTitle ?? thread.key } } : {}),
    }
  })
  const watchdogDiagnoses: MonitorWatchdogDiagnosis[] = (semanticEnabled && typeof store.get === 'function')
    ? tickets.flatMap(ticket => {
        const result = currentDiagnosis(store, ticket, owner)
        if (!result || !['diverged', 'stalled', 'insufficient'].includes(result.category)) return []
        return [{ id: ticket.id, title: ticket.title, at: result.at, category: result.category as 'diverged' | 'stalled' | 'insufficient' }]
      })
    : []

  const architecture: MonitorArchitecture = {
    threads: {
      activeCount: threadItems.length,
      subscribedCount,
      evaluatingCount,
      received24h,
      items: threadItems.slice(0, 16),
    },
    eval: {
      mode: settings.eval?.mode ?? 'observe',
      ...(settings.eval?.model?.model ? { model: settings.eval.model.model } : {}),
      enabledRules: settings.policy?.rules?.filter(rule => rule.enabled).length ?? 0,
      judged24h: flow24h.judged,
      accepted24h: flow24h.accepted,
      evaluatingCount,
      overdueCount,
    },
    routing: {
      ...(routing?.defaultTargetId ? { defaultTargetId: routing.defaultTargetId } : {}),
      ruleCount: rules.length,
      aiTargetCount: enabledTargets.filter(target => target.strategyKind === 'natural-language').length,
      rules,
    },
    delivery: {
      reviewGate: Boolean(settings.executor?.reviewGate),
      pendingReview: review,
      pendingAnswer,
      pendingAttention: pendingTickets.length,
      pendingBlockedOrFailed,
      failingReplies,
      dropped24h,
    },
    attention: {
      pendingTicketCount: pendingTickets.length,
      pendingTickets: pendingTickets.slice(0, 12),
      sourceErrors,
      failingReplies,
      evalOverdue: overdueCount,
      watchdogIncidents: activeIncidents.length,
    },
    watchdog: {
      enabled: watchdogMinutes > 0,
      intervalMinutes: watchdogMinutes,
      semanticEnabled,
      ...(watchdogState?.lastPatrolAt ? { lastPatrolAt: watchdogState.lastPatrolAt } : {}),
      activeCount: activeIncidents.length,
      incidents: activeIncidents.slice(0, 12),
      diagnoses: watchdogDiagnoses.slice(0, 12),
    },
    openTickets: openTickets.slice(0, 24),
  }

  return {
    capturedAt,
    paused: settings.paused,
    capacity: { active: active.size, max: settings.executor.maxWorkers, queued, idle, review, open: tickets.length, evaluating: evaluatingCount },
    ...(monitorSources ? { sources: monitorSources } : {}),
    targets: enabledTargets,
    architecture,
    workers,
    events: recent.slice(0, 48),
  }
}

/** Read the local ledger tail by the ledger cursor, which can be ahead of the watcher's observation. */
function localActivity(store: Store, ref: import('@superagent-studio/contracts/hosted').AttemptRef): HostedObservation[] {
  const ledger = store.execution
  const after = Math.max(0, ledger.latestEventSeq(ref.attemptId) - 12)
  return ledger.readEvents(ref, after, 12).events.map(({ seq, occurredAt: at, payload }) => ({ seq, at, type: payload.kind,
    ...(payload.kind === 'progress' && payload.tool ? { tool: payload.tool.category, status: payload.tool.status } : {}),
    ...(payload.kind === 'turn.ended' ? { status: payload.status } : {}) }))
}
