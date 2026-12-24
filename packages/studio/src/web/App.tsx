import type {
  CatalogResponse,
  DoctorResponse,
  IdentityResponse,
  OverviewResponse,
  PlatformInfoResponse,
  ScopeConflict,
  UpdatesResponse,
} from '@shared/types'
import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { client } from './api/client'
import { MenuButton, NavigationDrawer, useNavigationDrawer } from './app/NavigationDrawer'
import { PanelControls } from './app/PanelControls'
import { PanelUnavailable } from './app/PanelUnavailable'
import { type RouteState, isExecutionPage, parseHash, projectHref, routeBreadcrumbs } from './app/navigation'
import { DialogModal, type DialogRequest } from './components/Dialog'
import { Appearance, useAppearance } from './app/appearance'
import { ProjectFrames, canOpenFrame } from './app/ProjectFrame'
import { ProjectDock } from './app/ProjectDock'
import { ProjectTabs, useProjectTabs } from './app/ProjectTabs'
import { panelView } from './app/panel-navigation'
import { activityCoverage, collectTodos, useProjectActivity } from './app/activity'
import { Icon } from './components/Icons'
import { Sidebar, profileLabel } from './components/Sidebar'
import { StudioUpdateNotice } from './components/studio-updates/StudioUpdateNotice'
import { OverviewPage } from './pages/OverviewPage'
import { ProfileLogsPage } from './pages/ProfileLogsPage'
import { TodoPage } from './pages/TodoPage'

// Keep the shell small. Each management/project surface is loaded only when its route is opened.
const ProjectMonitorPage = lazy(() => import('./pages/ProjectMonitorPage').then(module => ({ default: module.ProjectMonitorPage })))
const EnvPage = lazy(() => import('./pages/EnvPage').then(module => ({ default: module.EnvPage })))
const ExecutionHubPage = lazy(() => import('./pages/ExecutionHubPage').then(module => ({ default: module.ExecutionHubPage })))
const FaqPage = lazy(() => import('./pages/FaqPage').then(module => ({ default: module.FaqPage })))
const IdentityPage = lazy(() => import('./pages/IdentityPage').then(module => ({ default: module.IdentityPage })))
const ModelsPage = lazy(() => import('./pages/ModelsPage').then(module => ({ default: module.ModelsPage })))
const NewProfilePage = lazy(() => import('./pages/NewProfilePage').then(module => ({ default: module.NewProfilePage })))
const PluginsPage = lazy(() => import('./pages/PluginsPage').then(module => ({ default: module.PluginsPage })))
const ProfileConfigPage = lazy(() => import('./pages/ProfileConfigPage').then(module => ({ default: module.ProfileConfigPage })))
const ProfileOverviewPage = lazy(() => import('./pages/ProfileOverviewPage').then(module => ({ default: module.ProfileOverviewPage })))
const ProjectsPage = lazy(() => import('./pages/ProjectsPage').then(module => ({ default: module.ProjectsPage })))
const ServerSettingsPage = lazy(() => import('./pages/ServerSettingsPage').then(module => ({ default: module.ServerSettingsPage })))
const TemplatesPage = lazy(() => import('./pages/TemplatesPage').then(module => ({ default: module.TemplatesPage })))
const McpsPage = lazy(() => import('./pages/mcps/McpsPage').then(module => ({ default: module.McpsPage })))
const SkillsPage = lazy(() => import('./pages/skills/SkillsPage').then(module => ({ default: module.SkillsPage })))

function RouteLoading() {
  return <div className="studio-route-loading" role="status" aria-live="polite">
    <span className="spinner" aria-hidden="true" />
    <span>正在打开页面…</span>
  </div>
}

