import type {
  AssistantAlertSubscriptions,
  AssistantImAgentDefaults,
  AssistantImChannelStatus,
  AssistantImConfig,
  AssistantImFeishuConfig,
  AssistantModelOption,
  AssistantThinkingLevel,
} from '@shared/assistant'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { client } from '../../api/client'
import { Dropdown, type DropdownOption } from '../../components/Dropdown'
import { Icon } from '../../components/Icons'
import { ModelIcon } from '../../components/ModelIcon'
import { MultiSelectDropdown } from '../../components/MultiSelectDropdown'
import { SourceIcon } from '../../components/SourceIcon'

interface Props {
  onToast(message: string, error?: boolean): void
}

const STATE_LABEL: Record<AssistantImChannelStatus['state'], { label: string; cls: string }> = {
  ready: { label: '已就绪', cls: 'ok' },
  starting: { label: '连接中', cls: 'warn' },
  error: { label: '连接异常', cls: 'warn' },
  disabled: { label: '未启用', cls: '' },
}

const DEFAULT_AGENT_DEFAULTS: AssistantImAgentDefaults = {
  thinkingLevel: 'off',
  contextWindow: 128_000,
  autoCompact: true,
  maxReplyChars: 3_800,
  slashCommandsEnabled: true,
  allowRemoteApproval: true,
  approvalTtlMinutes: 30,
  processingHintSeconds: 5,
  rateLimitPerMinute: 20,
  callbackEvents: {
    completed: true,
    failed: true,
    waiting: true,
  },
}

const THINKING_OPTIONS: DropdownOption[] = [
  { value: 'off', label: '关闭', sub: '响应最快、成本最低' },
  { value: 'low', label: '低', sub: '轻量推理' },
  { value: 'medium', label: '中', sub: '平衡速度与质量' },
  { value: 'high', label: '高', sub: '深度推理' },
]

const CONTEXT_OPTIONS: DropdownOption[] = [
  { value: '32000', label: '32K tokens' },
  { value: '64000', label: '64K tokens' },
  { value: '128000', label: '128K tokens' },
  { value: '200000', label: '200K tokens' },
]

function parseIntField(raw: string, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.round(n) : fallback
}

