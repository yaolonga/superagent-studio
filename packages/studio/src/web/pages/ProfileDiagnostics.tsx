import { SOURCE_BY_ID, SOURCE_LIST } from '@shared/sources'
import { PROFILE_WATCHDOG_LABELS, type ProfileSummary } from '@shared/types'
import { useEffect, useMemo, useRef, useState } from 'react'
import { readable } from '../app/activity'
import { projectHref } from '../app/navigation'
import { client, copyToClipboard } from '../api/client'
import { Icon } from '../components/Icons'
import { ServiceActions, type ServiceAction } from '../components/ServiceActions'
import { SourceIcon } from '../components/SourceIcon'
import { Status } from './OverviewPage'

export type DiagnosticSourceState =
  | 'ready'
  | 'running'
  | 'paused'
  | 'starting'
  | 'setup'
  | 'error'
  | 'missing'
  | 'off'
  | 'unknown'

type StatusTone = 'good' | 'attention' | 'bad' | 'quiet'
type SourceFilter = 'all' | 'enabled' | 'issue' | 'off'

export interface DiagnosticSourcePart {
  name: string
  state: DiagnosticSourceState
  detail?: string
}

export interface DiagnosticSourceRow {
  id: string
  label: string
  kind: 'repo' | 'message'
  installed: boolean
  enabled: boolean
  state: DiagnosticSourceState
  description: string
  detail?: string
  parts: DiagnosticSourcePart[]
  received?: number
  filtered?: number
  dropped?: number
  lastAt?: string
  sourceOrigin: 'live' | 'fallback'
}

const RUNTIME_STATUS_LABELS: Record<string, string> = {
  ready: '已就绪',
  running: '运行中',
  paused: '已暂停',
  starting: '启动中',
  stopped: '未启动',
  down: '已停止',
  error: '运行异常',
  orphan: '记录不完整',
  unknown: '状态未知',
}

const SOURCE_STATE_META: Record<DiagnosticSourceState, { label: string; tone: StatusTone }> = {
  ready: { label: '已就绪', tone: 'good' },
  running: { label: '运行中', tone: 'good' },
  paused: { label: '已暂停', tone: 'attention' },
  starting: { label: '启动中', tone: 'attention' },
  setup: { label: '待配置', tone: 'attention' },
  error: { label: '异常', tone: 'bad' },
  missing: { label: '未安装', tone: 'bad' },
  off: { label: '未启用', tone: 'quiet' },
  unknown: { label: '待检测', tone: 'quiet' },
}

const PART_LABELS: Record<string, string> = {
  github: '仓库轮询',
  gitea: '仓库轮询',
  feishu: '飞书连接',
  history: '历史补收',
  dingtalk: '钉钉连接',
}

function normalizeState(raw: unknown, enabled: boolean): DiagnosticSourceState {
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase()
    if (value === 'ready') return 'ready'
    if (value === 'running') return 'running'
    if (value === 'paused') return 'paused'
    if (value === 'starting') return 'starting'
    if (value === 'setup') return 'setup'
    if (value === 'error' || value === 'failed') return 'error'
    if (value === 'missing') return 'missing'
    if (value === 'off' || value === 'disabled' || value === 'stopped') return 'off'
  }
  return enabled ? 'unknown' : 'off'
}

function sourceTitle(raw: unknown, id: string, profile: ProfileSummary): string {
  if (id === 'github' && profile.repository?.provider === 'gitea') {
    return '代码库（Gitea）'
  }
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (raw && typeof raw === 'object') {
    const title = raw as { zh?: unknown; en?: unknown }
    if (typeof title.zh === 'string' && title.zh.trim()) {
      if (id === 'github' && profile.repository?.provider === 'github') return '代码库（GitHub）'
      return title.zh.trim()
    }
    if (typeof title.en === 'string' && title.en.trim()) return title.en.trim()
  }
  return id
}

function isRepoSource(id: string): boolean {
  return id === 'github' || id === 'gitea' || id === 'repo' || id === 'repository'
}

function isIssueState(state: DiagnosticSourceState): boolean {
  return state === 'error' || state === 'missing' || state === 'setup' || state === 'paused' || state === 'starting'
}

