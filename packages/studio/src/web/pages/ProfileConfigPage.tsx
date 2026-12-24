import { SOURCE_LIST } from '@shared/sources'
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
import { client, copyToClipboard } from '../api/client'
import { projectHref } from '../app/navigation'
import { Dropdown, type DropdownOption } from '../components/Dropdown'
import { Icon } from '../components/Icons'
import { SourceIcon } from '../components/SourceIcon'
import { ProfileEnvironmentSettings } from '../components/profile-config/ProfileEnvironmentSettings'
import { ProfileAgentDefaults } from '../components/profile-config/ProfileAgentDefaults'
import { RepositoryMigrationPanel } from '../components/RepositoryMigrationPanel'
import { ProfileReleaseWorkflow } from '../components/release/ProfileReleaseWorkflow'
import {
  type ImSourceId,
  PROFILE_SOURCE_BY_ID,
  PROFILE_SOURCE_STRATEGIES,
  type ProfileSourceState,
} from '../sources/strategies'
import { Status } from './OverviewPage'
import { normalizeDiagnosticSources, type DiagnosticSourceState } from './ProfileDiagnostics'

const CFG_SOURCE_STATE_META: Record<DiagnosticSourceState, { label: string; tone: 'good' | 'attention' | 'bad' | 'quiet' }> = {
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

function ConfigCopyButton({ value, label }: { value: string; label: string }) {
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
  const [sourceTab, setSourceTab] = useState<ImSourceId | 'studio'>('feishu')
  const [studioDraftEnabled, setStudioDraftEnabled] = useState<boolean>(Boolean(profile.enabledSources?.studio))
  const [sourceStates, setSourceStates] = useState<Record<string, ProfileSourceState>>(() =>
    Object.fromEntries(
      PROFILE_SOURCE_STRATEGIES.map((s) => [
        s.descriptor.id,
        s.defaultState(Boolean(
          profile.enabledSources?.[s.descriptor.id]
          ?? (s.descriptor.id === 'feishu' ? profile.feishu : s.descriptor.id === 'dingtalk' ? profile.dingtalk : false),
        )),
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
          : Boolean(
              profile.enabledSources?.[id]
              ?? (id === 'feishu' ? profile.feishu : id === 'dingtalk' ? profile.dingtalk : false),
            )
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

  const activeStrategy = PROFILE_SOURCE_BY_ID[sourceTab === 'studio' ? 'feishu' : sourceTab] ?? PROFILE_SOURCE_STRATEGIES[0]
  const activeSourceState = sourceStates[activeStrategy.descriptor.id] ?? activeStrategy.defaultState(false)
  const studioEntry = ((detail?.settings as any)?.sources ?? []).find((item: any) => item.id === 'studio')
  const studioOverlayEnabled = Boolean(profile.enabledSources?.studio)
  useEffect(() => {
    setStudioDraftEnabled(studioOverlayEnabled)
  }, [profile.name, studioOverlayEnabled])
  const studioInstalled = Boolean(studioEntry?.installed)
  const studioConfigured = Boolean(
    studioInstalled
    && studioEntry?.value?.enabled
    && studioEntry?.secrets?.ingestSecret
    && studioEntry?.secrets?.callbackToken,
  )
  const studioStatus = studioConfigured
    ? { label: '已就绪', tone: 'good' as const, detail: '双向独立密钥已配置，可直接接收全局助手确认后的任务交接。' }
    : studioInstalled
      ? { label: '待同步密钥', tone: 'attention' as const, detail: '插件已加载，点击「保存 Studio 助手配置」自动生成并下发双向密钥。' }
      : studioOverlayEnabled
        ? { label: '待重启生效', tone: 'attention' as const, detail: '已写入覆盖层，请重启本项目一次以加载 dsh-superagent-studio 插件。' }
        : { label: '未启用', tone: 'quiet' as const, detail: '默认关闭。启用并保存后会写入覆盖层并尝试同步双向密钥。' }
  const isProfileRunning = profile.health.state === 'ready' || profile.health.state === 'running' || profile.health.state === 'starting'

  const saveStudioSource = async () => {
    setBusyBtn('src:studio')
    try {
      const res = studioDraftEnabled
        ? await client.enableStudioSource(profile.name)
        : await client.disableStudioSource(profile.name)
      onToast(res.message, false)
      await onReload()
      await loadData()
    } catch (error: any) {
      onToast(error?.message ?? '保存 Studio 助手来源失败', true)
    } finally {
      setBusyBtn(null)
    }
  }

  const restartForStudioSource = async () => {
    setBusyBtn('restart:studio')
    onSetBusy(profile.name, '重启中…')
    try {
      const res = await client.profileService(profile.name, isProfileRunning ? 'restart' : 'start')
      if (!res.ok) throw new Error(res.error || res.output || '操作失败')
      onToast(isProfileRunning ? '项目已重启，正在加载 Studio 助手来源' : '项目已启动，正在加载 Studio 助手来源')
      onRestarted(profile.name)
      await onReload()
      await loadData()
    } catch (error: any) {
      onToast(error?.message ?? '重启项目失败', true)
    } finally {
      onSetBusy(profile.name, null)
      setBusyBtn(null)
    }
  }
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

  const liveSourceRows = normalizeDiagnosticSources(
    profile,
    Array.isArray(detail?.sources) ? detail.sources : null,
  )
  const enabledSourceBadges = SOURCE_LIST.filter(
    (item) => profile.enabledSources?.[item.id]
      ?? (item.id === 'feishu' ? profile.feishu : item.id === 'dingtalk' ? profile.dingtalk : false),
  )
  const syncedProviderList = Array.isArray(profile.providers) ? profile.providers : null
  const blocks = detail?.settings?.blocks ?? {}
  const activeSourceEnabled = activeSourceState.enabled

  return (
    <section className="studio-config studio-cfg-page">
      <div className="studio-cfg-top">
        <p className="studio-config-note">
          此处维护 Studio 侧的项目档案、代码库、模型、资源挂载与发布流程；运行时的来源策略、执行路由和提示词请在左侧「运行时设置」分组修改。
        </p>
        <nav className="studio-cfg-tabs" aria-label="项目配置分类">
          {configSections.map(([id, title]) => (
            <button
              type="button"
              aria-current={section === id ? 'page' : undefined}
              key={id}
              ref={section === id ? selectedTab : undefined}
              onClick={() => {
                location.hash = projectHref(profile.name, 'config', id === 'basic' ? undefined : id)
              }}
            >
              {title}
            </button>
          ))}
        </nav>
      </div>

      {/* 基本信息：编辑标识 + 完整档案与运行摘要 */}
      <div className="studio-cfg-basic-grid" hidden={section !== 'basic'}>
        <form
          className="studio-cfg-card"
          onSubmit={(event) => {
            event.preventDefault()
            void saveAlias()
          }}
        >
          <div className="studio-cfg-card-head">
            <div>
              <h2>项目标识</h2>
              <p>为项目设置易识别的中文别名，仅用于 Studio 展示，不会改动项目 ID 或目录路径。</p>
            </div>
          </div>
          <div className="studio-cfg-card-body">
            <div className="field">
              <label htmlFor="cfg-profile-alias">显示别名</label>
              <input
                id="cfg-profile-alias"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                placeholder={`支持中文，留空则显示 ${profile.name}`}
              />
              <span className="hint">项目 ID 固定为 <code>{profile.name}</code>，创建后不可变更。</span>
            </div>
          </div>
          <div className="studio-cfg-footer">
            <span className="muted">保存后立即更新侧栏、面包屑与项目列表。</span>
            <button type="submit" className="primary" disabled={busyBtn === 'alias'}>
              {busyBtn === 'alias' ? '保存中…' : '保存别名'}
            </button>
          </div>
        </form>

        <article className="studio-cfg-card">
          <div className="studio-cfg-card-head">
            <div>
              <h2>档案与运行摘要</h2>
              <p>当前项目的基础登记信息与实时状态概览。</p>
            </div>
            <Status profile={profile} />
          </div>
          <div className="studio-cfg-card-body">
            <dl className="studio-diag-kv studio-cfg-kv">
              <div className="studio-diag-kv-row">
                <dt>项目 ID</dt>
                <dd className="studio-diag-copy-row">
                  <span className="is-mono">{profile.name}</span>
                  <ConfigCopyButton value={profile.name} label="项目 ID" />
                </dd>
              </div>
              <div className="studio-diag-kv-row">
                <dt>服务端口</dt>
                <dd className="is-mono">{profile.port ?? '—'}</dd>
              </div>
              <div className="studio-diag-kv-row">
                <dt>代码仓库</dt>
                <dd>
                  {profile.repository ? (
                    <span className="studio-cfg-inline-chip">
                      <SourceIcon id={profile.repository.provider} size={14} fallback="repo" />
                      <span className="is-mono">{profile.repository.repo}</span>
                      {profile.repository.branch ? (
                        <span className="studio-diag-tag">{profile.repository.branch}</span>
                      ) : null}
                    </span>
                  ) : (
                    <span className="muted">尚未登记</span>
                  )}
                </dd>
              </div>
              <div className="studio-diag-kv-row">
                <dt>消息来源</dt>
                <dd>
                  {enabledSourceBadges.length ? (
                    <span className="studio-cfg-chip-list">
                      {enabledSourceBadges.map((src) => (
                        <span key={src.id} className="studio-cfg-inline-chip">
                          <SourceIcon id={src.id} size={14} />
                          <span>{src.label}</span>
                        </span>
                      ))}
                    </span>
                  ) : (
                    <span className="muted">未启用消息来源</span>
                  )}
                </dd>
              </div>
              <div className="studio-diag-kv-row">
                <dt>当前模型</dt>
                <dd>
                  {profile.model?.provider ? (
                    <span className="is-mono">{profile.model.provider} / {profile.model.model ?? ''}</span>
                  ) : (
                    <span className="muted">
                      继承默认（{shared?.provider ?? '—'} / {shared?.model ?? '—'}）
                    </span>
                  )}
                </dd>
              </div>
              <div className="studio-diag-kv-row">
                <dt>基线 clone</dt>
                <dd className="studio-diag-copy-row">
                  <span className={profile.baseClone ? 'is-mono' : 'muted'}>
                    {profile.baseClone ?? '—'}
                  </span>
                  {profile.baseClone ? <ConfigCopyButton value={profile.baseClone} label="路径" /> : null}
                </dd>
              </div>
              <div className="studio-diag-kv-row">
                <dt>依赖 / bundle</dt>
                <dd className="is-mono">{profile.plugins} / {profile.bundles}</dd>
              </div>
              {profile.health.master ? (
                <div className="studio-diag-kv-row">
                  <dt>主会话</dt>
                  <dd className="studio-diag-copy-row">
                    <span className="is-mono">{profile.health.master}</span>
                    <ConfigCopyButton value={profile.health.master} label="主会话 ID" />
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>
          <div className="studio-cfg-footer studio-cfg-links">
            <a href={projectHref(profile.name, 'health')}>
              运行诊断 <Icon name="caret" size={13} />
            </a>
            <a href={projectHref(profile.name, 'logs')}>
              运行日志 <Icon name="caret" size={13} />
            </a>
            <a href={projectHref(profile.name, 'panel')}>
              DSH运行面板 <Icon name="caret" size={13} />
            </a>
          </div>
        </article>
      </div>

      {/* 代码库 */}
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

      <div className="studio-cfg-card" hidden={section !== 'repository'}>
        <div className="studio-cfg-card-head">
          <div className="studio-cfg-title-row">
            <span className="studio-cfg-icon-box">
              <SourceIcon id={repositoryProvider || 'github'} size={18} fallback="repo" />
            </span>
            <div>
              <h2>代码库来源</h2>
              <p>未完成仓库配置时，项目会停留在 setup 阶段，不会接收或创建工单。</p>
            </div>
          </div>
          {profile.repository?.repo ? (
            <span className="studio-diag-tag">
              {profile.repository.provider} · {profile.repository.repo}
            </span>
          ) : null}
        </div>

        <div className="studio-cfg-card-body">
          {profile.repository?.repo ? (
            <div className="studio-config-note">
              更换平台、站点或仓库时请新建项目，当前项目的仓库身份固定为{' '}
              <code>{profile.repository.provider} · {profile.repository.baseUrl} · {profile.repository.repo}</code>。
            </div>
          ) : null}

          <div className="form-2col">
            <div className="field">
              <label>平台</label>
              <div className="studio-segments" role="group" aria-label="代码托管平台">
                <button
                  type="button"
                  aria-pressed={repositoryProvider === 'github'}
                  onClick={() => {
                    setRepositoryProvider('github')
                    setRepositoryBaseUrl('https://github.com')
                  }}
                >
                  GitHub
                </button>
                <button
                  type="button"
                  aria-pressed={repositoryProvider === 'gitea'}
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
              <label htmlFor="cfg-repo-name">仓库 owner/name</label>
              <input id="cfg-repo-name" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repo" />
            </div>
            <div className="field">
              <label htmlFor="cfg-repo-allow">允许名单（账号）</label>
              <input id="cfg-repo-allow" value={allow} onChange={(e) => setAllow(e.target.value)} placeholder="github-username" />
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
                      placeholder={giteaList.length ? '请选择已配置的 Gitea 身份' : '请先在「身份与渠道」页配置 Gitea'}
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
            <div className="banner warn">{giteaCapability.detail}</div>
          ) : null}
          {repositoryProvider === 'gitea' &&
          giteaCapability?.supported &&
          repositoryHasSubpath &&
          !giteaCapability.subpathSupported ? (
            <div className="banner warn">{giteaCapability.detail}</div>
          ) : null}
        </div>

        <div className="studio-cfg-footer">
          <span className="muted">保存后会同步运行配置并重启项目服务。</span>
          <button
            type="button"
            className="primary"
            disabled={
              !repositoryProvider ||
              busyBtn === 'repository' ||
              (repositoryProvider === 'gitea' &&
                (!giteaCapability?.supported || (repositoryHasSubpath && !giteaCapability.subpathSupported)))
            }
            onClick={saveRepository}
          >
            {busyBtn === 'repository' ? '保存中…' : '保存并重启'}
          </button>
        </div>
      </div>

      {/* 消息来源：分层清晰（来源切换 → 开关卡片 → 接入群聊 → 范围与白名单） */}
      <div className="studio-cfg-stack" hidden={section !== 'messages'}>
        <div className="studio-cfg-source-bar">
          <div className="studio-segments" role="tablist" aria-label="消息来源">
            {PROFILE_SOURCE_STRATEGIES.map((s) => {
              const id = s.descriptor.id
              const enabled = sourceStates[id]?.enabled ?? false
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={sourceTab === id}
                  aria-pressed={sourceTab === id}
                  onClick={() => setSourceTab(id)}
                >
                  <SourceIcon id={id} size={14} />
                  <span>{s.descriptor.label}</span>
                  <i className={`studio-cfg-dot${enabled ? ' is-on' : ''}`} aria-hidden="true" />
                </button>
              )
            })}
            <button
              key="studio"
              type="button"
              role="tab"
              aria-selected={sourceTab === 'studio'}
              aria-pressed={sourceTab === 'studio'}
              onClick={() => setSourceTab('studio')}
            >
              <SourceIcon id="studio" size={14} />
              <span>Studio 助手</span>
              <i className={`studio-cfg-dot${studioConfigured ? ' is-on' : ''}`} aria-hidden="true" />
            </button>
          </div>
          <span className="muted">
            {sourceTab === 'studio'
              ? studioDraftEnabled ? 'Studio 助手来源已启用' : 'Studio 助手来源未启用'
              : activeSourceEnabled ? `${activeStrategy.descriptor.label}来源已启用` : `${activeStrategy.descriptor.label}来源未启用`}
          </span>
        </div>

        {sourceTab === 'studio' ? (
          <div className="studio-cfg-card">
            <div className="studio-cfg-card-head">
              <div className="studio-cfg-title-row">
                <span className="studio-cfg-icon-box" data-enabled={studioDraftEnabled}>
                  <SourceIcon id="studio" size={18} />
                </span>
                <div>
                  <h2>Studio 助手来源</h2>
                  <p>会在 machine 覆盖层加上 dsh-superagent-studio 行，仅通过本机回环与独立签名通信。</p>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={studioDraftEnabled}
                aria-label="启用 Studio 助手来源"
                className="studio-cfg-switch"
                onClick={() => setStudioDraftEnabled((prev) => !prev)}
              >
                <span />
              </button>
            </div>

            {!studioDraftEnabled ? (
              <div className="studio-cfg-subsection">
                <div className="studio-config-note">
                  当前未启用 Studio 助手来源。开启右上角开关并保存后会写入覆盖层、配置双向独立密钥；保持关闭时点击保存会同步停用该来源。
                </div>
              </div>
            ) : (
              <div className="studio-cfg-subsection">
                <p className="studio-config-note">{studioStatus.detail}</p>
                <dl className="studio-kv-grid">
                  <div>
                    <dt>当前状态</dt>
                    <dd>
                      <span className="studio-status" data-tone={studioStatus.tone}>
                        {studioStatus.label}
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt>插件覆盖层</dt>
                    <dd>{studioOverlayEnabled ? '已开启（dsh-superagent-studio）' : '保存后写入'}</dd>
                  </div>
                  <div>
                    <dt>运行时加载</dt>
                    <dd>{studioInstalled ? '已加载' : '待重启加载'}</dd>
                  </div>
                  <div>
                    <dt>双向密钥</dt>
                    <dd>{studioConfigured ? '已同步（独立密钥，不复用管理台主密钥）' : '保存后自动同步'}</dd>
                  </div>
                </dl>
              </div>
            )}

            <div className="studio-cfg-footer">
              <span className="muted">保存后将同步到项目运行配置并按需重启服务。</span>
              <div className="studio-cfg-actions">
                {studioDraftEnabled && studioOverlayEnabled && !studioInstalled ? (
                  <button
                    type="button"
                    disabled={busyBtn === 'restart:studio'}
                    onClick={() => void restartForStudioSource()}
                  >
                    {busyBtn === 'restart:studio' ? '处理中…' : isProfileRunning ? '重启项目以加载' : '启动项目以加载'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="primary"
                  disabled={busyBtn === 'src:studio'}
                  onClick={() => void saveStudioSource()}
                >
                  {busyBtn === 'src:studio' ? '保存中…' : '保存 Studio 助手配置'}
                </button>
              </div>
            </div>
          </div>
        ) : (
        <div className="studio-cfg-card">
          <div className="studio-cfg-card-head">
            <div className="studio-cfg-title-row">
              <span className="studio-cfg-icon-box" data-enabled={activeSourceEnabled}>
                <SourceIcon id={activeStrategy.descriptor.id} size={18} />
              </span>
              <div>
                <h2>{activeStrategy.descriptor.label}来源</h2>
                <p>{activeStrategy.overlayHint}</p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={activeSourceEnabled}
              aria-label={`启用${activeStrategy.descriptor.label}来源`}
              className="studio-cfg-switch"
              onClick={() => patchActiveSource({ enabled: !activeSourceEnabled })}
            >
              <span />
            </button>
          </div>

          {!activeSourceEnabled ? (
            <div className="studio-cfg-card-body">
              <div className="studio-config-note">
                当前未启用{activeStrategy.descriptor.label}来源。开启右上角开关后可配置机器人身份、接收群聊与成员白名单；保持关闭时点击保存会同步停用该来源。
              </div>
            </div>
          ) : (
            <>
              <fieldset disabled={busyBtn === `src:${activeStrategy.descriptor.id}`} className="studio-cfg-fieldset">
                <div className="studio-cfg-subsection">
                  <h3>接入与群聊配置</h3>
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
                        <div className="studio-cfg-input-group">
                          <div className="studio-cfg-input-grow">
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
                            className="studio-icon-action"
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
                      <label htmlFor="cfg-chat-name">群名称（可选）</label>
                      <input
                        id="cfg-chat-name"
                        value={activeSourceState.chatName}
                        onChange={(e) => patchActiveSource({ chatName: e.target.value })}
                        placeholder="项目研发群"
                      />
                    </div>
                    {activeSourceState.chats.length ? (
                      <div className="field span-2">
                        <label>已选群（{activeSourceState.chats.length}）</label>
                        <div className="studio-cfg-chip-list">
                          {activeSourceState.chats.map((chat) => (
                            <span className="studio-cfg-inline-chip" key={chat.chatId}>
                              <span title={chat.name || chat.chatId}>{chat.name || chat.chatId}</span>
                              <button
                                type="button"
                                className="studio-diag-copy"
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
                        <span className="hint">设置后自动使用该群成员作为可发起工作的账号，无需手动维护名单。</span>
                      </div>
                    ) : null}
                  </div>
                  {activeStrategy.credentialHint ? (
                    <div className="hint">{activeStrategy.credentialHint}</div>
                  ) : null}
                </div>

                <div className="studio-cfg-subsection">
                  <h3>触发范围</h3>
                  <div className="studio-cfg-toggle-list">
                    {activeStrategy.supportsDirectMessages ? (
                      <div className="studio-cfg-toggle-row">
                        <div>
                          <strong>接收机器人私聊消息</strong>
                          <small>允许成员在私聊窗口直接向机器人派发任务。</small>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={activeSourceState.directMessages}
                          aria-label="接收机器人私聊消息"
                          className="studio-cfg-switch"
                          onClick={() => patchActiveSource({ directMessages: !activeSourceState.directMessages })}
                        >
                          <span />
                        </button>
                      </div>
                    ) : null}
                    <div className="studio-cfg-toggle-row">
                      <div>
                        <strong>其他群响应范围</strong>
                        <small>{activeStrategy.allGroupsHint}</small>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={activeSourceState.allGroups}
                        aria-label={activeStrategy.allGroupsHint}
                        className="studio-cfg-switch"
                        onClick={() => patchActiveSource({ allGroups: !activeSourceState.allGroups })}
                      >
                        <span />
                      </button>
                    </div>
                  </div>
                </div>

                {activeStrategy.supportsAllowedPicker ? (
                  <div className="studio-cfg-subsection">
                    <div className="studio-cfg-subhead">
                      <div>
                        <h3>允许发起工作的成员</h3>
                        <small>通过「监听 @」自动收集，留空时群内 @ 机器人均可直接触发。</small>
                      </div>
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
                        {busyBtn === `allowed:${activeStrategy.descriptor.id}` ? '保存中…' : '保存名单'}
                      </button>
                    </div>
                    {(allowedUsersBySource[activeStrategy.descriptor.id] ?? []).length ? (
                      <div className="studio-cfg-member-grid">
                        {(allowedUsersBySource[activeStrategy.descriptor.id] ?? []).map((u) => {
                          const id = activeStrategy.descriptor.id
                          const checked = (selectedAllowedBySource[id] ?? []).includes(u.id)
                          return (
                            <label key={u.id} className={`studio-cfg-member-chip${checked ? ' is-checked' : ''}`}>
                              <input
                                type="checkbox"
                                checked={checked}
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
                              <code className="muted">{u.id.slice(0, 10)}</code>
                            </label>
                          )
                        })}
                      </div>
                    ) : (
                      <div className="studio-config-note">
                        暂无已记录成员；点击上方「监听 @」并在群里 @ 机器人后会自动收集发消息人。
                      </div>
                    )}
                  </div>
                ) : null}
              </fieldset>
            </>
          )}

          <div className="studio-cfg-footer">
            <span className="muted">保存后将同步到项目运行配置并按需重启服务。</span>
            <button
              type="button"
              className="primary"
              disabled={busyBtn === `src:${activeStrategy.descriptor.id}`}
              onClick={saveActiveSource}
            >
              {busyBtn === `src:${activeStrategy.descriptor.id}`
                ? '保存中…'
                : `保存${activeStrategy.descriptor.label}配置`}
            </button>
          </div>
        </div>
        )}
      </div>

      {/* 发布流程 / 执行默认值 / 环境与资源 */}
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
          <div className="studio-cfg-card">
            <div className="studio-cfg-card-head">
              <div>
                <h2>公共插件同步</h2>
                <p>将公共插件库中已下载的插件同步到当前项目（当前已安装 {profile.plugins} 个依赖 / {profile.bundles} 个 bundle）。</p>
              </div>
              <button type="button" className="sm" onClick={() => onSyncPlugins(profile.name)}>
                <Icon name="plugins" size={14} />
                同步已下载插件
              </button>
            </div>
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

      {/* 模型：拆分「默认模型」与「公共提供商同步」两个独立卡片 */}
      <div className="studio-cfg-stack" hidden={section !== 'models'}>
        <div className="studio-cfg-card">
          <div className="studio-cfg-card-head">
            <div>
              <h2>项目默认模型</h2>
              <p>可继承全局默认模型，或仅为当前项目覆盖 <code>machine.patch.yml</code>。</p>
            </div>
            <div className="studio-segments" role="group" aria-label="模型模式">
              <button
                type="button"
                aria-pressed={modelMode === 'inherit'}
                onClick={() => setModelMode('inherit')}
              >
                继承公共默认
              </button>
              <button
                type="button"
                aria-pressed={modelMode === 'custom'}
                onClick={() => setModelMode('custom')}
              >
                单独指定
              </button>
            </div>
          </div>
          <div className="studio-cfg-card-body">
            {modelMode === 'inherit' ? (
              <div className="studio-config-note">
                当前将继承公共默认模型：<code>{shared?.provider ?? '—'} / {shared?.model ?? '—'}</code>
              </div>
            ) : (
              <div className="form-2col">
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
                      placeholder={modelProvider ? '手动填写模型 ID' : '先选择模型提供商'}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
          <div className="studio-cfg-footer">
            <span className="muted">保存后需重启项目服务生效。</span>
            <button type="button" className="primary" disabled={busyBtn === 'model'} onClick={saveModel}>
              {busyBtn === 'model' ? '保存中…' : '保存模型'}
            </button>
          </div>
        </div>

        <div className="studio-cfg-card">
          <div className="studio-cfg-card-head">
            <div>
              <h2>公共模型提供商同步</h2>
              <p>选择允许同步到当前项目的公共提供商，同步后会自动重启项目使其生效。</p>
            </div>
            <button
              type="button"
              className="sm"
              disabled={busyBtn === 'model-sync'}
              onClick={openSyncPicker}
            >
              <Icon name="refresh" size={14} />
              {busyBtn === 'model-sync' ? '同步中…' : '选择并同步'}
            </button>
          </div>
          <div className="studio-cfg-card-body">
            {syncedProviderList ? (
              syncedProviderList.length ? (
                <div className="studio-cfg-chip-list">
                  {syncedProviderList.map((name) => (
                    <span key={name} className="studio-diag-tag">{name}</span>
                  ))}
                </div>
              ) : (
                <span className="muted">当前未同步任何公共模型提供商。</span>
              )
            ) : (
              <div className="studio-config-note">当前设置为「全部同步」，新增的公共模型提供商也会自动纳入该项目。</div>
            )}
          </div>
        </div>
      </div>

      {syncPicker ? (
        <div className="modal open">
          <div className="modal-card">
            <div className="modal-head">
              <h2>同步公共模型提供商</h2>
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
                <span className="pver">以后新增的公共提供商也会自动同步</span>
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

      {/* 状态与策略：复用动态来源列表与中文状态标签 */}
      <div className="studio-cfg-stack" hidden={section !== 'policy'}>
        <div className="studio-cfg-card">
          <div className="studio-cfg-card-head">
            <div>
              <h2>来源状态与体检</h2>
              <p>展示当前项目已登记的动态来源状态，并支持一键执行配置体检。</p>
            </div>
            <div className="studio-cfg-head-actions">
              <button type="button" className="sm" disabled={busyBtn === 'check'} onClick={runProfileCheck}>
                <Icon name="doctor" size={14} />
                {busyBtn === 'check' ? '检查中…' : '检查这个项目'}
              </button>
              <a className="studio-cfg-link-btn" href={projectHref(profile.name, 'health')}>
                打开运行诊断 <Icon name="caret" size={13} />
              </a>
            </div>
          </div>

          <div className="studio-cfg-card-body">
            {liveSourceRows.length ? (
              <div className="studio-cfg-source-rows">
                {liveSourceRows.map((source) => {
                  const meta = CFG_SOURCE_STATE_META[source.state]
                  return (
                    <div key={source.id} className="studio-cfg-source-row">
                      <span className="studio-cfg-icon-box sm" data-enabled={source.enabled}>
                        <SourceIcon
                          id={source.id === 'github' && profile.repository?.provider === 'gitea' ? 'gitea' : source.id}
                          size={15}
                          fallback={source.kind === 'repo' ? 'repo' : 'radio'}
                        />
                      </span>
                      <div className="studio-cfg-source-copy">
                        <strong>{source.label}</strong>
                        <small className="is-mono">{source.id}</small>
                      </div>
                      <span className="studio-status" data-tone={meta.tone}>{meta.label}</span>
                    </div>
                  )
                })}
                <div className="studio-cfg-source-row">
                  <span className="studio-cfg-icon-box sm" data-enabled={!detail?.state?.setup?.problem}>
                    <Icon name="check" size={14} />
                  </span>
                  <div className="studio-cfg-source-copy">
                    <strong>初始化检查（setup）</strong>
                    <small className="is-mono">{detail?.state?.setup?.problem?.code ?? 'ok'}</small>
                  </div>
                  <span
                    className="studio-status"
                    data-tone={detail?.state?.setup?.problem ? 'bad' : detail ? 'good' : 'quiet'}
                  >
                    {detail?.state?.setup?.problem ? '待修复' : detail ? '正常' : '待检测'}
                  </span>
                </div>
              </div>
            ) : (
              <span className="muted">暂未读取到来源状态（项目可能尚未启动）。</span>
            )}
          </div>
        </div>

        {profileDoctor ? (
          <div className="studio-cfg-card">
            <div className="studio-cfg-card-head">
              <h2>体检结果</h2>
              <div className="studio-cfg-chip-list">
                <span className="studio-status" data-tone="good">通过 {profileDoctor.summary.ok}</span>
                <span className="studio-status" data-tone="attention">注意 {profileDoctor.summary.warn}</span>
                <span className="studio-status" data-tone={profileDoctor.summary.fail ? 'bad' : 'quiet'}>
                  失败 {profileDoctor.summary.fail}
                </span>
              </div>
            </div>
            <div className="studio-cfg-card-body">
              {profileDoctor.checks.map((check) => (
                <div key={check.id} className={`check ${check.status}`}>
                  <span className={`dot ${check.status}`} />
                  <span className="title">{check.title}</span>
                  <span className="detail">{check.detail}</span>
                  {check.hint ? <span className="hint">{check.hint}</span> : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="studio-cfg-card">
          <details className="studio-cfg-details">
            <summary>
              <span>展开运行状态与策略详情（只读）</span>
              <Icon name="caret" size={14} />
            </summary>
            <div className="studio-cfg-details-body">
              {detail ? (
                <>
                  <dl className="studio-diag-kv studio-cfg-kv">
                    <div className="studio-diag-kv-row">
                      <dt>当前负载</dt>
                      <dd className="is-mono">
                        运行 {detail.state?.load?.running ?? 0} · 排队 {detail.state?.load?.queued ?? 0} · 上限 {detail.state?.load?.maxWorkers ?? '—'}
                      </dd>
                    </div>
                    <div className="studio-diag-kv-row">
                      <dt>评估策略</dt>
                      <dd className="is-mono">
                        mode={blocks.eval?.value?.mode ?? '—'} · timeout={blocks.eval?.value?.timeoutSeconds ?? '—'}s
                      </dd>
                    </div>
                    <div className="studio-diag-kv-row">
                      <dt>允许名单</dt>
                      <dd className="is-mono">{JSON.stringify(blocks.policy?.value?.sources ?? {})}</dd>
                    </div>
                  </dl>
                  <pre>{JSON.stringify(blocks.executor?.value ?? {}, null, 2)}</pre>
                </>
              ) : (
                <div className="muted">暂无详情（项目未启动或尚未读取到运行时状态）。</div>
              )}
            </div>
          </details>
        </div>
      </div>
    </section>
  )
}
