import type { DeviceFlowState, FeishuProbeResponse, IdentityResponse, OverviewResponse } from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { client, copyToClipboard } from '../api/client'
import { Icon } from '../components/Icons'
import { SourceIcon } from '../components/SourceIcon'

interface IdentityPageProps {
  identities: IdentityResponse | null
  overview: OverviewResponse | null
  onToast: (msg: string, err?: boolean) => void
  onIdentityUpdated: (data: IdentityResponse) => void
  onMarkPendingRestart: (names: string[], reason: string) => void
}

const FEISHU_BATCH_SCOPES_JSON = JSON.stringify(
  {
    scopes: {
      tenant: [
        'im:message:readonly',
        'im:message.group_msg',
        'im:message:send_as_bot',
        'im:chat:readonly',
        'im:resource',
      ],
      user: [],
    },
  },
  null,
  2,
)

const FEISHU_SCOPE_LIST = [
  { scope: 'im:message:readonly', why: '读群历史、批量取消息、线程消息（补收依赖）' },
  { scope: 'im:message.group_msg', why: '读群里其他人的消息，不只是发给机器人的' },
  { scope: 'im:message:send_as_bot', why: '以机器人身份回复' },
  { scope: 'im:chat:readonly', why: '列群、读群信息与成员' },
  { scope: 'im:resource', why: '下载消息里的图片和文件' },
]

