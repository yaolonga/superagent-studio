import type { IconName } from '../components/Icons'

export type RouteState = { kind: 'g'; page: string } | { kind: 'p'; name: string; page: string; tail?: string; search?: string }
export type GlobalSection = 'workspace' | 'projects' | 'resources' | 'management' | 'help'

interface MenuItem {
  page: string
  label: string
  icon: IconName
  aliases?: readonly string[]
  groupLabel?: string
  hidden?: boolean
}

interface Section {
  id: string
  label: string
  icon: IconName
  items: readonly MenuItem[]
}

export const executionTabs = [
  { page: 'agents', label: '本机智能体' },
  { page: 'execution-hub', label: '远程执行器' },
  { page: 'superagent-clients', label: '项目接入' },
] as const

export type ExecutionPage = (typeof executionTabs)[number]['page']
export function isExecutionPage(page: string): page is ExecutionPage {
  return executionTabs.some((tab) => tab.page === page)
}

export const globalSections: readonly (Section & { id: GlobalSection })[] = [
  { id: 'workspace', label: '工作台', icon: 'overview', items: [
    { page: 'flow-map', label: '流转地图', icon: 'compass' },
    { page: 'overview', label: '总览', icon: 'overview' },
    { page: 'todos', label: '全部待办', icon: 'inbox' },
  ] },
  { id: 'projects', label: '项目', icon: 'folder', items: [
    { page: 'projects', label: '全部项目', icon: 'folder' },
    { page: 'project-monitor', label: '跨项目监控', icon: 'activity' },
  ] },
  { id: 'resources', label: '资源', icon: 'models', items: [
    { page: 'agents', label: '执行器', icon: 'server', aliases: ['execution-hub', 'superagent-clients'] },
    { page: 'models', label: '模型', icon: 'models' },
    { page: 'plugins', label: 'DSH 插件', icon: 'plugins' },
    { page: 'skills', label: '技能', icon: 'skills' },
    { page: 'mcps', label: 'MCP 服务', icon: 'mcps' },
    { page: 'scaffolds', label: '开发模板', icon: 'folder' },
    { page: 'templates', label: '工作流模板', icon: 'templates' },
  ] },
  { id: 'management', label: '管理', icon: 'config', items: [
    { page: 'server-settings', label: '服务器配置', icon: 'server' },
    { page: 'identity', label: '身份与渠道', icon: 'identity' },
    { page: 'storage', label: '存储空间', icon: 'storage' },
    { page: 'doctor', label: '环境与更新', icon: 'doctor', aliases: ['bootstrap', 'updates'] },
  ] },
]

export const projectSections: readonly Section[] = [
  { id: 'home', label: '概览', icon: 'overview', items: [
    { page: 'overview', label: '项目概览', icon: 'overview' },
    { page: 'session', label: '主会话', icon: 'messages' },
    { page: 'workspaces', label: '工作区', icon: 'terminal' },
    { page: 'panel', label: 'DSH运行面板', icon: 'dsh' },
  ] },
  { id: 'watch', label: '监控', icon: 'activity', items: [
    { page: 'monitor', label: '全局流转', icon: 'activity', hidden: true },
    { page: 'operations', label: '编排概况', icon: 'overview' },
    { page: 'health', label: '运行诊断', icon: 'doctor' },
    { page: 'logs', label: '运行日志', icon: 'logs' },
  ] },
  { id: 'work', label: '消息与工单', icon: 'inbox', items: [
    { page: 'sources', label: '来源状态', icon: 'radio' },
    { page: 'threads', label: '触发与线程', icon: 'messages' },
    { page: 'evaluations', label: '评估记录', icon: 'logs' },
    { page: 'tickets', label: '工单列表', icon: 'inbox' },
  ] },
  { id: 'prefs', label: '设置', icon: 'config', items: [
    { page: 'source-settings', label: '来源设置', icon: 'radio', groupLabel: '运行时设置' },
    { page: 'eval-settings', label: '接单与评估', icon: 'inbox' },
    { page: 'execution-settings', label: '执行设置', icon: 'server' },
    { page: 'prompt-settings', label: '提示词', icon: 'messages' },
    { page: 'environment-settings', label: '技能与环境', icon: 'skills' },
    { page: 'deployment', label: '部署信息', icon: 'panel' },
    { page: 'config', label: '项目配置', icon: 'folder', aliases: ['source'], groupLabel: 'Studio 档案' },
  ] },
]

