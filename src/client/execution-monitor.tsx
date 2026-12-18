/** Live view of SuperAgent's message-to-worker execution flow. */
import { useState } from 'react'
import type { ExecutionMonitorView, MonitorEvent, MonitorEventKind, MonitorPlacement, MonitorWorker } from '../app/views/execution-monitor.ts'
import { cliTitle } from '../execution/providers/shared/cli-presentation.ts'
import { usePoll } from './api.ts'
import { Button, Icon, type IconName } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { CliIcon } from './settings/cli-workers.tsx'
import { valueLabel, type T } from './text.ts'
import { Hint, LoadState, Section } from './widgets.tsx'
import styles from './execution-monitor.css?raw'

const eventStyle = {
  received: ['inbox', 'cyan'], evaluating: ['decision', 'violet'], routed: ['queue', 'blue'], direct: ['message', 'cyan'],
  dispatch: ['play', 'blue'], input: ['inbox', 'cyan'], assistant: ['session', 'blue'], tool: ['settings', 'violet'],
  result: ['review', 'green'], artifact: ['pull', 'green'], approval: ['ask', 'amber'], warning: ['alert', 'red'],
  turn: ['refresh', 'blue'], waiting: ['clock', 'amber'], review: ['review', 'green'], reply: ['message', 'green'], ended: ['stop', 'blue'],
} as const satisfies Record<MonitorEventKind, readonly [IconName, string]>
const fallbackEventStyle = ['alert', 'red'] as const satisfies readonly [IconName, string]
const placements = ['embedded', 'local', 'remote'] as const
const laneIcons = { embedded: 'session', local: 'settings', remote: 'pull' } as const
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
const recentMs = 15_000

// Inline SVG supplies the connections. HTML nodes stay readable and keyboard accessible at any panel width.
function Links({ mobile, events }: { mobile: boolean; events: MonitorEvent[] }) {
  const has = (...kinds: MonitorEventKind[]) => events.some(item => kinds.includes(item.kind))
  const link = (id: string, color: string, desktopPath: string, mobilePath: string, flowing: boolean) => {
    const d = mobile ? mobilePath : desktopPath
    return <g key={id} className={`dt-flow-${color}`} data-link={id}>
      <path d={d} className="dt-monitor-track" markerEnd={`url(#dt-arrow-${mobile})`} />
      {flowing && <path d={d} className="dt-monitor-edge is-flowing" />}
    </g>
  }
  return <svg aria-hidden="true" className={`dt-monitor-links ${mobile ? 'is-mobile' : 'is-wide'}`}
    viewBox={mobile ? '0 0 340 500' : '0 0 1000 320'} preserveAspectRatio="none">
    <defs><marker id={`dt-arrow-${mobile}`} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
      <path d="M0 0L7 3.5 0 7 2 3.5Z" fill="#859bbd" /></marker></defs>
    {link('eval', 'cyan', 'M158 150H199', 'M148 60H191', has('evaluating'))}
    {link('route', 'violet', 'M340 150H382', 'M255 102V148Q255 182 238 182', has('routed'))}
    {link('direct', 'cyan', 'M85 99V69Q85 42 112 42H429Q456 42 456 69V97', 'M85 102V148Q85 182 102 182', has('direct'))}
    {placements.map((place, i) => {
      const signals = events.filter(event => event.placement === place)
      const y = 54 + 96 * i, x = 64 + 106 * i
      return link(`in-${place}`, place, `M529 150C566 150 560 ${y} 597 ${y}`,
        `M170 225C170 253 ${x} 236 ${x} 269`, signals.some(item => item.kind === 'input' || item.kind === 'dispatch'))
    })}
    {placements.map((place, i) => {
      const signals = events.filter(event => event.placement === place)
      const y = 54 + 96 * i, x = 64 + 106 * i
      return link(`out-${place}`, 'green', `M782 ${y}C812 ${y} 808 150 839 150`,
        `M${x} 352C${x} 382 170 371 170 401`, signals.some(item => ['result', 'approval', 'artifact'].includes(item.kind)))
    })}
    {link('reply', 'green', 'M912 201V274Q912 305 881 305H116Q85 305 85 274V202',
      'M237 444H308Q335 444 335 417V14Q335 4 325 4H95Q85 4 85 17', has('reply'))}
  </svg>
}

