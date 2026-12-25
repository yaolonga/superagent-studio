/** Live SuperAgent architecture map & precision navigation hub with in-place node inspection. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ExecutionMonitorView,
  MonitorEvent,
  MonitorEventKind,
  MonitorPlacement,
  MonitorSource,
  MonitorTarget,
  MonitorThreadSummary,
  MonitorWorker,
} from '../app/views/execution-monitor.ts'
import { cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
import { usePoll } from './api.ts'
import { Button, Icon, type IconName } from './controls.tsx'
import { threadMark } from './marks.ts'
import { usePanel } from './provider.tsx'
import { settingsRoute, type Route } from './route.ts'
import { CliIcon } from './settings/cli-workers.tsx'
import { SourceIcon } from './source-icons.tsx'
import { localized, readableMarkers, threadSource, valueLabel, type T } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'
import styles from './execution-monitor.css?raw'

const eventStyle = {
  received: ['inbox', 'neutral'], evaluating: ['decision', 'brand'], routed: ['queue', 'brand'], direct: ['message', 'brand'],
  dispatch: ['play', 'brand'], input: ['inbox', 'neutral'], assistant: ['session', 'neutral'], tool: ['settings', 'neutral'],
  result: ['review', 'success'], artifact: ['pull', 'success'], approval: ['ask', 'warn'], warning: ['alert', 'error'],
  turn: ['refresh', 'neutral'], waiting: ['clock', 'warn'], review: ['review', 'success'], reply: ['message', 'success'], ended: ['stop', 'neutral'],
} as const satisfies Record<MonitorEventKind, readonly [IconName, string]>
const fallbackEventStyle = ['alert', 'error'] as const satisfies readonly [IconName, string]

type FlowTone = 'brand' | 'delivery' | 'neutral'

const agent = (id: string) => id === 'dsh' ? 'DSH' : cliTitle(id)
const clock = (value: string) => new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const eventPresentation = (kind: string): readonly [IconName, string] =>
  (eventStyle as Record<string, readonly [IconName, string]>)[kind] ?? fallbackEventStyle
const eventLabel = (t: T, item: MonitorEvent) => item.kind === 'tool' && item.status ? t(`monitor.tool.${item.status}`)
  : Object.prototype.hasOwnProperty.call(eventStyle, item.kind) ? t(`monitor.event.${item.kind}`) : t('monitor.event.warning')
const displayTitle = (value: string) => {
  const compact = value.replace(/\s+/g, ' ').trim()
  return compact.length > 120 ? `${compact.slice(0, 117)}…` : compact
}
const sourceIconId = (source: Pick<MonitorSource, 'id' | 'provider'>) =>
  source.id === 'github' && source.provider === 'gitea' ? 'gitea' : source.id
const sourceTone = (state: MonitorSource['state']): 'ok' | 'warn' | 'error' | 'muted' =>
  state === 'ready' ? 'ok' : state === 'error' || state === 'missing' ? 'error' : state === 'off' ? 'muted' : 'warn'
const workspaceDriverKey = (placement: MonitorPlacement, providerId: string) =>
  `${placement === 'embedded' ? 'embedded-dsh' : 'hosted-agent'}:${placement}:${providerId}`
const recentMs = 15_000

type GraphWorker = {
  key: string
  targetId: string
  providerId: string
  placement: MonitorPlacement
  nodeId?: string
  nodeName?: string
  model?: string
  isDefault: boolean
  strategyKind?: 'fixed' | 'natural-language'
  online?: boolean
  enabled: boolean
  workers: MonitorWorker[]
  runningCount: number
  active: boolean
}

type WorkerCluster = {
  id: string
  placement: MonitorPlacement
  label: string
  online?: boolean
  items: GraphWorker[]
}

type NodeSelection =
  | { kind: 'source'; sourceId?: string }
  | { kind: 'threads' }
  | { kind: 'direct' }
  | { kind: 'eval' }
  | { kind: 'execution' }
  | { kind: 'worker'; key: string; label: string; placement: MonitorPlacement; providerId: string; nodeId?: string }
  | { kind: 'delivery' }
  | { kind: 'watchdog' }

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number; cx: number; cy: number }
type GraphMetrics = { width: number; height: number; boxes: Record<string, Box> }
type LinkSpec = {
  id: string
  from: string
  to: string
  tone: FlowTone
  d: string
  start: readonly [number, number]
  flowing: boolean
  ambient: boolean
  delay: number
}

function matchesWorkerTarget(
  target: { placement: MonitorPlacement; providerId: string; nodeId?: string },
  item: { placement?: MonitorPlacement; providerId?: string; nodeId?: string },
): boolean {
  if (item.placement !== target.placement) return false
  if (target.placement === 'embedded') return true
  if (item.providerId !== target.providerId) return false
  if (target.placement === 'remote' && target.nodeId && item.nodeId && target.nodeId !== item.nodeId) return false
  return true
}

function workerNodeTitle(t: T, item: Pick<GraphWorker, 'placement' | 'providerId'>): string {
  return item.placement === 'embedded' ? t('executionRoutingBuiltin') : agent(item.providerId)
}

function workerNodeLocation(t: T, item: Pick<GraphWorker, 'placement' | 'nodeId' | 'nodeName'>): string {
  if (item.placement === 'embedded') return t('placement.embedded')
  if (item.placement === 'local') return t('executionRoutingLocal')
  const remoteLabel = item.nodeName || item.nodeId
  return remoteLabel ? `${t('placement.remote')} · ${remoteLabel}` : t('placement.remote')
}

function resolveGraphWorkers(data: ExecutionMonitorView, signals: MonitorEvent[]): GraphWorker[] {
  const result: GraphWorker[] = []
  const matchedTickets = new Set<string>()
  const pushTarget = (target: MonitorTarget, enabled: boolean) => {
    const workers = data.workers.filter(worker => matchesWorkerTarget(target, worker))
    for (const worker of workers) matchedTickets.add(worker.ticketId)
    const runningCount = workers.filter(worker => worker.state === 'running' || worker.state === 'starting').length
    const activeSignal = signals.some(item => matchesWorkerTarget(target, item)
      && ['tool', 'turn', 'assistant', 'dispatch', 'input'].includes(item.kind))
    const inferredNodeName = target.nodeName ?? workers.find(worker => worker.nodeName)?.nodeName
    result.push({
      key: `worker:${target.id}`,
      targetId: target.id,
      providerId: target.providerId,
      placement: target.placement,
      ...(target.nodeId ? { nodeId: target.nodeId } : {}),
      ...(inferredNodeName ? { nodeName: inferredNodeName } : {}),
      ...(target.model ? { model: target.model } : {}),
      isDefault: target.isDefault,
      strategyKind: target.strategyKind,
      ...(target.online !== undefined ? { online: target.online } : {}),
      enabled,
      workers,
      runningCount,
      active: runningCount > 0 || activeSignal,
    })
  }

  for (const target of data.targets ?? []) pushTarget(target, true)

  const orphans = data.workers.filter(worker => !matchedTickets.has(worker.ticketId))
  const seenOrphans = new Set<string>()
  for (const worker of orphans) {
    const dedupe = `${worker.placement}:${worker.providerId}:${worker.nodeId ?? ''}`
    if (seenOrphans.has(dedupe)) continue
    seenOrphans.add(dedupe)
    const enabledFallback = !(data.targets && data.targets.length > 0)
    pushTarget({
      id: dedupe,
      providerId: worker.providerId,
      placement: worker.placement,
      ...(worker.nodeId ? { nodeId: worker.nodeId } : {}),
      ...(worker.nodeName ? { nodeName: worker.nodeName } : {}),
      isDefault: false,
      strategyKind: 'fixed',
    }, enabledFallback)
  }

  if (result.length === 0) {
    pushTarget({
      id: 'builtin-dsh',
      providerId: 'dsh',
      placement: 'embedded',
      isDefault: true,
      strategyKind: 'fixed',
    }, true)
  }

  return result
}

function groupWorkerClusters(t: T, workers: readonly GraphWorker[]): WorkerCluster[] {
  const embedded = workers.filter(item => item.placement === 'embedded')
  const local = workers.filter(item => item.placement === 'local')
  const remoteMap = new Map<string, GraphWorker[]>()
  for (const item of workers) {
    if (item.placement !== 'remote') continue
    const key = item.nodeId || item.nodeName || 'remote'
    const bucket = remoteMap.get(key)
    if (bucket) bucket.push(item)
    else remoteMap.set(key, [item])
  }
  const clusters: WorkerCluster[] = []
  if (embedded.length) {
    clusters.push({ id: 'cluster:embedded', placement: 'embedded', label: t('monitorClusterEmbedded'), items: embedded })
  }
  if (local.length) {
    clusters.push({ id: 'cluster:local', placement: 'local', label: t('monitorClusterLocal'), items: local })
  }
  for (const [key, items] of remoteMap) {
    const name = items.find(item => item.nodeName)?.nodeName || key
    const online = items.some(item => item.online === true) ? true : items.every(item => item.online === false) ? false : undefined
    clusters.push({
      id: `cluster:remote:${key}`,
      placement: 'remote',
      label: t('monitorClusterRemote', { name }),
      ...(online !== undefined ? { online } : {}),
      items,
    })
  }
  return clusters
}

function selectionNodeId(selection: NodeSelection | null): string | null {
  if (!selection) return null
  switch (selection.kind) {
    case 'source': return selection.sourceId ? `source:${selection.sourceId}` : 'trigger'
    case 'threads': return 'threads'
    case 'direct': return 'direct'
    case 'eval': return 'eval'
    case 'execution': return 'execution'
    case 'worker': return selection.key
    case 'delivery': return 'overview'
    case 'watchdog': return 'watchdog'
  }
}

function fallbackMetrics(sourceKeys: readonly string[], workerKeys: readonly string[]): GraphMetrics {
  const width = 760
  const height = 640
  const center = width / 2
  const makeBox = (cx: number, top: number, w: number, h: number): Box => ({
    left: cx - w / 2, top, right: cx + w / 2, bottom: top + h, width: w, height: h, cx, cy: top + h / 2,
  })
  const boxes: Record<string, Box> = {
    threads: makeBox(center, 110, 272, 54),
    direct: makeBox(center - 156, 202, 232, 62),
    eval: makeBox(center + 144, 202, 260, 62),
    execution: makeBox(center, 304, 286, 58),
    overview: makeBox(center, 558, 276, 58),
  }

  const sCount = Math.max(1, sourceKeys.length)
  const sGap = 12
  const sW = sCount === 1 ? 260 : Math.min(184, Math.max(132, Math.floor((560 - sGap * (sCount - 1)) / sCount)))
  const sTotal = sCount * sW + (sCount - 1) * sGap
  const sStart = center - sTotal / 2 + sW / 2
  sourceKeys.forEach((key, index) => {
    boxes[key] = makeBox(sStart + index * (sW + sGap), 20, sW, 54)
  })

  const wCount = Math.max(1, workerKeys.length)
  const wGap = 12
  const wW = Math.min(196, Math.max(136, Math.floor((600 - wGap * (wCount - 1)) / wCount)))
  const wTotal = wCount * wW + (wCount - 1) * wGap
  const wStart = center - wTotal / 2 + wW / 2
  workerKeys.forEach((key, index) => {
    boxes[key] = makeBox(wStart + index * (wW + wGap), 414, wW, 86)
  })
  return { width, height, boxes }
}

function curveDown(sx: number, sy: number, tx: number, ty: number, ratio = 0.52): string {
  if (Math.abs(sx - tx) < 3) return `M ${sx} ${sy} L ${tx} ${ty}`
  const midY1 = sy + (ty - sy) * ratio
  const midY2 = sy + (ty - sy) * (1 - ratio)
  return `M ${sx} ${sy} C ${sx} ${midY1} ${tx} ${midY2} ${tx} ${ty}`
}

function buildFlowLinks(
  metrics: GraphMetrics,
  enabledSources: readonly MonitorSource[],
  graphWorkers: readonly GraphWorker[],
  events: readonly MonitorEvent[],
  ambientOn: boolean,
  hasSubscribedThreads: boolean,
) {
  const { width, boxes } = metrics
  const threadsBox = boxes.threads
  const directBox = boxes.direct
  const evalBox = boxes.eval
  const exec = boxes.execution
  const overview = boxes.overview
  const sourceEntries = enabledSources.length > 0
    ? enabledSources.map(source => ({ key: `source:${source.id}`, source }))
    : [{ key: 'trigger', source: undefined as MonitorSource | undefined }]
  const sourceBoxes = sourceEntries
    .map(entry => ({ ...entry, box: boxes[entry.key] }))
    .filter((entry): entry is { key: string; source: MonitorSource | undefined; box: Box } => Boolean(entry.box))

  if (!sourceBoxes.length || !threadsBox || !directBox || !evalBox || !exec || !overview) {
    return { links: [] as LinkSpec[], replyBadge: undefined }
  }

  const has = (...kinds: MonitorEventKind[]) => events.some(item => kinds.includes(item.kind))
  const links: LinkSpec[] = []

  // Tier 1 (Enabled sources) -> Tier 2 (Triggers & Threads)
  sourceBoxes.forEach(({ key, source, box }, index) => {
    const srcEvents = source ? events.filter(item => item.source === source.id) : events
    const flowing = srcEvents.some(item => item.kind === 'received' || item.kind === 'direct')
    const srcAmbient = ambientOn && (!source || source.state === 'ready' || source.state === 'starting')
    links.push({
      id: `src-${key}`,
      from: key,
      to: 'threads',
      tone: 'brand',
      d: curveDown(box.cx, box.bottom, threadsBox.cx, threadsBox.top - 5, 0.55),
      start: [box.cx, box.bottom],
      flowing,
      ambient: srcAmbient,
      delay: index * 0.14,
    })
  })

  // Tier 2 (Threads) -> Tier 3 Left (Subscription Fan-out) -> Tier 4 (Tickets)
  const directFlowing = has('direct')
  links.push({
    id: 'threads-direct',
    from: 'threads',
    to: 'direct',
    tone: 'brand',
    d: curveDown(threadsBox.cx - threadsBox.width * 0.22, threadsBox.bottom, directBox.cx, directBox.top - 5, 0.55),
    start: [threadsBox.cx - threadsBox.width * 0.22, threadsBox.bottom],
    flowing: directFlowing,
    ambient: ambientOn && (hasSubscribedThreads || directFlowing),
    delay: 0.35,
  })
  links.push({
    id: 'direct-tickets',
    from: 'direct',
    to: 'execution',
    tone: 'brand',
    d: curveDown(directBox.cx, directBox.bottom, exec.cx - exec.width * 0.22, exec.top - 5, 0.45),
    start: [directBox.cx, directBox.bottom],
    flowing: directFlowing,
    ambient: ambientOn && (hasSubscribedThreads || directFlowing),
    delay: 0.7,
  })

  // Tier 2 (Threads) -> Tier 3 Right (Eval) -> Tier 4 (Tickets)
  links.push({
    id: 'threads-eval',
    from: 'threads',
    to: 'eval',
    tone: 'brand',
    d: curveDown(threadsBox.cx + threadsBox.width * 0.22, threadsBox.bottom, evalBox.cx, evalBox.top - 5, 0.55),
    start: [threadsBox.cx + threadsBox.width * 0.22, threadsBox.bottom],
    flowing: has('received', 'evaluating'),
    ambient: ambientOn,
    delay: 0.4,
  })
  links.push({
    id: 'eval-tickets',
    from: 'eval',
    to: 'execution',
    tone: 'brand',
    d: curveDown(evalBox.cx, evalBox.bottom, exec.cx + exec.width * 0.22, exec.top - 5, 0.45),
    start: [evalBox.cx, evalBox.bottom],
    flowing: has('routed'),
    ambient: ambientOn,
    delay: 0.75,
  })

  // Tier 4 (Tickets & Router) -> Tier 5 (Enabled Workers) -> Tier 6 (Review & Channel)
  const workerBoxes = graphWorkers.map(worker => boxes[worker.key]).filter((box): box is Box => Boolean(box))
  const firstRowTop = workerBoxes.length ? Math.min(...workerBoxes.map(box => box.top)) : 0
  const lastRowBottom = workerBoxes.length ? Math.max(...workerBoxes.map(box => box.bottom)) : 0
  graphWorkers.forEach((worker, index) => {
    const wb = boxes[worker.key]
    if (!wb) return
    const workerEvents = events.filter(event => matchesWorkerTarget(worker, event))
    const inFlowing = worker.runningCount > 0 || workerEvents.some(item => ['input', 'dispatch', 'tool', 'turn', 'assistant'].includes(item.kind))
    const outFlowing = workerEvents.some(item => ['result', 'approval', 'artifact', 'review'].includes(item.kind))
    const workerAmbient = ambientOn && worker.online !== false
    const stagger = (index % 5) * 0.15

    links.push({
      id: `in-${worker.key}`,
      from: 'execution',
      to: worker.key,
      tone: 'brand',
      d: Math.abs(exec.cx - wb.cx) < 3 && Math.abs(wb.top - firstRowTop) < 16
        ? `M ${exec.cx} ${exec.bottom} L ${wb.cx} ${wb.top - 5}`
        : curveDown(exec.cx, exec.bottom, wb.cx, wb.top - 5, 0.56),
      start: [exec.cx, exec.bottom],
      flowing: inFlowing,
      ambient: workerAmbient,
      delay: 1.05 + stagger,
    })

    links.push({
      id: `out-${worker.key}`,
      from: worker.key,
      to: 'overview',
      tone: 'delivery',
      d: Math.abs(wb.cx - overview.cx) < 3 && Math.abs(wb.bottom - lastRowBottom) < 16
        ? `M ${wb.cx} ${wb.bottom} L ${overview.cx} ${overview.top - 5}`
        : curveDown(wb.cx, wb.bottom, overview.cx, overview.top - 5, 0.44),
      start: [wb.cx, wb.bottom],
      flowing: outFlowing,
      ambient: workerAmbient,
      delay: 1.55 + stagger,
    })
  })

  // Right return loop: Tier 6 (Review & Channel) -> Tier 1 rightmost source
  const rightmostSource = sourceBoxes.reduce((best, cur) => cur.box.right > best.box.right ? cur : best, sourceBoxes[0]!)
  const maxContentRight = Math.max(rightmostSource.box.right, threadsBox.right, evalBox.right, exec.right, overview.right, ...workerBoxes.map(box => box.right))
  const rightCorridor = Math.min(width - 14, Math.max(overview.right + 44, rightmostSource.box.right + 32, maxContentRight + 16))
  const rightRadius = Math.max(6, Math.min(16, (rightCorridor - Math.max(overview.right, rightmostSource.box.right)) * 0.42))
  links.push({
    id: 'reply',
    from: 'overview',
    to: rightmostSource.key,
    tone: 'delivery',
    d: `M ${overview.right} ${overview.cy} H ${rightCorridor - rightRadius} Q ${rightCorridor} ${overview.cy} ${rightCorridor} ${overview.cy - rightRadius} V ${rightmostSource.box.cy + rightRadius} Q ${rightCorridor} ${rightmostSource.box.cy} ${rightCorridor - rightRadius} ${rightmostSource.box.cy} H ${rightmostSource.box.right + 5}`,
    start: [overview.right, overview.cy],
    flowing: has('reply', 'review'),
    ambient: ambientOn,
    delay: 2.0,
  })

  const clampX = (x: number) => Math.max(54, Math.min(width - 54, x))
  return {
    links,
    replyBadge: { left: clampX(rightCorridor), top: threadsBox.cy },
  }
}

function FlowOverlay({ metrics, links, focusNodeId }: {
  metrics: GraphMetrics; links: readonly LinkSpec[]; focusNodeId: string | null
}) {
  return <svg aria-hidden="true" className="dt-monitor-links" viewBox={`0 0 ${metrics.width} ${metrics.height}`} preserveAspectRatio="none">
    <defs>
      <marker id="dt-arrow-idle" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
        <path d="M0.8 0.9L5.4 3L0.8 5.1" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      </marker>
    </defs>
    {links.map(item => {
      const surgeDelay = `${(item.delay * 0.32).toFixed(2)}s`
      const ambientDelay = `${item.delay.toFixed(2)}s`
      const isTraced = focusNodeId !== null && (item.from === focusNodeId || item.to === focusNodeId)
      const isDimmed = focusNodeId !== null && !isTraced
      return (
        <g key={item.id}
          className={`dt-flow-tone-${item.tone}${item.flowing ? ' is-live' : ''}${isTraced ? ' is-traced' : ''}${isDimmed ? ' is-dimmed' : ''}`}
          data-link={item.id}>
          <path d={item.d} className="dt-monitor-track" markerEnd="url(#dt-arrow-idle)" />
          <circle cx={item.start[0]} cy={item.start[1]} r="2.3" className="dt-monitor-socket" />
          {item.ambient && !item.flowing && (
            <g className="dt-monitor-ambient-group">
              <path d={item.d} pathLength={100} className="dt-monitor-stream dt-beam-tail" style={{ animationDelay: ambientDelay }} />
              <path d={item.d} pathLength={100} className="dt-monitor-stream dt-beam-mid" style={{ animationDelay: ambientDelay }} />
              <path d={item.d} pathLength={100} className="dt-monitor-stream dt-beam-head" style={{ animationDelay: ambientDelay }} />
            </g>
          )}
          {item.flowing && (
            <g className="dt-monitor-live-group">
              <path d={item.d} pathLength={100} className="dt-monitor-edge is-flowing dt-surge-tail" style={{ animationDelay: surgeDelay }} />
              <path d={item.d} pathLength={100} className="dt-monitor-surge dt-surge-mid" style={{ animationDelay: surgeDelay }} />
              <path d={item.d} pathLength={100} className="dt-monitor-surge dt-surge-head" style={{ animationDelay: surgeDelay }} />
            </g>
          )}
        </g>
      )
    })}
  </svg>
}

function AttentionStrip({ data, onSelect }: { data: ExecutionMonitorView; onSelect: (next: NodeSelection) => void }) {
  const { t, navigate } = usePanel()
  const attention = data.architecture?.attention
  if (!attention) return null
  const { pendingTickets, sourceErrors, failingReplies, evalOverdue } = attention
  const pendingCount = attention.pendingTicketCount ?? pendingTickets.length
  const watchdogCount = attention.watchdogIncidents ?? data.architecture?.watchdog?.activeCount ?? 0
  const semanticCount = data.architecture?.watchdog?.diagnoses.length ?? 0
  const hasAny = pendingCount > 0 || watchdogCount > 0 || semanticCount > 0 || sourceErrors.length > 0 || failingReplies > 0 || evalOverdue > 0
  if (!hasAny) return null
  return (
    <div className="dt-monitor-attention" role="region" aria-label={t('monitorAttentionLead')}>
      <span className="dt-attention-lead"><Icon name="alert" size={14} />{t('monitorAttentionLead')}</span>
      <div className="dt-attention-items">
        {pendingCount > 0 && (
          <button type="button" className="dt-attention-pill is-warn"
            onClick={() => navigate(pendingCount === 1 && pendingTickets[0] ? { page: 'execution', id: pendingTickets[0].id } : { page: 'overview' })}>
            {t('monitorAttentionPending', { count: pendingCount })}
          </button>
        )}
        {pendingTickets.slice(0, 3).map(ticket => (
          <button key={ticket.id} type="button" className="dt-attention-pill dt-attention-ticket" title={ticket.title}
            onClick={() => navigate({ page: 'execution', id: ticket.id })}>
            {ticket.title}
          </button>
        ))}
        {watchdogCount > 0 && (
          <button type="button" className="dt-attention-pill is-warn"
            onClick={() => onSelect({ kind: 'watchdog' })}>
            {t('monitorAttentionWatchdog', { count: watchdogCount })}
          </button>
        )}
        {semanticCount > 0 && (
          <button type="button" className="dt-attention-pill is-warn"
            onClick={() => onSelect({ kind: 'watchdog' })}>
            {t('monitorAttentionSemantic', { count: semanticCount })}
          </button>
        )}
        {sourceErrors.map(source => (
          <button key={source.id} type="button" className="dt-attention-pill is-error"
            onClick={() => navigate(settingsRoute('source', { source: source.id }))}>
            {t('monitorAttentionSourceErr', { name: localized(t, source.title) })}
          </button>
        ))}
        {failingReplies > 0 && (
          <button type="button" className="dt-attention-pill is-error" onClick={() => navigate({ page: 'overview' })}>
            {t('monitorAttentionFailing', { count: failingReplies })}
          </button>
        )}
        {evalOverdue > 0 && (
          <button type="button" className="dt-attention-pill is-warn" onClick={() => navigate({ page: 'trigger', query: { filter: 'evaluating' } })}>
            {t('monitorAttentionOverdue', { count: evalOverdue })}
          </button>
        )}
      </div>
      <Button size="sm" variant="ghost" icon={<Icon name="external" size={12} />} onClick={() => navigate({ page: 'overview' })}>
        {t('monitorActionOverview')}
      </Button>
    </div>
  )
}

function Topology({ data, stale, selection, onSelect, graphWorkers, signals }: {
  data: ExecutionMonitorView
  stale: boolean
  selection: NodeSelection | null
  onSelect: (next: NodeSelection | null) => void
  graphWorkers: readonly GraphWorker[]
  signals: readonly MonitorEvent[]
}) {
  const { t, navigate } = usePanel()
  const graphRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef<Record<string, HTMLElement | null>>({})
  const [measured, setMeasured] = useState<GraphMetrics | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)

  const enabledSources = useMemo(() => (data.sources ?? []).filter(source => source.enabled), [data.sources])
  const disabledSourceCount = useMemo(() => (data.sources ?? []).filter(source => !source.enabled).length, [data.sources])
  const clusters = useMemo(() => groupWorkerClusters(t, graphWorkers), [t, graphWorkers])

  const layoutSignature = `${enabledSources.map(s => s.id).join(',')}|${graphWorkers.map(w => w.key).join(',')}`

  const updateMeasured = () => {
    const container = graphRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const boxes: Record<string, Box> = {}
    for (const [key, el] of Object.entries(nodeRefs.current)) {
      if (!el) continue
      const r = el.getBoundingClientRect()
      const left = r.left - rect.left
      const top = r.top - rect.top
      boxes[key] = { left, top, right: left + r.width, bottom: top + r.height, width: r.width, height: r.height, cx: left + r.width / 2, cy: top + r.height / 2 }
    }
    setMeasured(prev => {
      if (prev && Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5
        && Object.keys(prev.boxes).length === Object.keys(boxes).length
        && Object.entries(boxes).every(([k, b]) => {
          const o = prev.boxes[k]
          return o && Math.abs(o.left - b.left) < 0.5 && Math.abs(o.top - b.top) < 0.5
            && Math.abs(o.width - b.width) < 0.5 && Math.abs(o.height - b.height) < 0.5
        })) return prev
      return { width: rect.width, height: rect.height, boxes }
    })
  }

  useLayoutEffect(() => {
    updateMeasured()
    const container = graphRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateMeasured)
    observer.observe(container)
    return () => observer.disconnect()
  }, [layoutSignature])

  useEffect(() => {
    window.addEventListener('resize', updateMeasured)
    return () => window.removeEventListener('resize', updateMeasured)
  }, [])

  const sourceKeys = enabledSources.length > 0 ? enabledSources.map(source => `source:${source.id}`) : ['trigger']
  const metrics = useMemo(() => {
    if (measured && measured.width > 0 && measured.boxes.threads && measured.boxes.direct && measured.boxes.eval && measured.boxes.overview) return measured
    return fallbackMetrics(sourceKeys, graphWorkers.map(item => item.key))
  }, [measured, sourceKeys, graphWorkers])

  const ambientOn = !stale && !data.paused
  const threadStats = data.architecture?.threads
  const subscribedCount = threadStats?.subscribedCount ?? 0
  const { links, replyBadge } = useMemo(
    () => buildFlowLinks(metrics, enabledSources, graphWorkers, signals, ambientOn, subscribedCount > 0),
    [metrics, enabledSources, graphWorkers, signals, ambientOn, subscribedCount],
  )

  const selectedId = selectionNodeId(selection)
  const focusNodeId = hoveredId ?? selectedId
  const connectedNodes = useMemo(() => {
    if (!focusNodeId) return null
    if (focusNodeId === 'watchdog') {
      return new Set<string>(['watchdog', 'eval', 'execution', 'overview', ...graphWorkers.map(worker => worker.key)])
    }
    const set = new Set<string>([focusNodeId])
    for (const link of links) {
      if (link.from === focusNodeId) set.add(link.to)
      if (link.to === focusNodeId) set.add(link.from)
    }
    return set
  }, [focusNodeId, links, graphWorkers])

  const count = (kind: MonitorEventKind) => signals.filter(item => item.kind === kind).length
  const { capacity, architecture } = data
  const enabledWorkerCount = graphWorkers.filter(item => item.enabled).length

  const setRef = (key: string) => (el: HTMLElement | null) => {
    nodeRefs.current[key] = el
  }

  const toggle = (next: NodeSelection) => {
    const nextId = selectionNodeId(next)
    onSelect(selectedId === nextId ? null : next)
  }

  const nodeTraceClass = (id: string) => connectedNodes && !connectedNodes.has(id) ? ' is-dimmed' : ''

  return <section className="dt-monitor-scene" aria-label={t('monitorTopology')}>
    <div className="dt-monitor-scene-head">
      <div className="dt-monitor-scene-title">
        <h3>{t('monitorTopology')}</h3>
        {enabledSources.length > 0 && <span className="dt-monitor-enabled-pill">{t('monitorEnabledSources', { count: enabledSources.length })}</span>}
        <span className="dt-monitor-enabled-pill">{t('monitorEnabledWorkers', { count: enabledWorkerCount })}</span>
        {disabledSourceCount > 0 && <span className="dt-monitor-muted-pill">{t('monitorDisabledSourcesHint', { count: disabledSourceCount })}</span>}
      </div>
      <span className={`dt-monitor-window${stale ? ' is-stale' : ''}`}><i />{stale ? t('monitorStale') : t('monitorWindow')}</span>
    </div>

    <div
      ref={graphRef}
      className="dt-monitor-graph"
      onClick={event => {
        if (event.target === event.currentTarget) onSelect(null)
      }}
    >
      <FlowOverlay metrics={metrics} links={links} focusNodeId={focusNodeId} />

      {replyBadge && (
        <span className={`dt-monitor-rail-badge dt-monitor-reply${count('reply') > 0 ? ' is-active' : ''}`}
          style={{ left: `${replyBadge.left}px`, top: `${replyBadge.top}px` }}>
          {t('monitorReply')} · {count('reply')}
        </span>
      )}

      {/* Tier 1: Enabled Message Sources */}
      <div className="dt-monitor-tier dt-monitor-tier-sources">
        {enabledSources.length > 0 ? enabledSources.map(source => {
          const nodeKey = `source:${source.id}`
          const recentCount = signals.filter(item => item.source === source.id && (item.kind === 'received' || item.kind === 'direct')).length
          const isSelected = selectedId === nodeKey
          const isActive = recentCount > 0
          const tone = sourceTone(source.state)
          return (
            <button
              key={source.id}
              ref={setRef(nodeKey)}
              type="button"
              title={t('monitorDblClickHint')}
              aria-pressed={isSelected}
              onMouseEnter={() => setHoveredId(nodeKey)}
              onMouseLeave={() => setHoveredId(null)}
              onClick={event => { event.stopPropagation(); toggle({ kind: 'source', sourceId: source.id }) }}
              onDoubleClick={event => { event.stopPropagation(); navigate(settingsRoute('source', { source: source.id })) }}
              className={`dt-monitor-node dt-monitor-source-node dt-stage-brand${isActive ? ' is-active' : ''}${isSelected ? ' is-selected' : ''}${nodeTraceClass(nodeKey)}`}
            >
              <span className="dt-monitor-glyph"><SourceIcon id={sourceIconId(source)} size={17} /></span>
              <span className="dt-monitor-stage-copy">
                <b>{localized(t, source.title)}</b>
                <small className={`dt-source-status dt-source-status-${tone}`}><i />{t(`monitor.source.${source.state}`)}</small>
              </span>
              <strong className={`dt-monitor-stage-count${(recentCount || source.received24h) > 0 ? ' is-nonzero' : ''}`}>
                {recentCount > 0 ? recentCount : source.received24h}
              </strong>
            </button>
          )
        }) : (
          <button
            ref={setRef('trigger')}
            type="button"
            title={t('monitorDblClickHint')}
            aria-pressed={selectedId === 'trigger'}
            onMouseEnter={() => setHoveredId('trigger')}
            onMouseLeave={() => setHoveredId(null)}
            onClick={event => { event.stopPropagation(); toggle({ kind: 'source' }) }}
            onDoubleClick={event => { event.stopPropagation(); navigate({ page: 'source' }) }}
            className={`dt-monitor-node dt-monitor-stage dt-node-trigger dt-stage-brand${count('received') > 0 ? ' is-active' : ''}${selectedId === 'trigger' ? ' is-selected' : ''}${nodeTraceClass('trigger')}`}
          >
            <span className="dt-monitor-glyph"><Icon name="inbox" size={16} /></span>
            <span className="dt-monitor-stage-copy">
              <b>{t('monitorSources')}</b>
              <small>{data.sources ? t('monitorNoEnabledSources') : t('monitorReceived', { count: count('received') })}</small>
            </span>
            <strong className={`dt-monitor-stage-count${count('received') > 0 ? ' is-nonzero' : ''}`}>{count('received')}</strong>
          </button>
        )}
      </div>

      {/* Tier 2: Triggers & Threads (Domain hub where Subscription Fan-out and Eval branch) */}
      <div className="dt-monitor-tier">
        <button
          ref={setRef('threads')}
          type="button"
          title={t('monitorDblClickHint')}
          aria-pressed={selectedId === 'threads'}
          onMouseEnter={() => setHoveredId('threads')}
          onMouseLeave={() => setHoveredId(null)}
          onClick={event => { event.stopPropagation(); toggle({ kind: 'threads' }) }}
          onDoubleClick={event => { event.stopPropagation(); navigate({ page: 'trigger', query: { filter: 'all' } }) }}
          className={`dt-monitor-node dt-monitor-stage dt-node-threads dt-stage-brand${(count('received') || count('direct') || (threadStats?.activeCount ?? 0) > 0) ? ' is-active' : ''}${selectedId === 'threads' ? ' is-selected' : ''}${nodeTraceClass('threads')}`}
        >
          <span className="dt-monitor-glyph"><Icon name="hash" size={16} /></span>
          <span className="dt-monitor-stage-copy">
            <b>{t('monitorThreadsNode')}</b>
            <small>{t('monitorThreadsMetric', { active: threadStats?.activeCount ?? 0, subscribed: subscribedCount })}</small>
          </span>
          <strong className={`dt-monitor-stage-count${(threadStats?.activeCount ?? 0) > 0 ? ' is-nonzero' : ''}`}>
            {threadStats?.activeCount ?? 0}
          </strong>
        </button>
      </div>

      {/* Tier 3: Parallel Branch — Subscription Fan-out (Left) & Eval Gate/Assessment (Right) */}
      <div className="dt-monitor-tier dt-monitor-tier-branch">
        <button
          ref={setRef('direct')}
          type="button"
          title={t('monitorDblClickHint')}
          aria-pressed={selectedId === 'direct'}
          onMouseEnter={() => setHoveredId('direct')}
          onMouseLeave={() => setHoveredId(null)}
          onClick={event => { event.stopPropagation(); toggle({ kind: 'direct' }) }}
          onDoubleClick={event => { event.stopPropagation(); navigate({ page: 'trigger', query: { filter: 'subscribed' } }) }}
          className={`dt-monitor-node dt-monitor-branch-node dt-node-direct dt-stage-brand${count('direct') > 0 ? ' is-active' : ''}${selectedId === 'direct' ? ' is-selected' : ''}${nodeTraceClass('direct')}`}
        >
          <span className="dt-monitor-glyph"><Icon name="pull" size={15} /></span>
          <span className="dt-monitor-stage-copy">
            <b>{t('monitorDirect')}</b>
            <small>{t('monitorDirectNodeDesc', { subscribed: subscribedCount })}</small>
          </span>
          <strong className={`dt-monitor-stage-count${(count('direct') || subscribedCount) > 0 ? ' is-nonzero' : ''}`}>
            {count('direct') > 0 ? count('direct') : subscribedCount}
          </strong>
        </button>

        <button
          ref={setRef('eval')}
          type="button"
          title={t('monitorDblClickHint')}
          aria-pressed={selectedId === 'eval'}
          onMouseEnter={() => setHoveredId('eval')}
          onMouseLeave={() => setHoveredId(null)}
          onClick={event => { event.stopPropagation(); toggle({ kind: 'eval' }) }}
          onDoubleClick={event => { event.stopPropagation(); navigate({ page: 'eval' }) }}
          className={`dt-monitor-node dt-monitor-branch-node dt-node-eval dt-stage-brand${(capacity.evaluating || count('evaluating')) ? ' is-active' : ''}${selectedId === 'eval' ? ' is-selected' : ''}${nodeTraceClass('eval')}`}
        >
          <span className="dt-monitor-glyph"><Icon name="decision" size={16} /></span>
          <span className="dt-monitor-stage-copy">
            <b>{t('monitorIntake')}</b>
            <small>{t('monitorEvaluating', { count: capacity.evaluating })}</small>
            {architecture && (
              <span className="dt-stage-meta-row">
                <em className="dt-worker-chip">{t(`mode.${architecture.eval.mode}`)}</em>
                {architecture.eval.model && <em className="dt-worker-chip dt-chip-mono">{architecture.eval.model}</em>}
              </span>
            )}
          </span>
          <strong className={`dt-monitor-stage-count${capacity.evaluating > 0 ? ' is-nonzero' : ''}`}>{capacity.evaluating}</strong>
        </button>
      </div>

      {/* Tier 4: Ticket Scheduler & Router Hub */}
      <div className="dt-monitor-tier">
        <button
          ref={setRef('execution')}
          type="button"
          title={t('monitorDblClickHint')}
          aria-pressed={selectedId === 'execution'}
          onMouseEnter={() => setHoveredId('execution')}
          onMouseLeave={() => setHoveredId(null)}
          onClick={event => { event.stopPropagation(); toggle({ kind: 'execution' }) }}
          onDoubleClick={event => { event.stopPropagation(); navigate({ page: 'execution' }) }}
          className={`dt-monitor-node dt-monitor-stage dt-node-execution dt-stage-brand${(capacity.queued || count('routed') || count('direct')) ? ' is-active' : ''}${selectedId === 'execution' ? ' is-selected' : ''}${nodeTraceClass('execution')}`}
        >
          <span className="dt-monitor-glyph"><Icon name="queue" size={16} /></span>
          <span className="dt-monitor-stage-copy">
            <b>{t('monitorTickets')}</b>
            <small>{t('monitorOpen', { count: capacity.open })}</small>
            {architecture && (
              <span className="dt-stage-meta-row">
                {architecture.routing.ruleCount > 0 && <em className="dt-worker-chip">{t('monitorRoutingRulesCount', { count: architecture.routing.ruleCount })}</em>}
                {architecture.routing.aiTargetCount > 0 && <em className="dt-worker-chip">{t('monitorRoutingAiCount', { count: architecture.routing.aiTargetCount })}</em>}
              </span>
            )}
          </span>
          <strong className={`dt-monitor-stage-count${capacity.open > 0 ? ' is-nonzero' : ''}`}>{capacity.open}</strong>
        </button>
      </div>

      {/* Tier 5: Execution Nodes & Enabled Workers grouped by host cluster */}
      <div className="dt-monitor-tier dt-monitor-tier-workers-wrap" role="group" aria-label={t('monitorEnabledWorkers', { count: enabledWorkerCount })}>
        <div className="dt-worker-tier-label">
          <span>{t('monitorWorkersTier')}</span>
          <small>{t('monitorWorkersTierMeta', { enabled: enabledWorkerCount, active: capacity.active })}</small>
        </div>
        <div className="dt-monitor-tier dt-monitor-tier-workers">
        {clusters.map(cluster => (
          <div key={cluster.id} className={`dt-worker-cluster dt-cluster-${cluster.placement}`}>
            <div className="dt-worker-cluster-head">
              {cluster.placement === 'remote' && (
                <i className={`dt-cluster-dot${cluster.online === false ? ' is-offline' : ''}`} />
              )}
              <span>{cluster.label}</span>
            </div>
            <div className="dt-worker-cluster-items">
              {cluster.items.map(item => {
                const title = workerNodeTitle(t, item)
                const location = workerNodeLocation(t, item)
                const isSelected = selectedId === item.key
                const offline = item.online === false
                const filterLabel = item.placement === 'embedded' ? title : `${title} · ${location}`
                const statusText = offline
                  ? t('monitorOffline')
                  : item.runningCount > 0
                    ? t('monitorRunningCount', { count: item.runningCount })
                    : !item.enabled
                      ? t('monitorLegacyActive')
                      : t('monitorStandby')
                return (
                  <button
                    key={item.key}
                    ref={setRef(item.key)}
                    type="button"
                    aria-pressed={isSelected}
                    title={`${t('monitorFilter', { place: filterLabel })} · ${t('monitorDblClickHint')}`}
                    onMouseEnter={() => setHoveredId(item.key)}
                    onMouseLeave={() => setHoveredId(null)}
                    onClick={event => {
                      event.stopPropagation()
                      toggle({
                        kind: 'worker',
                        key: item.key,
                        label: filterLabel,
                        placement: item.placement,
                        providerId: item.providerId,
                        ...(item.nodeId ? { nodeId: item.nodeId } : {}),
                      })
                    }}
                    onDoubleClick={event => {
                      event.stopPropagation()
                      navigate({ page: 'workspaces', query: { driver: workspaceDriverKey(item.placement, item.providerId) } })
                    }}
                    className={`dt-monitor-node dt-monitor-worker-node dt-node-${item.placement}${item.active ? ' is-active' : ''}${isSelected ? ' is-selected' : ''}${offline ? ' is-offline' : ''}${nodeTraceClass(item.key)}`}
                  >
                    <span className="dt-worker-node-top">
                      <span className="dt-worker-node-icon">
                        <CliIcon id={item.placement === 'embedded' ? 'dsh' : item.providerId} size={17} />
                      </span>
                      <span className="dt-worker-node-titles">
                        <b title={title}>{title}</b>
                        <small title={location}>{location}</small>
                      </span>
                      <strong className={`dt-worker-node-count${item.runningCount > 0 ? ' is-busy' : ''}`}>{item.runningCount}</strong>
                    </span>
                    <span className="dt-worker-node-foot">
                      <span className={`dt-worker-node-status${item.runningCount > 0 ? ' is-running' : offline ? ' is-offline' : ''}`}>
                        <i />{statusText}
                      </span>
                      <span className="dt-worker-node-tags">
                        {item.isDefault && <em className="dt-worker-chip is-default">{t('monitorDefaultBadge')}</em>}
                        {item.strategyKind === 'natural-language' && <em className="dt-worker-chip is-ai">{t('monitorAiMatchBadge')}</em>}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        ))}
        </div>
      </div>

      {/* Tier 6: Review Gate & Channel Delivery */}
      <div className="dt-monitor-tier">
        {(() => {
          const delivery = architecture?.delivery
          const totalPending = delivery?.pendingAttention ?? capacity.review
          const pendingReview = delivery?.pendingReview ?? capacity.review
          const blockedOrFailed = delivery?.pendingBlockedOrFailed ?? 0
          const pendingSubtitle = totalPending > 0 && pendingReview < totalPending
            ? t('monitorPendingHuman', { count: totalPending })
            : t('monitorPending', { count: totalPending })
          return (
            <button
              ref={setRef('overview')}
              type="button"
              title={t('monitorDblClickHint')}
              aria-pressed={selectedId === 'overview'}
              onMouseEnter={() => setHoveredId('overview')}
              onMouseLeave={() => setHoveredId(null)}
              onClick={event => { event.stopPropagation(); toggle({ kind: 'delivery' }) }}
              onDoubleClick={event => { event.stopPropagation(); navigate({ page: 'overview' }) }}
              className={`dt-monitor-node dt-monitor-stage dt-node-overview dt-stage-delivery${(totalPending || count('reply')) ? ' is-active' : ''}${selectedId === 'overview' ? ' is-selected' : ''}${nodeTraceClass('overview')}`}
            >
              <span className="dt-monitor-glyph"><Icon name="review" size={16} /></span>
              <span className="dt-monitor-stage-copy">
                <b>{t('monitorDelivery')}</b>
                <small>{pendingSubtitle}</small>
                {delivery && (
                  <span className="dt-stage-meta-row">
                    <em className="dt-worker-chip">{t('monitorReviewGate')}: {t(delivery.reviewGate ? 'monitorReviewGateOn' : 'monitorReviewGateOff')}</em>
                    {pendingReview > 0 && pendingReview < totalPending && (
                      <em className="dt-worker-chip is-warn">{t('stage.review')} {pendingReview}</em>
                    )}
                    {delivery.pendingAnswer > 0 && (
                      <em className="dt-worker-chip is-warn">{t('monitorPendingAnswer')} {delivery.pendingAnswer}</em>
                    )}
                    {blockedOrFailed > 0 && (
                      <em className="dt-worker-chip is-error">{t('monitorBlockedOrFailed')} {blockedOrFailed}</em>
                    )}
                    {delivery.failingReplies > 0 && (
                      <em className="dt-worker-chip is-error">{t('monitorFailingReplies')} {delivery.failingReplies}</em>
                    )}
                  </span>
                )}
              </span>
              <strong className={`dt-monitor-stage-count${totalPending > 0 ? ' is-nonzero' : ''}`}>{totalPending}</strong>
            </button>
          )
        })()}
      </div>
    </div>

    {/* Sidecar Patrol Bar: Watchdog (read-only orthogonal observer across Eval / Router / Workers / Delivery) */}
    {architecture?.watchdog && (
      <div className="dt-monitor-sidecar">
        <button
          type="button"
          title={t('monitorDblClickHint')}
          aria-pressed={selectedId === 'watchdog'}
          onMouseEnter={() => setHoveredId('watchdog')}
          onMouseLeave={() => setHoveredId(null)}
          onClick={event => { event.stopPropagation(); toggle({ kind: 'watchdog' }) }}
          onDoubleClick={event => { event.stopPropagation(); navigate({ page: 'overview' }) }}
          className={`dt-watchdog-bar${architecture.watchdog.activeCount > 0 || architecture.watchdog.diagnoses.length > 0 ? ' is-warn' : ''}${selectedId === 'watchdog' ? ' is-selected' : ''}`}
        >
          <span className="dt-watchdog-glyph"><Icon name="alert" size={15} /></span>
          <span className="dt-watchdog-copy">
            <span className="dt-watchdog-head">
              <b>{t('monitorWatchdogNode')}</b>
              <em className={`dt-worker-chip${!architecture.watchdog.enabled ? '' : architecture.watchdog.activeCount > 0 ? ' is-warn' : ' is-done'}`}>
                {!architecture.watchdog.enabled
                  ? t('monitorWatchdogOff')
                  : architecture.watchdog.activeCount > 0
                    ? t('monitorWatchdogActive', { count: architecture.watchdog.activeCount })
                    : architecture.watchdog.diagnoses.length > 0
                      ? t('monitorAttentionSemantic', { count: architecture.watchdog.diagnoses.length })
                      : architecture.watchdog.lastPatrolAt
                        ? t('monitorWatchdogClean')
                        : t('monitorWatchdogNotRun')}
              </em>
              {architecture.watchdog.enabled && (
                <em className="dt-worker-chip">{t('monitorWatchdogEvery', { min: architecture.watchdog.intervalMinutes })}</em>
              )}
              {architecture.watchdog.semanticEnabled && (
                <em className="dt-worker-chip is-ongoing">{t('monitorWatchdogSemantic')}</em>
              )}
            </span>
            <small>
              {t('monitorWatchdogScope')}
              {architecture.watchdog.lastPatrolAt ? ` · ${t('monitorWatchdogLastPatrol', { time: clock(architecture.watchdog.lastPatrolAt) })}` : ''}
            </small>
          </span>
          <strong className={`dt-monitor-stage-count${architecture.watchdog.activeCount > 0 ? ' is-nonzero is-warn' : ''}`}>
            {architecture.watchdog.activeCount}
          </strong>
        </button>
      </div>
    )}
  </section>
}

function WorkerCard({ worker }: { worker: MonitorWorker }) {
  const { t, navigate } = usePanel()
  const node = worker.nodeName || (worker.placement === 'remote' ? worker.nodeId : undefined)
  const meta = [valueLabel(t, 'source', worker.source), t(`placement.${worker.placement}`), node].filter(Boolean).join(' · ')
  return <button type="button" className="dt-monitor-worker" onClick={() => navigate({ page: 'execution', id: worker.ticketId })}>
    <span className="dt-monitor-worker-mark"><CliIcon id={worker.placement === 'embedded' ? 'dsh' : worker.providerId} size={20} /></span>
    <span className="dt-monitor-worker-body">
      <span className="dt-monitor-worker-head"><b>{agent(worker.providerId)}</b><i className={`dt-monitor-state dt-monitor-state-${worker.state}`}>
        <span />{t(`monitor.state.${worker.state}`)}</i></span>
      <strong className="dt-monitor-ticket-title" title={displayTitle(worker.title)}>{displayTitle(worker.title)}</strong>
      <span className="dt-monitor-worker-meta" title={meta}>{meta}</span>
      {worker.last && <span className="dt-monitor-worker-last"><Icon name={eventPresentation(worker.last.kind)[0]} size={12} />{eventLabel(t, worker.last)} · {clock(worker.last.at)}</span>}
    </span>
    <Icon name="chevron-right" size={14} />
  </button>
}

function ActivityItem({ event }: { event: MonitorEvent }) {
  const { t, navigate } = usePanel()
  const [icon, tone] = eventPresentation(event.kind)
  const source = valueLabel(t, 'source', event.source)
  const target = event.providerId ? agent(event.providerId) : t('monitorTickets')
  const path = event.kind === 'direct' ? `${source} → ${t('monitorTickets')}`
    : event.kind === 'reply' ? `SuperAgent → ${source}` : event.kind === 'received' ? `${source} → SuperAgent`
    : event.kind === 'evaluating' ? t('monitorIntake') : event.kind === 'routed' ? `${t('monitorIntake')} → ${t('monitorTickets')}`
    : ['input', 'dispatch'].includes(event.kind) ? `${t('monitorTickets')} → ${target}`
    : ['result', 'artifact', 'approval'].includes(event.kind) ? `${target} → ${t('monitorDelivery')}` : target
  const targetRoute: Route = event.ticketId ? { page: 'execution', id: event.ticketId }
    : event.kind === 'evaluating' ? { page: 'eval' } : { page: 'trigger' }
  return <button type="button" className="dt-monitor-event" onClick={() => navigate(targetRoute)}>
    <span className={`dt-monitor-event-icon dt-monitor-tone-${event.status === 'error' ? 'error' : tone}`}><Icon name={icon} size={13} /></span>
    <span className="dt-monitor-event-body"><strong>{eventLabel(t, event)}{event.tool && <code>{event.tool}</code>}</strong>
      <small>{path}</small></span>
    <time dateTime={event.at}>{clock(event.at)}</time>
  </button>
}

function InspectorPanel({ data, selection, onClear, graphWorkers }: {
  data: ExecutionMonitorView
  selection: NodeSelection | null
  onClear: () => void
  graphWorkers: readonly GraphWorker[]
}) {
  const { t, navigate } = usePanel()
  const targetLabelById = (id: string) => {
    const found = graphWorkers.find(item => item.targetId === id)
    if (!found) return id
    return found.placement === 'embedded' ? workerNodeTitle(t, found) : `${workerNodeTitle(t, found)} · ${workerNodeLocation(t, found)}`
  }

  const renderEvents = (items: readonly MonitorEvent[], title: string, showHint = false) => (
    <div className="dt-inspector-block">
      <div className="dt-inspector-block-head">
        <h4>{title}</h4>
        <span>{items.length}</span>
      </div>
      {showHint && <p className="dt-inspector-subhint">{t('monitorEventHint')}</p>}
      {items.length
        ? <div className="dt-monitor-events" aria-live="polite">{items.map(event => <ActivityItem key={event.id} event={event} />)}</div>
        : <Hint>{t('monitorNoEvents')}</Hint>}
    </div>
  )

  const renderWorkers = (items: readonly MonitorWorker[]) => (
    <div className="dt-inspector-block">
      <div className="dt-inspector-block-head">
        <h4>{t('monitorWorkerList')}</h4>
        <span>{items.length}</span>
      </div>
      {items.length
        ? <div className="dt-monitor-workers">{items.map(worker => <WorkerCard key={worker.ticketId} worker={worker} />)}</div>
        : <Hint>{t('monitorNoWorkers')}</Hint>}
    </div>
  )

  const renderOpenTickets = (items: NonNullable<ExecutionMonitorView['architecture']>['openTickets'], title: string, emptyText: string) => (
    <div className="dt-inspector-block">
      <div className="dt-inspector-block-head">
        <h4>{title}</h4>
        <span>{items.length}</span>
      </div>
      {items.length ? <div className="dt-inspector-list">
        {items.map(ticket => {
          const toneClass = ticket.action === 'failed' || ticket.action === 'delivery'
            ? ' is-error'
            : (ticket.stage === 'review' || ticket.stage === 'person') ? ' is-warn' : ''
          const stageLabel = ticket.action ? t(`stage.${ticket.action}`) : t(`monitor.ticket.${ticket.stage}`)
          return (
            <button key={ticket.id} type="button" className="dt-inspector-ticket" onClick={() => navigate({ page: 'execution', id: ticket.id })}>
              <span className="dt-inspector-ticket-main">
                <strong title={displayTitle(ticket.title)}>{displayTitle(ticket.title)}</strong>
                <small>{[valueLabel(t, 'source', ticket.source), ticket.providerId ? agent(ticket.providerId) : undefined, ticket.nodeName].filter(Boolean).join(' · ')}</small>
              </span>
              <em className={`dt-worker-chip${toneClass}`}>{stageLabel}</em>
            </button>
          )
        })}
      </div> : <Hint>{emptyText}</Hint>}
    </div>
  )

  const renderThreads = (items: readonly MonitorThreadSummary[], title: string, emptyText: string) => (
    <div className="dt-inspector-block">
      <div className="dt-inspector-block-head">
        <h4>{title}</h4>
        <span>{items.length}</span>
      </div>
      {items.length ? <div className="dt-inspector-list">
        {items.map(thread => {
          const resolvedStage = thread.stage ?? (thread.evaluating ? 'evaluating' : thread.subscribed ? 'subscribed' : 'unsubscribed')
          const mark = threadMark(t, { stage: resolvedStage, pending: thread.pending ?? 0 })
          const stageTone = mark.dot === 'error' ? ' is-error'
            : mark.dot === 'ongoing' ? ' is-ongoing'
              : mark.dot === 'warning' ? ' is-warn'
                : mark.dot === 'done' ? ' is-done' : ''
          const readableTitle = displayTitle(readableMarkers(t, thread.title))
          const factLabels = thread.facts
            ? Object.values(thread.facts).map(fact => localized(t, fact.value)).filter(Boolean)
            : []
          const sourceLabel = valueLabel(t, 'source', threadSource(thread.source, thread.key))
          const metaLine = [sourceLabel, ...factLabels, clock(thread.updatedAt)].filter(Boolean).join(' · ')
          const latestText = thread.latestPreview ? readableMarkers(t, thread.latestPreview) : undefined
          return (
            <div key={thread.key} className="dt-inspector-thread">
              <button type="button" className="dt-inspector-ticket" onClick={() => navigate({ page: 'trigger', id: thread.key })}>
                <span className="dt-inspector-thread-icon"><SourceIcon id={threadSource(thread.source, thread.key)} size={14} /></span>
                <span className="dt-inspector-ticket-main">
                  <strong title={readableTitle}>{readableTitle}</strong>
                  <small title={metaLine}>{metaLine}</small>
                  {thread.pollError
                    ? <span className="dt-inspector-thread-err" title={thread.pollError}>{thread.pollError}</span>
                    : latestText && <span className="dt-inspector-thread-quote" title={latestText}>{latestText}</span>}
                </span>
                <em className={`dt-worker-chip${stageTone}`} title={mark.label}>{mark.label}</em>
              </button>
              {thread.tickets.length > 0 && (
                <div className="dt-inspector-thread-links">
                  {thread.tickets.map(ticket => (
                    <button key={ticket.id} type="button" className="dt-inspector-mini-link"
                      onClick={() => navigate({ page: 'execution', id: ticket.id })}>
                      <Icon name="queue" size={11} />
                      <span>{displayTitle(ticket.title)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div> : <Hint>{emptyText}</Hint>}
    </div>
  )

  if (!selection) {
    return <aside className="dt-monitor-inspector" aria-label={t('monitorInspectorGlobal')}>
      <div className="dt-inspector-head">
        <div className="dt-inspector-title">
          <h3>{t('monitorInspectorGlobal')}</h3>
          <small>{t('monitorInspectorHint')}</small>
        </div>
      </div>
      <div className="dt-inspector-body">
        {renderWorkers(data.workers)}
        {renderEvents(data.events, t('monitorActivity'), true)}
      </div>
    </aside>
  }

  let headerGraphic: React.ReactNode = <Icon name="session" size={15} />
  let headerTitle = ''
  let headerSubtitle = ''
  let navLinks: { label: string; route: Route }[] = []
  let kvItems: { label: string; value: string }[] = []
  let bodyContent: React.ReactNode = null

  if (selection.kind === 'source') {
    const src = selection.sourceId ? data.sources?.find(item => item.id === selection.sourceId) : undefined
    headerGraphic = src ? <SourceIcon id={sourceIconId(src)} size={17} /> : <Icon name="inbox" size={15} />
    headerTitle = src ? localized(t, src.title) : t('monitorSources')
    headerSubtitle = src ? t(`monitor.source.${src.state}`) : t('monitorReceived', { count: data.events.filter(e => e.kind === 'received').length })
    navLinks = [
      { label: t('monitorActionSourceStatus'), route: { page: 'source' } },
      { label: t('monitorActionSourceConfig'), route: settingsRoute('source', src ? { source: src.id } : {}) },
    ]
    if (src) {
      kvItems = [
        { label: t('monitorSourceState'), value: t(`monitor.source.${src.state}`) },
        { label: t('monitorSource24h'), value: String(src.received24h) },
        { label: t('monitorSourceFiltered'), value: String(src.filtered24h) },
        { label: t('sourceLatestLabel'), value: src.lastAt ? clock(src.lastAt) : '—' },
      ]
    }
    const srcTickets = (data.architecture?.openTickets ?? []).filter(item => !src || item.source === src.id)
    const srcEvents = data.events.filter(item => !src || item.source === src.id)
    bodyContent = <>
      {srcTickets.length > 0 && renderOpenTickets(srcTickets, t('monitorOpenTicketsList'), t('monitorNoOpenTickets'))}
      {renderEvents(srcEvents, t('monitorRelatedEvents'))}
    </>
  } else if (selection.kind === 'threads') {
    const threads = data.architecture?.threads
    headerGraphic = <Icon name="hash" size={15} />
    headerTitle = t('monitorThreadsNode')
    headerSubtitle = t('monitorThreadsMetric', { active: threads?.activeCount ?? 0, subscribed: threads?.subscribedCount ?? 0 })
    navLinks = [
      { label: t('monitorActionThreadsAll'), route: { page: 'trigger', query: { filter: 'all' } } },
      { label: t('monitorActionThreadsRecent'), route: { page: 'trigger', query: { filter: 'recent' } } },
    ]
    if (threads) {
      kvItems = [
        { label: t('monitorThreadsActive'), value: String(threads.activeCount) },
        { label: t('monitorThreadsSubscribed'), value: String(threads.subscribedCount) },
        { label: t('term.eval'), value: String(threads.evaluatingCount) },
        { label: t('monitorThreads24h'), value: String(threads.received24h) },
      ]
    }
    const threadEvents = data.events.filter(item => ['received', 'direct', 'evaluating'].includes(item.kind))
    bodyContent = <>
      {renderThreads(threads?.items ?? [], t('monitorThreadsList'), t('monitorNoThreads'))}
      {renderEvents(threadEvents, t('monitorRelatedEvents'))}
    </>
  } else if (selection.kind === 'direct') {
    const threads = data.architecture?.threads
    const subscribed = (threads?.items ?? []).filter(item => item.subscribed)
    headerGraphic = <Icon name="pull" size={15} />
    headerTitle = t('monitorDirect')
    headerSubtitle = t('monitorDirectNodeDesc', { subscribed: threads?.subscribedCount ?? subscribed.length })
    navLinks = [
      { label: t('monitorActionThreadsSubscribed'), route: { page: 'trigger', query: { filter: 'subscribed' } } },
      { label: t('monitorActionTicketsOpen'), route: { page: 'execution' } },
    ]
    kvItems = [
      { label: t('monitorThreadsSubscribed'), value: String(threads?.subscribedCount ?? subscribed.length) },
      { label: t('monitorDirect'), value: String(data.events.filter(item => item.kind === 'direct').length) },
    ]
    const directEvents = data.events.filter(item => item.kind === 'direct' || item.kind === 'input')
    bodyContent = <>
      {renderThreads(subscribed, t('monitorSubscribedList'), t('monitorNoSubscribed'))}
      {renderEvents(directEvents, t('monitorRelatedEvents'))}
    </>
  } else if (selection.kind === 'eval') {
    const evalInfo = data.architecture?.eval
    headerGraphic = <Icon name="decision" size={15} />
    headerTitle = t('monitorIntake')
    headerSubtitle = t('monitorEvaluating', { count: data.capacity.evaluating })
    navLinks = [
      { label: t('monitorActionEvalList'), route: { page: 'eval' } },
      { label: t('monitorActionEval24h'), route: { page: 'eval', query: { window: '24h' } } },
      { label: t('monitorActionEvalConfig'), route: settingsRoute('eval') },
    ]
    if (evalInfo) {
      kvItems = [
        { label: t('monitorEvalMode'), value: t(`mode.${evalInfo.mode}`) },
        { label: t('monitorEvalModel'), value: evalInfo.model || t('monitorEvalUnset') },
        { label: t('monitorEvalRules'), value: String(evalInfo.enabledRules) },
        { label: t('monitorEval24h'), value: `${evalInfo.judged24h} / ${evalInfo.accepted24h}` },
      ]
    }
    const evalEvents = data.events.filter(item => ['received', 'evaluating', 'routed'].includes(item.kind))
    bodyContent = renderEvents(evalEvents, t('monitorRelatedEvents'))
  } else if (selection.kind === 'execution') {
    const routingInfo = data.architecture?.routing
    headerGraphic = <Icon name="queue" size={15} />
    headerTitle = t('monitorTickets')
    headerSubtitle = t('monitorOpen', { count: data.capacity.open })
    navLinks = [
      { label: t('monitorActionTicketsOpen'), route: { page: 'execution' } },
      { label: t('monitorActionTicketsIdle'), route: { page: 'execution', query: { filter: 'idle' } } },
      { label: t('monitorActionRoutingConfig'), route: settingsRoute('execution') },
    ]
    kvItems = [
      { label: t('monitor.metric.active'), value: `${data.capacity.active} / ${data.capacity.max}` },
      { label: t('monitor.metric.queued'), value: String(data.capacity.queued) },
      { label: t('executionRoutingDefault'), value: routingInfo?.defaultTargetId ? targetLabelById(routingInfo.defaultTargetId) : '—' },
      { label: t('monitorAiMatchBadge'), value: String(routingInfo?.aiTargetCount ?? 0) },
    ]
    const dispatchEvents = data.events.filter(item => ['routed', 'direct', 'dispatch', 'input'].includes(item.kind))
    bodyContent = <>
      {routingInfo && (
        <div className="dt-inspector-block">
          <div className="dt-inspector-block-head">
            <h4>{t('monitorRoutingRulesList')}</h4>
            <span>{routingInfo.ruleCount}</span>
          </div>
          {routingInfo.rules.length ? <div className="dt-inspector-rules">
            {routingInfo.rules.map((rule, index) => (
              <div key={rule.id} className="dt-inspector-rule">
                <span className="dt-inspector-rule-order">#{index + 1}</span>
                <span className="dt-inspector-rule-cond">
                  {[
                    rule.sources?.length ? rule.sources.join(', ') : undefined,
                    rule.mandateStrength ? t(rule.mandateStrength === 'explicit' ? 'executionRoutingExplicit' : 'executionRoutingInferred') : undefined,
                  ].filter(Boolean).join(' · ')}
                </span>
                <span className="dt-inspector-rule-arrow">→</span>
                <strong className="dt-inspector-rule-target">{targetLabelById(rule.targetId)}</strong>
              </div>
            ))}
          </div> : <Hint>{t('monitorRoutingNoRules')}</Hint>}
        </div>
      )}
      {data.architecture && renderOpenTickets(data.architecture.openTickets, t('monitorOpenTicketsList'), t('monitorNoOpenTickets'))}
      {renderEvents(dispatchEvents, t('monitorRelatedEvents'))}
    </>
  } else if (selection.kind === 'worker') {
    const gw = graphWorkers.find(item => item.key === selection.key)
    headerGraphic = <CliIcon id={selection.placement === 'embedded' ? 'dsh' : selection.providerId} size={17} />
    headerTitle = gw ? workerNodeTitle(t, gw) : selection.label
    headerSubtitle = gw ? workerNodeLocation(t, gw) : t(`monitor.lane.${selection.placement}`)
    navLinks = [
      { label: t('monitorActionWorkerWorkspace'), route: { page: 'workspaces', query: { driver: workspaceDriverKey(selection.placement, selection.providerId) } } },
      { label: t('monitorActionNodeConfig'), route: settingsRoute('execution') },
    ]
    if (gw) {
      kvItems = [
        { label: t('monitorWorkerPlacement'), value: workerNodeLocation(t, gw) },
        { label: t('monitorWorkerModel'), value: gw.model || t(gw.placement === 'embedded' ? 'executionRouteDshDefault' : 'executionRouteInherit') },
        { label: t('monitorWorkerStrategy'), value: gw.strategyKind === 'natural-language' ? t('executionRoutingNatural') : t('executionRoutingFixed') },
        { label: t('monitorWorkerStatusLabel'), value: gw.online === false ? t('monitorNodeOffline') : t('monitorNodeOnline') },
      ]
    }
    const filteredWorkers = data.workers.filter(item => matchesWorkerTarget(selection, item))
    const filteredEvents = data.events.filter(item => matchesWorkerTarget(selection, item))
    bodyContent = <>
      {renderWorkers(filteredWorkers)}
      {renderEvents(filteredEvents, t('monitorRelatedEvents'))}
    </>
  } else if (selection.kind === 'delivery') {
    const delivery = data.architecture?.delivery
    const totalPending = delivery?.pendingAttention ?? data.capacity.review
    const pendingReview = delivery?.pendingReview ?? data.capacity.review
    headerGraphic = <Icon name="review" size={15} />
    headerTitle = t('monitorDelivery')
    headerSubtitle = totalPending > 0 && pendingReview < totalPending
      ? t('monitorPendingHuman', { count: totalPending })
      : t('monitorPending', { count: totalPending })
    navLinks = [
      { label: t('monitorActionOverview'), route: { page: 'overview' } },
      { label: t('monitorActionReviewConfig'), route: settingsRoute('execution') },
    ]
    if (delivery) {
      kvItems = [
        { label: t('monitorReviewGate'), value: t(delivery.reviewGate ? 'monitorReviewGateOn' : 'monitorReviewGateOff') },
        { label: t('monitorPendingHumanLabel'), value: String(totalPending) },
        { label: t('monitorReviewAndAnswer'), value: `${delivery.pendingReview} / ${delivery.pendingAnswer}` },
        { label: t('monitorBlockedAndFailing'), value: `${delivery.pendingBlockedOrFailed ?? 0} / ${delivery.failingReplies}` },
      ]
    }
    const reviewTickets = (data.architecture?.openTickets ?? []).filter(item => item.stage === 'review' || item.stage === 'person')
    const deliveryEvents = data.events.filter(item => ['result', 'artifact', 'approval', 'review', 'reply'].includes(item.kind))
    bodyContent = <>
      {renderOpenTickets(reviewTickets, t('monitorPendingReviews'), t('monitorNoPendingReviews'))}
      {renderEvents(deliveryEvents, t('monitorRelatedEvents'))}
    </>
  } else if (selection.kind === 'watchdog') {
    const wd = data.architecture?.watchdog
    headerGraphic = <Icon name="alert" size={15} />
    headerTitle = t('monitorWatchdogNode')
    headerSubtitle = !wd?.enabled
      ? t('monitorWatchdogOff')
      : wd.lastPatrolAt
        ? t('monitorWatchdogLastPatrol', { time: clock(wd.lastPatrolAt) })
        : t('monitorWatchdogEvery', { min: wd.intervalMinutes })
    navLinks = [
      { label: t('monitorActionOverview'), route: { page: 'overview' } },
      { label: t('monitorActionWatchdogConfig'), route: settingsRoute('execution') },
    ]
    if (wd) {
      kvItems = [
        { label: t('monitorWatchdogInterval'), value: wd.enabled ? t('monitorWatchdogEvery', { min: wd.intervalMinutes }) : t('monitorWatchdogOff') },
        { label: t('monitorWatchdogSemantic'), value: t(wd.semanticEnabled ? 'monitorReviewGateOn' : 'monitorReviewGateOff') },
        { label: t('watchdogIncidents'), value: String(wd.activeCount) },
        { label: t('monitorWatchdogDiagnoses'), value: String(wd.diagnoses.length) },
      ]
    }
    bodyContent = <>
      <p className="dt-inspector-subhint">{t('monitorWatchdogScope')}</p>
      <div className="dt-inspector-block">
        <div className="dt-inspector-block-head">
          <h4>{t('watchdogIncidents')}</h4>
          <span>{wd?.incidents.length ?? 0}</span>
        </div>
        {wd?.incidents.length ? <div className="dt-inspector-list">
          {wd.incidents.map(item => {
            const targetRoute: Route = item.ticket
              ? { page: 'execution', id: item.ticket.id }
              : item.thread
                ? { page: 'trigger', id: item.thread.key }
                : { page: 'overview' }
            const subject = item.ticket?.title ?? (item.thread ? readableMarkers(t, item.thread.title) : undefined)
            const headline = subject ? `${t(`watchdogIncident.${item.kind}`)} · ${displayTitle(subject)}` : t(`watchdogIncident.${item.kind}`)
            return (
              <button key={item.id} type="button" className="dt-inspector-ticket" onClick={() => navigate(targetRoute)}>
                <span className="dt-inspector-ticket-main">
                  <strong title={headline}>{headline}</strong>
                  <small>{`${t('watchdogLevel', { level: item.level })} · ${t('monitorWatchdogFirstSeen', { time: clock(item.firstSeenAt) })} · ${t('watchdogLastChecked', { at: clock(item.lastSeenAt) })}`}</small>
                </span>
                <em className={`dt-worker-chip${item.level >= 3 ? ' is-error' : ' is-warn'}`}>L{item.level}</em>
              </button>
            )
          })}
        </div> : <Hint>{t('monitorWatchdogNoIncidents')}</Hint>}
      </div>
      {wd && wd.diagnoses.length > 0 && (
        <div className="dt-inspector-block">
          <div className="dt-inspector-block-head">
            <h4>{t('monitorWatchdogDiagnoses')}</h4>
            <span>{wd.diagnoses.length}</span>
          </div>
          <div className="dt-inspector-list">
            {wd.diagnoses.map(diag => (
              <button key={diag.id} type="button" className="dt-inspector-ticket" onClick={() => navigate({ page: 'execution', id: diag.id })}>
                <span className="dt-inspector-ticket-main">
                  <strong title={displayTitle(diag.title)}>{displayTitle(diag.title)}</strong>
                  <small>{clock(diag.at)}</small>
                </span>
                <em className="dt-worker-chip is-warn">{t(`diagnosis.${diag.category}`)}</em>
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  }

  return <aside className="dt-monitor-inspector is-focused" aria-label={headerTitle}>
    <div className="dt-inspector-head">
      <div className="dt-inspector-top-row">
        <div className="dt-inspector-identity">
          <span className="dt-inspector-icon">{headerGraphic}</span>
          <div className="dt-inspector-title">
            <h3>{headerTitle}</h3>
            <small>{headerSubtitle}</small>
          </div>
        </div>
        <Button size="sm" variant="outline" className="dt-monitor-clear" onClick={onClear}>
          {t('monitorClear')} <Icon name="close" size={12} />
        </Button>
      </div>
      {navLinks.length > 0 && (
        <div className="dt-inspector-nav-row">
          {navLinks.map(link => (
            <Button key={link.label} size="sm" variant="outline" icon={<Icon name="external" size={11} />} onClick={() => navigate(link.route)}>
              {link.label}
            </Button>
          ))}
        </div>
      )}
    </div>
    <div className="dt-inspector-body">
      {kvItems.length > 0 && (
        <dl className="dt-inspector-kv">
          {kvItems.map(item => (
            <div key={item.label} className="dt-inspector-kv-cell">
              <dt>{item.label}</dt>
              <dd title={item.value}>{item.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {bodyContent}
    </div>
  </aside>
}

export function ExecutionMonitor() {
  const { t, call } = usePanel()
  const [selection, setSelection] = useState<NodeSelection | null>(null)
  const { data, error, reload } = usePoll(signal => call('GET execution/monitor', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  }), [], 2000)

  useEffect(() => {
    if (!selection) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelection(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selection])

  const now = data ? Date.parse(data.capturedAt) : 0
  const signals = useMemo(() => (!data || error ? [] : data.events.filter(event => {
    const age = now - Date.parse(event.at)
    return age >= 0 && age < recentMs
  })), [data, error, now])

  const graphWorkers = useMemo(() => (data ? resolveGraphWorkers(data, signals) : []), [data, signals])
  const utilization = data && data.capacity.max > 0 ? Math.min(100, Math.round((data.capacity.active / data.capacity.max) * 100)) : 0

  return <div className="dt-monitor-page">
    <style>{styles}</style>
    <div className="dt-monitor-header">
      <h2>{t('monitorTitle')}</h2>
      <div className="dt-monitor-live">
        {data && <><span className={error || data.paused ? 'is-paused' : ''}><i />{error ? t('monitorStale') : data.paused ? t('monitorPaused') : t('monitorLive')}</span>
          <small>{t('monitorUpdated', { time: clock(data.capturedAt) })}</small></>}
        <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} aria-label={t('monitorRefresh')} onClick={() => { void reload() }} />
      </div>
    </div>
    <LoadState error={error} loading={!data} />
    {data && <>
      <AttentionStrip data={data} onSelect={setSelection} />
      <div className="dt-monitor-metrics">
        {(['active', 'queued', 'idle', 'review'] as const).map(key => {
          const metricValue = key === 'review'
            ? (data.architecture?.delivery?.pendingAttention ?? data.capacity.review)
            : data.capacity[key]
          return <div key={key} className={`dt-monitor-metric dt-monitor-metric-${key}`}>
            <span className="dt-monitor-metric-label">{t(`monitor.metric.${key}`)}</span>
            <strong>{metricValue}{key === 'active' && <small> / {data.capacity.max}</small>}</strong>
            {key === 'active' && <span className="dt-monitor-meter" aria-hidden="true"><b style={{ width: `${utilization}%` }} /></span>}
          </div>
        })}
      </div>
      <div className="dt-monitor-workspace">
        <Topology data={data} stale={!!error} selection={selection} onSelect={setSelection} graphWorkers={graphWorkers} signals={signals} />
        <InspectorPanel data={data} selection={selection} onClear={() => setSelection(null)} graphWorkers={graphWorkers} />
      </div>
    </>}
  </div>
}