function runtimeTone(state: string): StatusTone {
  if (state === 'ready' || state === 'running') return 'good'
  if (state === 'error' || state === 'orphan') return 'bad'
  if (state === 'stopped' || state === 'down' || state === 'unknown') return 'quiet'
  return 'attention'
}

function watchdogTone(profile: ProfileSummary): StatusTone {
  if (profile.watchdogUnavailable || profile.stopUnconfirmed) return 'bad'
  const state = profile.watchdog?.state
  if (!state) return 'quiet'
  if (state === 'healthy') return 'good'
  if (state === 'component' || state === 'conflict' || state === 'exhausted' || state === 'patrolStalled' || state === 'stalled' || state === 'missingHeartbeat') {
    return 'bad'
  }
  if (state === 'clockSkew' || state === 'paused' || state === 'setup' || state === 'starting' || state === 'verifying' || state === 'recovering' || state === 'backoff' || state === 'unavailable') {
    return 'attention'
  }
  return 'quiet'
}

function formatDateTime(value?: string | number | null): string {
  if (value === undefined || value === null || value === '') return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString()
}

function formatShortTime(value?: string | number | null): string {
  if (value === undefined || value === null || value === '') return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function normalizeDiagnosticSources(
  profile: ProfileSummary,
  liveSources: unknown,
): DiagnosticSourceRow[] {
  if (Array.isArray(liveSources)) {
    return liveSources
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object' && typeof (entry as any).id === 'string'))
      .map((entry) => {
        const id = String(entry.id)
        const installed = entry.installed !== false
        const enabled = entry.enabled === true
        const state = normalizeState(entry.state, enabled)
        const parts: DiagnosticSourcePart[] = Array.isArray(entry.health)
          ? entry.health
              .filter((part): part is Record<string, unknown> => Boolean(part && typeof part === 'object' && typeof (part as any).name === 'string'))
              .map((part) => ({
                name: String(part.name),
                state: normalizeState(part.state, enabled),
                ...(typeof part.detail === 'string' && part.detail.trim() ? { detail: part.detail.trim() } : {}),
              }))
          : []
        const stats = entry.stats && typeof entry.stats === 'object' ? (entry.stats as Record<string, unknown>) : undefined
        const problem = entry.problem && typeof entry.problem === 'object' ? (entry.problem as Record<string, unknown>) : undefined
        const problemCode = typeof problem?.code === 'string' && problem.code.trim() ? problem.code.trim() : undefined
        const partError = parts.find((part) => part.state === 'error' && part.detail)?.detail
        const desc = isRepoSource(id)
          ? '代码仓库通知与 PR / Issue 轮询'
          : SOURCE_BY_ID[id as keyof typeof SOURCE_BY_ID]?.healthDescription ?? '动态扩展消息来源'

        return {
          id,
          label: sourceTitle(entry.title, id, profile),
          kind: isRepoSource(id) ? 'repo' : 'message',
          installed,
          enabled,
          state,
          description: desc,
          ...(problemCode ? { detail: `配置或连接异常（${problemCode}）` } : partError ? { detail: partError } : {}),
          parts,
          ...(typeof stats?.received === 'number' ? { received: stats.received } : {}),
          ...(typeof stats?.filtered === 'number' ? { filtered: stats.filtered } : {}),
          ...(Array.isArray(entry.dropped) && entry.dropped.length > 0 ? { dropped: entry.dropped.length } : {}),
          ...(typeof stats?.lastAt === 'string' && stats.lastAt ? { lastAt: stats.lastAt } : {}),
          sourceOrigin: 'live',
        }
      })
  }

  const rows: DiagnosticSourceRow[] = []
  const health = profile.health ?? { state: 'unknown' }
  const hasRepo = Boolean(profile.repository) || (health.github !== undefined && health.github !== null)
  if (hasRepo) {
    const provider = profile.repository?.provider
    const id = provider ?? 'github'
    const rawState = health.github
    const enabled = Boolean(profile.repository) || rawState !== null
    rows.push({
      id,
      label: provider === 'gitea' ? '代码库（Gitea）' : provider === 'github' ? '代码库（GitHub）' : '代码库',
      kind: 'repo',
      installed: true,
      enabled,
      state: normalizeState(rawState, enabled),
      description: '仓库事件轮询状态',
      parts: [],
      sourceOrigin: 'fallback',
    })
  }

  const seen = new Set<string>(rows.map((row) => row.id))
  const candidateIds = [
    ...SOURCE_LIST.map((item) => item.id),
    ...Object.keys(profile.enabledSources ?? {}),
    ...Object.keys(health.sources ?? {}),
  ]

  for (const id of candidateIds) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    const known = SOURCE_BY_ID[id as keyof typeof SOURCE_BY_ID]
    const rawState =
      health.sources?.[id] ??
      (id === 'feishu' ? health.feishu : id === 'dingtalk' ? health.dingtalk : undefined)
    const enabled =
      profile.enabledSources?.[id] ??
      (id === 'feishu' ? profile.feishu : id === 'dingtalk' ? profile.dingtalk : rawState !== null && rawState !== undefined)
    rows.push({
      id,
      label: known?.label ?? id,
      kind: isRepoSource(id) ? 'repo' : 'message',
      installed: true,
      enabled,
      state: normalizeState(rawState, enabled),
      description: known?.healthDescription ?? '已登记消息来源',
      parts: [],
      sourceOrigin: 'fallback',
    })
  }

  return rows
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="studio-diag-copy"
      title={copied ? '已复制' : `复制${label}`}
      aria-label={copied ? `已复制${label}` : `复制${label}`}
      onClick={() => {
        void copyToClipboard(value).then((ok) => {
          if (!ok) return
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1600)
        })
      }}
    >
      <Icon name={copied ? 'check' : 'copy'} size={13} />
    </button>
  )
}