function Topology({ data, stale, filter, onFilter }: {
  data: ExecutionMonitorView; stale: boolean; filter: MonitorPlacement | undefined; onFilter: (place?: MonitorPlacement) => void
}) {
  const { t, navigate } = usePanel()
  const now = Date.parse(data.capturedAt)
  const signals = stale ? [] : data.events.filter(event => {
    const age = now - Date.parse(event.at)
    return age >= 0 && age < recentMs
  })
  const count = (kind: MonitorEventKind) => signals.filter(item => item.kind === kind).length
  const { capacity } = data
  const openNode = (page: 'trigger' | 'eval' | 'execution' | 'overview') => {
    if (page === 'execution') navigate({ page: 'execution' })
    else if (page === 'trigger') navigate({ page: 'trigger' })
    else if (page === 'eval') navigate({ page: 'eval' })
    else navigate({ page: 'overview' })
  }
  const node = (page: 'trigger' | 'eval' | 'execution' | 'overview', tone: string, icon: IconName,
    title: string, metric: string, active: boolean) => <button type="button" onClick={() => openNode(page)}
      className={`dt-monitor-node dt-node-${page} dt-flow-${tone}${active ? ' is-active' : ''}`}>
      <span className="dt-monitor-glyph"><Icon name={icon} size={18} /></span><b>{title}</b><small>{metric}</small>
    </button>
  return <section className="dt-monitor-scene" aria-label={t('monitorTopology')}>
    <div className="dt-monitor-scene-head"><h3><Icon name="pull" size={16} />{t('monitorTopology')}</h3>
      <span><i />{stale ? t('monitorStale') : t('monitorWindow')}</span></div>
    <div className="dt-monitor-graph">
      <Links mobile={false} events={signals} /><Links mobile events={signals} />
      <span className="dt-monitor-direct">{t('monitorDirect')} · {count('direct')}</span>
      <span className="dt-monitor-reply">{t('monitorReply')} · {count('reply')}</span>
      {node('trigger', 'cyan', 'inbox', t('monitorSources'), t('monitorReceived', { count: count('received') }), !!count('received'))}
      {node('eval', 'violet', 'decision', t('monitorIntake'), t('monitorEvaluating', { count: capacity.evaluating }), !!capacity.evaluating || !!count('evaluating'))}
      {node('execution', 'blue', 'queue', t('monitorTickets'), t('monitorOpen', { count: capacity.open }),
        !!capacity.queued || !!count('routed') || !!count('direct'))}
      {placements.map(place => {
        const workers = data.workers.filter(worker => worker.placement === place)
        const running = workers.filter(worker => worker.state === 'running' || worker.state === 'starting')
        const names = [...new Set((running.length ? running : workers).map(worker => agent(worker.providerId)))].join(' · ')
        const active = signals.some(item => item.placement === place && ['tool', 'turn', 'assistant', 'dispatch', 'input'].includes(item.kind))
        return <button type="button" key={place} aria-pressed={filter === place} title={t('monitorFilter', { place: t(`monitor.lane.${place}`) })}
          onClick={() => onFilter(place === filter ? undefined : place)}
          className={`dt-monitor-node dt-monitor-lane dt-flow-${place} dt-node-${place}${active ? ' is-active' : ''}`}>
          <span className="dt-monitor-glyph"><Icon name={laneIcons[place]} size={17} /></span>
          <b>{t(`monitor.lane.${place}`)}</b><strong>{running.length}</strong><small>{names || t('monitorQuiet')}</small>
        </button>
      })}
      {node('overview', 'green', 'review', t('monitorDelivery'), t('monitorPending', { count: capacity.review }), !!capacity.review || !!count('reply'))}
    </div>
  </section>
}