export function IdentityPage({
  identities,
  overview,
  onToast,
  onIdentityUpdated,
  onMarkPendingRestart,
}: IdentityPageProps) {
  const [ghSelectedId, setGhSelectedId] = useState<string>('default')
  const [ghLabel, setGhLabel] = useState('')
  const [ghToken, setGhToken] = useState('')
  const [ghFlow, setGhFlow] = useState<DeviceFlowState | null>(null)
  const [fsSelectedId, setFsSelectedId] = useState<string>('default')
  const [fsLabel, setFsLabel] = useState('')
  const [fsAppId, setFsAppId] = useState(identities?.feishu.appId ?? '')
  const [fsSecret, setFsSecret] = useState('')
  const [fsFlow, setFsFlow] = useState<DeviceFlowState | null>(null)
  const [dtSelectedId, setDtSelectedId] = useState<string>('default')
  const [dtLabel, setDtLabel] = useState('')
  const [dtClientId, setDtClientId] = useState(identities?.dingtalk?.clientId ?? '')
  const [dtClientSecret, setDtClientSecret] = useState('')
  const [dtProbe, setDtProbe] = useState<{ ok: boolean; clientId: string | null; detail: string } | null>(null)
  const [probe, setProbe] = useState<FeishuProbeResponse | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [giteaSelectedId, setGiteaSelectedId] = useState<string>('')
  const [giteaBaseUrl, setGiteaBaseUrl] = useState('https://gitea.com')
  const [giteaToken, setGiteaToken] = useState('')
  const [tab, setTab] = useState<'github' | 'gitea' | 'feishu' | 'dingtalk'>('github')

  const ghTimer = useRef<number | null>(null)
  const fsTimer = useRef<number | null>(null)

  const githubList = identities?.githubList ?? []
  const giteaList = (identities?.repositories ?? []).filter((item) => item.provider === 'gitea')
  const feishuList = identities?.feishuList ?? []
  const dingtalkList = identities?.dingtalkList ?? []

  useEffect(() => {
    if (ghSelectedId === '__new__') return
    const item = githubList.find((i) => i.id === ghSelectedId) ?? githubList[0]
    if (item) {
      if (item.id !== ghSelectedId) setGhSelectedId(item.id)
      setGhLabel(item.label)
    }
  }, [githubList, ghSelectedId])

  useEffect(() => {
    if (fsSelectedId === '__new__') return
    const item = feishuList.find((i) => i.id === fsSelectedId) ?? feishuList[0]
    if (item) {
      if (item.id !== fsSelectedId) setFsSelectedId(item.id)
      setFsLabel(item.label)
      setFsAppId(item.appId ?? '')
    } else if (identities?.feishu.appId) {
      setFsAppId(identities.feishu.appId)
    }
  }, [feishuList, fsSelectedId, identities?.feishu.appId])

  useEffect(() => {
    if (dtSelectedId === '__new__') return
    const item = dingtalkList.find((i) => i.id === dtSelectedId) ?? dingtalkList[0]
    if (item) {
      if (item.id !== dtSelectedId) setDtSelectedId(item.id)
      setDtLabel(item.label)
      setDtClientId(item.clientId ?? '')
    } else if (identities?.dingtalk?.clientId) {
      setDtClientId(identities.dingtalk.clientId)
    }
  }, [dingtalkList, dtSelectedId, identities?.dingtalk?.clientId])

  useEffect(() => {
    if (giteaSelectedId === '__new__') return
    const item = giteaList.find((i) => i.id === giteaSelectedId) ?? giteaList[0]
    if (item) {
      if (item.id !== giteaSelectedId) setGiteaSelectedId(item.id)
      setGiteaBaseUrl(item.baseUrl)
    } else if (giteaSelectedId !== '__new__') {
      setGiteaSelectedId('__new__')
      setGiteaBaseUrl('https://gitea.com')
    }
  }, [giteaList, giteaSelectedId])

  useEffect(() => {
    return () => {
      if (ghTimer.current) clearTimeout(ghTimer.current)
      if (fsTimer.current) clearTimeout(fsTimer.current)
    }
  }, [])

  if (!identities) return <div className="skeleton">正在检查机器人身份…</div>

  const gh = identities.github
  const feishu = identities.feishu
  const dingtalk = identities.dingtalk
  const feishuProfileNames = (overview?.profiles ?? []).filter((p) => p.feishu).map((p) => p.name)
  const dingtalkProfileNames = (overview?.profiles ?? []).filter((p) => p.dingtalk).map((p) => p.name)

  const activeGh =
    ghSelectedId === '__new__'
      ? { id: '__new__', label: ghLabel || '新 GitHub 身份', loggedIn: false, login: null, detail: '' }
      : (githubList.find((i) => i.id === ghSelectedId) ?? { id: 'default', ...gh })
  const activeGitea =
    giteaSelectedId === '__new__'
      ? null
      : (giteaList.find((i) => i.id === giteaSelectedId) ?? null)
  const activeFeishu =
    fsSelectedId === '__new__'
      ? { id: '__new__', label: fsLabel || '新飞书机器人', configured: false, botReady: false, appId: fsAppId || null, strictMode: null, detail: '' }
      : (feishuList.find((i) => i.id === fsSelectedId) ?? { id: 'default', ...feishu })
  const activeDingtalk =
    dtSelectedId === '__new__'
      ? { id: '__new__', label: dtLabel || '新钉钉机器人', configured: false, clientId: dtClientId || null }
      : (dingtalkList.find((i) => i.id === dtSelectedId) ?? (dingtalk ? { id: 'default', label: '默认钉钉机器人', ...dingtalk } : { id: 'default', label: '默认钉钉机器人', configured: false, clientId: null }))

  const ghTargetRef = ghSelectedId === '__new__' ? undefined : activeGh.id
  const fsTargetRef = fsSelectedId === '__new__' ? undefined : activeFeishu.id
  const dtTargetRef = dtSelectedId === '__new__' ? undefined : activeDingtalk.id

  const refreshIdentity = async () => {
    setBusy('refresh')
    try {
      onIdentityUpdated(await client.identity(true))
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const startGhDevice = async () => {
    setBusy('gh-device')
    try {
      const flow = await client.startGithubDevice(ghTargetRef, ghLabel.trim() || undefined)
      setGhFlow(flow)
      if (flow.status === 'error' || !flow.code) {
        onToast('没能启动授权流程，看下方输出', true)
        return
      }
      const poll = async () => {
        if (!flow.id) return
        try {
          const res = await client.githubDeviceStatus(flow.id)
          setGhFlow((prev) =>
            prev ? { ...prev, status: res.status, output: res.output ?? prev.output } : null,
          )
          if (res.status === 'done') {
            onToast('GitHub 机器人已登录')
            setGhFlow(null)
            const fresh = await client.identity(true)
            onIdentityUpdated(fresh)
            if (ghSelectedId === '__new__' && fresh.githubList?.length) {
              setGhSelectedId(fresh.githubList[fresh.githubList.length - 1].id)
            }
            return
          }
          if (res.status === 'error' || res.status === 'unknown') {
            onToast('授权未完成', true)
            return
          }
          ghTimer.current = window.setTimeout(poll, 3000)
        } catch {
          ghTimer.current = window.setTimeout(poll, 5000)
        }
      }
      ghTimer.current = window.setTimeout(poll, 3000)
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const savePat = async () => {
    if (!ghToken.trim()) {
      onToast('先粘贴 token', true)
      return
    }
    setBusy('gh-pat')
    try {
      const res = await client.saveGithubToken(ghToken.trim(), ghTargetRef, ghLabel.trim() || undefined)
      onToast(res.ok ? 'GitHub 机器人已登录' : '登录未通过，看下方输出', !res.ok)
      setGhToken('')
      const fresh = await client.identity(true)
      onIdentityUpdated(fresh)
      if (res.ok && ghSelectedId === '__new__' && fresh.githubList?.length) {
        setGhSelectedId(fresh.githubList[fresh.githubList.length - 1].id)
      }
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const deleteGhIdentity = async (id: string) => {
    setBusy(`gh-del:${id}`)
    try {
      await client.deleteGithubIdentity(id)
      onToast('已删除 GitHub 机器人身份')
      const fresh = await client.identity(true)
      onIdentityUpdated(fresh)
      setGhSelectedId(fresh.githubList?.[0]?.id ?? 'default')
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const saveFeishu = async () => {
    setBusy('fs-save')
    try {
      const res = await client.saveFeishuApp(fsAppId.trim(), fsSecret.trim(), fsTargetRef, fsLabel.trim() || undefined)
      if (res.labelOnly) {
        onToast('已更新飞书机器人名称（凭证未修改）')
      } else {
        if (res.ok) onMarkPendingRestart(feishuProfileNames, '飞书凭证已更新')
        onToast(
          res.ok
            ? '飞书机器人已就绪；请重启已启用飞书的项目使新凭证生效'
            : '已写入配置，但机器人未就绪（看下方输出）',
          !res.ok,
        )
      }
      setFsSecret('')
      const fresh = await client.identity(true)
      onIdentityUpdated(fresh)
      if (fsSelectedId === '__new__' && fresh.feishuList?.length) {
        setFsSelectedId(fresh.feishuList[fresh.feishuList.length - 1].id)
      }
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const deleteFsIdentity = async (id: string) => {
    setBusy(`fs-del:${id}`)
    try {
      await client.deleteFeishuIdentity(id)
      onToast('已删除飞书机器人身份')
      const fresh = await client.identity(true)
      onIdentityUpdated(fresh)
      setFsSelectedId(fresh.feishuList?.[0]?.id ?? 'default')
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const saveDingtalk = async () => {
    setBusy('dt-save')
    try {
      const res = await client.saveDingtalkApp(dtClientId.trim(), dtClientSecret.trim(), dtTargetRef, dtLabel.trim() || undefined)
      setDtProbe({ ok: res.ok, clientId: res.clientId, detail: res.detail })
      if (res.synced?.length) {
        onMarkPendingRestart(res.synced, '钉钉应用凭证已更新')
      }
      const extra = res.unsynced?.length
        ? `；未运行的项目（${res.unsynced.join('、')}）请在启动后重新保存钉钉来源`
        : res.synced?.length
          ? `；已同步更新 ${res.synced.join('、')}，重启生效`
          : ''
      onToast(`钉钉机器人凭证有效并已保存${extra}`)
      setDtClientSecret('')
      const fresh = await client.identity(true)
      onIdentityUpdated(fresh)
      if (dtSelectedId === '__new__' && fresh.dingtalkList?.length) {
        setDtSelectedId(fresh.dingtalkList[fresh.dingtalkList.length - 1].id)
      }
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const deleteDtIdentity = async (id: string) => {
    setBusy(`dt-del:${id}`)
    try {
      await client.deleteDingtalkIdentity(id)
      onToast('已删除钉钉机器人身份')
      const fresh = await client.identity(true)
      onIdentityUpdated(fresh)
      setDtSelectedId(fresh.dingtalkList?.[0]?.id ?? 'default')
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const runDingtalkProbe = async () => {
    setBusy('dt-probe')
    try {
      const res = await client.dingtalkProbe(dtTargetRef)
      setDtProbe(res)
      if (res.clientId) setDtClientId(res.clientId)
      onToast(res.ok ? '钉钉凭证有效' : `钉钉凭证校验失败：${res.detail}`, !res.ok)
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const startFsDevice = async () => {
    setBusy('fs-device')
    try {
      const flow = await client.startFeishuDevice(fsTargetRef, fsLabel.trim() || undefined)
      setFsFlow(flow)
      const poll = async () => {
        if (!flow.id) return
        try {
          const res = await client.feishuDeviceStatus(flow.id)
          setFsFlow((prev) =>
            prev
              ? { ...prev, status: res.status, url: res.url ?? prev.url, output: res.output ?? prev.output }
              : null,
          )
          if (res.status === 'done') {
            onMarkPendingRestart(feishuProfileNames, '飞书凭证已更新')
            onToast('飞书机器人已就绪；请按下方指引在飞书后台开通权限并拉群')
            setFsFlow(null)
            const fresh = await client.identity(true)
            onIdentityUpdated(fresh)
            if (fsSelectedId === '__new__' && fresh.feishuList?.length) {
              setFsSelectedId(fresh.feishuList[fresh.feishuList.length - 1].id)
            } else if (fresh.feishu.appId) {
              setFsAppId(fresh.feishu.appId)
            }
            return
          }
          if (res.status === 'error') {
            onToast('授权未完成', true)
            return
          }
          fsTimer.current = window.setTimeout(poll, 4000)
        } catch {
          fsTimer.current = window.setTimeout(poll, 6000)
        }
      }
      fsTimer.current = window.setTimeout(poll, 4000)
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const runProbe = async () => {
    setBusy('fs-probe')
    try {
      const res = await client.feishuProbe(fsTargetRef)
      setProbe(res)
      if (res.appId) setFsAppId(res.appId)
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(null)
    }
  }

  const activeFeishuAppId = /^cli_[A-Za-z0-9]+$/.test((probe?.appId || activeFeishu.appId || fsAppId || '').trim())
    ? (probe?.appId || activeFeishu.appId || fsAppId || '').trim()
    : ''
  const feishuAppUrl = (sub: string) =>
    activeFeishuAppId ? `https://open.feishu.cn/app/${activeFeishuAppId}/${sub}` : 'https://open.feishu.cn/app'

  const identityTabs: { id: 'github' | 'gitea' | 'feishu' | 'dingtalk'; label: string; ok: boolean; statusText: string }[] = [
    { id: 'github', label: 'GitHub 机器人', ok: gh.loggedIn, statusText: gh.loggedIn ? '已登录' : '未登录' },
    { id: 'gitea', label: 'Gitea 身份', ok: Boolean(identities.repositories?.some(item => item.provider === 'gitea' && item.configured)), statusText: identities.repositories?.some(item => item.provider === 'gitea' && item.configured) ? '已配置' : '未配置' },
    {
      id: 'feishu',
      label: '飞书机器人',
      ok: feishu.botReady,
      statusText: feishu.botReady ? '已就绪' : feishu.configured ? '未就绪' : '未配置',
    },
    {
      id: 'dingtalk',
      label: '钉钉机器人',
      ok: Boolean(dingtalk?.configured),
      statusText: dingtalk?.configured ? '已配置' : '未配置',
    },
  ]

  return (
    <div className="studio-id-page">
      <div className="studio-cfg-source-bar">
        <div className="studio-segments" role="tablist" aria-label="身份渠道">
          {identityTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? 'active' : ''}
              onClick={() => setTab(item.id)}
            >
              <SourceIcon id={item.id} size={15} fallback={item.id === 'gitea' ? 'repo' : 'radio'} />
              <span>{item.label}</span>
              <span className={`studio-id-tab-dot ${item.ok ? 'is-ok' : 'is-warn'}`} title={item.statusText} />
            </button>
          ))}
        </div>
        <button type="button" className="sm" disabled={busy === 'refresh'} onClick={refreshIdentity}>
          <Icon name="refresh" size={13} />
          {busy === 'refresh' ? '检查中…' : '重新检查'}
        </button>
      </div>

      <div className="scroll-pane">
      {tab === 'github' ? (
      <div className="card studio-id-card">
        <div className="studio-id-head">
          <div className="studio-id-icon-box">
            <SourceIcon id="github" size={20} fallback="repo" />
          </div>
          <div className="studio-id-head-copy">
            <h2>GitHub 机器人</h2>
            <p>用于读取代码仓库、创建分支与提交 PR；支持配置多个账号并在新建项目时按需选择。</p>
          </div>
          <div className="studio-id-head-actions">
            <span className={`studio-res-pill ${activeGh.loggedIn ? 'ok' : 'warn'}`}>
              <span className={`studio-id-tab-dot ${activeGh.loggedIn ? 'is-ok' : 'is-warn'}`} />
              {activeGh.loggedIn ? `已登录 ${activeGh.login ?? ''}`.trim() : '未登录'}
            </span>
            {ghSelectedId !== '__new__' && activeGh.id !== 'default' ? (
              <button
                type="button"
                className="studio-icon-action studio-danger-icon"
                title="删除此身份"
                aria-label="删除此 GitHub 身份"
                disabled={busy === `gh-del:${activeGh.id}`}
                onClick={() => deleteGhIdentity(activeGh.id)}
              >
                <Icon name="trash" size={15} />
              </button>
            ) : null}
          </div>
        </div>

        <div className="studio-id-accounts">
          {githubList.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`studio-id-account${ghSelectedId === item.id ? ' is-active' : ''}`}
              onClick={() => {
                setGhSelectedId(item.id)
                setGhLabel(item.label)
                setGhFlow(null)
              }}
            >
              <span className={`studio-id-tab-dot ${item.loggedIn ? 'is-ok' : 'is-warn'}`} />
              <span>{item.label}</span>
              <span className="studio-id-account-meta">
                {item.login ? `@${item.login}` : item.loggedIn ? '已登录' : '未登录'}
              </span>
            </button>
          ))}
          <button
            type="button"
            className={`studio-id-account is-add${ghSelectedId === '__new__' ? ' is-active' : ''}`}
            onClick={() => {
              setGhSelectedId('__new__')
              setGhLabel('')
              setGhToken('')
              setGhFlow(null)
            }}
          >
            <Icon name="plus" size={13} />
            新增身份
          </button>
        </div>

        {ghFlow ? (
          <div className="studio-id-flow">
            <div className="row" style={{ gap: 10 }}>
              <span className="muted" style={{ fontSize: 12 }}>一次性验证码</span>
              <b className="studio-id-flow-code">{ghFlow.code}</b>
              <button
                type="button"
                className="sm"
                onClick={async () => {
                  if (ghFlow.code) {
                    await copyToClipboard(ghFlow.code)
                    onToast('已复制一次性验证码')
                  }
                }}
              >
                <Icon name="copy" size={13} />
                复制
              </button>
              <span className="spacer" />
              <span className="muted" style={{ fontSize: 12 }}>
                {ghFlow.status === 'done'
                  ? '授权完成'
                  : ghFlow.status === 'error'
                    ? '授权失败'
                    : '等待你在浏览器里授权…'}
              </span>
            </div>
            <div className="studio-id-actions">
              {ghFlow.url ? (
                <a className="btn sm primary" href={ghFlow.url} target="_blank" rel="noopener noreferrer">
                  <Icon name="external" size={13} />
                  打开 GitHub 授权页
                </a>
              ) : null}
              <button
                type="button"
                className="sm"
                onClick={async () => {
                  if (ghTimer.current) clearTimeout(ghTimer.current)
                  if (ghFlow.id) await client.cancelGithubDevice(ghFlow.id).catch(() => {})
                  setGhFlow(null)
                }}
              >
                取消
              </button>
            </div>
            {ghFlow.output ? <pre style={{ maxHeight: 140 }}>{ghFlow.output}</pre> : null}
          </div>
        ) : null}

        <div className="studio-id-section">
          <div className="field" style={{ maxWidth: 360 }}>
            <label>身份名称（备注）</label>
            <input
              value={ghLabel}
              onChange={(e) => setGhLabel(e.target.value)}
              placeholder={ghSelectedId === '__new__' ? '例如：工作号、开源小号' : '默认 GitHub 机器人'}
            />
          </div>

          <div className="studio-id-actions">
            <button type="button" className="primary" disabled={busy === 'gh-device'} onClick={startGhDevice}>
              <Icon name="external" size={14} />
              {busy === 'gh-device' ? '处理中…' : '浏览器授权登录'}
            </button>
            <span className="studio-id-note">点击后将验证码填入 <code>github.com/login/device</code> 即可完成绑定。</span>
          </div>

          <div className="studio-id-or-row">
            <input
              type="password"
              value={ghToken}
              onChange={(e) => setGhToken(e.target.value)}
              placeholder="或粘贴 Personal Access Token（需 repo 权限）"
              style={{ flex: 1, minWidth: 240 }}
            />
            <button type="button" disabled={busy === 'gh-pat'} onClick={savePat}>
              <Icon name="key" size={14} />
              {busy === 'gh-pat' ? '处理中…' : '用 Token 登录'}
            </button>
          </div>
        </div>

        {'detail' in activeGh && activeGh.detail ? (
          <details className="studio-id-raw">
            <summary>查看原始诊断输出</summary>
            <pre>{activeGh.detail}</pre>
          </details>
        ) : null}
      </div>
      ) : null}

      {tab === 'gitea' ? (
      <div className="card studio-id-card">
        <div className="studio-id-head">
          <div className="studio-id-icon-box">
            <SourceIcon id="gitea" size={20} fallback="repo" />
          </div>
          <div className="studio-id-head-copy">
            <h2>Gitea 身份</h2>
            <p>为每个 Gitea 站点单独保存 PAT；令牌仅在服务端用于认证请求，不会回传浏览器。</p>
          </div>
          <div className="studio-id-head-actions">
            <span className={`studio-res-pill ${activeGitea?.configured ? 'ok' : 'warn'}`}>
              <span className={`studio-id-tab-dot ${activeGitea?.configured ? 'is-ok' : 'is-warn'}`} />
              {activeGitea?.configured ? `已配置 ${activeGitea.login ?? ''}`.trim() : '未配置'}
            </span>
            {activeGitea ? (
              <button
                type="button"
                className="studio-icon-action studio-danger-icon"
                title="删除此身份"
                aria-label="删除此 Gitea 身份"
                disabled={busy === `gitea-clear:${activeGitea.id}`}
                onClick={async () => {
                  setBusy(`gitea-clear:${activeGitea.id}`)
                  try {
                    const result = await client.saveGiteaIdentity({ baseUrl: activeGitea.baseUrl, id: activeGitea.id, clear: true })
                    if (result.synced?.length) onMarkPendingRestart(result.synced, 'Gitea 凭据已删除')
                    const pending = result.unsynced?.length ? `；离线项目待同步：${result.unsynced.join('、')}` : ''
                    onToast(`已删除 ${activeGitea.baseUrl} 的 Gitea 凭据${pending}`)
                    const fresh = await client.identity(true)
                    onIdentityUpdated(fresh)
                    const next = (fresh.repositories ?? []).find((item) => item.provider === 'gitea')
                    if (next) {
                      setGiteaSelectedId(next.id)
                      setGiteaBaseUrl(next.baseUrl)
                    } else {
                      setGiteaSelectedId('__new__')
                      setGiteaBaseUrl('https://gitea.com')
                    }
                    setGiteaToken('')
                  } catch (error: any) {
                    onToast(error.message, true)
                  } finally {
                    setBusy(null)
                  }
                }}
              >
                <Icon name="trash" size={15} />
              </button>
            ) : null}
          </div>
        </div>

        <div className="studio-id-accounts">
          {giteaList.map((item) => {
            let host = item.baseUrl
            try {
              host = new URL(item.baseUrl).host + (new URL(item.baseUrl).pathname !== '/' ? new URL(item.baseUrl).pathname : '')
            } catch {
              // keep raw baseUrl
            }
            return (
              <button
                key={item.id}
                type="button"
                className={`studio-id-account${giteaSelectedId === item.id ? ' is-active' : ''}`}
                onClick={() => {
                  setGiteaSelectedId(item.id)
                  setGiteaBaseUrl(item.baseUrl)
                  setGiteaToken('')
                }}
              >
                <span className={`studio-id-tab-dot ${item.configured ? 'is-ok' : 'is-warn'}`} />
                <span>{host}</span>
                <span className="studio-id-account-meta">
                  {item.login ? `@${item.login}` : item.configured ? '已配置' : '未配置'}
                </span>
              </button>
            )
          })}
          <button
            type="button"
            className={`studio-id-account is-add${giteaSelectedId === '__new__' ? ' is-active' : ''}`}
            onClick={() => {
              setGiteaSelectedId('__new__')
              setGiteaBaseUrl('https://gitea.com')
              setGiteaToken('')
            }}
          >
            <Icon name="plus" size={13} />
            新增站点
          </button>
        </div>

        <div className="studio-id-section">
          <div className="form-grid">
            <div className="field">
              <label>站点地址</label>
              <input
                value={giteaBaseUrl}
                onChange={(e) => setGiteaBaseUrl(e.target.value)}
                placeholder="https://gitea.example.com/git"
              />
            </div>
            <div className="field">
              <label>PAT（Personal Access Token）</label>
              <input
                type="password"
                value={giteaToken}
                onChange={(e) => setGiteaToken(e.target.value)}
                placeholder={activeGitea?.configured ? '已配置，留空则不修改' : '填写 Gitea Personal Access Token'}
              />
            </div>
          </div>
          <div className="studio-id-actions">
            <button
              type="button"
              className="primary"
              disabled={busy === 'gitea-save'}
              onClick={async () => {
                setBusy('gitea-save')
                try {
                  const targetUrl = giteaBaseUrl.trim()
                  const result = await client.saveGiteaIdentity({
                    baseUrl: targetUrl,
                    id: activeGitea?.id,
                    token: giteaToken || undefined,
                  })
                  setGiteaToken('')
                  if (result.synced?.length) onMarkPendingRestart(result.synced, 'Gitea 仓库凭据已更新')
                  const pending = result.unsynced?.length ? `；离线或未同步项目：${result.unsynced.join('、')}` : ''
                  onToast(`Gitea 身份已验证并保存${pending}`)
                  const fresh = await client.identity(true)
                  onIdentityUpdated(fresh)
                  const matched = (fresh.repositories ?? []).find((item) => item.id === result.id)
                    ?? (fresh.repositories ?? []).find(
                      (item) => item.provider === 'gitea' && item.baseUrl === targetUrl.replace(/\/+$/, ''),
                    )
                    ?? (fresh.repositories ?? []).find((item) => item.provider === 'gitea')
                  if (matched) setGiteaSelectedId(matched.id)
                } catch (error: any) {
                  onToast(error.message, true)
                } finally {
                  setBusy(null)
                }
              }}
            >
              <Icon name="check" size={14} />
              {busy === 'gitea-save' ? '验证中…' : '保存并验证'}
            </button>
            <span className="studio-id-note">支持非默认端口和部署子路径。</span>
          </div>
        </div>
      </div>
      ) : null}

      {tab === 'feishu' ? (
      <div className="card studio-id-card">
        <div className="studio-id-head">
          <div className="studio-id-icon-box">
            <SourceIcon id="feishu" size={20} fallback="radio" />
          </div>
          <div className="studio-id-head-copy">
            <h2>飞书机器人</h2>
            <p>支持配置多个飞书自建应用并在各项目按需绑定；已有应用填凭证即可，没有应用可通过浏览器授权新建。</p>
          </div>
          <div className="studio-id-head-actions">
            <span className={`studio-res-pill ${activeFeishu.botReady ? 'ok' : 'warn'}`}>
              <span className={`studio-id-tab-dot ${activeFeishu.botReady ? 'is-ok' : 'is-warn'}`} />
              {activeFeishu.botReady ? '已就绪' : activeFeishu.configured ? '已配置 · 未就绪' : '未配置'}
            </span>
            {fsSelectedId !== '__new__' && activeFeishu.id !== 'default' ? (
              <button
                type="button"
                className="studio-icon-action studio-danger-icon"
                title="删除此身份"
                aria-label="删除此飞书身份"
                disabled={busy === `fs-del:${activeFeishu.id}`}
                onClick={() => deleteFsIdentity(activeFeishu.id)}
              >
                <Icon name="trash" size={15} />
              </button>
            ) : null}
          </div>
        </div>

        <div className="studio-id-accounts">
          {feishuList.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`studio-id-account${fsSelectedId === item.id ? ' is-active' : ''}`}
              onClick={() => {
                setFsSelectedId(item.id)
                setFsLabel(item.label)
                setFsAppId(item.appId ?? '')
                setFsSecret('')
                setFsFlow(null)
                setProbe(null)
              }}
            >
              <span className={`studio-id-tab-dot ${item.botReady ? 'is-ok' : 'is-warn'}`} />
              <span>{item.label}</span>
              <span className="studio-id-account-meta">{item.appId || '未配置'}</span>
            </button>
          ))}
          <button
            type="button"
            className={`studio-id-account is-add${fsSelectedId === '__new__' ? ' is-active' : ''}`}
            onClick={() => {
              setFsSelectedId('__new__')
              setFsLabel('')
              setFsAppId('')
              setFsSecret('')
              setFsFlow(null)
              setProbe(null)
            }}
          >
            <Icon name="plus" size={13} />
            新增飞书机器人
          </button>
        </div>

        {fsFlow ? (
          <div className="studio-id-flow">
            <div className="row" style={{ gap: 10 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                {fsFlow.status === 'done'
                  ? '授权完成'
                  : fsFlow.status === 'error'
                    ? '授权失败'
                    : '等待你在飞书页面完成授权…'}
              </span>
              {fsFlow.code ? <span className="studio-res-pill mono">用户码 {fsFlow.code}</span> : null}
            </div>
            <div className="studio-id-actions">
              {fsFlow.url ? (
                <a className="btn sm primary" href={fsFlow.url} target="_blank" rel="noopener noreferrer">
                  <Icon name="external" size={13} />
                  打开飞书授权页
                </a>
              ) : (
                <span className="muted">正在生成链接…</span>
              )}
              <button
                type="button"
                className="sm"
                onClick={async () => {
                  if (fsTimer.current) clearTimeout(fsTimer.current)
                  if (fsFlow.id) await client.cancelFeishuDevice(fsFlow.id).catch(() => {})
                  setFsFlow(null)
                }}
              >
                取消
              </button>
            </div>
            {fsFlow.qr ? (
              <pre className="qr" style={{ fontSize: 8, lineHeight: 1, overflow: 'hidden' }}>
                {fsFlow.qr}
              </pre>
            ) : null}
            {fsFlow.output ? <pre style={{ maxHeight: 120 }}>{fsFlow.output}</pre> : null}
          </div>
        ) : null}

        <div className="studio-id-section">
          <div className="field" style={{ maxWidth: 360 }}>
            <label>身份名称（备注）</label>
            <input
              value={fsLabel}
              onChange={(e) => setFsLabel(e.target.value)}
              placeholder={fsSelectedId === '__new__' ? '例如：研发群机器人、测试群机器人' : '默认飞书机器人'}
            />
          </div>

          <div className="form-grid">
            <div className="field">
              <label>App ID</label>
              <input value={fsAppId} onChange={(e) => setFsAppId(e.target.value)} placeholder="cli_…" />
            </div>
            <div className="field">
              <label>App Secret</label>
              <input
                type="password"
                value={fsSecret}
                onChange={(e) => setFsSecret(e.target.value)}
                placeholder="留空则不修改"
              />
            </div>
          </div>

          <div className="studio-id-actions">
            <button type="button" className="primary" disabled={busy === 'fs-save'} onClick={saveFeishu}>
              <Icon name="check" size={14} />
              {busy === 'fs-save' ? '处理中…' : '保存并验证'}
            </button>
            <button type="button" disabled={busy === 'fs-device'} onClick={startFsDevice}>
              <Icon name="external" size={14} />
              {busy === 'fs-device' ? '处理中…' : '浏览器授权（新建应用）'}
            </button>
            <button type="button" disabled={busy === 'fs-probe'} onClick={runProbe}>
              <Icon name="doctor" size={14} />
              {busy === 'fs-probe' ? '检查中…' : '检查能力'}
            </button>
            {activeFeishu.strictMode ? (
              <span className="studio-res-pill mono">strict-mode: {activeFeishu.strictMode}</span>
            ) : null}
          </div>

          <p className="studio-id-note" style={{ margin: 0 }}>
            「浏览器授权」仅创建新应用并写入凭证（<code>lark-cli</code> 不支持静默开通敏感权限），请按下方 4 步指引完成权限、长连接、发布与拉群。
          </p>
        </div>

        {probe ? (
          <div className="studio-id-checks">
            <div className={`check ${probe.botOk ? 'ok' : 'fail'}`}>
              <span className={`dot ${probe.botOk ? 'ok' : 'fail'}`} />
              <span className="title">应用凭证</span>
              <span className="detail">{probe.appId ? `appId ${probe.appId}` : (probe.error ?? '')}</span>
            </div>
            <div className={`check ${!probe.botOk ? 'fail' : probe.chats ? 'ok' : 'warn'}`}>
              <span className={`dot ${!probe.botOk ? 'fail' : probe.chats ? 'ok' : 'warn'}`} />
              <span className="title">列出机器人已加入的群</span>
              <span className="detail">
                {!probe.botOk
                  ? (probe.error ?? '')
                  : probe.chats
                    ? `${probe.chats} 个群`
                    : '0 个群（请先把机器人拉入目标飞书群）'}
              </span>
            </div>
            <div
              className={`check ${
                probe.historyOk === true ? 'ok' : probe.historyOk === null ? 'warn' : 'fail'
              }`}
            >
              <span
                className={`dot ${
                  probe.historyOk === true ? 'ok' : probe.historyOk === null ? 'warn' : 'fail'
                }`}
              />
              <span className="title">读取群历史（补收依赖）</span>
              <span className="detail">
                {probe.historyOk === true
                  ? '可以读取'
                  : probe.historyOk === null
                    ? '待检测：先把机器人拉入飞书群后再点「检查能力」'
                    : `${probe.code ? `错误 ${probe.code}：` : ''}${probe.error ?? '不可用'}`}
              </span>
            </div>
          </div>
        ) : null}
        {probe?.hint ? <p className="studio-id-note" style={{ margin: 0 }}>{probe.hint}</p> : null}

        <details open={!probe || probe.historyOk !== true} className="studio-id-guide">
          <summary>
            <span>飞书新建应用必做 4 步配置指引</span>
            {activeFeishuAppId ? (
              <span className="studio-res-pill mono">{activeFeishuAppId}</span>
            ) : null}
          </summary>

          <ol className="studio-id-steps">
            <li className="studio-id-step">
              <span className="studio-id-step-num">1</span>
              <div className="studio-id-step-body">
                <strong>批量开通应用权限</strong>
                <div className="studio-id-actions">
                  <button
                    type="button"
                    className="sm"
                    onClick={async () => {
                      await copyToClipboard(FEISHU_BATCH_SCOPES_JSON)
                      onToast('已复制批量导入 JSON，去飞书后台点「批量导入/导出权限」粘贴即可')
                    }}
                  >
                    <Icon name="copy" size={13} />
                    复制批量导入 JSON
                  </button>
                  <button
                    type="button"
                    className="sm"
                    onClick={async () => {
                      await copyToClipboard(FEISHU_SCOPE_LIST.map((s) => s.scope).join('\n'))
                      onToast('已复制权限名清单')
                    }}
                  >
                    <Icon name="copy" size={13} />
                    仅复制权限名
                  </button>
                  <a className="btn sm" href={feishuAppUrl('auth')} target="_blank" rel="noopener noreferrer">
                    <Icon name="external" size={13} />
                    权限管理页
                  </a>
                </div>
                <div>进入「开发配置 → 权限管理」，点击右上角<b>「批量导入/导出权限」</b>粘贴 JSON 并确认以下 5 项权限：</div>
                <ul className="studio-id-scope-list">
                  {FEISHU_SCOPE_LIST.map((s) => (
                    <li key={s.scope}>
                      <code>{s.scope}</code> <span className="muted">— {s.why}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </li>

            <li className="studio-id-step">
              <span className="studio-id-step-num">2</span>
              <div className="studio-id-step-body">
                <strong>启用机器人能力并配置长连接事件与卡片回调</strong>
                <div className="studio-id-actions">
                  <a className="btn sm" href={feishuAppUrl('bot')} target="_blank" rel="noopener noreferrer">
                    <Icon name="external" size={13} />
                    机器人能力页
                  </a>
                  <a className="btn sm" href={feishuAppUrl('event')} target="_blank" rel="noopener noreferrer">
                    <Icon name="external" size={13} />
                    事件与回调页
                  </a>
                  <button
                    type="button"
                    className="sm"
                    onClick={async () => {
                      await copyToClipboard('im.message.receive_v1')
                      onToast('已复制事件名 im.message.receive_v1')
                    }}
                  >
                    <Icon name="copy" size={13} />
                    复制消息事件
                  </button>
                  <button
                    type="button"
                    className="sm"
                    onClick={async () => {
                      await copyToClipboard('card.action.trigger')
                      onToast('已复制回调名 card.action.trigger')
                    }}
                  >
                    <Icon name="copy" size={13} />
                    复制卡片回调
                  </button>
                </div>
                <div>
                  在「应用能力 → 机器人」确认已添加能力，并在「事件与回调」完成两处长连接配置：
                </div>
                <ul className="studio-id-scope-list">
                  <li>
                    <b>事件配置（必选）</b>：选择「使用长连接接收事件」，添加 <code>im.message.receive_v1</code>。若提示未检测到连接，先启动一次已开启飞书的项目（或启用全局助手飞书接入）再保存。
                  </li>
                  <li>
                    <b>回调配置（全局助手推荐）</b>：选择「使用长连接接收回调」，添加 <code>card.action.trigger</code>（卡片回传交互），用于点击飞书审批卡片里的「确认执行 / 取消」按钮。未配置时仍可回复 <code>确认 短码</code> / <code>取消 短码</code> 审批。
                  </li>
                </ul>
              </div>
            </li>

            <li className="studio-id-step">
              <span className="studio-id-step-num">3</span>
              <div className="studio-id-step-body">
                <strong>创建版本并申请发布（权限生效必做）</strong>
                <div className="studio-id-actions">
                  <a className="btn sm" href={feishuAppUrl('version')} target="_blank" rel="noopener noreferrer">
                    <Icon name="external" size={13} />
                    版本管理与发布页
                  </a>
                </div>
                <div>权限勾选后不会立即生效，需点击「创建版本」并「申请线上发布」，由企业管理员审批通过。</div>
              </div>
            </li>

            <li className="studio-id-step">
              <span className="studio-id-step-num">4</span>
              <div className="studio-id-step-body">
                <strong>把机器人拉进目标群并检查能力</strong>
                <div>在飞书目标群「群设置 → 群机器人 → 添加机器人」添加该应用，最后点击上方「检查能力」确认三项全部变绿。</div>
              </div>
            </li>
          </ol>
        </details>

        {'detail' in activeFeishu && activeFeishu.detail ? (
          <details className="studio-id-raw">
            <summary>查看原始诊断输出</summary>
            <pre>{activeFeishu.detail}</pre>
          </details>
        ) : null}
      </div>
      ) : null}

      {tab === 'dingtalk' ? (
      <div className="card studio-id-card">
        <div className="studio-id-head">
          <div className="studio-id-icon-box">
            <SourceIcon id="dingtalk" size={20} fallback="radio" />
          </div>
          <div className="studio-id-head-copy">
            <h2>钉钉机器人</h2>
            <p>支持配置多个企业内部应用凭证（Stream 长连接模式）；每个项目可选择对应机器人并按群或私聊隔离。</p>
          </div>
          <div className="studio-id-head-actions">
            <span className={`studio-res-pill ${activeDingtalk.configured ? 'ok' : 'warn'}`}>
              <span className={`studio-id-tab-dot ${activeDingtalk.configured ? 'is-ok' : 'is-warn'}`} />
              {activeDingtalk.configured ? `已配置 ${activeDingtalk.clientId ?? ''}`.trim() : '未配置'}
            </span>
            {dtSelectedId !== '__new__' && activeDingtalk.id !== 'default' ? (
              <button
                type="button"
                className="studio-icon-action studio-danger-icon"
                title="删除此身份"
                aria-label="删除此钉钉身份"
                disabled={busy === `dt-del:${activeDingtalk.id}`}
                onClick={() => deleteDtIdentity(activeDingtalk.id)}
              >
                <Icon name="trash" size={15} />
              </button>
            ) : null}
          </div>
        </div>

        <div className="studio-id-accounts">
          {dingtalkList.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`studio-id-account${dtSelectedId === item.id ? ' is-active' : ''}`}
              onClick={() => {
                setDtSelectedId(item.id)
                setDtLabel(item.label)
                setDtClientId(item.clientId ?? '')
                setDtClientSecret('')
                setDtProbe(null)
              }}
            >
              <span className={`studio-id-tab-dot ${item.configured ? 'is-ok' : 'is-warn'}`} />
              <span>{item.label}</span>
              <span className="studio-id-account-meta">{item.clientId || '未配置'}</span>
            </button>
          ))}
          <button
            type="button"
            className={`studio-id-account is-add${dtSelectedId === '__new__' ? ' is-active' : ''}`}
            onClick={() => {
              setDtSelectedId('__new__')
              setDtLabel('')
              setDtClientId('')
              setDtClientSecret('')
              setDtProbe(null)
            }}
          >
            <Icon name="plus" size={13} />
            新增钉钉机器人
          </button>
        </div>

        <div className="studio-id-section">
          <div className="field" style={{ maxWidth: 360 }}>
            <label>身份名称（备注）</label>
            <input
              value={dtLabel}
              onChange={(e) => setDtLabel(e.target.value)}
              placeholder={dtSelectedId === '__new__' ? '例如：研发钉钉机器人、客服机器人' : '默认钉钉机器人'}
            />
          </div>

          <div className="form-grid">
            <div className="field">
              <label>Client ID（AppKey）</label>
              <input
                value={dtClientId}
                onChange={(e) => setDtClientId(e.target.value)}
                placeholder="dingxxxxxxxxxxxxxxxx"
              />
            </div>
            <div className="field">
              <label>Client Secret（AppSecret）</label>
              <input
                type="password"
                value={dtClientSecret}
                onChange={(e) => setDtClientSecret(e.target.value)}
                placeholder={activeDingtalk.configured ? '已配置，留空则不修改' : '填写钉钉应用 AppSecret'}
              />
            </div>
          </div>

          <div className="studio-id-actions">
            <button type="button" className="primary" disabled={busy === 'dt-save'} onClick={saveDingtalk}>
              <Icon name="check" size={14} />
              {busy === 'dt-save' ? '验证中…' : '保存并验证'}
            </button>
            <a
              className="btn"
              href="https://open-dev.dingtalk.com/fe/app#/corp/app"
              target="_blank"
              rel="noopener noreferrer"
            >
              <Icon name="external" size={14} />
              钉钉开放平台
            </a>
            <button type="button" disabled={busy === 'dt-probe'} onClick={runDingtalkProbe}>
              <Icon name="doctor" size={14} />
              {busy === 'dt-probe' ? '检查中…' : '检查凭证'}
            </button>
          </div>

          <p className="studio-id-note" style={{ margin: 0 }}>
            钉钉开放平台暂不支持命令行扫码创建，请前往浏览器创建企业内部应用并添加「机器人」能力，再按下方 4 步指引完成配置。
          </p>
        </div>

        {dtProbe ? (
          <div className="studio-id-checks">
            <div className={`check ${dtProbe.ok ? 'ok' : 'fail'}`}>
              <span className={`dot ${dtProbe.ok ? 'ok' : 'fail'}`} />
              <span className="title">应用凭证</span>
              <span className="detail">{dtProbe.detail}</span>
            </div>
          </div>
        ) : null}

        <details open={!dingtalk?.configured} className="studio-id-guide">
          <summary>钉钉机器人 4 步配置指引（创建应用、开启 Stream、发布与拉群）</summary>
          <ol className="studio-id-steps">
            <li className="studio-id-step">
              <span className="studio-id-step-num">1</span>
              <div className="studio-id-step-body">
                <strong>创建企业内部应用并添加机器人能力</strong>
                <div className="studio-id-actions">
                  <a
                    className="btn sm"
                    href="https://open-dev.dingtalk.com/fe/app#/corp/app"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <Icon name="external" size={13} />
                    打开企业内部应用列表
                  </a>
                </div>
                <div>点击右上角「创建应用」填写名称与描述；进入应用后在「添加应用能力」中添加「机器人」。</div>
              </div>
            </li>

            <li className="studio-id-step">
              <span className="studio-id-step-num">2</span>
              <div className="studio-id-step-body">
                <strong>复制凭证并填写到上方「保存并验证」</strong>
                <div>
                  在「基础信息 → 凭证与基础信息」复制 <code>Client ID (AppKey)</code> 和 <code>Client Secret (AppSecret)</code>，填入上方并保存验证。
                </div>
              </div>
            </li>

            <li className="studio-id-step">
              <span className="studio-id-step-num">3</span>
              <div className="studio-id-step-body">
                <strong>配置机器人消息接收模式为 Stream 模式</strong>
                <div>进入「应用能力 → 机器人」，开启开关并将「消息接收模式」设为<b>「Stream 模式」</b>保存（无需公网域名）。</div>
              </div>
            </li>

            <li className="studio-id-step">
              <span className="studio-id-step-num">4</span>
              <div className="studio-id-step-body">
                <strong>发布应用并拉入目标群聊</strong>
                <div>在「应用发布 → 版本管理与发布」创建新版本并发布，再把机器人添加到目标群聊并在对应项目配置页启用钉钉来源。</div>
              </div>
            </li>
          </ol>
        </details>
      </div>
      ) : null}
      </div>
    </div>
  )
}