interface ProfileDiagnosticsProps {
  profile: ProfileSummary
  busy?: string
  onServiceAction: (name: string, action: ServiceAction) => void
}

export function ProfileDiagnostics({ profile, busy, onServiceAction }: ProfileDiagnosticsProps) {
  const health = profile.health ?? { state: 'unknown' }
  const guard = profile.watchdog
  const patrol = health.watchdog
  const watching = profile.desired === 'running'
  const online = readable(profile)

  const [liveSources, setLiveSources] = useState<unknown>(null)
  const [sourcesLoading, setSourcesLoading] = useState(false)
  const [sourcesError, setSourcesError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [filter, setFilter] = useState<SourceFilter>('all')
  const [query, setQuery] = useState('')
  const sourcesRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!online) {
      setLiveSources(null)
      setSourcesError(null)
      setSourcesLoading(false)
      return
    }
    let cancelled = false
    setSourcesLoading(true)
    setSourcesError(null)
    client
      .profileDetail(profile.name)
      .then((detail) => {
        if (cancelled) return
        setLiveSources(Array.isArray(detail.sources) ? detail.sources : null)
      })
      .catch((cause) => {
        if (cancelled) return
        setSourcesError(String((cause as Error)?.message ?? cause))
      })
      .finally(() => {
        if (!cancelled) setSourcesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [profile.name, online, health.state, refreshTick])

  const sources = useMemo(
    () => normalizeDiagnosticSources(profile, online ? liveSources : null),
    [profile, online, liveSources],
  )
  const hasLiveSources = online && Array.isArray(liveSources)

  const sourceStats = useMemo(() => {
    const enabled = sources.filter((item) => item.enabled)
    const ready = enabled.filter((item) => item.state === 'ready' || item.state === 'running')
    const issues = sources.filter((item) => item.enabled && isIssueState(item.state))
    const disabled = sources.filter((item) => !item.enabled)
    return { total: sources.length, enabled: enabled.length, ready: ready.length, issues: issues.length, disabled: disabled.length }
  }, [sources])

  const visibleSources = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return sources.filter((item) => {
      if (filter === 'enabled' && !item.enabled) return false
      if (filter === 'off' && item.enabled) return false
      if (filter === 'issue' && !(item.enabled && isIssueState(item.state))) return false
      if (!needle) return true
      return [item.label, item.id, item.description, item.detail, ...item.parts.map((p) => p.name)]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(needle)
    })
  }, [sources, filter, query])

  const guardSummary = profile.watchdogUnavailable
    ? '状态不可读'
    : profile.stopUnconfirmed
      ? '停止未确认'
      : guard?.state === 'verifying' && guard.incident?.cause === 'patrolStalled'
        ? '等待巡检恢复'
        : guard
          ? PROFILE_WATCHDOG_LABELS[guard.state]
          : watching
            ? '等待首次巡检'
            : profile.desired === 'stopped'
              ? '已取消恢复'
              : '尚未登记'

  const guardDetail = profile.watchdogUnavailable
    ? '状态不可读，请检查运行目录及权限'
    : profile.stopUnconfirmed
      ? '已取消自动恢复，尚未确认服务停止，请重试停止'
      : guard?.state === 'verifying' && guard.incident?.cause === 'patrolStalled'
        ? '等待工单巡检与调度心跳恢复'
        : guard
          ? PROFILE_WATCHDOG_LABELS[guard.state]
          : watching
            ? '等待首次巡检'
            : profile.desired === 'stopped'
              ? '已取消自动恢复'
              : '尚未登记，启动或重启后启用'

  const patrolIntervalText = patrol
    ? patrol.intervalMinutes === 0
      ? '已关闭'
      : health.paused || health.state === 'paused'
        ? '已暂停'
        : `每 ${patrol.intervalMinutes} 分钟`
    : ''

  const runtimeLabel = RUNTIME_STATUS_LABELS[health.state ?? 'unknown'] ?? health.state ?? '未知'
  const sourceMetricValue =
    sourceStats.enabled === 0
      ? '未启用'
      : online
        ? `${sourceStats.ready} / ${sourceStats.enabled}`
        : `已启用 ${sourceStats.enabled}`
  const sourceMetricHint =
    sourceStats.total === 0
      ? '尚未登记来源'
      : sourceStats.issues > 0
        ? `共 ${sourceStats.total} 个来源 · ${sourceStats.issues} 项待处理`
        : online
          ? `共 ${sourceStats.total} 个来源 · ${sourceStats.disabled} 个未启用`
          : `共 ${sourceStats.total} 个来源 · 启动后实时检测`

  const scrollToSources = () => {
    sourcesRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <section className="studio-page studio-diag-page">
      <div className="studio-heading studio-project-head">
        <div className="studio-project-title">
          <h2>运行诊断</h2>
          <Status profile={profile} />
        </div>
        <ServiceActions profile={profile} busy={busy} emphasis="solid" onAction={onServiceAction} />
      </div>

      {profile.stopUnconfirmed && (
        <div className="banner warn" role="alert">
          <span>已取消自动恢复，尚未确认服务停止，请点击「重试停止」确认退出。</span>
        </div>
      )}

      <div className="studio-diag-metrics">
        <div className="studio-diag-metric">
          <span className="studio-diag-metric-label">
            <Icon name="activity" size={15} />
            运行状态
          </span>
          <div className="studio-diag-metric-value">
            <span className="studio-status" data-tone={runtimeTone(health.state ?? 'unknown')}>
              {runtimeLabel}
            </span>
          </div>
          <small>{health.detail || '当前运行时响应正常'}</small>
        </div>

        <button type="button" className="studio-diag-metric is-interactive" onClick={scrollToSources}>
          <span className="studio-diag-metric-label">
            <Icon name="radio" size={15} />
            来源健康
          </span>
          <div className="studio-diag-metric-value">
            <strong>{sourceMetricValue}</strong>
            {sourceStats.enabled > 0 && online ? <span className="studio-diag-unit">就绪</span> : null}
          </div>
          <small className={sourceStats.issues > 0 ? 'is-warn' : undefined}>{sourceMetricHint}</small>
        </button>

        <div className="studio-diag-metric">
          <span className="studio-diag-metric-label">
            <Icon name="inbox" size={15} />
            运行中工单
          </span>
          <div className="studio-diag-metric-value">
            <strong>{health.running ?? 0}</strong>
            <span className="studio-diag-unit">个</span>
          </div>
          <small>{health.paused ? '新工单处理已暂停' : '当前活跃任务'}</small>
        </div>

        <div className="studio-diag-metric">
          <span className="studio-diag-metric-label">
            <Icon name="doctor" size={15} />
            服务守护
          </span>
          <div className="studio-diag-metric-value">
            <span className="studio-status" data-tone={watchdogTone(profile)}>
              {guardSummary}
            </span>
          </div>
          <small>
            {patrol
              ? patrol.intervalMinutes === 0
                ? '工单巡检已关闭'
                : health.paused || health.state === 'paused'
                  ? '工单巡检已暂停'
                  : `每 ${patrol.intervalMinutes} 分钟巡检`
              : guard?.lastPassAt
                ? `心跳 ${formatShortTime(guard.lastPassAt)}`
                : '启动后汇报巡检摘要'}
          </small>
        </div>
      </div>

      <article ref={sourcesRef} id="studio-diag-sources" className="studio-diag-section">
        <div className="studio-heading studio-diag-section-head">
          <div className="studio-diag-section-title">
            <h2>消息与仓库来源</h2>
            <span className="studio-diag-count">{sources.length}</span>
            <small className="studio-diag-origin">
              {sourcesLoading && !hasLiveSources
                ? '正在读取实时来源…'
                : hasLiveSources
                  ? '来自运行中插件（动态扩展）'
                  : online
                    ? '插件未返回来源列表，显示基础状态'
                    : '项目未启动，显示已登记来源'}
            </small>
          </div>
          <div className="studio-diag-head-actions">
            {online ? (
              <button
                type="button"
                className="sm"
                disabled={sourcesLoading}
                onClick={() => setRefreshTick((tick) => tick + 1)}
              >
                <Icon name="refresh" size={13} />
                <span>{sourcesLoading ? '刷新中…' : '刷新'}</span>
              </button>
            ) : null}
            {online ? (
              <a href={projectHref(profile.name, 'sources')}>
                来源状态 <Icon name="caret" size={14} />
              </a>
            ) : null}
            <a href={projectHref(profile.name, 'source-settings')}>
              来源设置 <Icon name="caret" size={14} />
            </a>
          </div>
        </div>

        {sourcesError ? (
          <div className="studio-diag-inline-note" role="status">
            未能读取动态来源详情，暂显示基础状态：{sourcesError}
          </div>
        ) : null}

        {sources.length > 0 ? (
          <div className="studio-diag-source-toolbar">
            <div className="studio-segments" role="group" aria-label="来源状态筛选">
              <button
                type="button"
                aria-pressed={filter === 'all'}
                onClick={() => setFilter('all')}
              >
                全部<span>{sourceStats.total}</span>
              </button>
              <button
                type="button"
                aria-pressed={filter === 'enabled'}
                onClick={() => setFilter('enabled')}
              >
                已启用<span>{sourceStats.enabled}</span>
              </button>
              {sourceStats.issues > 0 || filter === 'issue' ? (
                <button
                  type="button"
                  aria-pressed={filter === 'issue'}
                  onClick={() => setFilter('issue')}
                >
                  异常/待就绪<span>{sourceStats.issues}</span>
                </button>
              ) : null}
              <button
                type="button"
                aria-pressed={filter === 'off'}
                onClick={() => setFilter('off')}
              >
                未启用<span>{sourceStats.disabled}</span>
              </button>
            </div>
            {sources.length > 5 ? (
              <label className="studio-project-search studio-diag-search">
                <Icon name="search" size={14} />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索来源名称或标识"
                  aria-label="搜索来源"
                />
              </label>
            ) : null}
          </div>
        ) : null}

        <div className="studio-surface studio-diag-source-list">
          {visibleSources.length > 0 ? (
            <>
              <div className="studio-diag-source-head" aria-hidden="true">
                <span>来源</span>
                <span>状态</span>
                <span>运行详情</span>
                <span>最近活动</span>
              </div>
              <div className="studio-diag-source-body">
                {visibleSources.map((source) => {
                  const meta = SOURCE_STATE_META[source.state]
                  const hasStats = typeof source.received === 'number'
                  return (
                    <div className="studio-diag-source-row" key={source.id}>
                      <div className="studio-diag-source-name">
                        <span className="studio-diag-source-icon" data-enabled={source.enabled}>
                          <SourceIcon
                            id={
                              source.id === 'github' && profile.repository?.provider === 'gitea'
                                ? 'gitea'
                                : source.id
                            }
                            size={18}
                            fallback={source.kind === 'repo' ? 'repo' : 'radio'}
                          />
                        </span>
                        <div>
                          <strong>{source.label}</strong>
                          <small className="is-mono">{source.id}</small>
                        </div>
                      </div>
                      <div className="studio-diag-source-state">
                        <span className="studio-status" data-tone={meta.tone}>
                          {meta.label}
                        </span>
                      </div>
                      <div className="studio-diag-source-detail">
                        {source.detail ? (
                          <span className="studio-diag-source-alert">{source.detail}</span>
                        ) : null}
                        {source.parts.length > 0 ? (
                          <div className="studio-diag-parts">
                            {source.parts.map((part) => {
                              const partMeta = SOURCE_STATE_META[part.state]
                              return (
                                <span
                                  key={part.name}
                                  className="studio-diag-part"
                                  data-tone={partMeta.tone}
                                  title={part.detail || part.name}
                                >
                                  <i aria-hidden="true" />
                                  {PART_LABELS[part.name] ?? part.name} · {partMeta.label}
                                </span>
                              )
                            })}
                          </div>
                        ) : !source.detail ? (
                          <span className="studio-diag-source-desc">{source.description}</span>
                        ) : null}
                        {hasStats ? (
                          <span className="studio-diag-source-stats">
                            近 24h 收到 <b>{source.received}</b>
                            {typeof source.filtered === 'number' ? <> · 过滤 <b>{source.filtered}</b></> : null}
                            {source.dropped ? <span className="is-warn"> · 丢弃 <b>{source.dropped}</b></span> : null}
                          </span>
                        ) : null}
                      </div>
                      <div className="studio-diag-source-time">
                        {source.lastAt ? formatDateTime(source.lastAt) : '—'}
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          ) : (
            <div className="studio-empty studio-diag-empty">
              <Icon name="radio" size={22} />
              <strong>{sources.length ? '没有符合筛选条件的来源' : '尚未登记消息或仓库来源'}</strong>
              {sources.length ? (
                <button
                  type="button"
                  className="sm"
                  onClick={() => {
                    setFilter('all')
                    setQuery('')
                  }}
                >
                  重置筛选
                </button>
              ) : (
                <a href={projectHref(profile.name, 'source-settings')}>前往来源设置</a>
              )}
            </div>
          )}
        </div>
      </article>

      <div className="studio-diag-columns">
        <article className="studio-diag-panel">
          <div className="studio-heading studio-diag-section-head">
            <div className="studio-diag-section-title">
              <h2>服务守护与巡检</h2>
            </div>
            <a href={projectHref(profile.name, 'logs')}>
              运行日志 <Icon name="caret" size={14} />
            </a>
          </div>
          <dl className="studio-diag-kv">
            <div className="studio-diag-kv-row">
              <dt>服务守护</dt>
              <dd>{guardDetail}</dd>
            </div>
            {guard ? (
              <>
                <div className="studio-diag-kv-row">
                  <dt>最近服务检查</dt>
                  <dd className="is-mono">{formatDateTime(guard.checkedAt)}</dd>
                </div>
                <div className="studio-diag-kv-row">
                  <dt>最近调度心跳</dt>
                  <dd className={guard.lastPassAt ? 'is-mono' : 'muted'}>
                    {guard.lastPassAt ? formatDateTime(guard.lastPassAt) : '暂无心跳'}
                  </dd>
                </div>
                {guard.incident ? (
                  <div className="studio-diag-kv-row">
                    <dt>本次异常</dt>
                    <dd>
                      {formatDateTime(guard.incident.openedAt)} · 已尝试恢复 {guard.attempts} 次
                      {guard.state === 'backoff' && guard.nextAttemptAt
                        ? ` · ${formatDateTime(guard.nextAttemptAt)} 后重试`
                        : ''}
                    </dd>
                  </div>
                ) : null}
                {!guard.incident && guard.attempts > 0 ? (
                  <div className="studio-diag-kv-row">
                    <dt>自动恢复</dt>
                    <dd>已尝试 {guard.attempts} 次，连续健康 10 分钟后重置</dd>
                  </div>
                ) : null}
                {guard.lastRecovery ? (
                  <div className="studio-diag-kv-row">
                    <dt>上次恢复</dt>
                    <dd className="is-mono">{formatDateTime(guard.lastRecovery.recoveredAt)}</dd>
                  </div>
                ) : null}
              </>
            ) : null}
            {patrol ? (
              <>
                <div className="studio-diag-kv-row">
                  <dt>工单巡检</dt>
                  <dd>{patrolIntervalText}</dd>
                </div>
                <div className="studio-diag-kv-row">
                  <dt>最近工单巡检</dt>
                  <dd className={patrol.lastPatrolAt ? 'is-mono' : 'muted'}>
                    {patrol.lastPatrolAt ? formatDateTime(patrol.lastPatrolAt) : '暂无记录'}
                  </dd>
                </div>
                <div className="studio-diag-kv-row">
                  <dt>未解决异常</dt>
                  <dd className={patrol.activeIncidents > 0 ? 'is-warn is-mono' : 'is-mono'}>
                    {patrol.activeIncidents} 项
                  </dd>
                </div>
                <div className="studio-diag-kv-row">
                  <dt>排队操作</dt>
                  <dd className="is-mono">{patrol.pendingEffects} 项</dd>
                </div>
                <div className="studio-diag-kv-row">
                  <dt>最早未完成时间</dt>
                  <dd className={patrol.oldestPendingAt ? 'is-mono' : 'muted'}>
                    {patrol.oldestPendingAt ? formatDateTime(patrol.oldestPendingAt) : '暂无记录'}
                  </dd>
                </div>
              </>
            ) : null}
          </dl>
        </article>

        <article className="studio-diag-panel">
          <div className="studio-heading studio-diag-section-head">
            <div className="studio-diag-section-title">
              <h2>项目档案</h2>
            </div>
            <a href={projectHref(profile.name, 'config')}>
              前往项目配置 <Icon name="caret" size={14} />
            </a>
          </div>
          <dl className="studio-diag-kv">
            {profile.alias ? (
              <div className="studio-diag-kv-row">
                <dt>显示别名</dt>
                <dd>{profile.alias}</dd>
              </div>
            ) : null}
            <div className="studio-diag-kv-row">
              <dt>项目 ID</dt>
              <dd className="studio-diag-copy-row">
                <span className="is-mono">{profile.name}</span>
                <CopyButton value={profile.name} label="项目 ID" />
              </dd>
            </div>
            <div className="studio-diag-kv-row">
              <dt>端口</dt>
              <dd className="is-mono">{profile.port ?? '—'}</dd>
            </div>
            <div className="studio-diag-kv-row">
              <dt>代码仓库</dt>
              <dd>
                {profile.repository ? (
                  <span className="studio-diag-repo-val">
                    <span className="studio-diag-tag">{profile.repository.provider}</span>
                    <span className="is-mono">{profile.repository.baseUrl}</span>
                    <span className="is-mono">{profile.repository.repo}</span>
                  </span>
                ) : (
                  <span className="muted">未登记</span>
                )}
              </dd>
            </div>
            <div className="studio-diag-kv-row">
              <dt>基线分支</dt>
              <dd className="is-mono">{profile.branch ?? '—'}</dd>
            </div>
            <div className="studio-diag-kv-row">
              <dt>允许名单</dt>
              <dd className={profile.allow ? undefined : 'muted'}>{profile.allow ?? '—'}</dd>
            </div>
            <div className="studio-diag-kv-row">
              <dt>基线 clone</dt>
              <dd className="studio-diag-copy-row">
                <span className={profile.baseClone ? 'is-mono' : 'muted'}>
                  {profile.baseClone ?? '—'}
                </span>
                {profile.baseClone ? <CopyButton value={profile.baseClone} label="路径" /> : null}
              </dd>
            </div>
            <div className="studio-diag-kv-row">
              <dt>依赖 / bundle</dt>
              <dd className="is-mono">
                {profile.plugins} / {profile.bundles}
              </dd>
            </div>
            {profile.model?.provider ? (
              <div className="studio-diag-kv-row">
                <dt>独立模型</dt>
                <dd className="is-mono">
                  {profile.model.provider} / {profile.model.model ?? ''}
                </dd>
              </div>
            ) : null}
            {health.master ? (
              <div className="studio-diag-kv-row">
                <dt>主会话</dt>
                <dd className="studio-diag-copy-row">
                  <span className="is-mono">{health.master}</span>
                  <CopyButton value={health.master} label="主会话 ID" />
                </dd>
              </div>
            ) : null}
          </dl>
        </article>
      </div>
    </section>
  )
}
