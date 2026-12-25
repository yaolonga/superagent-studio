import { useEffect, useState } from 'react'
import { personActions, type ProjectActivity } from '@shared/project-activity'
import { isProfileUp, type DoctorResponse, type ProfileSummary, type ScopeConflict } from '@shared/types'
import { SOURCE_LIST } from '@shared/sources'
import { client } from '../api/client'
import { projectHref } from './navigation'

export type Activity = ReadonlyMap<string, ProjectActivity | null>
/** A listening port is enough for stop/restart, but not for opening a DSH session. */
export function panelAccessIssue(profile: ProfileSummary) {
  const { state } = profile.health
  if (state === 'running' && !profile.panelUrl && !profile.directPanelUrl) return '缺少面板登录信息'
  if (state === 'http 401' || state === 'http 403') return '面板认证失败'
}

export function readable(profile: ProfileSummary) {
  const { state } = profile.health
  return !profile.orphan && !panelAccessIssue(profile) && ['ready', 'paused', 'running'].includes(state)
}

/** Keep activity requests alive across overview polls that only replace profile objects. */
export function projectActivityScopeKey(profiles: ProfileSummary[], project?: string) {
  return profiles
    .filter((profile) => (!project || profile.name === project) && readable(profile))
    .map((profile) => profile.name)
    .sort()
    .join('\0')
}

/** Projection fields have a fixed order; unchanged snapshots should not rerender the dashboard. */
export function sameProjectData(previous: unknown, next: unknown) {
  return previous === next || JSON.stringify(previous) === JSON.stringify(next)
}

export function startProjectActivityPolling<T>(
  names: readonly string[],
  read: (name: string, signal: AbortSignal) => Promise<T | null>,
  onResult: (name: string, data: T | null) => void,
  refreshMs = 30_000,
) {
  if (!names.length) return () => {}
  const page = typeof document === 'undefined' ? undefined : document
  let active: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const pause = () => {
    clearTimeout(timer)
    active?.abort()
    active = undefined
  }
  const refresh = async () => {
    if (active || page?.hidden) return
    clearTimeout(timer)
    active = new AbortController()
    const { signal } = active
    try {
      let next = 0
      const worker = async () => {
        while (!signal.aborted && !page?.hidden && next < names.length) {
          const name = names[next++]
          const data = await read(name, signal).catch(() => null)
          if (!signal.aborted && !page?.hidden) onResult(name, data)
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, names.length) }, worker))
    } finally {
      // A hidden tab may have resumed with a new batch before this one settled.
      if (!signal.aborted) {
        active = undefined
        timer = setTimeout(refresh, refreshMs)
      }
    }
  }
  const onVisibility = () => {
    if (page?.hidden) pause()
    else void refresh()
  }
  page?.addEventListener('visibilitychange', onVisibility)
  void refresh()
  return () => {
    page?.removeEventListener('visibilitychange', onVisibility)
    pause()
  }
}

/** Only dashboards use the heavier overview view. A slow profile cannot hold up the other results. */
export function useProjectActivity(profiles: ProfileSummary[], enabled: boolean, project?: string) {
  const [activity, setActivity] = useState<Activity>(new Map())
  const scopeKey = projectActivityScopeKey(profiles, project)
  useEffect(() => {
    if (!enabled) return
    const scope = new Set(scopeKey ? scopeKey.split('\0') : [])
    setActivity(previous => {
      const retained = [...previous].filter(([name]) => scope.has(name))
      return retained.length === previous.size ? previous : new Map(retained)
    })
    return startProjectActivityPolling(
      [...scope],
      client.projectActivity,
      (name, data) => setActivity(previous => sameProjectData(previous.get(name), data) ? previous : new Map(previous).set(name, data)),
    )
  }, [scopeKey, enabled])
  return activity
}