function WorkerCard({ worker }: { worker: MonitorWorker }) {
  const { t, navigate } = usePanel()
  const node = worker.nodeName || (worker.placement === 'remote' ? worker.nodeId : undefined)
  const meta = [valueLabel(t, 'source', worker.source), t(`placement.${worker.placement}`), node].filter(Boolean).join(' · ')
  return <button type="button" className="dt-monitor-worker" onClick={() => navigate({ page: 'execution', id: worker.ticketId })}>
    <span className="dt-monitor-worker-mark">{worker.placement === 'embedded' ? <Icon name="session" size={19} /> : <CliIcon id={worker.providerId} size={21} />}</span>
    <span className="dt-monitor-worker-body">
      <span className="dt-monitor-worker-head"><b>{agent(worker.providerId)}</b><i className={`dt-monitor-state dt-monitor-state-${worker.state}`}>
        <span />{t(`monitor.state.${worker.state}`)}</i></span>
      <strong className="dt-monitor-ticket-title" title={displayTitle(worker.title)}>{displayTitle(worker.title)}</strong>
      <span className="dt-monitor-worker-meta" title={meta}>{meta}</span>
      {worker.last && <span className="dt-monitor-worker-last"><Icon name={eventPresentation(worker.last.kind)[0]} size={13} />{eventLabel(t, worker.last)} · {clock(worker.last.at)}</span>}
    </span>
    <Icon name="chevron-right" size={16} />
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
  const targetRoute = event.ticketId ? { page: 'execution' as const, id: event.ticketId }
    : event.kind === 'evaluating' ? { page: 'eval' as const } : { page: 'trigger' as const }
  return <button type="button" className="dt-monitor-event" onClick={() => navigate(targetRoute)}>
    <span className={`dt-monitor-event-icon dt-monitor-tone-${event.status === 'error' ? 'red' : tone}`}><Icon name={icon} size={14} /></span>
    <span className="dt-monitor-event-body"><strong>{eventLabel(t, event)}{event.tool && <code>{event.tool}</code>}</strong>
      <small>{path}</small></span>
    <time dateTime={event.at}>{clock(event.at)}</time>
  </button>
}

export function ExecutionMonitor() {
  const { t, call } = usePanel()
  const [filter, setFilter] = useState<MonitorPlacement>()
  const { data, error, reload } = usePoll(() => call('GET execution/monitor', { signal: AbortSignal.timeout(10_000) }), [], 2000)
  const workers = data?.workers.filter(item => !filter || item.placement === filter) ?? []
  const events = data?.events.filter(item => !filter || item.placement === filter) ?? []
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
      <div className="dt-monitor-metrics">
        {(['active', 'queued', 'idle', 'review'] as const).map(key => <div key={key} className={`dt-monitor-metric dt-monitor-metric-${key}`}>
          <span><i />{t(`monitor.metric.${key}`)}</span><strong>{data.capacity[key]}{key === 'active' && <small> / {data.capacity.max}</small>}</strong>
        </div>)}
      </div>
      <Topology data={data} stale={!!error} filter={filter} onFilter={setFilter} />
      {filter && <Button size="sm" variant="outline" className="dt-monitor-clear" onClick={() => setFilter(undefined)}>
        {t(`monitor.lane.${filter}`)} · {t('monitorClear')} <Icon name="close" size={13} /></Button>}
      <div className="dt-monitor-columns">
        <Section title={t('monitorWorkerList')} count={workers.length} icon="session">
          {workers.length ? <div className="dt-monitor-workers">{workers.map(worker => <WorkerCard key={worker.ticketId} worker={worker} />)}</div>
            : <Hint>{t('monitorNoWorkers')}</Hint>}
        </Section>
        <Section title={t('monitorActivity')} count={events.length} icon="message" hint={t('monitorEventHint')}>
          {events.length ? <div className="dt-monitor-events" aria-live="polite">{events.map(event => <ActivityItem key={event.id} event={event} />)}</div>
            : <Hint>{t('monitorNoEvents')}</Hint>}
        </Section>
      </div>
    </>}
  </div>
}
