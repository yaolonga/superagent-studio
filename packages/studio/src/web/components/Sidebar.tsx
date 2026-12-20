import type {
  DoctorResponse,
  IdentityResponse,
  OverviewResponse,
  ProfileSummary,
} from '@shared/types'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { type RouteState, isExecutionPage } from '../app/navigation'
import { Icon, type IconName } from './Icons'

const PROFILE_PAGES: readonly [string, string, IconName][] = [
  ['运行面板', 'panel', 'panel'],
  ['概览', 'overview', 'overview'],
  ['设置', 'source', 'config'],
  ['日志', 'logs', 'logs'],
]

export type ThemeMode = 'light' | 'dark' | 'system'

export const dotClass = (state?: string) => String(state ?? 'unknown').replace(/[^a-z]/g, '')
export const profileLabel = (p?: Pick<ProfileSummary, 'name' | 'alias'> | null) => p?.alias || p?.name || ''

interface SidebarProps {
  route: RouteState
  overview: OverviewResponse | null
  collapsed?: boolean
  onDismiss?: () => void
  onToggleCollapse?: () => void
  doctor: DoctorResponse | null
  identities: IdentityResponse | null
  expanded: Set<string>
  busyProfiles: Map<string, string>
  theme: ThemeMode
  onToggleExpand: (name: string) => void
  onNavigate: (hash: string) => void
  onRefresh: () => void
  onRemoveProfile: (name: string) => void
  onThemeChange: (mode: ThemeMode) => void
}

