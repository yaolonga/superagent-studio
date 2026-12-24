import type { SourceId } from '@shared/sources'
import type {
  CatalogResponse,
  DoctorResponse,
  FeishuChat,
  IdentityResponse,
  OverviewResponse,
  ProfileDetailResponse,
  ProfileSourceSaveResponse,
  ProfileSummary,
} from '@shared/types'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { client } from '../api/client'
import { projectHref } from '../app/navigation'
import { Dropdown, type DropdownOption } from '../components/Dropdown'
import { Icon } from '../components/Icons'
import { ProfileEnvironmentSettings } from '../components/profile-config/ProfileEnvironmentSettings'
import { ProfileAgentDefaults } from '../components/profile-config/ProfileAgentDefaults'
import { RepositoryMigrationPanel } from '../components/RepositoryMigrationPanel'
import { ProfileReleaseWorkflow } from '../components/release/ProfileReleaseWorkflow'
import {
  PROFILE_SOURCE_BY_ID,
  PROFILE_SOURCE_STRATEGIES,
  type ProfileSourceState,
} from '../sources/strategies'

const configSections = [
  ['basic','基本信息'], ['repository','代码库'], ['messages','消息来源'], ['models','模型'],
  ['execution','执行默认值'], ['environment','环境与资源'], ['release','发布流程'], ['policy','状态与策略'],
] as const

function withCurrentIdentity(options: DropdownOption[], value: string, defaultLabel: string): DropdownOption[] {
  if (options.some((item) => item.value === value)) return options
  const label = value === 'default' ? defaultLabel : value
  return [{ value, label, sub: options.length ? '未匹配' : undefined }, ...options]
}

/** Defer resource requests until the first visit, then keep unsaved forms mounted. */
function ConfigGroup({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active)
  useEffect(() => { if (active) setVisited(true) }, [active])
  return active || visited ? <div hidden={!active}>{children}</div> : null
}

interface ProfileConfigPageProps {
  profile: ProfileSummary
  overview: OverviewResponse | null
  catalog: CatalogResponse | null
  identities: IdentityResponse | null
  sectionId?: string
  onToast: (msg: string, err?: boolean) => void
  onReload: () => Promise<void>
  onSetBusy: (name: string, label: string | null) => void
  onMarkPendingRestart: (names: string[], reason: string) => void
  onRestarted: (name: string) => void
  onSyncPlugins: (name: string) => void
  readyRevision: number
}

