import type {
  AssistantImChannelStatus,
  AssistantImConfig,
  AssistantImFeishuConfig,
} from '@shared/assistant'
import { useCallback, useEffect, useState } from 'react'
import { client } from '../../api/client'
import { Dropdown } from '../../components/Dropdown'
import { Icon } from '../../components/Icons'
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

function splitLines(text: string): string[] {
  return [...new Set(text.split(/[\n,;\s]+/).map((s) => s.trim()).filter(Boolean))]
}

export function AssistantImSettingsCard({ onToast }: Props) {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [loadingChats, setLoadingChats] = useState(false)
  const [feishu, setFeishu] = useState<AssistantImFeishuConfig>({
    enabled: false,
    identityRef: 'default',
    allowUsers: [],
    allowChats: [],
    directMessages: true,
  })
  const [usersText, setUsersText] = useState('')
  const [chatsText, setChatsText] = useState('')
  const [status, setStatus] = useState<AssistantImChannelStatus | null>(null)
  const [conflicts, setConflicts] = useState<Array<{ kind: string; projectId: string; detail: string }>>([])
  const [identities, setIdentities] = useState<Array<{ id: string; label: string; appId: string | null; botReady: boolean }>>([])
  const [availableChats, setAvailableChats] = useState<Array<{ chatId: string; name: string }>>([])

  const applyResponse = useCallback((res: {
    config: AssistantImConfig
    statuses: AssistantImChannelStatus[]
    conflicts: Array<{ kind: string; projectId: string; detail: string }>
    feishuIdentities: Array<{ id: string; label: string; appId: string | null; botReady: boolean }>
  }) => {
    setFeishu(res.config.feishu)
    setUsersText(res.config.feishu.allowUsers.join('\n'))
    setChatsText(res.config.feishu.allowChats.join('\n'))
    setStatus(res.statuses.find((s) => s.kind === 'feishu') ?? null)
    setConflicts(res.conflicts)
    setIdentities(res.feishuIdentities)
  }, [])

  useEffect(() => {
    let alive = true
    client.assistantImConfig()
      .then((res) => { if (alive) applyResponse(res) })
      .catch((err: any) => { if (alive) onToast(err.message || '读取 IM 接入配置失败', true) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [applyResponse, onToast])

  const save = async () => {
    setSaving(true)
    try {
      const next: AssistantImConfig = {
        feishu: {
          ...feishu,
          allowUsers: splitLines(usersText),
          allowChats: splitLines(chatsText),
        },
      }
      const res = await client.saveAssistantImConfig(next)
      applyResponse(res)
      onToast(next.feishu.enabled ? '已保存并正在连接飞书长连接' : '已保存并停用全局助手飞书接入')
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

  const loadChats = async () => {
    setLoadingChats(true)
    try {
      const res = await client.feishuChats(feishu.identityRef)
      if (!res.ok) {
        onToast(res.error || '未能加载飞书群列表', true)
        return
      }
      setAvailableChats((res.chats ?? []).map((c) => ({ chatId: c.chatId, name: c.name || c.chatId })))
      onToast(`已读取 ${res.chats?.length ?? 0} 个机器人可见群聊`)
    } catch (err: any) {
      onToast(err.message || '加载群列表失败', true)
    } finally {
      setLoadingChats(false)
    }
  }

  const toggleChat = (chatId: string) => {
    const current = new Set(splitLines(chatsText))
    if (current.has(chatId)) current.delete(chatId)
    else current.add(chatId)
    setChatsText([...current].join('\n'))
  }

  if (loading) return <div className="muted">正在加载全局助手 IM 接入配置…</div>

  const stateMeta = STATE_LABEL[status?.state ?? 'disabled']
  const selectedChatSet = new Set(splitLines(chatsText))

  return (
    <div className="card studio-id-card">
      <div className="studio-id-head">
        <div className="studio-id-icon-box">
          <SourceIcon id="feishu" size={20} />
        </div>
        <div className="studio-id-head-copy">
          <h2>飞书全局助手接入</h2>
          <p>绑定一个独立飞书机器人身份，在飞书里直接对话、查询状态、短码审批常规变更并接收项目回推。钉钉适配器将在下一阶段复用同一套路由。</p>
        </div>
        <div className="studio-id-head-actions">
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
      </div>

      {conflicts.length > 0 ? (
        <div className="banner warn">
          {conflicts.map((item) => (
            <div key={`${item.kind}:${item.projectId}`}>{item.detail}</div>
          ))}
        </div>
      ) : null}

      <div className="studio-id-section">
        <div className="form-grid">
          <div className="field">
            <label>绑定飞书机器人身份</label>
            <Dropdown
              aria-label="飞书机器人身份"
              value={feishu.identityRef}
              options={identities.map((item) => ({
                value: item.id,
                label: `${item.label}${item.appId ? ` (${item.appId})` : ''}`,
                sub: item.botReady ? 'bot ready' : '未就绪',
              }))}
              onChange={(value) => setFeishu((prev) => ({ ...prev, identityRef: value }))}
            />
            <span className="studio-id-note">建议在「身份渠道 → 飞书机器人」新建独立机器人专供全局助手使用。</span>
          </div>

          <div className="field">
            <label>私聊响应</label>
            <div className="row" style={{ gap: 10, minHeight: 36 }}>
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
              <span className="studio-id-note">仅对下方白名单用户生效。</span>
            </div>
          </div>
        </div>

        <div className="form-grid">
          <div className="field">
            <label>允许用户白名单（每行一个飞书 user_id / open_id）</label>
            <textarea
              rows={4}
              value={usersText}
              onChange={(e) => setUsersText(e.target.value)}
              placeholder={'ou_xxxxxxxxxxxxxxxx\n（留空将拒绝所有外部消息）'}
            />
          </div>
          <div className="field">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <label>允许响应的群聊（每行一个 chatId，需 @机器人）</label>
              <button type="button" className="sm" disabled={loadingChats} onClick={() => void loadChats()}>
                <Icon name="refresh" size={12} />
                {loadingChats ? '加载中…' : '加载可见群'}
              </button>
            </div>
            <textarea
              rows={4}
              value={chatsText}
              onChange={(e) => setChatsText(e.target.value)}
              placeholder={'oc_xxxxxxxxxxxxxxxx\n（留空则仅响应私聊）'}
            />
          </div>
        </div>

        {availableChats.length > 0 ? (
          <div className="studio-id-accounts">
            {availableChats.map((chat) => {
              const active = selectedChatSet.has(chat.chatId)
              return (
                <button
                  key={chat.chatId}
                  type="button"
                  className={`studio-id-account${active ? ' is-active' : ''}`}
                  onClick={() => toggleChat(chat.chatId)}
                >
                  <span className={`studio-id-tab-dot ${active ? 'is-ok' : ''}`} />
                  <span>{chat.name}</span>
                  <span className="studio-id-account-meta">{chat.chatId.slice(-8)}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        <div className="studio-id-note">
          安全策略：IM 会话始终锁定为「请求批准」模式，绝不继承网页端的「完全访问权限」。常规变更与跨项目派单支持在飞书里回复 <code>确认 短码</code> / <code>取消 短码</code>；高危操作与系统升级仍必须在 Studio 网页端审批。
        </div>

        <div className="studio-id-actions">
          <button type="button" className="primary" disabled={saving} onClick={() => void save()}>
            <Icon name="check" size={14} />
            {saving ? '保存中…' : '保存并应用'}
          </button>
          <button type="button" disabled={restarting || !feishu.enabled} onClick={() => void reconnect()}>
            <Icon name="refresh" size={14} />
            {restarting ? '重连中…' : '重新连接'}
          </button>
          <span className="spacer" />
          {status?.detail ? <span className="studio-id-note">{status.detail}</span> : null}
        </div>
      </div>

      {status ? (
        <dl className="studio-kv-grid">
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
            <dd className="mono">{status.appId || '待检测'}</dd>
          </div>
          <div>
            <dt>最近入站消息</dt>
            <dd>{status.lastEventAt ? new Date(status.lastEventAt).toLocaleString() : '暂无'}</dd>
          </div>
        </dl>
      ) : null}
    </div>
  )
}