export function Sidebar({
  route,
  overview,
  collapsed = false,
  onDismiss,
  onToggleCollapse,
  doctor,
  identities,
  expanded,
  busyProfiles,
  theme,
  onToggleExpand,
  onNavigate,
  onRefresh,
  onRemoveProfile,
  onThemeChange,
}: SidebarProps) {
  const profiles = overview?.profiles ?? []
  const canonicalPage = route.page === 'config' ? 'source' : route.page
  const [flyout, setFlyout] = useState<{ name: string; top: number; left: number } | null>(null)
  const navRef = useRef<HTMLElement>(null)
  const flyoutRef = useRef<HTMLDivElement>(null)
  const triggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const navigate = (hash: string) => {
    setFlyout(null)
    onDismiss?.()
    onNavigate(hash)
  }

  useEffect(() => {
    if (!collapsed) setFlyout(null)
  }, [collapsed])

  useLayoutEffect(() => {
    if (!collapsed || !flyout) return
    const trigger = triggerRefs.current.get(flyout.name)
    const menu = flyoutRef.current
    if (!trigger || !menu) return
    const rect = trigger.getBoundingClientRect()
    const menuHeight = menu.offsetHeight || 220
    const menuWidth = menu.offsetWidth || 220
    const left = Math.max(12, Math.min(rect.right + 8, window.innerWidth - menuWidth - 12))
    const top = Math.max(12, Math.min(rect.top - 4, window.innerHeight - menuHeight - 12))
    if (Math.abs(top - flyout.top) > 1 || Math.abs(left - flyout.left) > 1) {
      setFlyout({ name: flyout.name, top, left })
    }
  }, [collapsed, flyout])

  useEffect(() => {
    if (!collapsed || !flyout) return
    const close = () => setFlyout(null)
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (flyoutRef.current?.contains(target)) return
      if (triggerRefs.current.get(flyout.name)?.contains(target)) return
      close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const trigger = triggerRefs.current.get(flyout.name)
      close()
      trigger?.focus()
    }
    const nav = navRef.current
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    nav?.addEventListener('scroll', close, { passive: true })
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      nav?.removeEventListener('scroll', close)
    }
  }, [collapsed, flyout])

  const flyoutProfile = collapsed && flyout ? profiles.find((p) => p.name === flyout.name) ?? null : null

  const globalItems: { section: string; label: string; icon: IconName; hash: string; active: boolean; meta?: string }[] = [
    {
      section: '工作区',
      label: '总览',
      icon: 'overview',
      hash: '#/g/overview',
      active: route.kind === 'g' && route.page === 'overview',
    },
    {
      section: '资源',
      label: '模型',
      icon: 'models',
      hash: '#/g/models',
      active: route.kind === 'g' && route.page === 'models',
    },
    {
      section: '资源',
      label: '插件',
      icon: 'plugins',
      hash: '#/g/plugins',
      active: route.kind === 'g' && route.page === 'plugins',
    },
    {
      section: '资源',
      label: '技能',
      icon: 'skills',
      hash: '#/g/skills',
      active: route.kind === 'g' && route.page === 'skills',
    },
    {
      section: '资源',
      label: 'MCP 服务',
      icon: 'mcps',
      hash: '#/g/mcps',
      active: route.kind === 'g' && route.page === 'mcps',
    },
    {
      section: '资源',
      label: '工作流',
      icon: 'templates',
      hash: '#/g/templates',
      active: route.kind === 'g' && route.page === 'templates',
    },
    {
      section: '工作区',
      label: '执行器',
      icon: 'server',
      hash: '#/g/agents',
      active: route.kind === 'g' && isExecutionPage(route.page),
    },
    {
      section: '系统',
      label: '服务器配置',
      icon: 'config',
      hash: '#/g/server-settings',
      active: route.kind === 'g' && route.page === 'server-settings',
    },
    {
      section: '系统',
      label: '身份与渠道',
      icon: 'identity',
      hash: '#/g/identity',
      active: route.kind === 'g' && route.page === 'identity',
      meta: identities
        ? (identities.github.loggedIn || (identities.repositories ?? []).some((r) => r.configured)) &&
          (identities.feishu.botReady || Boolean(identities.dingtalk?.configured))
          ? '就绪'
          : '待配置'
        : '',
    },
    {
      section: '系统',
      label: '环境与更新',
      icon: 'doctor',
      hash: '#/g/doctor',
      active:
        route.kind === 'g' &&
        (route.page === 'doctor' || route.page === 'bootstrap' || route.page === 'updates'),
      meta: doctor
        ? doctor.summary.fail
          ? `${doctor.summary.fail} 失败`
          : doctor.summary.warn
            ? `${doctor.summary.warn} 注意`
            : '通过'
        : '',
    },
    {
      section: '系统',
      label: '帮助中心',
      icon: 'faq',
      hash: '#/g/faq',
      active: route.kind === 'g' && route.page === 'faq',
    },
  ]

  const themeModes: [ThemeMode, string, IconName][] = [
    ['light', '浅色', 'sun'],
    ['dark', '深色', 'moon'],
    ['system', '跟随系统', 'monitor'],
  ]
  const activeTheme = themeModes.find(([value]) => value === theme) ?? themeModes[2]!
  const nextTheme = themeModes[(themeModes.indexOf(activeTheme) + 1) % themeModes.length]![0]

  return (
    <aside className={`side${collapsed ? ' collapsed' : ''}`}>
      <div className="brand">
        <span className="logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path
              fill="currentColor"
              d="M2.1 7.3c0-.5.5-.8.9-.7 2 .4 3.7 1.2 5 2.6h8.4A6.3 6.3 0 0 1 22.7 15v.9c0 .4-.3.7-.7.7H8a5.9 5.9 0 0 1-5.9-5.9V7.3z"
            />
            <path
              fill="currentColor"
              d="M14.1 9.2c1.1-1.7 2.8-2.6 5-2.6-.8 1.7-2.2 2.8-4 3.2z"
              opacity=".85"
            />
            <circle cx="17.1" cy="13.4" r="1.05" className="logo-eye" />
          </svg>
        </span>
        <span className="wordmark">
          <b>SuperAgent</b>
          <span>Studio</span>
        </span>
        <span className="spacer" />
        <div className="brand-actions">
          <a
            className="brand-action brand-gh"
            href="https://github.com/yaolonga/superagent-studio"
            target="_blank"
            rel="noopener noreferrer"
            title="GitHub 仓库：yaolonga/superagent-studio"
            aria-label="GitHub 仓库"
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
              <title>GitHub 仓库</title>
              <path d="M12 2C6.48 2 2 6.59 2 12.25c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49 0-.24-.01-.89-.01-1.74-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.89 1.57 2.34 1.12 2.91.85.09-.66.35-1.12.63-1.38-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05A9.38 9.38 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.94-2.34 4.81-4.57 5.06.36.32.68.94.68 1.9 0 1.37-.01 2.47-.01 2.81 0 .27.18.59.69.49A10.26 10.26 0 0 0 22 12.25C22 6.59 17.52 2 12 2Z" />
            </svg>
          </a>
          {onToggleCollapse && (
            <button
              type="button"
              className="brand-action brand-collapse"
              title={collapsed ? '展开左侧菜单' : '收起左侧菜单'}
              aria-label={collapsed ? '展开左侧菜单' : '收起左侧菜单'}
              aria-expanded={!collapsed}
              onClick={onToggleCollapse}
            >
              <Icon name="sidebar" size={collapsed ? 18 : 16} />
            </button>
          )}
          {onDismiss && (
            <button type="button" className="nav-icon-button" aria-label="关闭导航菜单" onClick={onDismiss}>
              <Icon name="close" size={20} />
            </button>
          )}
        </div>
      </div>

      <button
        type="button"
        className="primary-action"
        title="新建项目"
        aria-label="新建项目"
        onClick={() => navigate('#/g/new')}
      >
        <Icon name={collapsed ? 'newInstance' : 'plus'} size={collapsed ? 18 : 16} />
        <span className="action-label">新建项目</span>
      </button>

      <nav ref={navRef} className="nav" aria-label="主导航">
        {(['工作区', '资源', '系统'] as const).map((section) => (
          <div className="nav-group" key={section}>
            <div className="section">
              <span>{section}</span>
              {section === '工作区' && (
                <span className="spacer" />
              )}
              {section === '工作区' && (
                <div className="tools">
                  <button type="button" title="重新读取状态" onClick={onRefresh}>
                    <Icon name="refresh" size={13} />
                  </button>
                </div>
              )}
            </div>
            {globalItems.filter((item) => item.section === section).map((item) => (
              <button
                key={item.hash}
                type="button"
                className={`item${item.active ? ' active' : ''}`}
                title={item.meta ? `${item.label}（${item.meta}）` : item.label}
                aria-label={item.label}
                aria-current={item.active ? 'page' : undefined}
                onClick={() => navigate(item.hash)}
              >
                <Icon name={item.icon} />
                <span className="label">{item.label}</span>
                {item.meta ? <span className="meta">{item.meta}</span> : null}
              </button>
            ))}
          </div>
        ))}

        {profiles.length ? (
          <div className="section">
            <span>项目</span>
            <span>{profiles.length}</span>
          </div>
        ) : (
          <>
            <div className="section project-section">
              <span>项目</span>
              <span>0</span>
            </div>
            <div className="project-empty">
              <span className="project-empty-icon" aria-hidden="true">
                <Icon name="folder" size={18} />
              </span>
              <div className="project-empty-copy">
                <strong>还没有项目</strong>
                <p>创建项目后，运行状态和常用入口会显示在这里。</p>
              </div>
              <button type="button" className="project-empty-action" onClick={() => navigate('#/g/new')}>
                <Icon name="plus" size={14} />
                <span>创建项目</span>
              </button>
            </div>
          </>
        )}

        {profiles.map((profile) => {
          const open = expanded.has(profile.name)
          const flyoutOpen = collapsed && flyout?.name === profile.name
          const state = profile.health?.state ?? 'unknown'
          const busyText = busyProfiles.get(profile.name)
          const isCurrent = route.kind === 'p' && route.name === profile.name
          return (
            <div key={profile.name}>
              <button
                ref={(el) => {
                  if (el) triggerRefs.current.set(profile.name, el)
                  else triggerRefs.current.delete(profile.name)
                }}
                type="button"
                disabled={Boolean(busyText)}
                aria-expanded={collapsed ? flyoutOpen : open}
                aria-haspopup={collapsed ? 'menu' : undefined}
                className={`item${isCurrent ? ' active' : ''}${open ? ' open' : ''}${flyoutOpen ? ' flyout-open' : ''}${busyText ? ' is-busy' : ''}`}
                title={busyText
                  ? `${profileLabel(profile)} (${profile.name}) · ${busyText}`
                  : `${profileLabel(profile)} (${profile.name}) · :${profile.port ?? '?'} · ${state}`}
                onClick={(event) => {
                  if (collapsed) {
                    if (flyoutOpen) {
                      setFlyout(null)
                    } else {
                      const rect = event.currentTarget.getBoundingClientRect()
                      setFlyout({
                        name: profile.name,
                        left: rect.right + 8,
                        top: Math.max(12, Math.min(rect.top - 4, window.innerHeight - 240)),
                      })
                    }
                    return
                  }
                  onToggleExpand(profile.name)
                  if (!open && !onDismiss) onNavigate(`#/p/${profile.name}/overview`)
                }}
              >
                <Icon name="folder" />
                <span className="label">{profileLabel(profile)}</span>
                <span className="meta">{busyText || (profile.port ?? '')}</span>
                {busyText ? (
                  <span className="spinner" aria-hidden="true" />
                ) : (
                  <span className={`dot ${dotClass(state)}`} title={state} />
                )}
                <span className="caret"><Icon name="caret" size={12} /></span>
              </button>

              <div className={`node-children${open ? ' open' : ''}${busyText ? ' is-busy' : ''}`}>
                {PROFILE_PAGES.map(([label, page, iconName]) => (
                  <button
                    key={page}
                    type="button"
                    disabled={Boolean(busyText)}
                    className={`item${isCurrent && canonicalPage === page ? ' active' : ''}`}
                    title={`${profileLabel(profile)} · ${label}`}
                    aria-label={`${profileLabel(profile)} · ${label}`}
                    aria-current={isCurrent && canonicalPage === page ? 'page' : undefined}
                    onClick={() => navigate(`#/p/${profile.name}/${page}`)}
                  >
                    <Icon name={iconName} size={14} />
                    <span className="label">{label}</span>
                  </button>
                ))}
                <button
                  type="button"
                  disabled={Boolean(busyText)}
                  className="item danger"
                  title={`${profileLabel(profile)} · 删除项目`}
                  aria-label={`${profileLabel(profile)} · 删除项目`}
                  onClick={() => {
                    onDismiss?.()
                    onRemoveProfile(profile.name)
                  }}
                >
                  <Icon name="trash" size={14} />
                  <span className="label">删除项目</span>
                </button>
              </div>
            </div>
          )
        })}
      </nav>

      <div className="side-foot">
        <div className="footrow">
          <svg
            viewBox="0 0 24 24"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 7h16M4 12h10M4 17h7" />
          </svg>
          <span className="path">{overview?.runtime ?? ''}</span>
        </div>
        {collapsed ? (
          <button
            type="button"
            className="theme-cycle"
            title={`切换主题（当前：${activeTheme[1]}）`}
            aria-label={`切换主题（当前：${activeTheme[1]}）`}
            onClick={() => onThemeChange(nextTheme)}
          >
            <Icon name={activeTheme[2]} size={16} />
          </button>
        ) : (
          <div className="theme-switch">
            {themeModes.map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={theme === value ? 'active' : ''}
                onClick={() => onThemeChange(value)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      {flyout && flyoutProfile
        ? createPortal(
            <div
              ref={flyoutRef}
              role="menu"
              aria-label={`${profileLabel(flyoutProfile)} 菜单`}
              className="side-flyout"
              style={{ top: flyout.top, left: flyout.left }}
            >
              <div className="side-flyout-head">
                <span className="side-flyout-title" title={`${profileLabel(flyoutProfile)} (${flyoutProfile.name})`}>
                  {profileLabel(flyoutProfile)}
                </span>
                {flyoutProfile.port ? <span className="side-flyout-port">{flyoutProfile.port}</span> : null}
                <span className={`dot ${dotClass(flyoutProfile.health?.state ?? 'unknown')}`} />
              </div>
              {PROFILE_PAGES.map(([label, page, iconName]) => {
                const active = route.kind === 'p' && route.name === flyoutProfile.name && canonicalPage === page
                return (
                  <button
                    key={page}
                    type="button"
                    role="menuitem"
                    disabled={Boolean(busyProfiles.get(flyoutProfile.name))}
                    className={`side-flyout-item${active ? ' active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => navigate(`#/p/${flyoutProfile.name}/${page}`)}
                  >
                    <Icon name={iconName} size={16} />
                    <span>{label}</span>
                  </button>
                )
              })}
              <div className="side-flyout-sep" />
              <button
                type="button"
                role="menuitem"
                disabled={Boolean(busyProfiles.get(flyoutProfile.name))}
                className="side-flyout-item danger"
                onClick={() => {
                  setFlyout(null)
                  onDismiss?.()
                  onRemoveProfile(flyoutProfile.name)
                }}
              >
                <Icon name="trash" size={16} />
                <span>删除项目</span>
              </button>
            </div>,
            document.body,
          )
        : null}
    </aside>
  )
}