export function ProfileConfigPage({
  profile,
  overview,
  catalog,
  identities,
  sectionId,
  onToast,
  onReload,
  onSetBusy,
  onMarkPendingRestart,
  onRestarted,
  onSyncPlugins,
  readyRevision,
}: ProfileConfigPageProps) {
  const section = configSections.find(([id]) => sectionId === id)?.[0] ?? 'basic'
  const selectedTab = useRef<HTMLButtonElement>(null)
  useEffect(() => { selectedTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [section])
  const [alias, setAlias] = useState(profile.alias ?? '')
  const [repo, setRepo] = useState(profile.repository?.repo ?? '')
  const [repositoryProvider, setRepositoryProvider] = useState<'github' | 'gitea' | ''>(
    profile.repository?.provider ?? '',
  )
  const [repositoryBaseUrl, setRepositoryBaseUrl] = useState(profile.repository?.baseUrl ?? '')
  const [repositoryIdentityRef, setRepositoryIdentityRef] = useState(
    profile.repository?.identityRef || 'default',
  )
  const [allow, setAllow] = useState(profile.allow ?? '')
  const [sourceTab, setSourceTab] = useState<SourceId>(PROFILE_SOURCE_STRATEGIES[0].descriptor.id)
  const [sourceStates, setSourceStates] = useState<Record<string, ProfileSourceState>>(() =>
    Object.fromEntries(
      PROFILE_SOURCE_STRATEGIES.map((s) => [
        s.descriptor.id,
        s.defaultState(Boolean(profile.enabledSources?.[s.descriptor.id] ?? profile[s.descriptor.id])),
      ]),
    ),
  )

  const [chatsBySource, setChatsBySource] = useState<Record<string, FeishuChat[] | null>>({})
  const [chatErrBySource, setChatErrBySource] = useState<Record<string, string | null>>({})
  const [allowedUsersBySource, setAllowedUsersBySource] = useState<
    Record<string, { id: string; name: string }[]>
  >({})
  const [selectedAllowedBySource, setSelectedAllowedBySource] = useState<Record<string, string[]>>({})
  const [detail, setDetail] = useState<ProfileDetailResponse | null>(null)
  const [giteaCapability, setGiteaCapability] = useState<any>(null)
  const [sourceRevisions, setSourceRevisions] = useState<Record<string, number>>({})
  const pendingSourceRefresh = useRef<string | null>(null)
  const [policyRevision, setPolicyRevision] = useState<number | undefined>(undefined)
  const [profileDoctor, setProfileDoctor] = useState<DoctorResponse | null>(null)

  const [modelMode, setModelMode] = useState<'inherit' | 'custom'>(
    profile.model?.provider ? 'custom' : 'inherit',
  )
  const [modelProvider, setModelProvider] = useState(profile.model?.provider ?? '')
  const [modelName, setModelName] = useState(profile.model?.model ?? '')
  const [busyBtn, setBusyBtn] = useState<string | null>(null)
  const [syncPicker, setSyncPicker] = useState<{ all: boolean; selected: Set<string> } | null>(null)
  const [releaseRefreshKey, setReleaseRefreshKey] = useState(0)

  const providers = catalog?.providers?.providers ?? []
  const shared = catalog?.providers?.default ?? overview?.models
  const selectedProvider = providers.find((p) => p.name === modelProvider)
  const initialRepository = profile.repository
  const normalizeSite = (value: string) => value.trim().replace(/\/+$/, '').toLowerCase()
  const repositoryHasSubpath = (() => {
    try {
      return new URL(repositoryBaseUrl).pathname !== '/'
    } catch {
      return false
    }
  })()
  const repositoryChanged = Boolean(
    initialRepository?.repo &&
      (initialRepository.provider !== repositoryProvider ||
        normalizeSite(initialRepository.baseUrl) !== normalizeSite(repositoryBaseUrl) ||
        initialRepository.repo.toLowerCase() !== repo.trim().toLowerCase()),
  )

  const loadData = async (savedSource?: { id: SourceId; enabled: boolean }) => {
    try {
      const [src, det, capability] = await Promise.all([
        client.profileSource(profile.name),
        client.profileDetail(profile.name).catch(() => null),
        client.profileRepositoryCapabilities(profile.name, 'gitea').catch(() => null),
      ])
      if (det) setDetail(det)
      setGiteaCapability(capability)
      const proj = src.project ?? {}
      setAlias(proj.alias ?? profile.alias ?? '')
      setRepo(proj.repository?.repo ?? '')
      setRepositoryProvider(proj.repository?.provider ?? '')
      setRepositoryBaseUrl(proj.repository?.baseUrl ?? '')
      setRepositoryIdentityRef(proj.repository?.identityRef ?? 'default')
      setAllow(proj.allow ?? '')
      const nextStates: Record<string, ProfileSourceState> = {}
      for (const strategy of PROFILE_SOURCE_STRATEGIES) {
        const id = strategy.descriptor.id
        const enabledOnProfile = savedSource?.id === id
          ? savedSource.enabled
          : Boolean(profile.enabledSources?.[id] ?? profile[id])
        nextStates[id] = strategy.fromSourceData(proj, det, enabledOnProfile)
      }
      setSourceStates(nextStates)
      const nextSelected: Record<string, string[]> = {}
      const policySources = det?.settings?.blocks?.policy?.value?.sources ?? {}
      for (const strategy of PROFILE_SOURCE_STRATEGIES) {
        if (!strategy.supportsAllowedPicker) continue
        const id = strategy.descriptor.id
        const list = Array.isArray(policySources[id]?.allowed) ? policySources[id].allowed : []
        nextSelected[id] = list.map((u: any) => String(u.id ?? '')).filter(Boolean)
      }
      setSelectedAllowedBySource(nextSelected)
      const entries = Array.isArray((det as any)?.settings?.sources) ? (det as any).settings.sources : []
      setSourceRevisions(Object.fromEntries(entries.map((entry: any) => [entry.id, Number(entry.revision)])))
      setPolicyRevision(
        Number.isInteger(Number(det?.settings?.blocks?.policy?.revision))
          ? Number(det?.settings?.blocks?.policy?.revision)
          : undefined,
      )
    } catch {
      /* ignore when stopped */
    }
  }

  const loadChatsFor = async (
    sourceId: SourceId,
    fetcher: (identityRef?: string) => Promise<{ ok: boolean; chats: FeishuChat[]; error?: string }>,
    identityRef?: string,
  ) => {
    try {
      const res = await fetcher(identityRef)
      setChatsBySource((prev) => ({ ...prev, [sourceId]: res.ok ? res.chats : [] }))
      setChatErrBySource((prev) => ({
        ...prev,
        [sourceId]: res.ok ? res.error || null : res.error || '读取群列表失败',
      }))
    } catch (error: any) {
      setChatsBySource((prev) => ({ ...prev, [sourceId]: [] }))
      setChatErrBySource((prev) => ({ ...prev, [sourceId]: error.message }))
    }
  }

  const loadAllowedFor = async (
    sourceId: SourceId,
    fetcher: () => Promise<{ ok: boolean; users: { id: string; name: string }[] }>,
  ) => {
    try {
      const res = await fetcher()
      if (res.ok) setAllowedUsersBySource((prev) => ({ ...prev, [sourceId]: res.users }))
    } catch {
      /* optional */
    }
  }

  const loadAllChats = () => {
    for (const s of PROFILE_SOURCE_STRATEGIES) {
      if (s.supportsChatPicker && s.fetchChats) {
        const ref = sourceStates[s.descriptor.id]?.identityRef || 'default'
        loadChatsFor(s.descriptor.id, s.fetchChats, ref)
      }
      if (s.supportsAllowedPicker && s.fetchAllowedUsers) {
        loadAllowedFor(s.descriptor.id, s.fetchAllowedUsers)
      }
    }
  }

  useEffect(() => {
    pendingSourceRefresh.current = null
    loadData()
    loadAllChats()
  }, [profile.name])

  useEffect(() => {
    // 只在来源保存后单独重试服务成功时重读配置和版本，普通服务操作不重置编辑中的表单。
    if (pendingSourceRefresh.current !== profile.name) return
    pendingSourceRefresh.current = null
    loadData()
  }, [readyRevision])

  const saveAlias = async () => {
    setBusyBtn('alias')
    try {
      await client.saveProfileAlias(profile.name, alias.trim())
      onToast(alias.trim() ? `别名已更新为「${alias.trim()}」` : '已清除别名')
      await onReload()
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusyBtn(null)
    }
  }

  const finishSourceSave = async (
    label: string,
    result: ProfileSourceSaveResponse,
    savedSource?: { id: SourceId; enabled: boolean },
  ) => {
    if (result.pendingRestart) {
      pendingSourceRefresh.current = profile.name
      const message = `${label}来源配置已保存，${result.warning || '需重启服务'}`
      onMarkPendingRestart([profile.name], message)
      onToast(`${message}，可点击上方的“重启 ${profile.name}”重试`, true)
    } else {
      pendingSourceRefresh.current = null
      if (result.restarted) onRestarted(profile.name)
      const action = result.disabled ? '已关闭' : '已保存'
      onToast(`${label}来源${action}${result.restarted ? '，服务已重启' : ''}`)
      await loadData(savedSource)
    }
    await onReload()
  }

  const saveRepository = async () => {
    if (!repositoryProvider) return
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.trim())) {
      onToast('仓库要写成 owner/name', true)
      return
    }
    if (
      repositoryProvider === 'gitea' &&
      (!giteaCapability?.supported || (repositoryHasSubpath && !giteaCapability.subpathSupported))
    ) {
      onToast(giteaCapability?.detail ?? '正在检查插件能力，请稍后重试', true)
      return
    }
    if (repositoryChanged) {
      onToast(
        '仓库平台、站点或仓库发生变化。请通过新建项目建立独立运行环境，避免迁移旧工作区与会话历史。',
        true,
      )
      return
    }
    setBusyBtn('repository')
    onSetBusy(profile.name, '保存并重启中…')
    try {
      const currentEntry = (detail?.settings?.sources ?? []).find((source: any) => source.id === 'github')
      const currentConfig = currentEntry?.value?.config ?? {}
      const activeGhIdentityRef = repositoryIdentityRef || 'default'
      const ghIdentity = (identities?.githubList ?? []).find((item) => item.id === activeGhIdentityRef)
      const nextConfig = {
        ...currentConfig,
        repository: repo.trim(),
        provider: repositoryProvider,
        baseUrl: repositoryBaseUrl.trim(),
        cli:
          repositoryProvider === 'github'
            ? ghIdentity?.cliPath || currentConfig.cli || `${overview?.runtime ?? ''}/bin/gh-agent`
            : '',
      }
      const result = await client.saveProfileSource(profile.name, {
        id: 'github',
        revision: sourceRevisions.github,
        value: {
          enabled: true,
          config: nextConfig,
        },
        meta: {
          allow: allow.trim(),
          repository: { identityRef: repositoryIdentityRef || null },
        },
      })
      await finishSourceSave(repositoryProvider === 'github' ? 'GitHub' : 'Gitea', result)
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      onSetBusy(profile.name, null)
      setBusyBtn(null)
    }
  }

  const activeStrategy = PROFILE_SOURCE_BY_ID[sourceTab] ?? PROFILE_SOURCE_STRATEGIES[0]
  const activeSourceState = sourceStates[activeStrategy.descriptor.id] ?? activeStrategy.defaultState(false)
  const githubOptions = withCurrentIdentity(
    (identities?.githubList ?? []).map((item) => ({
      value: item.id,
      label: item.label,
      sub: item.login ? '@' + item.login : item.loggedIn ? '已登录' : '未登录',
    })),
    repositoryIdentityRef,
    '默认 GitHub 机器人',
  )
  const sourceIdentityRef = activeSourceState.identityRef || 'default'
  const sourceIdentities = activeStrategy.descriptor.id === 'feishu' ? identities?.feishuList : identities?.dingtalkList
  const sourceOptions = withCurrentIdentity(
    (sourceIdentities ?? []).map((item) => ({
      value: item.id,
      label: item.label,
      sub: ('appId' in item ? item.appId : item.clientId) || '未配置',
    })),
    sourceIdentityRef,
    '默认' + activeStrategy.descriptor.label + '机器人',
  )

  const patchActiveSource = (patch: Partial<ProfileSourceState>) => {
    const id = activeStrategy.descriptor.id
    setSourceStates((prev) => ({
      ...prev,
      [id]: (() => {
        const current = prev[id] ?? activeStrategy.defaultState(false)
        const next = { ...current, ...patch }
        if (patch.chats) return next
        const activeId = String(patch.chatId ?? current.chatId).trim()
        const chats = [...current.chats]
        const currentIndex = chats.findIndex((chat) => chat.chatId === current.chatId.trim())
        if (!activeId) {
          if (currentIndex >= 0) chats.splice(currentIndex, 1)
          next.chats = chats
          next.chatId = ''
          next.chatName = ''
          return next
        }
        const activeChat = {
          ...(currentIndex >= 0 ? chats[currentIndex] : {}),
          chatId: activeId,
          name: String(patch.chatName ?? current.chatName).trim(),
          listen: String(patch.listen ?? current.listen),
        }
        if (currentIndex >= 0) chats[currentIndex] = activeChat
        else if (!chats.some((chat) => chat.chatId === activeId)) chats.push(activeChat)
        next.chats = chats
        return next
      })(),
    }))
  }

  const saveActiveSource = async () => {
    const strategy = activeStrategy
    const state = activeSourceState
    const err = strategy.validate(state)
    if (err) {
      onToast(err, true)
      return
    }
    const { extraPayload, config } = strategy.buildSaveArgs(state, overview?.runtime)
    const id = strategy.descriptor.id
    const label = strategy.descriptor.label
    setBusyBtn(`src:${id}`)
    onSetBusy(profile.name, state.enabled ? '保存并重启中…' : `关闭${label}中…`)
    try {
      const result = await client.saveProfileSource(profile.name, {
        id,
        revision: sourceRevisions[id],
        ...(strategy.supportsSyncChat ? { policyRevision } : {}),
        enabledRow: state.enabled,
        ...(extraPayload ?? {}),
        value: { enabled: true, config },
      })
      await finishSourceSave(label, result, { id, enabled: state.enabled })
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      onSetBusy(profile.name, null)
      setBusyBtn(null)
    }
  }

  const saveModel = async () => {
    if (modelMode === 'custom' && (!modelProvider || !modelName.trim())) {
      onToast('单独指定模型时，provider 和 model 都要填', true)
      return
    }
    setBusyBtn('model')
    try {
      await client.saveProfileModel(
        profile.name,
        modelMode === 'custom' ? modelProvider : '',
        modelMode === 'custom' ? modelName.trim() : '',
      )
      onMarkPendingRestart([profile.name], '模型配置已修改')
      onToast('模型配置已保存，重启服务后生效')
      await onReload()
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusyBtn(null)
    }
  }

  const requiredProvider = profile.model?.provider ?? shared?.provider ?? null

  const openSyncPicker = () => {
    const current = profile.providers
    const all = !Array.isArray(current)
    const selected = new Set(all ? providers.map((p) => p.name) : current)
    if (requiredProvider) selected.add(requiredProvider)
    setSyncPicker({ all, selected })
  }

  const syncProfileModels = async () => {
    if (!syncPicker) return
    const chosen = syncPicker.all
      ? null
      : providers.map((p) => p.name).filter((name) => syncPicker.selected.has(name))
    setSyncPicker(null)
    setBusyBtn('model-sync')
    onSetBusy(profile.name, '同步模型与 provider 中…')
    try {
      await client.syncModels(profile.name, chosen)
      onToast(
        chosen
          ? `${profile.name} 已同步 ${chosen.length} 个公共 provider：${chosen.join('、') || '无'}`
          : `${profile.name} 已同步全部公共 provider`,
      )
      await loadData()
      await onReload()
    } catch (error: any) {
      onToast(`同步失败：${error.message}`, true)
    } finally {
      onSetBusy(profile.name, null)
      setBusyBtn(null)
    }
  }

  const runProfileCheck = async () => {
    setBusyBtn('check')
    try {
      setProfileDoctor(await client.profileDoctor(profile.name))
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusyBtn(null)
    }
  }

  const renderChatControl = (
    sourceId: SourceId,
    emptyHint: string | undefined,
    value: string,
    onChange: (v: string) => void,
    allowEmpty: boolean,
  ) => {
    const list = chatsBySource[sourceId]
    const err = chatErrBySource[sourceId]
    if (list && list.length) {
      const options = list.map((c) => ({
        value: c.chatId,
        label: c.name || c.chatId,
        sub: c.chatId.slice(0, 14),
      }))
      if (allowEmpty) options.unshift({ value: '', label: '不同步', sub: '' })
      return (
        <Dropdown
          aria-label={allowEmpty ? '名单同步群' : '机器人已加入的群'}
          searchable={list.length > 8}
          value={value}
          options={options}
          placeholder={allowEmpty ? '不同步' : '选择机器人已加入的群'}
          onChange={(nextId) => {
            onChange(nextId)
            if (!allowEmpty) {
              const matched = list.find((c) => c.chatId === nextId)
              if (matched) {
                patchActiveSource({ chatId: nextId, chatName: matched.name })
              }
            }
          }}
        />
      )
    }
    return (
      <>
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={err ? emptyHint || '读不到群列表，可手动填写' : '正在读取群列表…'}
        />
        {err ? <div className="hint">{err}</div> : null}
      </>
    )
  }

  const states: any[] = detail?.sources
    ? Array.isArray(detail.sources)
      ? detail.sources
      : (detail.sources.sources ?? [])
    : []
  const blocks = detail?.settings?.blocks ?? {}

  return (
    <section className="studio-config">
      <p className="studio-config-note">
        此处维护 Studio 侧的项目档案、代码库、模型、资源挂载与发布流程；运行时的来源策略、执行路由和提示词请在左侧「运行时设置」分组修改。
      </p>
      <nav className="studio-segments" aria-label="项目配置分类">
        {configSections.map(([id, title]) => (
          <button type="button" aria-pressed={section === id} key={id} ref={section === id ? selectedTab : undefined}
            onClick={() => { location.hash = projectHref(profile.name, 'config', id === 'basic' ? undefined : id) }}>
            {title}
          </button>
        ))}
      </nav>
      <div className="card" hidden={section !== 'basic'}>
        <h2>基本信息</h2>
        <div className="row">
          <input
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            placeholder={`设置显示别名（支持中文，留空则显示 ${profile.name}）`}
            style={{ flex: 1, minWidth: 220 }}
          />
          <button type="button" className="primary" disabled={busyBtn === 'alias'} onClick={saveAlias}>
            {busyBtn === 'alias' ? '处理中…' : '保存别名'}
          </button>
        </div>
      </div>
      {section === 'repository' && repositoryChanged && repositoryProvider ? (
        <RepositoryMigrationPanel
          profile={profile}
          provider={repositoryProvider}
          baseUrl={repositoryBaseUrl.trim()}
          repo={repo.trim()}
          branch={profile.repository?.branch ?? 'HEAD'}
          identities={identities}
          onToast={onToast}
          onReload={onReload}
          onSetBusy={onSetBusy}
        />
      ) : null}

      <div className="card" hidden={section !== 'repository'}>
        <h2>代码库来源</h2>
        {profile.repository?.repo && (
          <div className="hint" style={{ marginBottom: 10 }}>
            更换平台、站点或仓库时，请新建项目。该项目的仓库身份保持为 {profile.repository.provider} ·{' '}
            {profile.repository.baseUrl} · {profile.repository.repo}。
          </div>
        )}
        <p className="muted" style={{ margin: '0 0 14px' }}>
          仓库没配置好时，这个项目不会工作——服务会停在 setup 阶段，工单不会产生。
        </p>
        <div className="form-2col">
          <div className="field">
            <label>平台</label>
            <div className="seg">
              <button
                type="button"
                className={repositoryProvider === 'github' ? 'active' : ''}
                onClick={() => {
                  setRepositoryProvider('github')
                  setRepositoryBaseUrl('https://github.com')
                }}
              >
                GitHub
              </button>
              <button
                type="button"
                className={repositoryProvider === 'gitea' ? 'active' : ''}
                disabled={giteaCapability?.supported !== true}
                title={giteaCapability?.detail ?? '正在检查插件能力'}
                onClick={() => {
                  setRepositoryProvider('gitea')
                  const giteaList = (identities?.repositories ?? []).filter(
                    (item) => item.provider === 'gitea' && item.configured,
                  )
                  const matched =
                    giteaList.find(
                      (item) => normalizeSite(item.baseUrl) === normalizeSite(repositoryBaseUrl),
                    ) ?? giteaList[0]
                  if (matched) {
                    setRepositoryBaseUrl(matched.baseUrl)
                    setRepositoryIdentityRef(matched.id)
                  } else if (!repositoryBaseUrl || repositoryBaseUrl === 'https://github.com') {
                    setRepositoryBaseUrl('https://gitea.com')
                  }
                }}
              >
                Gitea
              </button>
            </div>
          </div>
          <div className="field">
            <label>仓库 owner/name</label>
            <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repo" />
          </div>
          <div className="field">
            <label>允许名单（账号）</label>
            <input value={allow} onChange={(e) => setAllow(e.target.value)} placeholder="github-username" />
          </div>
          <div className="field">
            <label htmlFor="project-repository-identity">
              {!repositoryProvider ? '代码库身份' : repositoryProvider === 'github' ? 'GitHub 机器人身份' : 'Gitea 身份'}
            </label>
            {!repositoryProvider ? (
              <span className="muted">请先选择代码库平台</span>
            ) : repositoryProvider === 'github' ? (
              <Dropdown
                id="project-repository-identity"
                value={repositoryIdentityRef}
                searchable={githubOptions.length > 8}
                options={githubOptions}
                onChange={setRepositoryIdentityRef}
              />
            ) : (
              (() => {
                const giteaList = (identities?.repositories ?? []).filter(
                  (item) => item.provider === 'gitea' && item.configured,
                )
                const matched =
                  giteaList.find((item) => item.id === repositoryIdentityRef) ??
                  giteaList.find((item) => normalizeSite(item.baseUrl) === normalizeSite(repositoryBaseUrl))
                return (
                  <Dropdown
                    id="project-repository-identity"
                    value={matched?.id ?? repositoryBaseUrl}
                    searchable={giteaList.length > 8}
                    placeholder={giteaList.length ? '请选择已配置的 Gitea 身份' : '请先在「机器人身份」页配置 Gitea'}
                    options={[
                      ...(!matched && repositoryBaseUrl
                        ? [{ value: repositoryBaseUrl, label: repositoryBaseUrl, sub: '当前未匹配到已配置凭据' }]
                        : []),
                      ...giteaList.map((item) => ({
                        value: item.id,
                        label: item.baseUrl,
                        sub: item.login ? '@' + item.login : item.id,
                      })),
                    ]}
                    onChange={(value) => {
                      const picked = giteaList.find((item) => item.id === value)
                      if (picked) {
                        setRepositoryBaseUrl(picked.baseUrl)
                        setRepositoryIdentityRef(picked.id)
                      }
                    }}
                  />
                )
              })()
            )}
          </div>
        </div>
        {repositoryProvider === 'gitea' && giteaCapability && !giteaCapability.supported ? (
          <div className="banner warn" style={{ marginTop: 10 }}>
            {giteaCapability.detail}
          </div>
        ) : null}
        {repositoryProvider === 'gitea' &&
        giteaCapability?.supported &&
        repositoryHasSubpath &&
        !giteaCapability.subpathSupported ? (
          <div className="banner warn" style={{ marginTop: 10 }}>
            {giteaCapability.detail}
          </div>
        ) : null}
        <div className="row" style={{ marginTop: 14 }}>
          <button
            type="button"
            className="primary"
            disabled={
              !repositoryProvider || busyBtn === 'repository' ||
              (repositoryProvider === 'gitea' &&
                (!giteaCapability?.supported || (repositoryHasSubpath && !giteaCapability.subpathSupported)))
            }
            onClick={saveRepository}
          >
            {busyBtn === 'repository' ? '处理中…' : '保存并重启'}
          </button>
        </div>
      </div>

      <div className="card" hidden={section !== 'messages'}>
        <h2>消息来源（可选）</h2>
        <div className="tabs">
          {PROFILE_SOURCE_STRATEGIES.map((s) => {
            const id = s.descriptor.id
            const enabled = sourceStates[id]?.enabled ?? false
            return (
              <button
                key={id}
                type="button"
                className={sourceTab === id ? 'active' : ''}
                onClick={() => setSourceTab(id)}
              >
                {s.descriptor.label}
                <span className={`tag ${enabled ? 'ok' : ''}`} style={{ marginLeft: 6 }}>
                  {enabled ? '已开启' : '未开启'}
                </span>
              </button>
            )
          })}
        </div>

        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, marginBottom: 12 }}>
          <input
            type="checkbox"
            checked={activeSourceState.enabled}
            onChange={(e) => patchActiveSource({ enabled: e.target.checked })}
            style={{ width: 'auto' }}
          />
          启用{activeStrategy.descriptor.label}来源
          <span className="muted" style={{ fontSize: 11.5 }}>
            {activeStrategy.overlayHint}
          </span>
        </label>

        {!activeSourceState.enabled ? (
          <div className="hint" style={{ marginBottom: 10 }}>
            当前未勾选「启用{activeStrategy.descriptor.label}
            来源」；勾选后才可配置并保存生效（未勾选时点保存会关闭该来源）。
          </div>
        ) : null}

        <fieldset
          disabled={!activeSourceState.enabled}
          style={{
            border: 0,
            padding: 0,
            margin: 0,
            minWidth: 0,
            opacity: activeSourceState.enabled ? 1 : 0.55,
          }}
        >
          <div className="form-2col">
            {activeStrategy.descriptor.id === 'feishu' || activeStrategy.descriptor.id === 'dingtalk' ? (
              <div className="field">
                <label htmlFor="project-source-identity">{activeStrategy.descriptor.label}机器人身份</label>
                <Dropdown
                  id="project-source-identity"
                  value={sourceIdentityRef}
                  options={sourceOptions}
                  searchable={sourceOptions.length > 8}
                  onChange={(nextRef) => {
                    patchActiveSource({ identityRef: nextRef })
                    const id = activeStrategy.descriptor.id
                    if (activeStrategy.supportsChatPicker && activeStrategy.fetchChats) {
                      setChatsBySource((prev) => ({ ...prev, [id]: null }))
                      loadChatsFor(id, activeStrategy.fetchChats, nextRef)
                    }
                  }}
                />
              </div>
            ) : null}
            <div className="field">
              <label htmlFor="project-source-listen">接收方式</label>
              <Dropdown
                id="project-source-listen"
                value={activeSourceState.listen}
                options={[
                  { value: 'mentions', label: '仅 @' },
                  { value: 'all', label: '全部消息' },
                ]}
                onChange={(v) => patchActiveSource({ listen: v })}
              />
            </div>
            <div className="field">
              <label>{activeStrategy.chatIdLabel}</label>
              {activeStrategy.supportsChatPicker ? (
                <div className="row" style={{ gap: 6 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {renderChatControl(
                      activeStrategy.descriptor.id,
                      activeStrategy.chatEmptyHint,
                      activeSourceState.chatId,
                      (v) => patchActiveSource({ chatId: v }),
                      false,
                    )}
                  </div>
                  {activeStrategy.discoverChat ? (
                    <button
                      type="button"
                      className="sm"
                      disabled={busyBtn === `discover:${activeStrategy.descriptor.id}`}
                      title="临时监听 45 秒，在钉钉群里 @机器人 即可自动获取群（不触发工单）"
                      onClick={async () => {
                        const id = activeStrategy.descriptor.id
                        setBusyBtn(`discover:${id}`)
                        onToast('请在钉钉目标群里 @机器人 发一条消息（最多等待 45 秒）…')
                        try {
                          const res = await activeStrategy.discoverChat!(
                            activeSourceState.identityRef || 'default',
                          )
                          if (res.ok && res.chat) {
                            patchActiveSource({
                              chatId: res.chat.chatId,
                              ...(activeSourceState.chatName.trim() ? {} : { chatName: res.chat.name }),
                            })
                            if (activeStrategy.fetchChats) {
                              await loadChatsFor(
                                id,
                                activeStrategy.fetchChats,
                                activeSourceState.identityRef || 'default',
                              )
                            }
                            if (activeStrategy.fetchAllowedUsers) {
                              await loadAllowedFor(id, activeStrategy.fetchAllowedUsers)
                            }
                            if (res.user?.id) {
                              setSelectedAllowedBySource((prev) => {
                                const cur = prev[id] ?? []
                                return cur.includes(res.user!.id)
                                  ? prev
                                  : { ...prev, [id]: [...cur, res.user!.id] }
                              })
                            }
                            onToast(
                              res.user
                                ? `已捕获群「${res.chat.name}」及成员「${res.user.name}」，请记得点下方保存`
                                : `已捕获群「${res.chat.name}」，请记得点下方保存`,
                            )
                          } else {
                            onToast(res.error || '未收到群 @ 消息', true)
                          }
                        } catch (error: any) {
                          onToast(error.message, true)
                        } finally {
                          setBusyBtn(null)
                        }
                      }}
                    >
                      {busyBtn === `discover:${activeStrategy.descriptor.id}` ? '监听中…' : '监听 @'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="icon-btn"
                    title="刷新群列表"
                    aria-label="刷新群列表"
                    onClick={async () => {
                      const id = activeStrategy.descriptor.id
                      setChatsBySource((prev) => ({ ...prev, [id]: null }))
                      setChatErrBySource((prev) => ({ ...prev, [id]: null }))
                      if (activeStrategy.fetchChats) {
                        await loadChatsFor(
                          id,
                          activeStrategy.fetchChats,
                          activeSourceState.identityRef || 'default',
                        )
                      }
                    }}
                  >
                    <Icon name="refresh" size={14} />
                  </button>
                </div>
              ) : (
                <input
                  value={activeSourceState.chatId}
                  onChange={(e) => patchActiveSource({ chatId: e.target.value })}
                  placeholder={activeStrategy.chatIdPlaceholder}
                />
              )}
            </div>
            <div className="field">
              <label>群名称（可选）</label>
              <input
                value={activeSourceState.chatName}
                onChange={(e) => patchActiveSource({ chatName: e.target.value })}
                placeholder="项目研发群"
              />
            </div>
            {activeSourceState.chats.length ? (
              <div className="field span-2">
                <label>已选群</label>
                <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  {activeSourceState.chats.map((chat) => (
                    <span className="tag" key={chat.chatId}>
                      <span title={chat.name || chat.chatId}>{chat.name || chat.chatId}</span>
                      <button
                        type="button"
                        className="icon-btn"
                        title={`移除 ${chat.name || chat.chatId}`}
                        aria-label={`移除 ${chat.name || chat.chatId}`}
                        onClick={() => {
                          const chats = activeSourceState.chats.filter((item) => item.chatId !== chat.chatId)
                          const active = chats[0]
                          patchActiveSource({
                            chats,
                            chatId: active?.chatId ?? '',
                            chatName: active?.name ?? '',
                            listen: active?.listen ?? 'mentions',
                          })
                        }}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            {activeStrategy.supportsSyncChat ? (
              <div className="field span-2">
                <label>名单从群同步（可选）</label>
                {renderChatControl(
                  activeStrategy.descriptor.id,
                  activeStrategy.chatEmptyHint,
                  activeSourceState.syncChat,
                  (v) => patchActiveSource({ syncChat: v }),
                  true,
                )}
                <div className="hint">设了就用该群成员作为“能发起工作的账号”，不用再手填名单。</div>
              </div>
            ) : null}
          </div>

          {activeStrategy.credentialHint ? (
            <div className="hint" style={{ marginTop: 8 }}>
              {activeStrategy.credentialHint}
            </div>
          ) : null}

          {activeStrategy.supportsAllowedPicker ? (
            <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--dsw-alias-border-l2)' }}>
              <div className="row" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                  允许发起工作的成员（通过监听 @ 自动收集，可选）
                </span>
                <span className="spacer" />
                <button
                  type="button"
                  className="sm"
                  disabled={busyBtn === `allowed:${activeStrategy.descriptor.id}`}
                  onClick={async () => {
                    const id = activeStrategy.descriptor.id
                    const selectedIds = selectedAllowedBySource[id] ?? []
                    const known = allowedUsersBySource[id] ?? []
                    const payload = selectedIds.map((uid) => {
                      const found = known.find((u) => u.id === uid)
                      return found ? { id: found.id, name: found.name } : { id: uid }
                    })
                    setBusyBtn(`allowed:${id}`)
                    try {
                      await client.saveSourceAllowed(profile.name, id, payload, policyRevision)
                      onToast(`已保存 ${payload.length} 位允许成员`)
                      await loadData()
                    } catch (error: any) {
                      onToast(error.message, true)
                    } finally {
                      setBusyBtn(null)
                    }
                  }}
                >
                  {busyBtn === `allowed:${activeStrategy.descriptor.id}` ? '保存中…' : '保存允许名单'}
                </button>
              </div>
              {(allowedUsersBySource[activeStrategy.descriptor.id] ?? []).length ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px' }}>
                  {(allowedUsersBySource[activeStrategy.descriptor.id] ?? []).map((u) => {
                    const id = activeStrategy.descriptor.id
                    const checked = (selectedAllowedBySource[id] ?? []).includes(u.id)
                    return (
                      <label
                        key={u.id}
                        style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5 }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          style={{ width: 'auto' }}
                          onChange={(e) => {
                            setSelectedAllowedBySource((prev) => {
                              const cur = prev[id] ?? []
                              const next = e.target.checked
                                ? [...new Set([...cur, u.id])]
                                : cur.filter((x) => x !== u.id)
                              return { ...prev, [id]: next }
                            })
                          }}
                        />
                        <span>{u.name}</span>
                        <span className="muted mono" style={{ fontSize: 11 }}>
                          {u.id.slice(0, 12)}
                        </span>
                      </label>
                    )
                  })}
                </div>
              ) : (
                <div className="hint">
                  暂无已记录成员；点上方「监听 @」并在群里 @机器人 后会自动收集发消息人。不填时群里 @
                  机器人均可直接触发。
                </div>
              )}
            </div>
          ) : null}

          {activeStrategy.supportsDirectMessages ? (
            <label
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'center',
                fontSize: 12.5,
                marginTop: 12,
                color: 'var(--dsw-alias-label-secondary)',
              }}
            >
              <input
                type="checkbox"
                checked={activeSourceState.directMessages}
                onChange={(e) => patchActiveSource({ directMessages: e.target.checked })}
                style={{ width: 'auto' }}
              />
              <span>接收机器人私聊消息</span>
            </label>
          ) : null}

          <label
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'flex-start',
              fontSize: 12.5,
              marginTop: activeStrategy.supportsDirectMessages ? 8 : 12,
              color: 'var(--dsw-alias-label-secondary)',
            }}
          >
            <input
              type="checkbox"
              checked={activeSourceState.allGroups}
              onChange={(e) => patchActiveSource({ allGroups: e.target.checked })}
              style={{ width: 'auto', marginTop: 2 }}
            />
            <span>{activeStrategy.allGroupsHint}</span>
          </label>
        </fieldset>

        <div className="row" style={{ marginTop: 14 }}>
          <button
            type="button"
            className="primary"
            disabled={busyBtn === `src:${activeStrategy.descriptor.id}`}
            onClick={saveActiveSource}
          >
            {busyBtn === `src:${activeStrategy.descriptor.id}`
              ? '处理中…'
              : `保存${activeStrategy.descriptor.label}配置`}
          </button>
        </div>
      </div>

      <ConfigGroup active={section === 'release'}>
        <ProfileReleaseWorkflow
          profileName={profile.name}
          developmentBranch={profile.repository?.branch}
          refreshKey={releaseRefreshKey}
          onToast={onToast}
        />
      </ConfigGroup>
      <ConfigGroup active={section === 'execution'}>
        <ProfileAgentDefaults name={profile.name} onToast={onToast} />
      </ConfigGroup>
      <ConfigGroup active={section === 'environment'}>
        <div className="studio-config-stack">
          <div className="card">
            <div className="card-head">
              <h2>公共插件同步</h2>
              <span className="spacer" />
              <button type="button" className="sm" onClick={() => onSyncPlugins(profile.name)}>
                <Icon name="plugins" size={14} />
                同步已下载插件
              </button>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              将公共插件库中已下载的插件同步到当前项目（当前已安装 {profile.plugins} 个依赖 / {profile.bundles} 个 bundle）。同步不会静默重启服务。
            </p>
          </div>
          <ProfileEnvironmentSettings
            profileName={profile.name}
            cloneDir={detail?.clone || undefined}
            onToast={onToast}
            onReload={onReload}
            onSetBusy={onSetBusy}
            onMarkPendingRestart={onMarkPendingRestart}
            onTemplateApplied={() => setReleaseRefreshKey((value) => value + 1)}
          />
        </div>
      </ConfigGroup>
      <div className="card" hidden={section !== 'models'}>
        <h2>模型设置</h2>
        <div className="row" style={{ marginBottom: 12 }}>
          <div className="seg">
            <button
              type="button"
              className={modelMode === 'inherit' ? 'active' : ''}
              onClick={() => setModelMode('inherit')}
            >
              继承公共默认
            </button>
            <button
              type="button"
              className={modelMode === 'custom' ? 'active' : ''}
              onClick={() => setModelMode('custom')}
            >
              单独指定
            </button>
          </div>
          <span className="muted">
            {modelMode === 'inherit'
              ? `将使用公共默认 ${shared?.provider ?? '—'} / ${shared?.model ?? '—'}`
              : '只覆盖这个项目的 machine.patch.yml'}
          </span>
        </div>
        {modelMode === 'custom' ? (
          <div className="form-grid" style={{ marginBottom: 12 }}>
            <div className="field">
              <label>模型提供商</label>
              <Dropdown
                aria-label="模型提供商"
                searchable={providers.length > 8}
                value={modelProvider}
                options={providers.map((p) => ({ value: p.name, label: p.displayName || p.name }))}
                placeholder="选择模型提供商"
                onChange={(v) => {
                  setModelProvider(v)
                  setModelName('')
                }}
              />
            </div>
            <div className="field">
              <label>模型</label>
              {selectedProvider?.models.length ? (
                <Dropdown
                  aria-label="模型"
                  searchable={selectedProvider.models.length > 8}
                  value={modelName}
                  options={selectedProvider.models.map((m) => ({ value: m, label: m }))}
                  placeholder="选择模型"
                  onChange={setModelName}
                />
              ) : (
                <input
                  value={modelName}
                  onChange={(e) => setModelName(e.target.value)}
                  placeholder={modelProvider ? '手动填写模型 ID' : '先选择 provider'}
                />
              )}
            </div>
          </div>
        ) : null}
        <div className="row">
          <button type="button" className="primary" disabled={busyBtn === 'model'} onClick={saveModel}>
            {busyBtn === 'model' ? '处理中…' : '保存模型'}
          </button>
          <button
            type="button"
            disabled={busyBtn === 'model-sync'}
            onClick={openSyncPicker}
            title="选择要同步到当前项目的公共 provider，并重启使其生效"
          >
            {busyBtn === 'model-sync' ? '同步中…' : '同步公共 provider'}
          </button>
          <span className="muted">保存后需重启服务生效</span>
        </div>
        <div className="hint" style={{ marginTop: 8 }}>
          已同步公共 provider：
          {Array.isArray(profile.providers) ? profile.providers.join('、') || '无' : '全部'}
        </div>
      </div>

      {syncPicker ? (
        <div className="modal open">
          <div className="modal-card">
            <div className="modal-head">
              <h2>同步公共 provider</h2>
              <span style={{ flex: 1 }} />
              <span className="muted" style={{ fontSize: 11.5 }}>
                已选 <b>{syncPicker.all ? providers.length : syncPicker.selected.size}</b> 个
              </span>
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => setSyncPicker(null)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="modal-body">
              <label className={`plugin-row${syncPicker.all ? ' picked' : ''}`}>
                <input
                  type="checkbox"
                  checked={syncPicker.all}
                  onChange={(e) => setSyncPicker({ ...syncPicker, all: e.target.checked })}
                />
                <span className="pname">全部同步</span>
                <span className="pver">以后新增的公共 provider 也会自动同步</span>
              </label>
              <div className="plugin-list">
                {providers.map((p) => {
                  const required = p.name === requiredProvider
                  const picked = syncPicker.all || required || syncPicker.selected.has(p.name)
                  return (
                    <label
                      key={p.name}
                      className={`plugin-row${picked ? ' picked' : ''}${syncPicker.all || required ? ' disabled' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={picked}
                        disabled={syncPicker.all || required}
                        onChange={(e) => {
                          const next = new Set(syncPicker.selected)
                          if (e.target.checked) next.add(p.name)
                          else next.delete(p.name)
                          setSyncPicker({ ...syncPicker, selected: next })
                        }}
                      />
                      <span className="pname">{p.displayName || p.name}</span>
                      <span className="pver">{required ? '当前使用中，必须同步' : p.name}</span>
                    </label>
                  )
                })}
              </div>
            </div>
            <div className="modal-foot">
              <span className="muted" style={{ flex: 1 }}>
                同步后会重启这个项目
              </span>
              <button type="button" onClick={() => setSyncPicker(null)}>
                取消
              </button>
              <button type="button" className="primary" onClick={syncProfileModels}>
                同步所选
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div className="card" hidden={section !== 'policy'}>
        <h2>来源状态与运行策略</h2>
        {states.length ? (
          <dl className="kv">
            {states.map((s) => (
              <div key={s.id} style={{ display: 'contents' }}>
                <dt>{s.id === 'github' ? repositoryProvider || '代码库' : s.id}</dt>
                <dd>{s.state ?? '—'}</dd>
              </div>
            ))}
            <dt>setup</dt>
            <dd>{detail?.state?.setup?.problem?.code ?? 'ok'}</dd>
          </dl>
        ) : (
          <span className="muted">读不到来源状态（服务可能没起来）</span>
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <button type="button" disabled={busyBtn === 'check'} onClick={runProfileCheck}>
            {busyBtn === 'check' ? '检查中…' : '检查这个项目'}
          </button>
          <a className="btn" href={projectHref(profile.name, 'health')}>
            打开运行诊断
          </a>
        </div>

        {profileDoctor ? (
          <div style={{ marginTop: 10 }}>
            <div className="row" style={{ margin: '10px 0' }}>
              <span className="tag ok">通过 {profileDoctor.summary.ok}</span>
              <span className="tag warn">注意 {profileDoctor.summary.warn}</span>
              <span className="tag fail">失败 {profileDoctor.summary.fail}</span>
            </div>
            {profileDoctor.checks.map((check) => (
              <div key={check.id} className={`check ${check.status}`}>
                <span className={`dot ${check.status}`} />
                <span className="title">{check.title}</span>
                <span className="detail">{check.detail}</span>
                {check.hint ? <span className="hint">{check.hint}</span> : null}
              </div>
            ))}
          </div>
        ) : null}

        <details style={{ marginTop: 14 }}>
          <summary className="muted" style={{ cursor: 'pointer', fontSize: 12.5 }}>
            展开运行状态与策略详情（只读）
          </summary>
          {detail ? (
            <div style={{ marginTop: 10 }}>
              <dl className="kv">
                <dt>负载</dt>
                <dd>
                  运行 {detail.state?.load?.running ?? 0} · 排队 {detail.state?.load?.queued ?? 0} · 上限{' '}
                  {detail.state?.load?.maxWorkers ?? '—'}
                </dd>
                <dt>评估</dt>
                <dd>
                  mode={blocks.eval?.value?.mode ?? '—'} · timeout={blocks.eval?.value?.timeoutSeconds ?? '—'}
                  s
                </dd>
                <dt>允许名单</dt>
                <dd>{JSON.stringify(blocks.policy?.value?.sources ?? {})}</dd>
              </dl>
              <pre style={{ marginTop: 10 }}>{JSON.stringify(blocks.executor?.value ?? {}, null, 2)}</pre>
            </div>
          ) : (
            <div className="muted" style={{ marginTop: 8 }}>
              暂无详情
            </div>
          )}
        </details>
      </div>
    </section>
  )
}