export const conflictLabels: Record<string, string> = {
  repo: '仓库', clone: '克隆目录', port: '端口',
  ...Object.fromEntries(SOURCE_LIST.flatMap((source) => [[source.chatConflictKind, source.chatConflictLabel],
    [source.broadConflictKind, source.broadConflictLabel], [source.directConflictKind, source.directConflictLabel]])),
}
const problems: Record<string, string> = {
  setup: '项目配置待补全', 'no-source': '未启用消息来源', 'no-allowed': '未设置允许名单',
  'source-error': '来源异常', 'executor-paused': '已暂停处理', 'runtime-error': '运行异常',
  'eval-overdue': '评估超时', 'eval-unavailable': '评估不可用', outgoing: '消息发送失败',
}
export interface TodoItem {
  project?: string
  category: '工单' | '运行' | '配置'
  label: string
  title: string
  href: string
  danger?: boolean
  time?: string
}

export function collectTodos(profiles: ProfileSummary[], data: Activity, conflicts: ScopeConflict[],
  restart: ReadonlyMap<string, string>, doctor: DoctorResponse | null) {
  const items: TodoItem[] = []
  for (const conflict of conflicts) items.push({ category: '配置', label: '作用域冲突', danger: true,
    title: (conflictLabels[conflict.kind] ?? conflict.kind) + ' ' + conflict.value + ' · ' + conflict.profiles.join('、'), href: '#/g/projects' })
  if (doctor?.summary.fail) items.push({ category: '运行', label: '环境检查', danger: true,
    title: doctor.summary.fail + ' 项检查失败', href: '#/g/doctor' })
  for (const profile of profiles) {
    const { name, health } = profile
    const project = profile.alias || name
    const operations = projectHref(name, 'operations')
    const diagnose = projectHref(name, 'health')
    const issue = (label: string, title: string, href = diagnose, danger = false) => {
      items.push({ project, category: '运行', label, title, href, danger })
    }
    if (restart.has(name)) items.push({ project, category: '配置', label: '待重启',
      title: restart.get(name) || '配置变更等待生效', href: projectHref(name) })
    if (profile.orphan) { issue('待清理', '项目记录不完整', '#/g/projects', true); continue }
    const access = panelAccessIssue(profile)
    if (profile.stopUnconfirmed) issue('停止未确认', '检查服务是否仍在运行', diagnose, true)
    else if (access || health.state.startsWith('http ')) issue('面板异常', access ?? '暂时无法读取编排状态', diagnose, true)
    else if (profile.desired === 'running' && !isProfileUp(health.state)) issue('服务未就绪', '检查服务与自动恢复状态', diagnose, true)
    else if (profile.watchdog?.incident) issue('服务异常', '检查服务守护记录', diagnose, true)
    if (!readable(profile)) continue
    const activity = data.get(name)
    if (!activity) {
      if (activity === null) issue('读取失败', '暂时无法获取编排概况', diagnose, true)
      continue
    }
    for (const ticket of activity.person) items.push({ project, category: '工单', label: personActions[ticket.action],
      title: ticket.title || ticket.id, time: ticket.updatedAt, danger: ['delivery','blocked','failed'].includes(ticket.action),
      href: projectHref(name, 'tickets', ticket.id) })
    if (activity.incidents) issue('巡检异常', activity.incidents + ' 项异常待处理', operations, true)
    if (activity.diagnoses) issue('执行诊断', activity.diagnoses + ' 张工单需要检查', operations)
    for (const kind of new Set(activity.problems)) {
      const count = activity.problems.filter(value => value === kind).length
      issue('编排提醒', (problems[kind] ?? '请检查编排状态') + (count > 1 ? ' · ' + count + ' 项' : ''), operations)
    }
  }
  return items.sort((a,b) => Number(b.danger ?? false) - Number(a.danger ?? false) || (b.time ?? '').localeCompare(a.time ?? ''))
}

export function activityCoverage(profiles: ProfileSummary[], activity: Activity) {
  const online = profiles.filter(readable)
  const waiting = online.filter(p => !activity.has(p.name)).length
  const failed = online.filter(p => activity.get(p.name) === null).length
  const stopped = profiles.length - online.length
  return [waiting && (waiting + ' 个项目读取中'), failed && (failed + ' 个项目读取失败'), stopped && (stopped + ' 个项目未就绪')].filter(Boolean).join(' · ')
}
