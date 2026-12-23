import { isProfileUp, type OverviewResponse, type ProfileSummary } from '@shared/types'
import { Fragment, useState } from 'react'
import { itemMatches, menuForRoute, projectHref, sectionHref, type RouteState } from '../app/navigation'
import { Icon } from './Icons'
import { Dropdown } from './Dropdown'

export const dotClass = (state?: string) => String(state ?? 'unknown').replace(/[^a-z]/g, '')
export const profileLabel = (profile?: Pick<ProfileSummary, 'name' | 'alias'> | null) => profile?.alias || profile?.name || ''

interface SidebarProps {
  route: RouteState
  overview: OverviewResponse | null
  collapsed: boolean
  onDismiss?: () => void
  onToggleCollapse?: () => void
  onNavigate: (hash: string) => void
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
      {onToggleCollapse && <button type="button" className="nav-icon-button studio-collapse" title={collapseLabel} aria-label={collapseLabel} onClick={onToggleCollapse}><Icon name="sidebar" size={17} /></button>}
      {onDismiss && <button type="button" className="nav-icon-button" aria-label="关闭导航菜单" onClick={onDismiss}><Icon name="close" size={20} /></button>}
    </div>
  )
}

export function Sidebar({ route, overview, collapsed, onDismiss, onToggleCollapse, onNavigate, resumeProject = projectHref }: SidebarProps) {
  const { sections, section: current } = menuForRoute(route)
  // Keep the phone drawer open while browsing sections. Commit navigation on the second tap.
  const [preview, setPreview] = useState<string>()
  const section = sections.find(group => group.id === preview) ?? current
  const project = route.kind === 'p' ? route.name : undefined
  const profiles = overview?.profiles ?? []
  const select = (href: string, expand: boolean) => {
    if (expand && collapsed) onToggleCollapse?.()
    onNavigate(href)
  }

  return (
    <aside className="studio-sidebar">
      <Brand onDismiss={onDismiss} collapsed={collapsed} onToggleCollapse={onToggleCollapse} />
      {project && (
        <div className="studio-project-switch">
          <a href="#/g/projects" onClick={onDismiss} className="studio-scope-back" title="返回全部项目" aria-label="返回全部项目">
            <Icon name="caret" size={16} />
          </a>
          <Dropdown
            aria-label="切换项目" variant="project" value={project} placeholder={project}
            searchable={profiles.length > 4} searchPlaceholder="搜索项目名称或 ID"
            options={profiles.map(profile => ({
              value: profile.name,
              label: profileLabel(profile),
              sub: [profile.alias && profile.name, profile.port && '端口 ' + profile.port].filter(Boolean).join(' · '),
              icon: <span className="studio-project-mark" data-online={isProfileUp(profile.health.state)}>
                <Icon name="folder" size={18} />
              </span>,
            }))}
            onChange={name => { select(resumeProject(name), false); onDismiss?.() }}
          />
        </div>
      )}
      <div className="studio-nav-grid">
        <nav className="studio-section-rail" aria-label={project ? '项目分区' : '全局分区'}>
          {sections.map((group) => (
            <a key={group.id} className={group.id === section.id ? 'active' : undefined}
              aria-current={group.id === section.id ? 'true' : undefined} title={group.label}
              href={sectionHref(route, group.items[0]!.page)}
              onClick={(event) => {
                if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
                event.preventDefault()
                if (onDismiss) { setPreview(group.id); return }
                if (group.id === current.id) {
                  if (collapsed) onToggleCollapse?.()
                  return
                }
                select(sectionHref(route, group.items[0]!.page), true)
              }}>
              <Icon name={group.icon} size={19} /><span>{group.label}</span>
            </a>
          ))}
        </nav>
        <div className="studio-context" hidden={collapsed}>
          {!section.items[0]?.groupLabel && <div className="studio-context-heading">{section.label}</div>}
          <nav aria-label={section.label + '菜单'}>
            {section.items.map((item) => (
              <Fragment key={item.page}>
                {item.groupLabel && <div className="studio-context-heading">{item.groupLabel}</div>}
                <a href={sectionHref(route, item.page)} onClick={onDismiss}
                  aria-current={itemMatches(route.page, item) ? 'page' : undefined}>
                  <Icon name={item.icon} size={17} /><span>{item.label}</span>
                </a>
              </Fragment>
            ))}
          </nav>
        </div>
      </div>
      <div className="studio-sidebar-end">
        {!project && !collapsed && <a href="https://github.com/yaolonga/superagent-studio" target="_blank" rel="noreferrer">GitHub <span aria-hidden="true">↗</span></a>}
      </div>
    </aside>
  )
}
