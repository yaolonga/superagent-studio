import { isProfileUp, type ProfileSummary } from '@shared/types'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { readable, type Activity, type TodoItem } from '../../app/activity'
import { projectHref } from '../../app/navigation'
import { Icon } from '../../components/Icons'
import { profileLabel } from '../../components/Sidebar'
import { SourceIcon } from '../../components/SourceIcon'
import { projectStatus } from '../OverviewPage'
import { FlowMapInspector, type FlowSelection } from './FlowMapInspector'
import {
  EMPTY_FLOW_SNAPSHOT,
  type FlowTicketItem,
  type GlobalFlowSnapshot,
  type ProjectMonitorSnapshot,
  formatClock,
  loadGlobalFlowSnapshot,
  loadProjectMonitorSnapshot,
  retryFlowNotification,
} from './flowMapData'
import './FlowMapPage.css'

type Tone = 'ok' | 'brand' | 'warn' | 'err' | 'muted'

interface EdgeDef {
  id: string
  from: string
  to: string
  tone: Tone
  flowing: boolean
  bypass?: boolean
}

interface ComputedEdge extends EdgeDef {
  d: string
  x1: number
  y1: number
  x2: number
  y2: number
}

interface DirectSourceGroup {
  key: string
  iconId: string
  label: string
  projects: string[]
  ready: number
  total: number
  hasError: boolean
}

export interface FlowMapPageProps {
  profiles: ProfileSummary[]
  activity: Activity
  todos: TodoItem[]
  coverage: string
  onNavigate(hash: string): void
  onOpenAssistant(conversationId?: string): void
  onToast(message: string, err?: boolean): void
}

const POLL_MS = 15_000
const DIRECT_LABELS: Record<string, string> = {
  feishu: '项目飞书',
  dingtalk: '项目钉钉',
  github: 'GitHub',
  gitea: 'Gitea',
}

function projectTone(profile: ProfileSummary, act?: { incidents: number; person: unknown[] } | null): Tone {
  if (profile.orphan || profile.stopUnconfirmed || profile.watchdog?.incident || profile.health.state === 'error') {
    return 'err'
  }
  if (act && act.incidents > 0) return 'err'
  if (profile.health.paused || profile.health.state === 'paused' || profile.health.setup) return 'warn'
  if (act && act.person.length > 0) return 'warn'
  if (profile.health.state === 'ready' || profile.health.state === 'running') return 'ok'
  if (profile.health.state === 'starting') return 'brand'
  return 'muted'
}

function sourceTone(state: string): Tone {
  if (state === 'ready') return 'ok'
  if (state === 'error' || state === 'missing') return 'err'
  if (state === 'off') return 'muted'
  return 'warn'
}

function selectionToNodeId(selection: FlowSelection | null): string | null {
  if (!selection) return null
  if (selection.kind === 'project') return `proj:${selection.projectId}`
  if (selection.kind === 'stage') return `stage:${selection.stage}`
  if (selection.kind === 'direct-source') return `direct:${selection.sourceId}`
  return selection.kind
}

