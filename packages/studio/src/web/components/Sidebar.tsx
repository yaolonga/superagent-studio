import { isProfileUp, type OverviewResponse, type ProfileSummary } from '@shared/types'
import { Fragment, useEffect, useState } from 'react'
import {
  activeGlobalSection,
  type GlobalSection,
  globalSections,
  itemMatches,
  projectHref,
  projectSections,
  type RouteState,
} from '../app/navigation'
import { Dropdown } from './Dropdown'
import { Icon } from './Icons'

export const dotClass = (state?: string) => String(state ?? 'unknown').replace(/[^a-z]/g, '')
export const profileLabel = (profile?: Pick<ProfileSummary, 'name' | 'alias'> | null) => profile?.alias || profile?.name || ''

interface SidebarProps {
  route: RouteState
  overview: OverviewResponse | null
  collapsed: boolean
  onDismiss?: () => void
  onToggleCollapse?: () => void
  onNavigate: (hash: string) => void
  lastProject?: string
  resumeProject?: (name: string) => string
}

function Brand({ onDismiss, collapsed, onToggleCollapse }: Pick<SidebarProps, 'onDismiss' | 'collapsed' | 'onToggleCollapse'>) {
  const collapseLabel = collapsed ? '展开左侧菜单' : '收起左侧菜单'
  return (
    <div className="studio-brand">
      <a className="studio-wordmark" href="#/g/overview" aria-label="SuperAgent Studio 工作台" onClick={onDismiss}>
        <svg width="25" height="25" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M2.1 7.3c0-.5.5-.8.9-.7 2 .4 3.7 1.2 5 2.6h8.4A6.3 6.3 0 0 1 22.7 15v.9c0 .4-.3.7-.7.7H8a5.9 5.9 0 0 1-5.9-5.9V7.3z" />
          <path d="M14.1 9.2c1.1-1.7 2.8-2.6 5-2.6-.8 1.7-2.2 2.8-4 3.2z" opacity=".85" />
          <circle cx="17.1" cy="13.4" r="1.05" className="studio-logo-eye" />
        </svg>
        <span>SuperAgent <strong>Studio</strong></span>
      </a>
      {onToggleCollapse && (
        <button
          type="button"
          className="nav-icon-button studio-collapse"
          title={collapseLabel}
          aria-label={collapseLabel}
          onClick={onToggleCollapse}
        >
          <Icon name="sidebar" size={17} />
        </button>
      )}
      {onDismiss && (
        <button type="button" className="nav-icon-button" aria-label="关闭导航菜单" onClick={onDismiss}>
          <Icon name="close" size={20} />
        </button>
      )}
    </div>
  )
}