export function App() {
  const drawer = useNavigationDrawer()
  const [route, setRoute] = useState<RouteState>(parseHash)
  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null)
  const [conflicts, setConflicts] = useState<ScopeConflict[]>([])
  const [doctor, setDoctor] = useState<DoctorResponse | null>(null)
  const [platform, setPlatform] = useState<PlatformInfoResponse | null>(null)
  const [identities, setIdentities] = useState<IdentityResponse | null>(null)
  const [updates, setUpdates] = useState<UpdatesResponse | null>(null)
  const [togglingPanelProxy, setTogglingPanelProxy] = useState(false)

  const appearance = useAppearance()
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('pm-sidebar-collapsed') === '1'
    } catch {
      return false
    }
  })
  const [busyProfiles, setBusyProfiles] = useState<Map<string, string>>(new Map())
  const [pendingRestart, setPendingRestart] = useState<Map<string, string>>(new Map())
  const [readyRevision, setReadyRevision] = useState<Record<string, number>>({})
  const [toastState, setToastState] = useState<{ msg: string; err?: boolean; show: boolean }>({
    msg: '',
    show: false,
  })
  const [dialog, setDialog] = useState<DialogRequest | null>(null)
  const toastTimer = useRef<number | null>(null)
  const mainBodyRef = useRef<HTMLDivElement>(null)
  const fullIdentityLoaded = useRef(false)

  const handleIdentityUpdated = useCallback((next: IdentityResponse) => {
    fullIdentityLoaded.current = true
    setIdentities(next)
  }, [])

  const showToast = useCallback((msg: string, err = false) => {
    setToastState({ msg, err, show: true })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToastState((s) => ({ ...s, show: false })), 6000)
  }, [])

  const askConfirm = useCallback(
    (opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }) =>
      new Promise<boolean>((resolve) => {
        setDialog({ kind: 'confirm', ...opts, resolve })
      }),
    [],
  )

  const askText = useCallback(
    (opts: {
      title: string
      message: string
      placeholder?: string
      confirmLabel?: string
      danger?: boolean
    }) =>
      new Promise<string | null>((resolve) => {
        setDialog({ kind: 'text', ...opts, resolve })
      }),
    [],
  )

  const closeDialog = useCallback(
    (result: any) => {
      const current = dialog
      setDialog(null)
      current?.resolve(result)
    },
    [dialog],
  )

  const load = useCallback(
    async (silent = false) => {
      try {
        const [ov, cat, conf, summary] = await Promise.all([
          client.overview(),
          client.catalog(),
          client.conflicts().catch(() => ({ conflicts: [] })),
          fullIdentityLoaded.current ? Promise.resolve(null) : client.identitySummary().catch(() => null),
        ])
        setOverview(ov)
        setCatalog(cat)
        setConflicts(conf.conflicts ?? [])
        if (summary && !fullIdentityLoaded.current) {
          setIdentities((prev) => prev ?? summary)
        }
        if (!fullIdentityLoaded.current) {
          client
            .identity()
            .then(handleIdentityUpdated)
            .catch(() => {})
        }
      } catch (error: any) {
        if (!silent) showToast(error.message, true)
      }
    },
    [handleIdentityUpdated, showToast],
  )

  useEffect(() => {
    const onHash = () => setRoute(parseHash())
    window.addEventListener('hashchange', onHash)
    load()
    const interval = window.setInterval(() => {
      if (!document.hidden) load(true)
    }, 30_000)
    return () => {
      window.removeEventListener('hashchange', onHash)
      clearInterval(interval)
    }
  }, [load])

  const routeKey = route.kind === 'p' ? `p:${route.name}:${route.page}:${route.tail ?? ''}` : `g:${route.page}`
  useEffect(() => {
    if (routeKey && mainBodyRef.current) mainBodyRef.current.scrollTop = 0
  }, [routeKey])

  useEffect(() => {
    const needFull = route.kind === 'g' && route.page === 'identity'
    const needSummary =
      (route.kind === 'g' && route.page === 'new') || (route.kind === 'p' && ['source', 'config'].includes(route.page))

    if ((needFull || needSummary) && !identities) {
      client
        .identitySummary()
        .then((summary) => {
          if (!fullIdentityLoaded.current) setIdentities((prev) => prev ?? summary)
        })
        .catch(() => {})
    }

    if ((needFull || needSummary) && !fullIdentityLoaded.current) {
      client
        .identity()
        .then(handleIdentityUpdated)
        .catch(() => {})
    }
  }, [route, identities, handleIdentityUpdated])

  const navigate = useCallback((hash: string, replace = false, fromPanel = false) => {
    if (hash === location.hash) return
    if (replace || fromPanel) {
      if (replace) window.history.replaceState(window.history.state, '', hash)
      else window.history.pushState({ studioFrom: location.hash }, '', hash)
      setRoute(parseHash(hash))
    } else location.hash = hash
  }, [])

  const toggleSidebarCollapsed = useCallback((collapsed: boolean) => {
    setSidebarCollapsed(collapsed)
    try {
      localStorage.setItem('pm-sidebar-collapsed', collapsed ? '1' : '0')
    } catch {
      /* ignore storage errors */
    }
  }, [])

  const setProfileBusy = (name: string, label: string | null) => {
    setBusyProfiles((prev) => {
      const next = new Map(prev)
      if (label) next.set(name, label)
      else next.delete(name)
      return next
    })
  }

  const markPendingRestart = (names: string[], reason: string) => {
    setPendingRestart((prev) => {
      const next = new Map(prev)
      for (const n of names) if (n) next.set(n, reason)
      return next
    })
  }

  const clearPendingRestart = (name?: string) => {
    setPendingRestart((prev) => {
      if (!name) return new Map()
      const next = new Map(prev)
      next.delete(name)
      return next
    })
  }

  const waitForProfile = async (name: string, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        // Service actions only need the changed project. Re-reading every project here
        // made one slow or unreachable project delay the action feedback for all of them.
        const p = await client.projectSummary(name)
        setOverview(previous => previous
          ? { ...previous, profiles: previous.profiles.map(item => item.name === name ? p : item) }
          : previous)
        if (p.health?.state === 'ready' || p.health?.state === 'paused') return true
      } catch {
        /* keep polling */
      }
      await new Promise((resolve) => setTimeout(resolve, 2500))
    }
    return false
  }

  const handleServiceAction = async (name: string, action: 'start' | 'stop' | 'restart') => {
    if (busyProfiles.has(name)) return
    const label = { start: '启动', stop: '停止', restart: '重启' }[action]
    if (action === 'stop') {
      const yes = await askConfirm({
        title: `停止 ${name}`,
        message: '停止后工单不再处理，直到你重新启动。',
        confirmLabel: '停止',
        danger: true,
      })
      if (!yes) return
    }
    setProfileBusy(name, `${label}中…`)
    try {
      showToast(`正在${label} ${name}…`)
      const res = await client.profileService(name, action)
      if (res.ok && !res.skipped) {
        if (action === 'stop') {
          showToast('停止完成')
        } else {
          showToast(`正在等待 ${name} 就绪…`)
          if (await waitForProfile(name, 60_000)) {
            clearPendingRestart(name)
            setReadyRevision((prev) => ({ ...prev, [name]: (prev[name] ?? 0) + 1 }))
            showToast(`${name} ${label}完成，服务已就绪`)
          } else {
            showToast(`${name} ${label}后尚未就绪，请检查服务日志`, true)
          }
        }
      } else if (res.skipped) {
        showToast(`${name} 已跳过${label}，请检查当前服务状态`, true)
      } else {
        const reason = (res.error || res.output || '未知错误，请查看日志').trim()
        showToast(`${label}失败：${reason.split('\n')[0].slice(0, 140)}`, true)
        void askConfirm({
          title: `${name} ${label}失败`,
          message: reason.slice(0, 900),
          confirmLabel: '我知道了',
          danger: true,
        })
      }
      const summary = await client.projectSummary(name).catch(() => undefined)
      if (summary) setOverview(previous => previous
        ? { ...previous, profiles: previous.profiles.map(item => item.name === name ? summary : item) }
        : previous)
    } catch (error: any) {
      showToast(`${label}失败：${error.message}`, true)
    } finally {
      setProfileBusy(name, null)
    }
  }

  const handleSyncPlugins = async (name: string) => {
    if (busyProfiles.has(name)) return
    setProfileBusy(name, '同步插件中…')
    try {
      showToast(`正在同步插件到 ${name}…`)
      const res = await client.syncProfilePlugins(name)
      if (res.ok) markPendingRestart([name], '插件已同步')
      showToast(res.ok ? `已同步 ${res.specs?.length ?? 0} 个插件，重启服务后生效` : '同步插件失败', !res.ok)
      await load(true)
    } catch (error: any) {
      showToast(`同步插件失败：${error.message}`, true)
    } finally {
      setProfileBusy(name, null)
    }
  }

  const handleRemoveProfile = async (name: string) => {
    if (busyProfiles.has(name)) return
    const typed = await askText({
      title: `删除 ${name}`,
      message: '会把项目配置与项目目录归档到 _archive/removed-profiles/。请输入项目 ID 确认。',
      placeholder: name,
      confirmLabel: '删除',
      danger: true,
    })
    if (!typed) return
    setProfileBusy(name, '删除中…')
    try {
      showToast(`正在删除 ${name}…`)
      const res = await client.removeProfile(name, typed)
      clearPendingRestart(name)
      showToast(`已归档：${res.archived}`)
      await load(true)
      navigate('#/g/projects')
    } catch (error: any) {
      showToast(`删除失败：${error.message}`, true)
    } finally {
      setProfileBusy(name, null)
    }
  }

  const activeProfile =
    route.kind === 'p' ? (overview?.profiles.find((p) => p.name === route.name) ?? null) : null
  const activeBusy = route.kind === 'p' ? busyProfiles.get(route.name) : undefined
  const isPanel = route.kind === 'p' && route.page === 'panel'
  const panelProxyEnabled = overview?.panelProxyEnabled !== false
  const activePanelHref = panelProxyEnabled ? activeProfile?.panelUrl : activeProfile?.directPanelUrl

  const handleTogglePanelProxy = async () => {
    if (togglingPanelProxy) return
    const next = !panelProxyEnabled
    setTogglingPanelProxy(true)
    try {
      const res = await client.setPanelProxy(next)
      setOverview((prev) => (prev ? { ...prev, panelProxyEnabled: res.enabled } : prev))
      showToast(res.enabled ? '已开启面板反代' : '已关闭面板反代（将直连 127.0.0.1）')
    } catch (error: any) {
      showToast(`切换反代失败：${error.message}`, true)
    } finally {
      setTogglingPanelProxy(false)
    }
  }

  const instanceName = route.kind === 'p' ? profileLabel(activeProfile) || route.name : ''
  const breadcrumbs = routeBreadcrumbs(route, instanceName)
  const showWorkspace = !!panelView(route)
  const dashboard = route.kind === 'g' && ['overview', 'todos', 'project-monitor'].includes(route.page)
  const projectHome = route.kind === 'p' && route.page === 'overview' ? route.name : undefined
  const activity = useProjectActivity(overview?.profiles ?? [], !!overview && (dashboard || !!projectHome), projectHome)
  const todos = collectTodos(overview?.profiles ?? [], activity, conflicts, pendingRestart, doctor)
  const coverage = activityCoverage(overview?.profiles ?? [], activity)

  const desktopCollapsed = !drawer.mobile && sidebarCollapsed
  const tabs = useProjectTabs(route, overview?.profiles, navigate)

  return (
    <div className={`app${desktopCollapsed ? ' sidebar-collapsed' : ''}`}>
      <NavigationDrawer drawer={drawer}>
        <Sidebar
          key={drawer.open ? 'drawer' : 'sidebar'}
          route={route}
          overview={overview}
          collapsed={desktopCollapsed}
          onDismiss={drawer.mobile ? drawer.close : undefined}
          onToggleCollapse={!drawer.mobile ? () => toggleSidebarCollapsed(!sidebarCollapsed) : undefined}
          onNavigate={navigate}
          lastProject={tabs.lastProject}
          resumeProject={tabs.resume}
        />
      </NavigationDrawer>

      <main className="main">
        <header className="studio-page-head">
          <div className="main-head">
            <MenuButton drawer={drawer} />
            <nav className="studio-breadcrumb" aria-label="当前位置">
              {breadcrumbs.map((item, idx) => {
                const isLast = idx === breadcrumbs.length - 1
                return (
                  <Fragment key={`${idx}:${item.label}`}>
                    {idx > 0 ? <Icon name="caret" size={13} /> : null}
                    {isLast || !item.href ? (
                      <h1 aria-current="page" title={item.title}>{item.label}</h1>
                    ) : (
                      <a href={item.href} title={item.title}>{item.label}</a>
                    )}
                  </Fragment>
                )
              })}
            </nav>
            {isPanel && activeProfile ? (
              <PanelControls
                profile={activeProfile}
                proxyEnabled={panelProxyEnabled}
                toggling={togglingPanelProxy}
                busy={activeBusy}
                onToggleProxy={handleTogglePanelProxy}
                onServiceAction={handleServiceAction}
              />
            ) : (
              <span className="spacer" />
            )}
            {route.kind === 'g' && route.page === 'faq' ? null : (
              <a className="studio-icon-action studio-help-action" href="#/g/faq" title="帮助中心" aria-label="帮助中心">
                <Icon name="faq" size={17} />
                <span>帮助</span>
              </a>
            )}
            <StudioUpdateNotice
              suspended={drawer.open || Boolean(dialog) || busyProfiles.size > 0 || !overview}
              onOpen={() => navigate('#/g/updates')}
            />
            <Appearance value={appearance} />
            <button type="button" className="studio-icon-action" title="重新读取状态" aria-label="重新读取状态" onClick={() => load()}><Icon name="refresh" size={18} /></button>
          </div>

          <ProjectTabs history={tabs.history} close={tabs.close} />
        </header>
        {activeBusy ? (
          <div className="busy-overlay" role="status">
            <div className="studio-busy-pill">
              <span className="spinner" />
              <span>
                {profileLabel(activeProfile) || (route.kind === 'p' ? route.name : '')} {activeBusy}，请稍候…
              </span>
            </div>
          </div>
        ) : null}

        <div ref={mainBodyRef} className={`main-body${showWorkspace ? ' plain' : ''}`} aria-busy={!!activeBusy}>
          {overview && <ProjectFrames profiles={overview.profiles} route={route} proxy={panelProxyEnabled} revisions={readyRevision} appearance={appearance} navigate={navigate} />}
          {!showWorkspace && pendingRestart.size ? (
            <div className="banner">
              <span>
                <b>待重启生效：</b>
                {[...pendingRestart.entries()].map(([n, r]) => `${n}（${r}）`).join('、')}
              </span>
              <span className="spacer" />
              {[...pendingRestart.keys()].map((n) => (
                <button
                  key={n}
                  type="button"
                  className="sm primary"
                  disabled={busyProfiles.has(n)}
                  onClick={() => handleServiceAction(n, 'restart')}
                >
                  重启 {n}
                </button>
              ))}
              <button type="button" className="sm" onClick={() => clearPendingRestart()}>
                忽略
              </button>
            </div>
          ) : null}

          <div className="studio-page-host" hidden={showWorkspace && !!activeProfile && canOpenFrame(activeProfile) && !!activePanelHref}>
            {!overview ? (
              <div className="skeleton">加载中…</div>
            ) : (
              <Suspense fallback={<RouteLoading />}>
              {route.kind === 'g' ? (
              route.page === 'models' ? (
                <ModelsPage
                  overview={overview}
                  catalog={catalog}
                  onToast={showToast}
                  onConfirm={askConfirm}
                  onMarkPendingRestart={markPendingRestart}
                  onReload={() => load(true)}
                />
              ) : route.page === 'plugins' ? (
                <PluginsPage
                  catalog={catalog}
                  onToast={showToast}
                  onConfirm={askConfirm}
                  onMarkPendingRestart={markPendingRestart}
                  onReload={() => load(true)}
                />
              ) : route.page === 'skills' ? (
                <SkillsPage onToast={showToast} onConfirm={askConfirm} />
              ) : route.page === 'mcps' ? (
                <McpsPage onToast={showToast} onConfirm={askConfirm} />
              ) : route.page === 'templates' ? (
                <TemplatesPage onToast={showToast} onConfirm={askConfirm} />
              ) : route.page === 'identity' ? (
                <IdentityPage
                  identities={identities}
                  overview={overview}
                  onToast={showToast}
                  onIdentityUpdated={handleIdentityUpdated}
                  onMarkPendingRestart={markPendingRestart}
                />
              ) : isExecutionPage(route.page) ? (
                <ExecutionHubPage
                  page={route.page}
                  onToast={showToast}
                  onConfirm={askConfirm}
                  onMarkPendingRestart={markPendingRestart}
                  onReloadOverview={() => void load(true)}
                  onRefreshDoctor={() => {
                    client
                      .doctor()
                      .then(setDoctor)
                      .catch(() => {})
                  }}
                />
              ) : route.page === 'server-settings' ? (
                <ServerSettingsPage onToast={showToast} />
              ) : route.page === 'doctor' || route.page === 'bootstrap' || route.page === 'updates' ? (
                <EnvPage
                  initialTab={route.page}
                  doctor={doctor}
                  platform={platform}
                  overview={overview}
                  catalog={catalog}
                  identities={identities}
                  updates={updates}
                  onDoctorLoaded={setDoctor}
                  onPlatformLoaded={setPlatform}
                  onIdentityLoaded={handleIdentityUpdated}
                  onUpdatesLoaded={setUpdates}
                  onRemoveProfile={handleRemoveProfile}
                  onToast={showToast}
                  onConfirm={askConfirm}
                />
              ) : route.page === 'faq' ? (
                <FaqPage onToast={showToast} />
              ) : route.page === 'new' ? (
                <NewProfilePage
                  overview={overview}
                  catalog={catalog}
                  identities={identities}
                  onToast={showToast}
                  onReload={() => load(true)}
                />
              ) : route.page === 'projects' ? (
                <ProjectsPage
                  overview={overview}
                  conflicts={conflicts}
                  resumeProject={tabs.resume}
                  busyProfiles={busyProfiles}
                  onServiceAction={handleServiceAction}
                  onRemoveProfile={handleRemoveProfile}
                />
              ) : route.page === 'project-monitor' ? (
                <ProjectMonitorPage profiles={overview.profiles} activity={activity} coverage={coverage} />
              ) : route.page === 'todos' ? (
                <TodoPage items={todos} coverage={coverage} />
              ) : (
                <OverviewPage overview={overview} activity={activity} items={todos} coverage={coverage} />
              )
            ) : !activeProfile ? (
              <section className="panel-unavailable">
                <div className="panel-unavailable-card">
                  <div className="panel-status-mark" aria-hidden="true">
                    <span className="panel-status-icon warn"><Icon name="folder" size={22} /></span>
                  </div>
                  <h2>找不到这个项目</h2>
                  <p className="panel-status-description">该项目可能已被删除、归档，或尚未加载完成。你可以刷新状态或返回项目列表。</p>
                  <div className="panel-status-actions">
                    <button type="button" className="panel-start-button" onClick={() => void load()}>
                      <Icon name="refresh" size={15} />刷新状态
                    </button>
                    <a className="btn panel-logs-button" href="#/g/projects">
                      <Icon name="folder" size={15} />返回全部项目
                    </a>
                  </div>
                </div>
              </section>
            ) : activeProfile.orphan ? (
              <section className="panel-unavailable">
                <div className="panel-unavailable-card">
                  <div className="panel-status-mark" aria-hidden="true">
                    <span className="panel-status-icon warn"><Icon name="folder" size={22} /></span>
                  </div>
                  <h2>项目记录不完整</h2>
                  <p className="panel-status-description">该项目的目录或配置存在残留，无法正常打开。请在项目列表中检查并清理残留记录。</p>
                  <div className="panel-status-actions">
                    <a className="btn panel-start-button" href="#/g/projects">
                      <Icon name="folder" size={15} />返回全部项目
                    </a>
                  </div>
                </div>
              </section>
            ) : showWorkspace ? (
              !canOpenFrame(activeProfile) ? (
                <PanelUnavailable
                  profile={activeProfile}
                  busy={activeBusy}
                  onStart={() => void handleServiceAction(activeProfile.name, 'start')}
                  onRefresh={() => void load(true)}
                  onViewLogs={() =>
                    navigate(['#/p/', encodeURIComponent(activeProfile.name), '/logs'].join(''))
                  }
                />
              ) : activePanelHref ? null : (
                <section className="panel-unavailable">
                  <div className="panel-unavailable-card">
                    <div className="panel-status-mark" aria-hidden="true">
                      <span className="panel-status-icon warn"><Icon name="panel" size={22} /></span>
                    </div>
                    <h2>无法连接运行面板</h2>
                    <p className="panel-status-description">未能获取可用的面板地址，请检查项目服务状态、反代配置或登录凭据后重试。</p>
                    <div className="panel-status-actions">
                      <button type="button" className="panel-start-button" onClick={() => void load()}>
                        <Icon name="refresh" size={15} />刷新状态
                      </button>
                      <a className="btn panel-logs-button" href={projectHref(activeProfile.name, 'health')}>
                        <Icon name="doctor" size={15} />运行诊断
                      </a>
                      <a className="btn panel-logs-button" href={projectHref(activeProfile.name, 'logs')}>
                        <Icon name="logs" size={15} />查看日志
                      </a>
                    </div>
                  </div>
                </section>
              )
            ) : route.page === 'logs' ? (
              <ProfileLogsPage key={activeProfile.name} profileName={activeProfile.name} onToast={showToast} />
            ) : route.page === 'source' || route.page === 'config' ? (
              <ProfileConfigPage
                key={activeProfile.name}
                profile={activeProfile}
                onRestarted={clearPendingRestart}
                onSyncPlugins={handleSyncPlugins}
                readyRevision={readyRevision[activeProfile.name] ?? 0}
                overview={overview}
                catalog={catalog}
                identities={identities}
                sectionId={route.page === 'source' ? 'messages' : route.tail}
                onToast={showToast}
                onReload={() => load(true)}
                onSetBusy={setProfileBusy}
                onMarkPendingRestart={markPendingRestart}
              />
            ) : (
              <ProfileOverviewPage
                diagnostics={route.page === 'health'}
                activity={activity.get(activeProfile.name)}
                profile={activeProfile}
                busy={activeBusy}
                onServiceAction={handleServiceAction}
              />
            )}
              </Suspense>
            )}
          </div>
        </div>
        {activeProfile && !activeProfile.orphan && !isPanel && <ProjectDock key={activeProfile.name} profile={activeProfile} onToast={showToast} />}
      </main>

      <div className={`toast${toastState.show ? ' show' : ''}${toastState.err ? ' err' : ''}`}>
        {toastState.msg}
      </div>
      <DialogModal dialog={dialog} onClose={closeDialog} />
    </div>
  )
}