export function FlowMapPage({
  profiles,
  activity,
  todos,
  coverage,
  onNavigate,
  onOpenAssistant,
  onToast,
}: FlowMapPageProps) {
  const [snapshot, setSnapshot] = useState<GlobalFlowSnapshot>(EMPTY_FLOW_SNAPSHOT)
  const [refreshing, setRefreshing] = useState(false)
  const [focusProject, setFocusProject] = useState<string>('all')
  const [onlyActiveOrWarn, setOnlyActiveOrWarn] = useState(false)
  const [selection, setSelection] = useState<FlowSelection | null>({ kind: 'core' })
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [projectMonitor, setProjectMonitor] = useState<ProjectMonitorSnapshot | null>(null)
  const [projectMonitorLoading, setProjectMonitorLoading] = useState(false)
  const [edges, setEdges] = useState<ComputedEdge[]>([])
  const [svgSize, setSvgSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })

  const graphRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef(new Map<string, HTMLElement>())

  const setNodeRef = useCallback((id: string) => (el: HTMLElement | null) => {
    if (el) nodeRefs.current.set(id, el)
    else nodeRefs.current.delete(id)
  }, [])

  const profilesKey = useMemo(
    () => profiles.map((p) => `${p.name}:${p.health.state}:${p.health.paused ? 1 : 0}`).join('|'),
    [profiles],
  )

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setRefreshing(true)
    const ctrl = signal ? null : new AbortController()
    try {
      const next = await loadGlobalFlowSnapshot(profiles, signal ?? ctrl!.signal)
      if (!signal?.aborted) setSnapshot(next)
    } finally {
      if (!signal?.aborted) setRefreshing(false)
    }
  }, [profilesKey]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh(controller.signal)
    }, POLL_MS)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [refresh])

  // Fetch real live internal SuperAgent flow snapshot whenever a project is selected.
  const selectedProjectId = selection?.kind === 'project' ? selection.projectId : null
  useEffect(() => {
    if (!selectedProjectId) {
      setProjectMonitor(null)
      setProjectMonitorLoading(false)
      return
    }
    const profile = profiles.find((p) => p.name === selectedProjectId)
    if (!profile || !readable(profile)) {
      setProjectMonitor(null)
      setProjectMonitorLoading(false)
      return
    }
    const controller = new AbortController()
    let alive = true
    const loadOnce = async () => {
      setProjectMonitorLoading(true)
      try {
        const data = await loadProjectMonitorSnapshot(selectedProjectId, controller.signal)
        if (alive) setProjectMonitor(data)
      } catch {
        if (alive) setProjectMonitor(null)
      } finally {
        if (alive) setProjectMonitorLoading(false)
      }
    }
    void loadOnce()
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadOnce()
    }, 5_000)
    return () => {
      alive = false
      controller.abort()
      window.clearInterval(timer)
    }
  }, [selectedProjectId, profilesKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleRetryNotification = useCallback(async (id: string) => {
    setRetryingId(id)
    try {
      await retryFlowNotification(id)
      onToast('已加入重试队列')
      await refresh()
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), true)
    } finally {
      setRetryingId(null)
    }
  }, [onToast, refresh])

  const scopedProfiles = useMemo(() => {
    return profiles.filter((p) => {
      if (focusProject !== 'all' && p.name !== focusProject) return false
      if (onlyActiveOrWarn) {
        const act = activity.get(p.name)
        const snap = snapshot.projects[p.name]
        const tone = projectTone(p, act)
        return (
          tone === 'err'
          || tone === 'warn'
          || (act?.executor.running ?? 0) > 0
          || (act?.flow.evaluating ?? 0) > 0
          || (snap?.tickets.length ?? 0) > 0
        )
      }
      return true
    })
  }, [profiles, focusProject, onlyActiveOrWarn, activity, snapshot.projects])

  const visibleProjectSet = useMemo(() => new Set(scopedProfiles.map((p) => p.name)), [scopedProfiles])

  // Direct external project sources (excluding `studio`, which enters through the Studio control plane!).
  const directSourceGroups = useMemo<DirectSourceGroup[]>(() => {
    const map = new Map<string, DirectSourceGroup>()
    for (const p of scopedProfiles) {
      const snap = snapshot.projects[p.name]
      if (!snap) continue
      for (const s of snap.sources) {
        if (s.id === 'studio') continue
        const key = s.id === 'github' && s.provider === 'gitea' ? 'gitea' : s.id
        const existing = map.get(key) ?? {
          key,
          iconId: key,
          label: DIRECT_LABELS[key] ?? key,
          projects: [],
          ready: 0,
          total: 0,
          hasError: false,
        }
        existing.total++
        if (s.state === 'ready') existing.ready++
        else if (s.state !== 'off') existing.hasError = true
        if (!existing.projects.includes(p.name)) existing.projects.push(p.name)
        map.set(key, existing)
      }
    }
    return [...map.values()]
  }, [scopedProfiles, snapshot.projects])

  const stats = useMemo(() => {
    const up = profiles.filter((p) => isProfileUp(p.health.state)).length
    let running = 0
    let maxWorkers = 0
    let evaluating = 0
    let accepted = 0
    let incidents = 0
    let diagnoses = 0
    let problemProjects = 0
    let sourceTotal = 0
    let sourceErr = 0
    let sourceReady = 0
    const queuedTickets: FlowTicketItem[] = []
    const workingTickets: FlowTicketItem[] = []
    const personTickets: FlowTicketItem[] = []

    for (const p of scopedProfiles) {
      const act = activity.get(p.name)
      const snap = snapshot.projects[p.name]
      if (act) {
        running += act.executor.running
        maxWorkers += act.executor.maxWorkers
        evaluating += act.flow.evaluating
        accepted += act.flow.accepted
        incidents += act.incidents
        diagnoses += act.diagnoses
        if (act.incidents > 0 || act.problems.length > 0 || p.watchdog?.incident) problemProjects++
      } else if (p.watchdog?.incident || p.health.state === 'error') {
        problemProjects++
      }
      if (snap) {
        for (const s of snap.sources) {
          sourceTotal++
          if (s.state === 'ready') sourceReady++
          else if (s.state !== 'off') sourceErr++
        }
        for (const t of snap.tickets) {
          if (t.stage === 'person') personTickets.push(t)
          else if (t.action === 'queued') queuedTickets.push(t)
          else workingTickets.push(t)
        }
      }
    }

    const failedNotifications = snapshot.notifications.filter((n) => n.status === 'failed').length
    const retryingNotifications = snapshot.notifications.filter((n) => n.status === 'retrying' || n.status === 'pending' || n.status === 'sending').length
    const sentNotifications = snapshot.notifications.filter((n) => n.status === 'sent').length
    const activeDispatches = snapshot.dispatches.filter((d) => d.status === 'queued' || d.status === 'ticket_linked').length
    const failedDispatches = snapshot.dispatches.filter((d) => d.status === 'failed' || d.status === 'gone').length
    const pendingApprovals = snapshot.conversations.reduce((sum, c) => sum + (c.pendingApprovals || 0), 0)
    const activeChats = snapshot.conversations.filter((c) => c.activeRun).length
    const feishuStatus = snapshot.imStatuses.find((s) => s.kind === 'feishu')

    return {
      up,
      running,
      maxWorkers,
      evaluating,
      accepted,
      incidents,
      diagnoses,
      problemProjects,
      sourceTotal,
      sourceReady,
      sourceErr,
      queuedTickets,
      workingTickets,
      personTickets,
      failedNotifications,
      retryingNotifications,
      sentNotifications,
      activeDispatches,
      failedDispatches,
      pendingApprovals,
      activeChats,
      feishuStatus,
    }
  }, [profiles, scopedProfiles, activity, snapshot])

  const edgeDefs = useMemo<EdgeDef[]>(() => {
    const list: EdgeDef[] = []
    const feishuReady = stats.feishuStatus?.state === 'ready'

    // Left track: Global Studio control plane ONLY
    list.push({
      id: 'im->core',
      from: 'ingress-im',
      to: 'core',
      tone: stats.feishuStatus?.enabled ? (feishuReady ? 'ok' : 'warn') : 'muted',
      flowing: Boolean(feishuReady),
    })
    list.push({
      id: 'assistant->core',
      from: 'ingress-assistant',
      to: 'core',
      tone: stats.pendingApprovals > 0 ? 'warn' : 'brand',
      flowing: stats.activeChats > 0 || stats.pendingApprovals > 0,
    })
    list.push({
      id: 'dispatches->core',
      from: 'ingress-dispatches',
      to: 'core',
      tone: stats.failedDispatches > 0 ? 'err' : stats.activeDispatches > 0 ? 'brand' : 'muted',
      flowing: stats.activeDispatches > 0 || stats.failedDispatches > 0,
    })

    // Right track: Direct external sources BYPASS Studio control core directly to each project!
    for (const group of directSourceGroups) {
      for (const projectId of group.projects) {
        const snap = snapshot.projects[projectId]
        const src = snap?.sources.find((s) => s.id === group.key || (group.key === 'gitea' && s.id === 'github' && s.provider === 'gitea'))
        const tone = src ? sourceTone(src.state) : 'muted'
        list.push({
          id: `direct:${group.key}->${projectId}`,
          from: `direct:${group.key}`,
          to: `proj:${projectId}`,
          tone,
          flowing: src?.state === 'ready',
          bypass: true,
        })
      }
    }

    for (const p of scopedProfiles) {
      const act = activity.get(p.name)
      const snap = snapshot.projects[p.name]
      const tone = projectTone(p, act)
      const pNode = `proj:${p.name}`
      const hasStudioSource = !snap || snap.sources.length === 0 || snap.sources.some((s) => s.id === 'studio')
      const hasActivity = (snap?.tickets.length ?? 0) > 0 || (act?.executor.running ?? 0) > 0 || (act?.flow.evaluating ?? 0) > 0
      if (hasStudioSource) {
        list.push({
          id: `core->${pNode}`,
          from: 'core',
          to: pNode,
          tone,
          flowing: isProfileUp(p.health.state) && hasActivity,
        })
      }

      if ((act?.flow.evaluating ?? 0) > 0) {
        list.push({ id: `${pNode}->eval`, from: pNode, to: 'stage:evaluating', tone: 'brand', flowing: true })
      }
      if (snap?.tickets.some((t) => t.stage !== 'person' && t.action === 'queued')) {
        list.push({ id: `${pNode}->queued`, from: pNode, to: 'stage:queued', tone: 'brand', flowing: true })
      }
      if (snap?.tickets.some((t) => t.stage !== 'person' && t.action !== 'queued') || (act?.executor.running ?? 0) > 0) {
        list.push({ id: `${pNode}->working`, from: pNode, to: 'stage:working', tone: 'ok', flowing: true })
      }
      if (snap?.tickets.some((t) => t.stage === 'person') || (act?.person.length ?? 0) > 0) {
        const severe = snap?.tickets.some((t) => t.stage === 'person' && (t.action === 'failed' || t.action === 'blocked'))
        list.push({ id: `${pNode}->person`, from: pNode, to: 'stage:person', tone: severe ? 'err' : 'warn', flowing: true })
      }
      if ((act?.flow.accepted ?? 0) > 0) {
        list.push({ id: `${pNode}->done`, from: pNode, to: 'stage:done', tone: 'ok', flowing: false })
      }
    }

    list.push({
      id: 'working->push',
      from: 'stage:working',
      to: 'egress-push',
      tone: stats.workingTickets.length > 0 ? 'ok' : 'muted',
      flowing: stats.workingTickets.length > 0,
    })
    list.push({
      id: 'done->push',
      from: 'stage:done',
      to: 'egress-push',
      tone: stats.sentNotifications > 0 ? 'ok' : 'muted',
      flowing: false,
    })
    list.push({
      id: 'outbox->push',
      from: 'outbox',
      to: 'egress-push',
      tone: stats.failedNotifications > 0 ? 'err' : stats.retryingNotifications > 0 ? 'warn' : 'ok',
      flowing: stats.retryingNotifications > 0 || stats.failedNotifications > 0,
    })
    list.push({
      id: 'person->todos',
      from: 'stage:person',
      to: 'guard-todos',
      tone: stats.personTickets.length > 0 ? 'warn' : 'muted',
      flowing: stats.personTickets.length > 0,
    })
    list.push({
      id: 'eval->todos',
      from: 'stage:evaluating',
      to: 'guard-todos',
      tone: stats.evaluating > 0 ? 'brand' : 'muted',
      flowing: false,
    })
    list.push({
      id: 'queued->working',
      from: 'stage:queued',
      to: 'stage:working',
      tone: stats.queuedTickets.length > 0 ? 'brand' : 'muted',
      flowing: false,
    })

    return list
  }, [scopedProfiles, directSourceGroups, activity, snapshot, stats])

  // Route edges cleanly; direct bypass links arc gracefully around the control hub on the right.
  const measureEdges = useCallback(() => {
    const root = graphRef.current
    if (!root) return
    const rootRect = root.getBoundingClientRect()
    const next: ComputedEdge[] = []
    for (const def of edgeDefs) {
      const fromEl = nodeRefs.current.get(def.from)
      const toEl = nodeRefs.current.get(def.to)
      if (!fromEl || !toEl) continue
      const a = fromEl.getBoundingClientRect()
      const b = toEl.getBoundingClientRect()
      if (Math.abs(a.top - b.top) < 28) {
        const x1 = a.right - rootRect.left
        const y1 = a.top + a.height / 2 - rootRect.top
        const x2 = b.left - rootRect.left
        const y2 = b.top + b.height / 2 - rootRect.top
        next.push({ ...def, x1, y1, x2, y2, d: `M ${x1} ${y1} L ${x2} ${y2}` })
      } else if (def.bypass) {
        const x1 = a.left + a.width / 2 - rootRect.left
        const y1 = a.bottom - rootRect.top
        const x2 = b.right - rootRect.left
        const y2 = b.top + b.height * 0.42 - rootRect.top
        const outboxEl = nodeRefs.current.get('outbox')
        const outboxRight = outboxEl ? outboxEl.getBoundingClientRect().right - rootRect.left : x2
        const gutterX = Math.max(outboxRight + 32, x1 + 12, x2 + 72)
        next.push({
          ...def,
          x1,
          y1,
          x2,
          y2,
          d: `M ${x1} ${y1} C ${Math.max(x1, gutterX - 18)} ${y1 + 48}, ${gutterX} ${y2}, ${x2} ${y2}`,
        })
      } else {
        const x1 = a.left + a.width / 2 - rootRect.left
        const y1 = a.bottom - rootRect.top
        const x2 = b.left + b.width / 2 - rootRect.left
        const y2 = b.top - rootRect.top
        const dy = Math.max(18, Math.abs(y2 - y1) * 0.5)
        next.push({
          ...def,
          x1,
          y1,
          x2,
          y2,
          d: `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`,
        })
      }
    }
    setSvgSize({ w: root.scrollWidth, h: root.scrollHeight })
    setEdges(next)
  }, [edgeDefs])

  useLayoutEffect(() => {
    measureEdges()
    const root = graphRef.current
    if (!root) return
    const ro = new ResizeObserver(() => measureEdges())
    ro.observe(root)
    window.addEventListener('resize', measureEdges)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', measureEdges)
    }
  }, [measureEdges, selection, focusProject, onlyActiveOrWarn, visibleProjectSet.size, directSourceGroups.length])

  useEffect(() => {
    if (!fullscreen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fullscreen])

  const activeNodeId = hoveredId ?? selectionToNodeId(selection)
  const connected = useMemo(() => {
    if (!activeNodeId) return null
    const nodes = new Set<string>([activeNodeId])
    const edgeIds = new Set<string>()
    for (const edge of edgeDefs) {
      if (edge.from === activeNodeId || edge.to === activeNodeId) {
        edgeIds.add(edge.id)
        nodes.add(edge.from)
        nodes.add(edge.to)
      }
    }
    return { nodes, edgeIds }
  }, [activeNodeId, edgeDefs])

  const nodeCls = (id: string, base: string) => {
    const selected = selectionToNodeId(selection) === id
    const dimmed = connected && !connected.nodes.has(id)
    return `${base}${selected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}`
  }

  const slotPct = stats.maxWorkers > 0 ? Math.min(100, Math.round((stats.running / stats.maxWorkers) * 100)) : 0
  const onlinePct = profiles.length > 0 ? Math.round((stats.up / profiles.length) * 100) : 0
  const activeCount = stats.workingTickets.length + stats.queuedTickets.length + stats.personTickets.length
  const notifyAlerts = stats.failedNotifications + stats.retryingNotifications

  return (
    <section className={`fm-root${fullscreen ? ' is-fullscreen' : ''}`} aria-label="全局流转地图">
      {/* Header */}
      <header className="fm-header">
        <div className="fm-header-left">
          <h1>全局流转地图</h1>
          <span className="fm-live-pill"><i />LIVE</span>
          <span className="fm-live-meta">更新 {formatClock(snapshot.updatedAt)} · 每 15 秒同步</span>
        </div>
        <div className="fm-header-actions">
          <button type="button" className="sm" onClick={() => setFullscreen((prev) => !prev)}>
            <Icon name={fullscreen ? 'compress' : 'monitor'} size={14} />{fullscreen ? '退出全屏' : '全屏铺满'}
          </button>
          <button type="button" className="sm" onClick={() => onOpenAssistant()}>
            <Icon name="sparkles" size={14} />全局助手
          </button>
          <button type="button" className="sm" disabled={refreshing} onClick={() => void refresh()}>
            <Icon name="refresh" size={14} />{refreshing ? '刷新中' : '刷新'}
          </button>
        </div>
      </header>

      {/* Unified Architectural Metric Bar */}
      <div className="fm-metrics" aria-label="全局运行指标">
        <div className="fm-metric">
          <span className="fm-metric-label">在线项目</span>
          <strong>{stats.up}<small> / {profiles.length}</small></strong>
          <span className="fm-meter"><b className="is-ok" style={{ width: `${onlinePct}%` }} /></span>
        </div>
        <div className="fm-metric">
          <span className="fm-metric-label">执行槽位</span>
          <strong>{stats.running}<small> / {stats.maxWorkers || '—'}</small></strong>
          <span className="fm-meter"><b style={{ width: `${slotPct}%` }} /></span>
        </div>
        <div className="fm-metric">
          <span className="fm-metric-label">活跃 / 待人工</span>
          <strong className={stats.personTickets.length > 0 ? 'is-warn' : ''}>
            {activeCount}<small> / 待人 {stats.personTickets.length}</small>
          </strong>
          <span className="fm-meter">
            <b
              className={stats.personTickets.length > 0 ? 'is-warn' : ''}
              style={{ width: `${activeCount > 0 ? Math.min(100, (stats.personTickets.length / activeCount) * 100) : 0}%` }}
            />
          </span>
        </div>
        <button
          type="button"
          className="fm-metric fm-metric-btn"
          title="点击查看跨项目来源矩阵"
          onClick={() => setSelection({ kind: 'ingress-sources' })}
        >
          <span className="fm-metric-label">来源就绪 / 回推异常</span>
          <strong className={stats.failedNotifications > 0 ? 'is-err' : stats.sourceErr > 0 || notifyAlerts > 0 ? 'is-warn' : ''}>
            {stats.sourceReady}/{stats.sourceTotal}<small> / 异常 {notifyAlerts}</small>
          </strong>
          <span className="fm-meter">
            <b
              className={stats.failedNotifications > 0 ? 'is-err' : stats.sourceErr > 0 ? 'is-warn' : 'is-ok'}
              style={{ width: `${stats.sourceTotal > 0 ? Math.round((stats.sourceReady / stats.sourceTotal) * 100) : 0}%` }}
            />
          </span>
        </button>
      </div>

      {coverage ? <div className="studio-coverage" role="status">{coverage}</div> : null}

      {/* Split Workspace: Canvas + Sticky Inspector */}
      <div className={`fm-workspace${selection ? '' : ' is-full'}`}>
        <div className="fm-scene">
          <div className="fm-scene-head">
            <div className="fm-scene-title">
              <h2>全项目流转拓扑</h2>
              <span className="fm-live-meta">双路入口 · 双击项目进入完整流转图</span>
            </div>
            <div className="fm-filter-chips" role="tablist" aria-label="筛选项目">
              <button
                type="button"
                className={`fm-chip${focusProject === 'all' ? ' is-active' : ''}`}
                onClick={() => setFocusProject('all')}
              >
                全部 ({profiles.length})
              </button>
              {profiles.map((p) => {
                const tone = projectTone(p, activity.get(p.name))
                return (
                  <button
                    key={p.name}
                    type="button"
                    className={`fm-chip${focusProject === p.name ? ' is-active' : ''}`}
                    onClick={() => {
                      setFocusProject(p.name)
                      setSelection({ kind: 'project', projectId: p.name })
                    }}
                  >
                    <i className={`fm-chip-dot tone-${tone}`} />
                    {profileLabel(p)}
                  </button>
                )
              })}
              <button
                type="button"
                className={`fm-chip${onlyActiveOrWarn ? ' is-active' : ''}`}
                onClick={() => setOnlyActiveOrWarn((prev) => !prev)}
              >
                仅看活跃 / 异常
              </button>
            </div>
          </div>

          <div className="fm-graph-scroll">
            <div ref={graphRef} className="fm-graph">
              <svg className="fm-links" width={svgSize.w || undefined} height={svgSize.h || undefined} aria-hidden="true">
                {edges.map((edge) => {
                  const isTraced = connected?.edgeIds.has(edge.id)
                  const isDimmed = connected && !isTraced
                  return (
                    <g
                      key={edge.id}
                      className={`fm-tone-${edge.tone}${edge.flowing ? ' is-live' : ''}${isTraced ? ' is-traced' : ''}${isDimmed ? ' is-dimmed' : ''}`}
                    >
                      <path d={edge.d} className="fm-track" />
                      {edge.flowing ? <path d={edge.d} className="fm-stream" /> : null}
                      <circle cx={edge.x1} cy={edge.y1} r="2.75" className="fm-socket" />
                      <circle cx={edge.x2} cy={edge.y2} r="2.75" className="fm-socket" />
                    </g>
                  )
                })}
              </svg>

              {/* Tier 1: Dual-Path Ingress (Studio control path vs Direct project sources) */}
              <div className="fm-lane-row">
                <div className="fm-lane-group is-control">
                  <div className="fm-lane-label">
                    <span>Studio 总控链路</span>
                    <small>经 studio 来源入站</small>
                  </div>
                  <div className="fm-lane-items">
                    <button
                      ref={setNodeRef('ingress-im')}
                      type="button"
                      className={nodeCls('ingress-im', `fm-node fm-ingress-node accent-${stats.feishuStatus?.state === 'ready' ? 'ok' : 'warn'}`)}
                      onMouseEnter={() => setHoveredId('ingress-im')}
                      onMouseLeave={() => setHoveredId(null)}
                      onClick={() => setSelection({ kind: 'ingress-im' })}
                    >
                      <span className="fm-glyph"><SourceIcon id="feishu" size={16} /></span>
                      <span className="fm-copy">
                        <b>飞书机器人</b>
                        <small>
                          <i className={`fm-dot tone-${stats.feishuStatus?.state === 'ready' ? 'ok' : stats.feishuStatus?.enabled ? 'warn' : 'muted'}`} />
                          全局 · {stats.feishuStatus?.boundChats ?? 0} 群
                        </small>
                      </span>
                    </button>

                    <button
                      ref={setNodeRef('ingress-assistant')}
                      type="button"
                      className={nodeCls('ingress-assistant', `fm-node fm-ingress-node accent-${stats.pendingApprovals > 0 ? 'warn' : 'brand'}`)}
                      onMouseEnter={() => setHoveredId('ingress-assistant')}
                      onMouseLeave={() => setHoveredId(null)}
                      onClick={() => setSelection({ kind: 'ingress-assistant' })}
                    >
                      <span className="fm-glyph"><Icon name="sparkles" size={15} /></span>
                      <span className="fm-copy">
                        <b>全局助手</b>
                        <small>
                          <i className={`fm-dot tone-${stats.pendingApprovals > 0 ? 'warn' : stats.activeChats > 0 ? 'brand' : 'ok'}`} />
                          {stats.pendingApprovals > 0 ? `${stats.pendingApprovals} 待审批` : stats.activeChats > 0 ? `${stats.activeChats} 生成中` : '空闲待命'}
                        </small>
                      </span>
                      <span className="fm-count">{snapshot.conversations.length}</span>
                    </button>

                    <button
                      ref={setNodeRef('ingress-dispatches')}
                      type="button"
                      className={nodeCls('ingress-dispatches', `fm-node fm-ingress-node accent-${stats.failedDispatches > 0 ? 'err' : 'brand'}`)}
                      onMouseEnter={() => setHoveredId('ingress-dispatches')}
                      onMouseLeave={() => setHoveredId(null)}
                      onClick={() => setSelection({ kind: 'ingress-dispatches' })}
                    >
                      <span className="fm-glyph"><Icon name="send" size={14} /></span>
                      <span className="fm-copy">
                        <b>交接队列</b>
                        <small>
                          {stats.failedDispatches > 0 ? `${stats.failedDispatches} 失败` : `活跃 ${stats.activeDispatches}`}
                        </small>
                      </span>
                      <span className={`fm-count${stats.failedDispatches > 0 ? ' tone-err' : stats.activeDispatches > 0 ? ' tone-brand' : ''}`}>
                        {snapshot.dispatches.length}
                      </span>
                    </button>
                  </div>
                </div>

                {directSourceGroups.length > 0 ? (
                  <div className="fm-lane-group is-direct">
                    <div className="fm-lane-label">
                      <span>项目直连来源</span>
                      <small>不经总控中枢</small>
                    </div>
                    <div className="fm-lane-items">
                      {directSourceGroups.map((group) => {
                        const nodeId = `direct:${group.key}`
                        const tone: Tone = group.hasError ? 'warn' : group.ready > 0 ? 'ok' : 'muted'
                        return (
                          <button
                            key={group.key}
                            ref={setNodeRef(nodeId)}
                            type="button"
                            className={nodeCls(nodeId, `fm-node fm-ingress-node is-dashed accent-${tone}`)}
                            onMouseEnter={() => setHoveredId(nodeId)}
                            onMouseLeave={() => setHoveredId(null)}
                            onClick={() => setSelection({ kind: 'direct-source', sourceId: group.key })}
                          >
                            <span className="fm-glyph"><SourceIcon id={group.iconId} size={15} /></span>
                            <span className="fm-copy">
                              <b>{group.label}</b>
                              <small>
                                <i className={`fm-dot tone-${tone}`} />
                                直连 {group.projects.length} 项目
                              </small>
                            </span>
                            <span className={`fm-count tone-${tone}`}>{group.ready}/{group.total}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Tier 2: Control Hub & Outbox */}
              <div className="fm-tier">
                <button
                  ref={setNodeRef('core')}
                  type="button"
                  className={nodeCls('core', `fm-node fm-control-node accent-brand${activeCount > 0 ? ' is-active' : ''}`)}
                  onMouseEnter={() => setHoveredId('core')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'core' })}
                >
                  <span className="fm-glyph"><Icon name="compass" size={16} /></span>
                  <span className="fm-copy">
                    <b>Studio 总控中枢</b>
                    <small>在线 {stats.up}/{profiles.length} · 24h 接单 {stats.accepted}</small>
                  </span>
                  <span className={`fm-count${activeCount > 0 ? ' tone-brand' : ''}`}>{activeCount}</span>
                </button>

                <button
                  ref={setNodeRef('outbox')}
                  type="button"
                  className={nodeCls('outbox', `fm-node fm-control-node is-dashed accent-${stats.failedNotifications > 0 ? 'err' : stats.retryingNotifications > 0 ? 'warn' : 'ok'}`)}
                  onMouseEnter={() => setHoveredId('outbox')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'outbox' })}
                >
                  <span className="fm-glyph"><Icon name="history" size={15} /></span>
                  <span className="fm-copy">
                    <b>回推通知 Outbox</b>
                    <small>已达 {stats.sentNotifications} · 重试 {stats.retryingNotifications} · 失败 {stats.failedNotifications}</small>
                  </span>
                  <span className={`fm-count tone-${stats.failedNotifications > 0 ? 'err' : stats.retryingNotifications > 0 ? 'warn' : 'ok'}`}>
                    {snapshot.notifications.length}
                  </span>
                </button>
              </div>

              {/* Tier 3: Project Matrix Cluster */}
              <div className="fm-tier fm-cluster-wrap">
                <div className="fm-cluster">
                  <div className="fm-cluster-head">
                    <span>所有项目节点</span>
                    <small>{scopedProfiles.length}</small>
                  </div>
                  <div className="fm-cluster-items">
                    {scopedProfiles.length ? scopedProfiles.map((p) => {
                      const act = activity.get(p.name)
                      const snap = snapshot.projects[p.name]
                      const tone = projectTone(p, act)
                      const nodeId = `proj:${p.name}`
                      const openCount = snap?.tickets.length ?? 0
                      const personCount = snap?.tickets.filter((t) => t.stage === 'person').length ?? act?.person.length ?? 0
                      return (
                        <div
                          key={p.name}
                          ref={setNodeRef(nodeId)}
                          role="button"
                          tabIndex={0}
                          title="单击查看内部流转，双击进入完整流转图"
                          className={nodeCls(nodeId, `fm-node fm-project-node accent-${tone}${openCount > 0 ? ' is-active' : ''}`)}
                          onMouseEnter={() => setHoveredId(nodeId)}
                          onMouseLeave={() => setHoveredId(null)}
                          onClick={() => setSelection({ kind: 'project', projectId: p.name })}
                          onDoubleClick={() => onNavigate(projectHref(p.name, 'monitor'))}
                          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') setSelection({ kind: 'project', projectId: p.name }) }}
                        >
                          <div className="fm-project-top">
                            <span className="fm-glyph"><Icon name="folder" size={15} /></span>
                            <span className="fm-copy">
                              <b title={profileLabel(p)}>{profileLabel(p)}</b>
                              <small>
                                <i className={`fm-dot tone-${tone}`} />
                                {projectStatus(p)}{p.port ? ` · :${p.port}` : ''}
                              </small>
                            </span>
                            <button
                              type="button"
                              className="fm-jump-btn"
                              title={`打开 ${profileLabel(p)} 完整流转图`}
                              aria-label={`打开 ${profileLabel(p)} 完整流转图`}
                              onClick={(e) => { e.stopPropagation(); onNavigate(projectHref(p.name, 'monitor')) }}
                            >
                              <Icon name="external" size={13} />
                            </button>
                          </div>

                          <div className="fm-project-stats">
                            <div className="fm-pstat"><span>收到</span><strong>{act ? act.flow.received : '—'}</strong></div>
                            <div className="fm-pstat"><span>评估</span><strong className={(act?.flow.evaluating ?? 0) > 0 ? 'is-brand' : ''}>{act ? act.flow.evaluating : '—'}</strong></div>
                            <div className="fm-pstat"><span>活跃</span><strong className={openCount > 0 ? 'is-brand' : ''}>{snap ? openCount : '—'}</strong></div>
                            <div className="fm-pstat"><span>待人</span><strong className={personCount > 0 ? 'is-warn' : ''}>{personCount}</strong></div>
                          </div>

                          <div className="fm-project-foot">
                            <div className="fm-src-list">
                              {snap?.sources.length ? snap.sources.map((src) => (
                                <span key={src.id} className={`fm-src-chip tone-${sourceTone(src.state)}`}>
                                  <i />{src.id}
                                </span>
                              )) : <span className="fm-slot">{isProfileUp(p.health.state) ? '读取来源…' : '离线'}</span>}
                            </div>
                            <span className="fm-slot">槽位 {act ? `${act.executor.running}/${act.executor.maxWorkers}` : '—'}</span>
                          </div>
                        </div>
                      )
                    }) : (
                      <div className="fm-empty">当前筛选下没有匹配的项目</div>
                    )}
                  </div>
                </div>
              </div>

              {/* Tier 4: Live Flow Stages */}
              <div className="fm-tier">
                <button
                  ref={setNodeRef('stage:evaluating')}
                  type="button"
                  className={nodeCls('stage:evaluating', `fm-node fm-stage-node accent-brand${stats.evaluating > 0 ? ' is-active' : ''}`)}
                  onMouseEnter={() => setHoveredId('stage:evaluating')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'stage', stage: 'evaluating' })}
                >
                  <span className="fm-glyph"><Icon name="search" size={14} /></span>
                  <span className="fm-copy"><b>评估中</b><small>Evaluating</small></span>
                  <span className={`fm-count${stats.evaluating > 0 ? ' tone-brand' : ''}`}>{stats.evaluating}</span>
                </button>

                <button
                  ref={setNodeRef('stage:queued')}
                  type="button"
                  className={nodeCls('stage:queued', `fm-node fm-stage-node accent-brand${stats.queuedTickets.length > 0 ? ' is-active' : ''}`)}
                  onMouseEnter={() => setHoveredId('stage:queued')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'stage', stage: 'queued' })}
                >
                  <span className="fm-glyph"><Icon name="terminal" size={14} /></span>
                  <span className="fm-copy"><b>排队中</b><small>Queued</small></span>
                  <span className={`fm-count${stats.queuedTickets.length > 0 ? ' tone-brand' : ''}`}>{stats.queuedTickets.length}</span>
                </button>

                <button
                  ref={setNodeRef('stage:working')}
                  type="button"
                  className={nodeCls('stage:working', `fm-node fm-stage-node accent-ok${stats.workingTickets.length > 0 ? ' is-active' : ''}`)}
                  onMouseEnter={() => setHoveredId('stage:working')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'stage', stage: 'working' })}
                >
                  <span className="fm-glyph"><Icon name="play" size={14} /></span>
                  <span className="fm-copy"><b>执行中</b><small>槽位 {stats.running}/{stats.maxWorkers || '—'}</small></span>
                  <span className={`fm-count${stats.workingTickets.length > 0 ? ' tone-ok' : ''}`}>{stats.workingTickets.length}</span>
                </button>

                <button
                  ref={setNodeRef('stage:person')}
                  type="button"
                  className={nodeCls('stage:person', `fm-node fm-stage-node accent-${stats.personTickets.length > 0 ? 'warn' : 'muted'}${stats.personTickets.length > 0 ? ' is-active' : ''}`)}
                  onMouseEnter={() => setHoveredId('stage:person')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'stage', stage: 'person' })}
                >
                  <span className="fm-glyph"><Icon name="inbox" size={14} /></span>
                  <span className="fm-copy"><b>待人工</b><small>答复 · 阻塞</small></span>
                  <span className={`fm-count${stats.personTickets.length > 0 ? ' tone-warn' : ''}`}>{stats.personTickets.length}</span>
                </button>

                <button
                  ref={setNodeRef('stage:done')}
                  type="button"
                  className={nodeCls('stage:done', 'fm-node fm-stage-node accent-ok')}
                  onMouseEnter={() => setHoveredId('stage:done')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'stage', stage: 'done' })}
                >
                  <span className="fm-glyph"><Icon name="check" size={14} /></span>
                  <span className="fm-copy"><b>24h 接单</b><small>Accepted</small></span>
                  <span className={`fm-count${stats.accepted > 0 ? ' tone-ok' : ''}`}>{stats.accepted}</span>
                </button>
              </div>

              {/* Tier 5: Egress & Todos */}
              <div className="fm-tier">
                <button
                  ref={setNodeRef('egress-push')}
                  type="button"
                  className={nodeCls('egress-push', `fm-node fm-egress-node accent-${stats.failedNotifications > 0 ? 'err' : 'ok'}`)}
                  onMouseEnter={() => setHoveredId('egress-push')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'egress-push' })}
                >
                  <span className="fm-glyph"><Icon name="messages" size={15} /></span>
                  <span className="fm-copy">
                    <b>IM 与助手回推</b>
                    <small>Feishu / Studio 投递通道</small>
                  </span>
                  <span className={`fm-count${stats.sentNotifications > 0 ? ' tone-ok' : ''}`}>{stats.sentNotifications}</span>
                </button>

                <button
                  ref={setNodeRef('guard-todos')}
                  type="button"
                  className={nodeCls('guard-todos', `fm-node fm-egress-node accent-${todos.some((t) => t.danger) ? 'err' : todos.length > 0 ? 'warn' : 'ok'}`)}
                  onMouseEnter={() => setHoveredId('guard-todos')}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => setSelection({ kind: 'guard-todos' })}
                >
                  <span className="fm-glyph"><Icon name="activity" size={15} /></span>
                  <span className="fm-copy">
                    <b>全局待办中心</b>
                    <small>{todos.filter((t) => t.danger).length} 项紧急 · 点击聚合查看</small>
                  </span>
                  <span className={`fm-count${todos.some((t) => t.danger) ? ' tone-err' : todos.length > 0 ? ' tone-warn' : ''}`}>
                    {todos.length}
                  </span>
                </button>
              </div>
            </div>
          </div>

          {/* Watchdog Sidecar Patrol Dock */}
          <div className="fm-sidecar">
            <button
              type="button"
              className={`fm-watchdog-bar${stats.incidents > 0 ? ' is-err' : stats.problemProjects > 0 ? ' is-warn' : ''}${selection?.kind === 'guard-watchdog' ? ' is-selected' : ''}`}
              onClick={() => setSelection({ kind: 'guard-watchdog' })}
            >
              <span className="fm-glyph"><Icon name="doctor" size={15} /></span>
              <span className="fm-copy">
                <b>Watchdog 全局巡检与守护</b>
                <small>
                  {stats.incidents > 0
                    ? `检测到 ${stats.incidents} 项巡检异常，点击查看并直达处理`
                    : stats.problemProjects > 0
                      ? `${stats.problemProjects} 个项目存在提醒或诊断记录`
                      : '所有在线项目守护进程运行正常'}
                </small>
              </span>
              <span className={`fm-count${stats.incidents > 0 ? ' tone-err' : stats.diagnoses > 0 ? ' tone-warn' : ' tone-ok'}`}>
                {stats.incidents > 0 ? `${stats.incidents} 异常` : stats.diagnoses > 0 ? `${stats.diagnoses} 诊断` : '正常'}
              </span>
            </button>
          </div>
        </div>

        {selection ? (
          <FlowMapInspector
            selection={selection}
            profiles={profiles}
            activity={activity}
            snapshot={snapshot}
            projectMonitor={projectMonitor}
            projectMonitorLoading={projectMonitorLoading}
            todos={todos}
            stageTickets={{
              queued: stats.queuedTickets,
              working: stats.workingTickets,
              person: stats.personTickets,
            }}
            retryingId={retryingId}
            onClose={() => setSelection(null)}
            onNavigate={onNavigate}
            onOpenAssistant={onOpenAssistant}
            onRetryNotification={(id) => void handleRetryNotification(id)}
          />
        ) : null}
      </div>
    </section>
  )
}