export function AssistantImSettingsCard({ onToast }: Props) {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [loadingChats, setLoadingChats] = useState(false)
  const [loadingUsers, setLoadingUsers] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [defaults, setDefaults] = useState<AssistantImAgentDefaults>(DEFAULT_AGENT_DEFAULTS)
  const [feishu, setFeishu] = useState<AssistantImFeishuConfig>({
    enabled: false,
    identityRef: 'default',
    allowUsers: [],
    allowChats: [],
    directMessages: true,
    requireMention: true,
  })
  const [alertSubs, setAlertSubs] = useState<AssistantAlertSubscriptions>({ globalChats: [], projectChats: {} })
  const [projectAlertText, setProjectAlertText] = useState('')
  const [models, setModels] = useState<AssistantModelOption[]>([])
  const [defaultModelKey, setDefaultModelKey] = useState<string | null>(null)
  const [status, setStatus] = useState<AssistantImChannelStatus | null>(null)
  const [conflicts, setConflicts] = useState<Array<{ kind: string; projectId: string; detail: string }>>([])
  const [identities, setIdentities] = useState<Array<{ id: string; label: string; appId: string | null; botReady: boolean }>>([])
  const [availableChats, setAvailableChats] = useState<Array<{ chatId: string; name: string }>>([])
  const [availableUsers, setAvailableUsers] = useState<Array<{ id: string; name: string; chatName?: string }>>([])

  const applyResponse = useCallback((res: {
    config: AssistantImConfig
    statuses: AssistantImChannelStatus[]
    conflicts: Array<{ kind: string; projectId: string; detail: string }>
    feishuIdentities: Array<{ id: string; label: string; appId: string | null; botReady: boolean }>
  }) => {
    setDefaults(res.config.defaults ?? DEFAULT_AGENT_DEFAULTS)
    setFeishu({ requireMention: true, ...res.config.feishu })
    const subs = res.config.alertSubscriptions ?? { globalChats: [], projectChats: {} }
    setAlertSubs(subs)
    setProjectAlertText(
      Object.entries(subs.projectChats ?? {})
        .map(([proj, chats]) => `${proj}: ${chats.join(', ')}`)
        .join('\n'),
    )
    setStatus(res.statuses.find((s) => s.kind === 'feishu') ?? null)
    setConflicts(res.conflicts)
    setIdentities(res.feishuIdentities)
  }, [])

  useEffect(() => {
    let alive = true
    Promise.all([
      client.assistantImConfig(),
      client.assistantModels().catch(() => null),
    ])
      .then(([imRes, modelRes]) => {
        if (!alive) return
        applyResponse(imRes)
        if (modelRes) {
          setModels(modelRes.models ?? [])
          setDefaultModelKey(modelRes.defaultModelKey ?? null)
        }
      })
      .catch((err: any) => { if (alive) onToast(err.message || '读取 IM 接入配置失败', true) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [applyResponse, onToast])

  const loadChats = useCallback(async (identityRef = feishu.identityRef, silent = false) => {
    setLoadingChats(true)
    try {
      const res = await client.feishuChats(identityRef)
      if (!res.ok) {
        if (!silent) onToast(res.error || '未能加载飞书群列表', true)
        return
      }
      setAvailableChats((res.chats ?? []).map((c) => ({ chatId: c.chatId, name: c.name || c.chatId })))
      if (!silent) onToast(`已读取 ${res.chats?.length ?? 0} 个机器人可见群聊`)
    } catch (err: any) {
      if (!silent) onToast(err.message || '加载群列表失败', true)
    } finally {
      setLoadingChats(false)
    }
  }, [feishu.identityRef, onToast])

  const loadUsers = useCallback(async (identityRef = feishu.identityRef, silent = false) => {
    setLoadingUsers(true)
    try {
      const res = await client.feishuUsers(identityRef, feishu.allowChats.length ? feishu.allowChats : undefined)
      if (!res.ok) {
        if (!silent) onToast(res.error || '未能读取飞书群成员', true)
        return
      }
      setAvailableUsers(res.users ?? [])
      if (!silent) onToast(`已读取 ${res.users?.length ?? 0} 个群成员`)
    } catch (err: any) {
      if (!silent) onToast(err.message || '加载群成员失败', true)
    } finally {
      setLoadingUsers(false)
    }
  }, [feishu.identityRef, feishu.allowChats, onToast])

  const selectedIdentity = useMemo(
    () => identities.find((item) => item.id === feishu.identityRef),
    [identities, feishu.identityRef],
  )

  useEffect(() => {
    if (loading || !selectedIdentity?.botReady) return
    void loadChats(selectedIdentity.id, true)
    void loadUsers(selectedIdentity.id, true)
  }, [loading, selectedIdentity?.id, selectedIdentity?.botReady]) // eslint-disable-line react-hooks/exhaustive-deps

  const parseProjectAlertSubs = (raw: string): Record<string, string[]> => {
    const out: Record<string, string[]> = {}
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      const proj = line.slice(0, idx).trim()
      const chats = line.slice(idx + 1).split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
      if (proj && chats.length) out[proj] = [...new Set(chats)]
    }
    return out
  }

  const save = async (target: 'defaults' | 'feishu') => {
    setSaving(true)
    try {
      const alertSubscriptions: AssistantAlertSubscriptions = {
        globalChats: alertSubs.globalChats,
        projectChats: parseProjectAlertSubs(projectAlertText),
      }
      const next: AssistantImConfig = { defaults, feishu, alertSubscriptions }
      const res = await client.saveAssistantImConfig(next)
      applyResponse(res)
      if (target === 'defaults') {
        onToast('已保存助手 IM 公共配置并同步生效')
      } else {
        onToast(next.feishu.enabled ? '已保存并正在连接飞书长连接' : '已保存并停用全局助手飞书接入')
      }
    } catch (err: any) {
      onToast(err.message || '保存失败', true)
    } finally {
      setSaving(false)
    }
  }

  const reconnect = async () => {
    setRestarting(true)
    try {
      const res = await client.restartAssistantImFeishu()
      setStatus(res.status)
      onToast('已触发重新连接')
    } catch (err: any) {
      onToast(err.message || '重连失败', true)
    } finally {
      setRestarting(false)
    }
  }

  const modelOptions = useMemo<DropdownOption[]>(() => {
    const items: DropdownOption[] = models.map((m) => ({
      value: `${m.provider}::${m.model}`,
      label: m.model,
      sub: `${m.displayName || m.provider}${m.hasKey ? '' : ' · 未配密钥'}`,
      icon: <ModelIcon model={m.model} provider={m.provider} size={14} />,
    }))
    return items
  }, [models])

  const defaultModelDropdownOptions = useMemo<DropdownOption[]>(() => [
    {
      value: '',
      label: '跟随 Studio 默认模型',
      sub: defaultModelKey ? defaultModelKey.replace('::', ' / ') : '由全局模型设置决定',
      icon: <Icon name="sparkles" size={14} />,
    },
    ...modelOptions,
  ], [defaultModelKey, modelOptions])

  const inheritModelDropdownOptions = useMemo<DropdownOption[]>(() => [
    {
      value: '',
      label: '继承公共配置',
      sub: defaults.modelKey ? defaults.modelKey.replace('::', ' / ') : '跟随 Studio 默认模型',
    },
    ...modelOptions,
  ], [defaults.modelKey, modelOptions])

  const inheritThinkingOptions = useMemo<DropdownOption[]>(() => [
    {
      value: '',
      label: '继承公共配置',
      sub: THINKING_OPTIONS.find((o) => o.value === defaults.thinkingLevel)?.label ?? defaults.thinkingLevel,
    },
    ...THINKING_OPTIONS,
  ], [defaults.thinkingLevel])

  const inheritContextOptions = useMemo<DropdownOption[]>(() => [
    {
      value: '',
      label: '继承公共配置',
      sub: `${Math.round(defaults.contextWindow / 1000)}K tokens`,
    },
    ...CONTEXT_OPTIONS,
  ], [defaults.contextWindow])

  const inheritAutoCompactOptions = useMemo<DropdownOption[]>(() => [
    { value: '', label: '继承公共配置', sub: defaults.autoCompact ? '当前：开启' : '当前：关闭' },
    { value: 'on', label: '强制开启' },
    { value: 'off', label: '强制关闭' },
  ], [defaults.autoCompact])

  const feishuOverrideCount = [
    feishu.modelKey,
    feishu.thinkingLevel,
    feishu.contextWindow,
    feishu.autoCompact !== undefined ? 'set' : '',
    feishu.systemPromptAddon,
  ].filter(Boolean).length

  const chatOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; sub?: string }>()
    for (const chat of availableChats) {
      map.set(chat.chatId, { value: chat.chatId, label: chat.name || chat.chatId })
    }
    for (const id of feishu.allowChats) {
      if (!map.has(id)) map.set(id, { value: id, label: id, sub: '手动添加' })
    }
    return [...map.values()]
  }, [availableChats, feishu.allowChats])

  const userOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; sub?: string }>()
    for (const user of availableUsers) {
      map.set(user.id, { value: user.id, label: user.name || user.id, sub: user.chatName })
    }
    for (const id of feishu.allowUsers) {
      if (!map.has(id)) map.set(id, { value: id, label: id, sub: '手动添加' })
    }
    return [...map.values()]
  }, [availableUsers, feishu.allowUsers])

  if (loading) return <div className="skeleton compact" role="status">正在加载全局助手 IM 接入配置…</div>

  const stateMeta = STATE_LABEL[status?.state ?? 'disabled']

  return (
    <div className="studio-im-stack">
      <div className="card studio-id-card studio-im-defaults-card">
        <div className="studio-id-head">
          <div className="studio-id-icon-box">
            <Icon name="sparkles" size={18} />
          </div>
          <div className="studio-id-head-copy">
            <h2>助手 IM 公共配置</h2>
            <p>所有 IM 渠道（飞书及后续钉钉等）默认继承此处配置；如需差异化，可在下方渠道卡片的「高级覆盖」中单独覆盖。</p>
          </div>
        </div>

        <div className="studio-id-section">
          <div className="studio-im-section-title">模型与上下文</div>
          <div className="studio-im-grid">
            <div className="field">
              <div className="studio-im-field-head"><label>默认模型</label></div>
              <Dropdown
                aria-label="IM 默认模型"
                searchable
                value={defaults.modelKey ?? ''}
                options={defaultModelDropdownOptions}
                onChange={(value) => setDefaults((prev) => ({ ...prev, modelKey: value || undefined }))}
              />
            </div>

            <div className="field">
              <div className="studio-im-field-head"><label>思考程度</label></div>
              <Dropdown
                aria-label="IM 思考程度"
                value={defaults.thinkingLevel}
                options={THINKING_OPTIONS}
                onChange={(value) => setDefaults((prev) => ({ ...prev, thinkingLevel: value as AssistantThinkingLevel }))}
              />
            </div>

            <div className="field">
              <div className="studio-im-field-head"><label>上下文窗口</label></div>
              <Dropdown
                aria-label="IM 上下文窗口"
                value={String(defaults.contextWindow)}
                options={CONTEXT_OPTIONS}
                onChange={(value) => setDefaults((prev) => ({ ...prev, contextWindow: parseIntField(value, 128_000) }))}
              />
            </div>

            <div className="field">
              <div className="studio-im-field-head"><label>自动压缩上下文</label></div>
              <div className="row" style={{ gap: 10, minHeight: 36 }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={defaults.autoCompact}
                  aria-label="IM 自动压缩上下文"
                  className={`studio-cfg-switch${defaults.autoCompact ? ' is-on' : ''}`}
                  onClick={() => setDefaults((prev) => ({ ...prev, autoCompact: !prev.autoCompact }))}
                >
                  <span />
                </button>
                <span className="studio-id-note">估算达到窗口 80% 时自动摘要压缩，控制费用与溢出风险。</span>
              </div>
            </div>
          </div>

          <div className="studio-im-section-title">回复与交互策略</div>
          <div className="studio-im-grid studio-im-grid-3">
            <div className="field">
              <div className="studio-im-field-head"><label>单条回复字数上限</label></div>
              <input
                type="number"
                min={500}
                max={12000}
                step={100}
                value={defaults.maxReplyChars}
                onChange={(e) => setDefaults((prev) => ({ ...prev, maxReplyChars: parseIntField(e.target.value, 3800) }))}
              />
            </div>

            <div className="field">
              <div className="studio-im-field-head"><label>处理中提示（秒）</label></div>
              <input
                type="number"
                min={0}
                max={60}
                value={defaults.processingHintSeconds}
                onChange={(e) => setDefaults((prev) => ({ ...prev, processingHintSeconds: parseIntField(e.target.value, 5) }))}
              />
              <span className="studio-id-note">0 表示关闭；超时未完成时先回复「正在处理中」。</span>
            </div>

            <div className="field">
              <div className="studio-im-field-head"><label>单用户限流（条/分钟）</label></div>
              <input
                type="number"
                min={0}
                max={120}
                value={defaults.rateLimitPerMinute}
                onChange={(e) => setDefaults((prev) => ({ ...prev, rateLimitPerMinute: parseIntField(e.target.value, 20) }))}
              />
              <span className="studio-id-note">0 表示不限流；用于防止误触发连续刷消息。</span>
            </div>
          </div>

          <div className="field">
            <div className="studio-im-field-head"><label>回复风格附加提示词（可选）</label></div>
            <textarea
              className="studio-im-addon"
              rows={2}
              maxLength={1500}
              value={defaults.systemPromptAddon ?? ''}
              placeholder="例如：你在即时通讯工具里回复，请尽量精简，先给结论和关键数据，步骤用短列表表达。"
              onChange={(e) => setDefaults((prev) => ({ ...prev, systemPromptAddon: e.target.value || undefined }))}
            />
          </div>

          <div className="studio-im-section-title">指令、审批与项目回推</div>
          <div className="studio-im-grid">
            <div className="field">
              <div className="studio-im-field-head"><label>快捷指令</label></div>
              <div className="row" style={{ gap: 10, minHeight: 36 }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={defaults.slashCommandsEnabled}
                  aria-label="启用快捷指令"
                  className={`studio-cfg-switch${defaults.slashCommandsEnabled ? ' is-on' : ''}`}
                  onClick={() => setDefaults((prev) => ({ ...prev, slashCommandsEnabled: !prev.slashCommandsEnabled }))}
                >
                  <span />
                </button>
                <span className="studio-id-note">支持 <code>/new</code> <code>/compact</code> <code>/status</code> <code>/stop</code> <code>/help</code></span>
              </div>
            </div>

            <div className="field">
              <div className="studio-im-field-head"><label>远程短码审批</label></div>
              <div className="row" style={{ gap: 10, minHeight: 36, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  role="switch"
                  aria-checked={defaults.allowRemoteApproval}
                  aria-label="允许 IM 远程短码审批"
                  className={`studio-cfg-switch${defaults.allowRemoteApproval ? ' is-on' : ''}`}
                  onClick={() => setDefaults((prev) => ({ ...prev, allowRemoteApproval: !prev.allowRemoteApproval }))}
                >
                  <span />
                </button>
                <span className="studio-id-note">有效期</span>
                <input
                  type="number"
                  className="studio-im-inline-num"
                  min={5}
                  max={180}
                  disabled={!defaults.allowRemoteApproval}
                  value={defaults.approvalTtlMinutes}
                  onChange={(e) => setDefaults((prev) => ({ ...prev, approvalTtlMinutes: parseIntField(e.target.value, 30) }))}
                />
                <span className="studio-id-note">分钟（高危操作始终仅限网页端审批）</span>
              </div>
            </div>
          </div>

          <div className="field">
            <div className="studio-im-field-head"><label>项目任务回推事件</label></div>
            <div className="studio-im-event-pills">
              {([
                ['completed', '任务完成 / 进度'],
                ['failed', '执行失败 / 异常'],
                ['waiting', '等待人工确认 / 审批'],
              ] as const).map(([key, label]) => {
                const active = defaults.callbackEvents[key]
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={active}
                    className={`studio-im-event-pill${active ? ' is-on' : ''}`}
                    onClick={() => setDefaults((prev) => ({
                      ...prev,
                      callbackEvents: { ...prev.callbackEvents, [key]: !prev.callbackEvents[key] },
                    }))}
                  >
                    {active ? <Icon name="check" size={13} /> : null}
                    {label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="studio-id-actions">
            <button type="button" className="primary" disabled={saving} onClick={() => void save('defaults')}>
              <Icon name="check" size={14} />
              {saving ? '保存中…' : '保存公共配置'}
            </button>
          </div>
        </div>
      </div>

      <div className={`card studio-id-card studio-im-channel-card${expanded ? ' is-expanded' : ''}`}>
        <div
          className="studio-id-head studio-im-card-head"
          role="button"
          tabIndex={0}
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              setExpanded((prev) => !prev)
            }
          }}
        >
          <div className="studio-id-icon-box">
            <SourceIcon id="feishu" size={20} />
          </div>
          <div className="studio-id-head-copy">
            <h2>飞书全局助手接入</h2>
            <p>绑定独立飞书机器人，支持对话查询、短码审批常规变更与项目回推。</p>
          </div>
          <div className="studio-id-head-actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
            <span className={`studio-res-pill ${stateMeta.cls}`}>
              <span className={`studio-id-tab-dot ${status?.state === 'ready' ? 'is-ok' : status?.state === 'error' || status?.state === 'starting' ? 'is-warn' : ''}`} />
              {stateMeta.label}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={feishu.enabled}
              aria-label="启用全局助手飞书接入"
              className={`studio-cfg-switch${feishu.enabled ? ' is-on' : ''}`}
              onClick={() => setFeishu((prev) => ({ ...prev, enabled: !prev.enabled }))}
            >
              <span />
            </button>
          </div>
          <span className="studio-im-card-caret" data-open={expanded} aria-hidden="true">
            <Icon name="caret" size={14} />
          </span>
        </div>

        {expanded ? (
          <>
            {conflicts.length > 0 ? (
              <div className="banner warn">
                {conflicts.map((item) => (
                  <div key={`${item.kind}:${item.projectId}`}>{item.detail}</div>
                ))}
              </div>
            ) : null}

            <div className="studio-id-section">
              <div className="studio-im-grid">
                <div className="field">
                  <div className="studio-im-field-head">
                    <label>绑定飞书机器人身份</label>
                  </div>
                  <Dropdown
                    aria-label="飞书机器人身份"
                    value={feishu.identityRef}
                    options={identities.map((item) => ({
                      value: item.id,
                      label: `${item.label}${item.appId ? ` (${item.appId})` : ''}`,
                      sub: item.botReady ? 'bot ready' : '未就绪',
                    }))}
                    onChange={(value) => {
                      setFeishu((prev) => ({ ...prev, identityRef: value }))
                      setAvailableChats([])
                      setAvailableUsers([])
                    }}
                  />
                  <span className="studio-id-note">建议在「身份渠道 → 飞书机器人」新建独立机器人专供全局助手使用。</span>
                </div>

                <div className="field">
                  <div className="studio-im-field-head">
                    <label>会话触发方式</label>
                  </div>
                  <div className="studio-im-switch-stack">
                    <div className="row" style={{ gap: 10 }}>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={feishu.directMessages}
                        aria-label="允许私聊响应"
                        className={`studio-cfg-switch${feishu.directMessages ? ' is-on' : ''}`}
                        onClick={() => setFeishu((prev) => ({ ...prev, directMessages: !prev.directMessages }))}
                      >
                        <span />
                      </button>
                      <span className="studio-id-note">允许白名单用户私聊</span>
                    </div>
                    <div className="row" style={{ gap: 10 }}>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={feishu.requireMention !== false}
                        aria-label="群聊需 @机器人"
                        className={`studio-cfg-switch${feishu.requireMention !== false ? ' is-on' : ''}`}
                        onClick={() => setFeishu((prev) => ({ ...prev, requireMention: prev.requireMention === false }))}
                      >
                        <span />
                      </button>
                      <span className="studio-id-note">群聊仅在 <code>@机器人</code> 时响应</span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="studio-im-grid">
                <div className="field">
                  <div className="studio-im-field-head">
                    <label>允许用户白名单</label>
                  </div>
                  <MultiSelectDropdown
                    aria-label="允许用户白名单"
                    values={feishu.allowUsers}
                    options={userOptions}
                    loading={loadingUsers}
                    placeholder="选择群成员，或手动输入 open_id / user_id（留空拒绝全部）"
                    searchPlaceholder="搜索姓名 / ID，或输入 open_id 回车添加…"
                    emptyHint="暂未获取到群成员（先把机器人拉入群聊后点刷新，或直接输入 open_id 回车添加）"
                    onChange={(next) => setFeishu((prev) => ({ ...prev, allowUsers: next }))}
                    onRefresh={() => void loadUsers(feishu.identityRef)}
                  />
                  <span className="studio-id-note">复用 <code>im:chat:readonly</code> 自动从机器人所在群拉取成员，也支持直接输入 ID。</span>
                </div>

                <div className="field">
                  <div className="studio-im-field-head">
                    <label>允许响应的群聊</label>
                  </div>
                  <MultiSelectDropdown
                    aria-label="允许响应的群聊"
                    values={feishu.allowChats}
                    options={chatOptions}
                    loading={loadingChats}
                    placeholder="选择群聊，留空则仅响应私聊"
                    searchPlaceholder="搜索群名称 / chatId，或输入新 ID 回车添加…"
                    emptyHint="未检测到可见群聊，请先将机器人拉入飞书群后点刷新"
                    onChange={(next) => setFeishu((prev) => ({ ...prev, allowChats: next }))}
                    onRefresh={() => void loadChats(feishu.identityRef)}
                  />
                  <span className="studio-id-note">选中的群聊中，仅白名单用户可触发全局助手。</span>
                </div>
              </div>

              <details className="studio-id-guide studio-im-overrides">
                <summary>
                  <span>高级覆盖（可选，留空继承公共配置）</span>
                  <span className="studio-im-overrides-head-right">
                    {feishuOverrideCount > 0 ? (
                      <span className="studio-res-pill ok">已覆盖 {feishuOverrideCount} 项</span>
                    ) : null}
                    <span className="studio-im-card-caret" aria-hidden="true">
                      <Icon name="caret" size={14} />
                    </span>
                  </span>
                </summary>
                <div className="studio-im-overrides-body">
                  <div className="studio-im-grid">
                    <div className="field">
                      <div className="studio-im-field-head"><label>覆盖模型</label></div>
                      <Dropdown
                        aria-label="飞书覆盖模型"
                        searchable
                        value={feishu.modelKey ?? ''}
                        options={inheritModelDropdownOptions}
                        onChange={(value) => setFeishu((prev) => ({ ...prev, modelKey: value || undefined }))}
                      />
                    </div>
                    <div className="field">
                      <div className="studio-im-field-head"><label>覆盖思考程度</label></div>
                      <Dropdown
                        aria-label="飞书覆盖思考程度"
                        value={feishu.thinkingLevel ?? ''}
                        options={inheritThinkingOptions}
                        onChange={(value) => setFeishu((prev) => ({
                          ...prev,
                          thinkingLevel: value ? (value as AssistantThinkingLevel) : undefined,
                        }))}
                      />
                    </div>
                    <div className="field">
                      <div className="studio-im-field-head"><label>覆盖上下文窗口</label></div>
                      <Dropdown
                        aria-label="飞书覆盖上下文窗口"
                        value={feishu.contextWindow ? String(feishu.contextWindow) : ''}
                        options={inheritContextOptions}
                        onChange={(value) => setFeishu((prev) => ({
                          ...prev,
                          contextWindow: value ? parseIntField(value, 128_000) : undefined,
                        }))}
                      />
                    </div>
                    <div className="field">
                      <div className="studio-im-field-head"><label>覆盖自动压缩</label></div>
                      <Dropdown
                        aria-label="飞书覆盖自动压缩"
                        value={feishu.autoCompact === undefined ? '' : feishu.autoCompact ? 'on' : 'off'}
                        options={inheritAutoCompactOptions}
                        onChange={(value) => setFeishu((prev) => ({
                          ...prev,
                          autoCompact: value === '' ? undefined : value === 'on',
                        }))}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <div className="studio-im-field-head"><label>覆盖回复风格提示词</label></div>
                    <textarea
                      className="studio-im-addon"
                      rows={2}
                      maxLength={1500}
                      value={feishu.systemPromptAddon ?? ''}
                      placeholder="留空则继承上方公共提示词"
                      onChange={(e) => setFeishu((prev) => ({ ...prev, systemPromptAddon: e.target.value || undefined }))}
                    />
                  </div>
                </div>
              </details>

              <details className="studio-im-overrides">
                <summary>
                  <span>告警订阅（可选，留空不外发 Watchdog 系统告警）</span>
                  <Icon name="caret" size={12} />
                </summary>
                <div className="studio-im-overrides-body">
                  <div className="field">
                    <div className="studio-im-field-head"><label>全局系统告警群聊</label></div>
                    <MultiSelectDropdown
                      aria-label="全局系统告警群聊"
                      values={alertSubs.globalChats}
                      options={chatOptions}
                      placeholder="留空则不向飞书广播系统告警"
                      searchPlaceholder="搜索群聊，或输入群 ID（oc_...）后回车…"
                      onChange={(values) => setAlertSubs((prev) => ({ ...prev, globalChats: values }))}
                    />
                  </div>
                  <div className="field">
                    <div className="studio-im-field-head"><label>按项目订阅告警（每行：项目ID: 群ID1, 群ID2）</label></div>
                    <textarea
                      className="studio-im-addon"
                      rows={2}
                      value={projectAlertText}
                      placeholder={'jubenrensheng-workbench: oc_xxxxxxxx'}
                      onChange={(e) => setProjectAlertText(e.target.value)}
                    />
                    <span className="studio-id-note">仅向此处明确订阅且仍在「允许响应的群聊 / 白名单私聊」内的会话发送告警，避免跨项目泄漏。</span>
                  </div>
                </div>
              </details>

              <div className="studio-im-policy-note">
                <strong>安全策略：</strong>IM 会话始终锁定为「请求批准」模式，绝不继承网页端的「完全访问权限」。常规变更与跨项目派单优先发送<strong>飞书交互审批卡片</strong>（在飞书后台「事件与回调 → 回调配置」订阅 <code>card.action.trigger</code> 即可点按钮审批），同时保留 <code>确认 短码</code> / <code>取消 短码</code> 文本兜底；高危操作与系统升级仍必须在 Studio 网页端审批。
              </div>

              <div className="studio-id-actions">
                <button type="button" className="primary" disabled={saving} onClick={() => void save('feishu')}>
                  <Icon name="check" size={14} />
                  {saving ? '保存中…' : '保存并应用'}
                </button>
                <button type="button" disabled={restarting || !feishu.enabled} onClick={() => void reconnect()}>
                  <Icon name="refresh" size={14} />
                  {restarting ? '重连中…' : '重新连接'}
                </button>
                {status?.detail && status.state === 'error' ? (
                  <span className="studio-id-note" style={{ color: 'var(--studio-warning)' }}>{status.detail}</span>
                ) : null}
              </div>
            </div>

            {status ? (
              <dl className="studio-im-kv">
                <div>
                  <dt>连接状态</dt>
                  <dd>{stateMeta.label}</dd>
                </div>
                <div>
                  <dt>绑定会话数</dt>
                  <dd>{status.boundChats}</dd>
                </div>
                <div>
                  <dt>App ID</dt>
                  <dd className="mono" title={status.appId || undefined}>{status.appId || '待检测'}</dd>
                </div>
                <div>
                  <dt>最近入站消息</dt>
                  <dd>{status.lastEventAt ? new Date(status.lastEventAt).toLocaleString() : '暂无'}</dd>
                </div>
              </dl>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}