export function itemMatches(page: string, item: MenuItem) {
  return item.page === page || item.aliases?.includes(page) === true
}

export function menuForRoute(route: RouteState) {
  const sections = route.kind === 'g' ? globalSections : projectSections
  return {
    sections,
    section: sections.find((group) => group.items.some((item) => itemMatches(route.page, item))) ?? sections[0]!,
  }
}

export function activeGlobalSection(route: RouteState): (typeof globalSections)[number] {
  if (route.kind === 'p') return globalSections.find((group) => group.id === 'projects')!
  if (route.page === 'new') return globalSections.find((group) => group.id === 'projects')!
  return globalSections.find((group) => group.items.some((item) => itemMatches(route.page, item))) ?? globalSections[0]!
}

export interface BreadcrumbItem {
  label: string
  href?: string
  title?: string
}

export function routeTitle(route: RouteState) {
  if (route.kind === 'g' && route.page === 'new') return '新建项目'
  if (route.kind === 'g' && route.page === 'faq') return '帮助中心'
  if (route.kind === 'p' && route.tail) {
    if (route.page === 'tickets') return '工单详情'
    if (route.page === 'threads') return '线程详情'
    if (route.page === 'session') return '会话详情'
  }
  return menuForRoute(route).section.items.find((item) => itemMatches(route.page, item))?.label ?? '总览'
}

export function routeBreadcrumbs(route: RouteState, instanceName?: string): BreadcrumbItem[] {
  const title = routeTitle(route)
  if (route.kind === 'p') {
    const projectName = instanceName || route.name
    return [
      { label: '项目', href: '#/g/projects' },
      { label: projectName, href: projectHref(route.name), title: projectName },
      { label: title },
    ]
  }
  if (route.page === 'faq') {
    return [{ label: title }]
  }
  const section = activeGlobalSection(route)
  return [
    { label: section.label, href: `#/g/${section.items[0]!.page}` },
    { label: title },
  ]
}

function decode(value: string): string | undefined {
  try { return decodeURIComponent(value) } catch { return undefined }
}

export function parseHash(hash = location.hash): RouteState {
  const [path = '', search] = hash.replace(/^#\/?/, '').split(/\?(.*)/s, 2)
  const [scope, identity, page, tail] = path.split('/')
  if (scope === 'p' && identity) {
    const name = decode(identity)
    if (name) {
      const safePage = projectSections.some((s) => s.items.some((item) => itemMatches(page ?? '', item))) ? page! : 'overview'
      const detail = tail ? decode(tail) : undefined
      return { kind: 'p', name, page: safePage, ...(detail ? { tail: detail } : {}), ...(search ? { search } : {}) }
    }
  }
  const globalPage = scope === 'g' && identity && (identity === 'new' || identity === 'faq' || globalSections.some((s) => s.items.some((item) => itemMatches(identity, item))))
  return { kind: 'g', page: globalPage ? identity : 'flow-map' }
}

export function projectHref(name: string, page = 'overview', tail?: string, query?: Record<string, string>) {
  const detail = tail ? '/' + encodeURIComponent(tail) : ''
  const search = new URLSearchParams(query).toString()
  return '#/p/' + encodeURIComponent(name) + '/' + page + detail + (search ? '?' + search : '')
}

export function sectionHref(route: RouteState, page: string) {
  return route.kind === 'p' ? projectHref(route.name, page) : '#/g/' + page
}

export function resolvePanelUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null
  try {
    const u = new URL(rawUrl)
    const curHost = window.location.hostname
    if (curHost && curHost !== '127.0.0.1' && curHost !== 'localhost' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      u.hostname = curHost
    }
    return u.toString()
  } catch { return rawUrl }
}