export function Sidebar({
  route,
  overview,
  collapsed,
  onDismiss,
  onToggleCollapse,
  onNavigate,
  lastProject,
  resumeProject = projectHref,
}: SidebarProps) {
  const currentRail = activeGlobalSection(route)
  // Keep the phone drawer open while browsing sections. Commit navigation on the second tap.
  const [preview, setPreview] = useState<GlobalSection>()
  const [previewScope, setPreviewScope] = useState<'project' | 'all'>()
  const routeKey = route.kind === 'p'
    ? `p:${route.name}:${route.page}:${route.tail ?? ''}:${route.search ?? ''}`
    : `g:${route.page}`
  useEffect(() => {
    setPreview(undefined)
    setPreviewScope(undefined)
  }, [routeKey])
  const railSection = globalSections.find((group) => group.id === preview) ?? currentRail
  const project = route.kind === 'p' ? route.name : undefined
  const profiles = overview?.profiles ?? []
  const projectTarget =
    project ??
    (lastProject && profiles.some((p) => p.name === lastProject) ? lastProject : undefined) ??
    profiles[0]?.name
  const inProjectsRail = railSection.id === 'projects'
  const showProjectMenu = inProjectsRail && (previewScope ? previewScope === 'project' : Boolean(project)) && Boolean(projectTarget)
  const activeProject = project ?? projectTarget
  const targetProfile = profiles.find((p) => p.name === projectTarget)
  const activeProfile = profiles.find((p) => p.name === activeProject)
  const runningCount =
    activeProfile && isProfileUp(activeProfile.health.state) ? (activeProfile.health.running ?? 0) : 0

  const select = (href: string, expand: boolean) => {
    if (expand && collapsed) onToggleCollapse?.()
    onNavigate(href)
  }

  return (
    <aside className="studio-sidebar">
      <Brand onDismiss={onDismiss} collapsed={collapsed} onToggleCollapse={onToggleCollapse} />
      <div className="studio-nav-grid">
        {/* 最外层全局图标轨始终稳定不变，避免在全局与项目之间来回切换时迷失位置。 */}
        <nav className="studio-section-rail" aria-label="全局分区" data-tour="section-rail">
          {globalSections.map((group) => {
            const href = `#/g/${group.items[0]!.page}`
            const active = group.id === railSection.id
            return (
              <a
                key={group.id}
                data-tour={`rail-${group.id}`}
                className={active ? 'active' : undefined}
                aria-current={active ? 'true' : undefined}
                title={group.label}
                href={href}
                onClick={(event) => {
                  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
                  event.preventDefault()
                  if (onDismiss) {
                    setPreview(group.id)
                    setPreviewScope(undefined)
                    return
                  }
                  if (group.id === currentRail.id && !project) {
                    if (collapsed) onToggleCollapse?.()
                    return
                  }
                  select(href, true)
                }}
              >
                <Icon name={group.icon} size={19} />
                <span>{group.label}</span>
              </a>
            )
          })}
        </nav>

        <div className="studio-context" hidden={collapsed}>
          <div className="studio-context-head">
            {inProjectsRail && (
              <div className="studio-segments studio-scope-switch" role="group" aria-label="项目视图切换" data-tour="project-scope">
                <button
                  type="button"
                  aria-pressed={showProjectMenu}
                  disabled={!projectTarget}
                  title={
                    projectTarget
                      ? `进入项目「${profileLabel(targetProfile) || projectTarget}」`
                      : '暂无项目，请先新建项目'
                  }
                  onClick={() => {
                    if (!projectTarget) return
                    if (onDismiss) {
                      setPreviewScope('project')
                      return
                    }
                    if (!project) select(resumeProject(projectTarget), false)
                  }}
                >
                  当前项目
                </button>
                <button
                  type="button"
                  aria-pressed={!showProjectMenu}
                  onClick={() => {
                    if (onDismiss) {
                      setPreviewScope('all')
                      return
                    }
                    if (route.kind === 'p' || route.page !== 'projects') {
                      select('#/g/projects', false)
                    }
                  }}
                >
                  全部项目
                </button>
              </div>
            )}

            {showProjectMenu && activeProject ? (
              <div className="studio-project-switch">
                <Dropdown
                  aria-label="切换项目"
                  variant="project"
                  value={activeProject}
                  placeholder={profileLabel(profiles.find((p) => p.name === activeProject)) || activeProject}
                  searchable={profiles.length > 4}
                  searchPlaceholder="搜索项目名称或 ID"
                  options={profiles.map((profile) => ({
                    value: profile.name,
                    label: profileLabel(profile),
                    sub: [profile.alias && profile.name, profile.port && '端口 ' + profile.port]
                      .filter(Boolean)
                      .join(' · '),
                    icon: (
                      <span
                        className="studio-project-mark"
                        data-online={isProfileUp(profile.health.state)}
                      >
                        <Icon name="folder" size={18} />
                      </span>
                    ),
                  }))}
                  onChange={(name) => {
                    select(resumeProject(name), false)
                    onDismiss?.()
                  }}
                />
              </div>
            ) : !inProjectsRail ? (
              <div className="studio-context-heading">{railSection.label}</div>
            ) : null}
          </div>

          <div className="studio-context-scroll">
            {showProjectMenu && activeProject ? (
              <nav className="studio-project-nav" aria-label="项目菜单">
                {projectSections.map((group) => {
                  const visibleItems = group.items.filter((item) => !item.hidden)
                  if (!visibleItems.length) return null
                  return (
                    <div className="studio-project-group" key={group.id}>
                      {group.id !== 'home' && !visibleItems[0]?.groupLabel ? (
                        <div className="studio-context-heading">{group.label}</div>
                      ) : null}
                      {visibleItems.map((item) => (
                        <Fragment key={item.page}>
                          {item.groupLabel ? (
                            <div className="studio-context-heading">{item.groupLabel}</div>
                          ) : null}
                          <a
                            href={projectHref(activeProject, item.page)}
                            data-tour={`proj-${item.page}`}
                            onClick={onDismiss}
                            aria-current={
                              route.kind === 'p' && itemMatches(route.page, item) ? 'page' : undefined
                            }
                          >
                            <Icon name={item.icon} size={16} />
                            <span>{item.label}</span>
                            {item.page === 'workspaces' && runningCount > 0 ? (
                              <span
                                className="studio-nav-live"
                                title={`${runningCount} 个任务正在执行中`}
                                aria-label={`${runningCount} 个任务正在执行中`}
                              >
                                <i aria-hidden="true" />
                                {runningCount}
                              </span>
                            ) : null}
                          </a>
                        </Fragment>
                      ))}
                    </div>
                  )
                })}
              </nav>
            ) : (
              <nav aria-label={railSection.label + '菜单'}>
                {railSection.items.map((item) => (
                  <Fragment key={item.page}>
                    {item.groupLabel ? (
                      <div className="studio-context-heading">{item.groupLabel}</div>
                    ) : null}
                    <a
                      href={`#/g/${item.page}`}
                      onClick={onDismiss}
                      aria-current={
                        route.kind === 'g' && itemMatches(route.page, item) ? 'page' : undefined
                      }
                    >
                      <Icon name={item.icon} size={17} />
                      <span>{item.label}</span>
                    </a>
                  </Fragment>
                ))}
              </nav>
            )}
          </div>
        </div>
      </div>
      <div className="studio-sidebar-end">
        <a
          className="studio-github-icon"
          href="https://github.com/yaolonga/superagent-studio"
          target="_blank"
          rel="noreferrer"
          aria-label="在 GitHub 打开 SuperAgent Studio"
          title="GitHub 仓库"
        >
          <Icon name="github" size={18} />
        </a>
      </div>
    </aside>
  )
}
