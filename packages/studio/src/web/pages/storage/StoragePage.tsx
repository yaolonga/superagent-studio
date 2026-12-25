import type {
  StorageCategoryItem,
  StorageLocationReport,
  StorageOverviewResponse,
  StorageWorktreeItem,
} from '@superagent-studio/contracts/storage-usage'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { client, copyToClipboard } from '../../api/client'
import { Icon } from '../../components/Icons'
import './StoragePage.css'

const SERIES_COLORS = ['var(--st-c1)', 'var(--st-c2)', 'var(--st-c3)', 'var(--st-c4)', 'var(--st-c5)', 'var(--st-c6)']
const CATEGORY_COLOR: Record<StorageCategoryItem['kind'], string> = {
  worktrees: 'var(--st-c1)',
  repos: 'var(--st-c2)',
  artifacts: 'var(--st-c4)',
  state: 'var(--st-c5)',
  runtime: 'var(--st-c6)',
  toolchain: 'var(--st-c3)',
}

const WT_STATE_META: Record<StorageWorktreeItem['state'], { label: string; cls: string }> = {
  active: { label: '运行中', cls: 'brand' },
  clean: { label: '已结束 · 可清理', cls: 'ok' },
  dirty: { label: '有未提交改动', cls: 'warn' },
  offline: { label: '节点离线', cls: '' },
  unknown: { label: '状态未知', cls: '' },
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  return idx === 0 ? `${Math.round(val)} B` : `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '尚未扫描'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

function sumCats(cats: StorageCategoryItem[]): number {
  return cats.reduce((s, c) => s + c.bytes, 0)
}

function cleanableInCats(cats: StorageCategoryItem[]): { bytes: number; count: number } {
  let bytes = 0
  let count = 0
  for (const c of cats) {
    if (!c.worktrees) continue
    for (const w of c.worktrees) {
      if (w.state === 'clean') {
        bytes += w.bytes
        count++
      }
    }
  }
  return { bytes, count }
}

interface SliceCard {
  id: string
  label: string
  value: number
  color: string
  meta: string
  badge?: { text: string; cls: string }
  onClick?: () => void
}

interface ProjectAggregate {
  profileId: string
  projectName: string
  totalBytes: number
  cleanBytes: number
  cleanCount: number
  entries: Array<{ location: StorageLocationReport; categories: StorageCategoryItem[]; totalBytes: number }>
}

export function StoragePage({ onToast }: { onToast(message: string, err?: boolean): void }) {
  const [data, setData] = useState<StorageOverviewResponse | null>(null)
  const [scanning, setScanning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dim, setDim] = useState<'project' | 'node'>('project')
  const [projectId, setProjectId] = useState<string | null>(null)
  const [locationId, setLocationId] = useState<string | null>(null)
  const [categoryKind, setCategoryKind] = useState<StorageCategoryItem['kind'] | null>(null)

  const load = useCallback(async () => {
    try {
      const next = await client.storageUsage()
      setData(next)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Poll gently while the initial background scan is running.
  useEffect(() => {
    if (!data?.scanning && !scanning) return
    const timer = window.setInterval(() => {
      if (!document.hidden) void load()
    }, 2_500)
    return () => window.clearInterval(timer)
  }, [data?.scanning, scanning, load])

  const triggerScan = async () => {
    setScanning(true)
    try {
      const next = await client.scanStorageUsage()
      setData(next)
      setError(null)
      onToast('空间扫描已完成')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      onToast(msg, true)
    } finally {
      setScanning(false)
    }
  }

  const copyPath = async (value: string) => {
    const ok = await copyToClipboard(value).catch(() => false)
    onToast(ok ? '已复制路径' : '复制失败，请手动复制', !ok)
  }

  const projectAggregates = useMemo<ProjectAggregate[]>(() => {
    if (!data) return []
    const map = new Map<string, ProjectAggregate>()
    for (const loc of data.locations) {
      for (const proj of loc.projects) {
        const total = sumCats(proj.categories)
        const rec = cleanableInCats(proj.categories)
        let agg = map.get(proj.profileId)
        if (!agg) {
          agg = {
            profileId: proj.profileId,
            projectName: proj.projectName || data.projectNames[proj.profileId] || proj.profileId,
            totalBytes: 0,
            cleanBytes: 0,
            cleanCount: 0,
            entries: [],
          }
          map.set(proj.profileId, agg)
        }
        agg.totalBytes += total
        agg.cleanBytes += rec.bytes
        agg.cleanCount += rec.count
        agg.entries.push({ location: loc, categories: proj.categories, totalBytes: total })
      }
    }
    return [...map.values()].sort((a, b) => b.totalBytes - a.totalBytes)
  }, [data])

  const summary = useMemo(() => {
    if (!data) {
      return { totalBytes: 0, hostBytes: 0, remoteBytes: 0, cleanBytes: 0, cleanCount: 0, hostDisk: undefined, onlineRemotes: 0, cachedRemotes: 0, lowDiskCount: 0 }
    }
    let hostBytes = 0
    let remoteBytes = 0
    let cleanBytes = 0
    let cleanCount = 0
    let onlineRemotes = 0
    let cachedRemotes = 0
    let lowDiskCount = 0
    let hostDisk = undefined
    for (const loc of data.locations) {
      const locBytes = loc.projects.reduce((s, p) => s + sumCats(p.categories), 0)
      if (loc.kind === 'host') {
        hostBytes += locBytes
        hostDisk = loc.disk
      } else {
        remoteBytes += locBytes
        if (loc.online) onlineRemotes++
        else if (loc.snapshotState === 'cached') cachedRemotes++
      }
      if (loc.disk && loc.disk.totalBytes > 0) {
        const lowByBytes = loc.disk.freeBytes < data.lowDiskThresholdBytes
        const lowByRatio = loc.disk.freeBytes / loc.disk.totalBytes < 0.1
        if (lowByBytes || lowByRatio) lowDiskCount++
      }
      for (const proj of loc.projects) {
        const rec = cleanableInCats(proj.categories)
        cleanBytes += rec.bytes
        cleanCount += rec.count
      }
    }
    return { totalBytes: hostBytes + remoteBytes, hostBytes, remoteBytes, cleanBytes, cleanCount, hostDisk, onlineRemotes, cachedRemotes, lowDiskCount }
  }, [data])

  const activeProject = projectAggregates.find(p => p.profileId === projectId) ?? null
  const activeLocation = data?.locations.find(l => l.id === locationId) ?? null
  const activePair = useMemo(() => {
    if (!activeProject || !activeLocation) return null
    return activeProject.entries.find(e => e.location.id === activeLocation.id) ?? null
  }, [activeProject, activeLocation])
  const activeCategory = activePair?.categories.find(c => c.kind === categoryKind) ?? null

  const switchDim = () => {
    setDim(prev => (prev === 'project' ? 'node' : 'project'))
    setProjectId(null)
    setLocationId(null)
    setCategoryKind(null)
  }

  const goBack = () => {
    if (categoryKind) setCategoryKind(null)
    else if (dim === 'project') {
      if (locationId) setLocationId(null)
      else setProjectId(null)
    } else {
      if (projectId) setProjectId(null)
      else setLocationId(null)
    }
  }

  const busy = scanning || Boolean(data?.scanning)
  const hasAnyData = Boolean(data && data.locations.some(l => l.projects.length > 0))

  // Breadcrumbs
  const crumbs: Array<{ label: string; onClick?: () => void }> = [
    {
      label: dim === 'project' ? '全部项目' : '全部机器',
      onClick: () => { setProjectId(null); setLocationId(null); setCategoryKind(null) },
    },
  ]
  if (dim === 'project') {
    if (activeProject) crumbs.push({ label: activeProject.projectName, onClick: () => { setLocationId(null); setCategoryKind(null) } })
    if (activeLocation) crumbs.push({ label: activeLocation.label, onClick: () => setCategoryKind(null) })
  } else {
    if (activeLocation) crumbs.push({ label: activeLocation.label, onClick: () => { setProjectId(null); setCategoryKind(null) } })
    if (activeProject) crumbs.push({ label: activeProject.projectName, onClick: () => setCategoryKind(null) })
  }
  if (activeCategory) crumbs.push({ label: activeCategory.label })

  // Determine current level
  let chartTitle = '第 1 级 · 按项目统计总空间'
  let chartSubtitle = '点击色块或表格行逐级下钻：项目 → 机器 → 分类 → Worktree 明细'
  let footerNote = '口径说明：共享仓库镜像（repos-by-owner / .git objects）只计入一次，且按 inode 去重避免硬链接重复计算。'
  let levelBadge = '第 1 / 4 级'
  let slices: SliceCard[] = []

  if (dim === 'project' && !activeProject) {
    slices = projectAggregates.map((p, i) => ({
      id: p.profileId,
      label: p.projectName,
      value: p.totalBytes,
      color: SERIES_COLORS[i % SERIES_COLORS.length]!,
      meta: `${p.entries.length} 个位置${p.cleanBytes > 0 ? ` · 可回收 ${formatBytes(p.cleanBytes)}` : ''}`,
      badge: p.cleanBytes > 0 ? { text: `可回收 ${formatBytes(p.cleanBytes)}`, cls: 'warn' } : undefined,
      onClick: () => setProjectId(p.profileId),
    }))
  } else if (dim === 'node' && !activeLocation && data) {
    chartTitle = '第 1 级 · 按机器（主机 / 远程节点）统计空间'
    chartSubtitle = '先看哪台机器占用高或剩余磁盘偏低，再点击下钻查看项目分布'
    footerNote = '离线节点展示上次扫描快照；较旧版本的节点升级后自动支持空间统计。'
    slices = data.locations.map((loc, i) => {
      const val = loc.projects.reduce((s, p) => s + sumCats(p.categories), 0)
      return {
        id: loc.id,
        label: loc.label,
        value: val,
        color: SERIES_COLORS[i % SERIES_COLORS.length]!,
        meta: loc.disk ? `剩 ${formatBytes(loc.disk.freeBytes)} / ${formatBytes(loc.disk.totalBytes)}` : (loc.error || '暂无磁盘信息'),
        badge: loc.snapshotState === 'unsupported'
          ? { text: '版本较旧', cls: 'warn' }
          : loc.online ? { text: '在线', cls: 'ok' } : { text: loc.snapshotState === 'cached' ? '离线快照' : '离线', cls: 'warn' },
        onClick: loc.projects.length > 0 ? () => setLocationId(loc.id) : undefined,
      }
    })
  } else if (dim === 'project' && activeProject && !activeLocation) {
    levelBadge = '第 2 / 4 级'
    chartTitle = `第 2 级 · ${activeProject.projectName} — 各机器占用分布`
    chartSubtitle = '对比该项目在主机与远程执行器节点上的空间分布'
    slices = activeProject.entries.map((entry, i) => {
      const rec = cleanableInCats(entry.categories)
      return {
        id: entry.location.id,
        label: entry.location.label,
        value: entry.totalBytes,
        color: entry.location.kind === 'host' ? 'var(--st-c2)' : SERIES_COLORS[(i + 2) % SERIES_COLORS.length]!,
        meta: `${entry.categories.length} 个分类${rec.bytes > 0 ? ` · 可回收 ${formatBytes(rec.bytes)}` : ''}`,
        badge: entry.location.online ? { text: '在线', cls: 'ok' } : { text: '离线快照', cls: 'warn' },
        onClick: () => setLocationId(entry.location.id),
      }
    })
  } else if (dim === 'node' && activeLocation && !activeProject) {
    levelBadge = '第 2 / 4 级'
    chartTitle = `第 2 级 · ${activeLocation.label} — 各项目占用分布`
    chartSubtitle = '点击任意项目继续查看分类与 Worktree 明细'
    slices = [...activeLocation.projects]
      .sort((a, b) => sumCats(b.categories) - sumCats(a.categories))
      .map((p, i) => {
        const rec = cleanableInCats(p.categories)
        return {
          id: p.profileId,
          label: p.projectName,
          value: sumCats(p.categories),
          color: SERIES_COLORS[i % SERIES_COLORS.length]!,
          meta: `${p.categories.length} 个分类${rec.bytes > 0 ? ` · 可回收 ${formatBytes(rec.bytes)}` : ''}`,
          badge: rec.bytes > 0 ? { text: `可回收 ${formatBytes(rec.bytes)}`, cls: 'warn' } : undefined,
          onClick: () => setProjectId(p.profileId),
        }
      })
  } else if (activePair && activeProject && activeLocation && !activeCategory) {
    levelBadge = '第 3 / 4 级'
    chartTitle = `第 3 级 · ${activeProject.projectName} @ ${activeLocation.label} — 存储分类`
    chartSubtitle = '点击「Worktree 工作树」可查看每个任务的依赖 / 构建产物 / 源码明细'
    slices = activePair.categories.map(c => ({
      id: c.kind,
      label: c.label,
      value: c.bytes,
      color: CATEGORY_COLOR[c.kind],
      meta: `${c.count} 项 · ${c.hint}`,
      badge: c.worktrees?.length ? { text: '可下钻明细', cls: 'brand' } : undefined,
      onClick: c.worktrees?.length ? () => setCategoryKind(c.kind) : undefined,
    }))
  } else if (activeCategory && activeProject && activeLocation) {
    levelBadge = '第 4 / 4 级'
    chartTitle = `第 4 级 · ${activeProject.projectName} @ ${activeLocation.label} — Worktree 拆解`
    chartSubtitle = '当前为第一期只读视图，展示每个 Worktree 的依赖、构建产物与源码占比'
    footerNote = '第二期将开放「仅清依赖 / 移除整个 Worktree」操作，并复用现有运行中与脏改动保护。'
    const wts = activeCategory.worktrees ?? []
    const deps = wts.reduce((s, w) => s + w.depsBytes, 0)
    const build = wts.reduce((s, w) => s + w.buildBytes, 0)
    const src = wts.reduce((s, w) => s + w.sourceBytes, 0)
    slices = [
      { id: 'deps', label: '依赖缓存 (node_modules 等)', value: deps, color: 'var(--st-c1)', meta: '通常是最大占用项，第二期支持单独清理' },
      { id: 'build', label: '构建产物 (dist / .next 等)', value: build, color: 'var(--st-c4)', meta: '可随时重新构建生成' },
      { id: 'src', label: '仓库源码', value: src, color: 'var(--st-c2)', meta: '工作区检出文件（不含共享 .git 对象池）' },
    ]
  }

  const sliceTotal = slices.reduce((s, x) => s + x.value, 0)

  return (
    <section className="st-page" aria-label="存储空间监控">
      <header className="st-head">
        <div className="st-head-left">
          <h2>存储空间</h2>
          <span className="st-badge brand">只读统计 · 第一期</span>
          <span className="st-meta">
            {busy ? '正在扫描…' : `上次扫描：${formatTime(data?.scannedAt)}`} · 每 {data?.scanIntervalMinutes ?? 30} 分钟低频刷新
          </span>
        </div>
        <div className="st-head-actions">
          <button type="button" className="sm primary" disabled={busy} onClick={() => void triggerScan()}>
            <Icon name="refresh" size={14} />
            {busy ? '扫描中…' : '立即扫描'}
          </button>
        </div>
      </header>

      {error ? (
        <div className="banner err" role="alert">读取存储空间失败：{error}</div>
      ) : null}

      {/* Unified 4-column top metric bar */}
      <div className="st-metrics">
        <div className="st-metric">
          <span className="st-metric-label">总占用空间（受管合计）</span>
          <strong>
            {formatBytes(summary.totalBytes)}
            <small>{projectAggregates.length} 项归属</small>
          </strong>
          <span className="st-meter"><b style={{ width: summary.totalBytes > 0 ? '100%' : '0%' }} /></span>
        </div>
        <div className="st-metric">
          <span className="st-metric-label">主机运行根占用</span>
          <strong className={summary.hostDisk && data && summary.hostDisk.freeBytes < data.lowDiskThresholdBytes ? 'is-warn' : undefined}>
            {formatBytes(summary.hostBytes)}
            <small>{summary.hostDisk ? `剩 ${formatBytes(summary.hostDisk.freeBytes)}` : '磁盘信息待扫描'}</small>
          </strong>
          <span className="st-meter">
            <b
              className="is-ok"
              style={{
                width: `${summary.totalBytes > 0 ? Math.min(100, Math.round((summary.hostBytes / summary.totalBytes) * 100)) : 0}%`,
              }}
            />
          </span>
        </div>
        <div className="st-metric">
          <span className="st-metric-label">远程执行器节点占用</span>
          <strong className={summary.lowDiskCount > 0 ? 'is-warn' : undefined}>
            {formatBytes(summary.remoteBytes)}
            <small>{summary.onlineRemotes} 在线{summary.cachedRemotes > 0 ? ` · ${summary.cachedRemotes} 离线快照` : ''}</small>
          </strong>
          <span className="st-meter">
            <b
              className={summary.lowDiskCount > 0 ? 'is-warn' : undefined}
              style={{
                width: `${summary.totalBytes > 0 ? Math.min(100, Math.round((summary.remoteBytes / summary.totalBytes) * 100)) : 0}%`,
              }}
            />
          </span>
        </div>
        <div className="st-metric">
          <span className="st-metric-label">已结束且干净 Worktree</span>
          <strong className={summary.cleanBytes > 0 ? 'is-warn' : undefined}>
            {formatBytes(summary.cleanBytes)}
            <small>{summary.cleanCount} 个可回收</small>
          </strong>
          <span className="st-meter">
            <b
              className={summary.cleanBytes > 0 ? 'is-warn' : 'is-ok'}
              style={{
                width: `${summary.totalBytes > 0 ? Math.min(100, Math.round((summary.cleanBytes / summary.totalBytes) * 100)) : 0}%`,
              }}
            />
          </span>
        </div>
      </div>

      <div className="st-panel">
        <div className="st-panel-bar">
          <nav className="st-crumbs" aria-label="下钻路径">
            {crumbs.map((c, idx) => (
              <span key={`${c.label}:${idx}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {idx > 0 ? <span className="st-crumb-sep">/</span> : null}
                {c.onClick && idx < crumbs.length - 1 ? (
                  <button type="button" className="st-crumb-btn" onClick={c.onClick}>{c.label}</button>
                ) : (
                  <span className="st-crumb-cur">{c.label}</span>
                )}
              </span>
            ))}
          </nav>
          <div className="st-bar-actions">
            {crumbs.length > 1 ? (
              <button type="button" className="sm" onClick={goBack}>
                <Icon name="arrowLeft" size={13} />返回上一级
              </button>
            ) : null}
            <button type="button" className="sm" onClick={switchDim}>
              维度：{dim === 'project' ? '按项目 → 机器' : '按机器 → 项目'}
            </button>
          </div>
        </div>

        {!hasAnyData ? (
          <div className="st-empty">
            {busy ? '正在扫描主机与在线远程节点的空间占用，请稍候…' : '暂无空间扫描数据，请点击右上角「立即扫描」。'}
          </div>
        ) : (
          <>
            <div className="st-chart-section">
              <div className="st-chart-head">
                <div>
                  <h3>{chartTitle}</h3>
                  <p>{chartSubtitle}</p>
                </div>
                <div className="st-legend">
                  {slices.map(s => (
                    <span key={s.id}><i className="st-swatch" style={{ background: s.color }} />{s.label}</span>
                  ))}
                </div>
              </div>

              <div className="st-seg-bar" role="img" aria-label="空间占比条形图">
                {slices.map(s => {
                  const pct = sliceTotal > 0 ? (s.value / sliceTotal) * 100 : 0
                  if (pct <= 0) return null
                  return (
                    <div
                      key={s.id}
                      className={`st-seg-slice${s.onClick ? ' is-clickable' : ''}`}
                      style={{ width: `${Math.max(pct, 1.5)}%`, background: s.color }}
                      title={`${s.label}：${formatBytes(s.value)} (${pct.toFixed(1)}%)`}
                      onClick={s.onClick}
                    />
                  )
                })}
              </div>

              <div className="st-tiles">
                {slices.map(s => {
                  const pct = sliceTotal > 0 ? (s.value / sliceTotal) * 100 : 0
                  const inner = (
                    <>
                      <div className="st-tile-top">
                        <span className="st-tile-name" title={s.label}>
                          <i className="st-swatch" style={{ background: s.color, marginRight: 6, verticalAlign: 'middle' }} />
                          {s.label}
                        </span>
                        {s.badge ? <span className={`st-badge ${s.badge.cls}`}>{s.badge.text}</span> : null}
                      </div>
                      <div className="st-tile-mid">
                        <strong>{formatBytes(s.value)}</strong>
                        <span>{pct.toFixed(1)}%</span>
                      </div>
                      <div className="st-tile-foot" title={s.meta}>{s.meta}</div>
                    </>
                  )
                  return s.onClick ? (
                    <button
                      key={s.id}
                      type="button"
                      className="st-tile is-clickable"
                      style={{ background: `color-mix(in srgb, ${s.color} 9%, var(--dsw-alias-bg-layer-1))` }}
                      onClick={s.onClick}
                    >
                      {inner}
                    </button>
                  ) : (
                    <div
                      key={s.id}
                      className="st-tile"
                      style={{ background: `color-mix(in srgb, ${s.color} 9%, var(--dsw-alias-bg-layer-1))` }}
                    >
                      {inner}
                    </div>
                  )
                })}
              </div>
            </div>

            <div className="st-table-wrap">
              {dim === 'project' && !activeProject ? (
                <table className="st-table">
                  <thead>
                    <tr>
                      <th>项目</th>
                      <th>分布位置</th>
                      <th className="is-num">占用</th>
                      <th className="is-num">已结束且干净</th>
                      <th className="is-num">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {projectAggregates.map((p, i) => (
                      <tr key={p.profileId} className="is-clickable" onClick={() => setProjectId(p.profileId)}>
                        <td>
                          <i className="st-swatch" style={{ background: SERIES_COLORS[i % SERIES_COLORS.length], marginRight: 8, verticalAlign: 'middle' }} />
                          <strong>{p.projectName}</strong>
                        </td>
                        <td className="st-meta">{p.entries.map(e => e.location.label).join(' · ')}</td>
                        <td className="is-num"><strong>{formatBytes(p.totalBytes)}</strong></td>
                        <td className="is-num">{p.cleanBytes > 0 ? <span className="st-badge warn">{formatBytes(p.cleanBytes)}</span> : '—'}</td>
                        <td className="is-num"><span className="st-drill-link">下钻 ›</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : dim === 'node' && !activeLocation && data ? (
                <table className="st-table">
                  <thead>
                    <tr>
                      <th>机器 / 节点</th>
                      <th>状态</th>
                      <th>磁盘余量</th>
                      <th className="is-num">受管占用</th>
                      <th className="is-num">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.locations.map((loc, i) => {
                      const val = loc.projects.reduce((s, p) => s + sumCats(p.categories), 0)
                      const usedPct = loc.disk && loc.disk.totalBytes > 0
                        ? Math.round(((loc.disk.totalBytes - loc.disk.freeBytes) / loc.disk.totalBytes) * 100)
                        : null
                      return (
                        <tr key={loc.id} className={loc.projects.length > 0 ? 'is-clickable' : undefined} onClick={loc.projects.length > 0 ? () => setLocationId(loc.id) : undefined}>
                          <td>
                            <i className="st-swatch" style={{ background: SERIES_COLORS[i % SERIES_COLORS.length], marginRight: 8, verticalAlign: 'middle' }} />
                            <strong>{loc.label}</strong>
                          </td>
                          <td>
                            {loc.snapshotState === 'unsupported'
                              ? <span className="st-badge warn">版本较旧</span>
                              : loc.online
                                ? <span className="st-badge ok">在线</span>
                                : <span className="st-badge warn">{loc.snapshotState === 'cached' ? '离线快照' : '离线'}</span>}
                          </td>
                          <td className="st-meta">
                            {loc.disk ? `${formatBytes(loc.disk.freeBytes)} / ${formatBytes(loc.disk.totalBytes)}（已用 ${usedPct}%）` : (loc.error || '—')}
                          </td>
                          <td className="is-num"><strong>{formatBytes(val)}</strong></td>
                          <td className="is-num">{loc.projects.length > 0 ? <span className="st-drill-link">下钻 ›</span> : <span className="st-meta">—</span>}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              ) : dim === 'project' && activeProject && !activeLocation ? (
                <table className="st-table">
                  <thead>
                    <tr>
                      <th>位置 / 节点</th>
                      <th>状态</th>
                      <th>分类摘要</th>
                      <th className="is-num">占用</th>
                      <th className="is-num">可回收</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeProject.entries.map(entry => {
                      const rec = cleanableInCats(entry.categories)
                      return (
                        <tr key={entry.location.id} className="is-clickable" onClick={() => setLocationId(entry.location.id)}>
                          <td><strong>{entry.location.label}</strong></td>
                          <td>
                            {entry.location.online
                              ? <span className="st-badge ok">在线</span>
                              : <span className="st-badge warn">离线快照</span>}
                          </td>
                          <td className="st-meta">{entry.categories.map(c => `${c.label} ${formatBytes(c.bytes)}`).join(' · ')}</td>
                          <td className="is-num"><strong>{formatBytes(entry.totalBytes)}</strong></td>
                          <td className="is-num">{rec.bytes > 0 ? <span className="st-badge warn">{formatBytes(rec.bytes)}</span> : '—'}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              ) : dim === 'node' && activeLocation && !activeProject ? (
                <table className="st-table">
                  <thead>
                    <tr>
                      <th>项目</th>
                      <th>分类摘要</th>
                      <th className="is-num">占用</th>
                      <th className="is-num">可回收</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...activeLocation.projects]
                      .sort((a, b) => sumCats(b.categories) - sumCats(a.categories))
                      .map((proj, i) => {
                        const rec = cleanableInCats(proj.categories)
                        return (
                          <tr key={proj.profileId} className="is-clickable" onClick={() => setProjectId(proj.profileId)}>
                            <td>
                              <i className="st-swatch" style={{ background: SERIES_COLORS[i % SERIES_COLORS.length], marginRight: 8, verticalAlign: 'middle' }} />
                              <strong>{proj.projectName}</strong>
                            </td>
                            <td className="st-meta">{proj.categories.map(c => `${c.label} ${formatBytes(c.bytes)}`).join(' · ')}</td>
                            <td className="is-num"><strong>{formatBytes(sumCats(proj.categories))}</strong></td>
                            <td className="is-num">{rec.bytes > 0 ? <span className="st-badge warn">{formatBytes(rec.bytes)}</span> : '—'}</td>
                          </tr>
                        )
                      })}
                  </tbody>
                </table>
              ) : activePair && !activeCategory ? (
                <table className="st-table">
                  <thead>
                    <tr>
                      <th>分类</th>
                      <th className="is-num">数量</th>
                      <th>说明</th>
                      <th className="is-num">占用</th>
                      <th className="is-num">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activePair.categories.map(c => (
                      <tr
                        key={c.kind}
                        className={c.worktrees?.length ? 'is-clickable' : undefined}
                        onClick={c.worktrees?.length ? () => setCategoryKind(c.kind) : undefined}
                      >
                        <td>
                          <i className="st-swatch" style={{ background: CATEGORY_COLOR[c.kind], marginRight: 8, verticalAlign: 'middle' }} />
                          <strong>{c.label}</strong>
                        </td>
                        <td className="is-num">{c.count}</td>
                        <td className="st-meta">{c.hint}</td>
                        <td className="is-num"><strong>{formatBytes(c.bytes)}</strong></td>
                        <td className="is-num">
                          {c.worktrees?.length ? <span className="st-drill-link">查看明细 ›</span> : <span className="st-meta">只读</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : activeCategory ? (
                <table className="st-table">
                  <thead>
                    <tr>
                      <th>Worktree / 分支</th>
                      <th>状态</th>
                      <th>构成（依赖 / 产物 / 源码）</th>
                      <th className="is-num">总计</th>
                      <th className="is-num">路径</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(activeCategory.worktrees ?? []).map(wt => {
                      const meta = WT_STATE_META[wt.state]
                      const total = Math.max(wt.sourceBytes + wt.depsBytes + wt.buildBytes, 1)
                      return (
                        <tr key={wt.id}>
                          <td>
                            <strong>{wt.name}</strong>
                            <div className="st-wt-sub">
                              {wt.branch ? <code>{wt.branch}</code> : null}
                              {wt.lastActivityAt ? <span>{formatTime(wt.lastActivityAt)}</span> : null}
                              {wt.truncated ? <span className="st-badge warn">已截断</span> : null}
                            </div>
                          </td>
                          <td><span className={`st-badge ${meta.cls}`}>{meta.label}</span></td>
                          <td style={{ minWidth: 200 }}>
                            <div className="st-seg-bar is-mini">
                              <span style={{ width: `${(wt.depsBytes / total) * 100}%`, background: 'var(--st-c1)' }} />
                              <span style={{ width: `${(wt.buildBytes / total) * 100}%`, background: 'var(--st-c4)' }} />
                              <span style={{ width: `${(wt.sourceBytes / total) * 100}%`, background: 'var(--st-c2)' }} />
                            </div>
                            <div className="st-wt-breakdown">
                              依赖 {formatBytes(wt.depsBytes)} · 产物 {formatBytes(wt.buildBytes)} · 源码 {formatBytes(wt.sourceBytes)}
                            </div>
                          </td>
                          <td className="is-num"><strong>{formatBytes(wt.bytes)}</strong></td>
                          <td className="is-num">
                            <button type="button" className="st-copy-btn" title={wt.path} onClick={() => void copyPath(wt.path)}>
                              复制路径
                            </button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              ) : null}
            </div>

            <footer className="st-panel-foot">
              <span>{footerNote}</span>
              <span>{levelBadge}</span>
            </footer>
          </>
        )}
      </div>
    </section>
  )
}
