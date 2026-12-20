import type { DeviceFlowState, FeishuProbeResponse, IdentityResponse, OverviewResponse } from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { client, copyToClipboard } from '../api/client'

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
      if (res.ok) onMarkPendingRestart(feishuProfileNames, '飞书凭证已更新')
      onToast(
        res.ok
          ? '飞书机器人已就绪；请重启已启用飞书的 profile 使新凭证生效'
          : '已写入配置，但机器人未就绪（看下方输出）',
        !res.ok,
      )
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
        ? `；未运行的 profile（${res.unsynced.join('、')}）请在启动后重新保存钉钉来源`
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
    <>
      <div className="tabs">
        {identityTabs.map((item) => (
          <button
            key={item.id}
            type="button"
            className={tab === item.id ? 'active' : ''}
            onClick={() => setTab(item.id)}
          >
            {item.label}
            <span className={`tag ${item.ok ? 'ok' : 'warn'}`} style={{ marginLeft: 6 }}>
              {item.statusText}
            </span>
          </button>
        ))}
      </div>
      <div className="scroll-pane">
      {tab === 'github' ? (
      <div className="card">
        <div className="card-head">
          <h2>GitHub 机器人</h2>
          <span className="spacer" />
          {activeGh.loggedIn ? (
            <span className="tag ok">已登录 {activeGh.login ?? ''}</span>
          ) : (
            <span className="tag warn">未登录</span>
          )}
          <button type="button" className="sm" disabled={busy === 'refresh'} onClick={refreshIdentity}>
            {busy === 'refresh' ? '检查中…' : '重新检查'}
          </button>
          {ghSelectedId !== '__new__' && activeGh.id !== 'default' ? (
            <button
              type="button"
              className="sm"
              disabled={busy === `gh-del:${activeGh.id}`}
              onClick={() => deleteGhIdentity(activeGh.id)}
            >
              删除此身份
            </button>
          ) : null}
        </div>
        <p className="muted" style={{ margin: '0 0 12px' }}>
          superagent 用对应身份读仓库、提 PR；可配置多个 GitHub 账号，在新建 profile 时按需选择。
        </p>

        <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
          {githubList.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`sm ${ghSelectedId === item.id ? 'primary' : ''}`}
              onClick={() => {
                setGhSelectedId(item.id)
                setGhLabel(item.label)
                setGhFlow(null)
              }}
            >
              {item.label}
              {item.login ? ` (@${item.login})` : item.loggedIn ? ' (已登录)' : ' (未登录)'}
            </button>
          ))}
          <button
            type="button"
            className={`sm ${ghSelectedId === '__new__' ? 'primary' : ''}`}
            onClick={() => {
              setGhSelectedId('__new__')
              setGhLabel('')
              setGhToken('')
              setGhFlow(null)
            }}
          >
            + 新增身份
          </button>
        </div>

        <div className="field" style={{ marginBottom: 12, maxWidth: 320 }}>
          <label>身份名称（备注）</label>
          <input
            value={ghLabel}
            onChange={(e) => setGhLabel(e.target.value)}
            placeholder={ghSelectedId === '__new__' ? '例如：工作号、开源小号' : '默认 GitHub 机器人'}
          />
        </div>

        {ghFlow ? (
          <div className="card" style={{ margin: '0 0 12px' }}>
            <div className="row" style={{ marginBottom: 8 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                一次性码
              </span>
              <b className="mono" style={{ fontSize: 20, letterSpacing: 2, userSelect: 'all' }}>
                {ghFlow.code}
              </b>
              <span style={{ flex: 1 }} />
              <span className="muted" style={{ fontSize: 12 }}>
                {ghFlow.status === 'done'
                  ? '授权完成'
                  : ghFlow.status === 'error'
                    ? '失败'
                    : '等待你在浏览器里授权…'}
              </span>
            </div>
            <div className="row">
              {ghFlow.url ? (
                <a className="btn primary" href={ghFlow.url} target="_blank" rel="noopener noreferrer">
                  打开 GitHub 授权页
                </a>
              ) : null}
              <button
                type="button"
                onClick={async () => {
                  if (ghTimer.current) clearTimeout(ghTimer.current)
                  if (ghFlow.id) await client.cancelGithubDevice(ghFlow.id).catch(() => {})
                  setGhFlow(null)
                }}
              >
                取消
              </button>
            </div>
            {ghFlow.output ? <pre style={{ marginTop: 10, maxHeight: 140 }}>{ghFlow.output}</pre> : null}
          </div>
        ) : null}

        <div className="row">
          <button type="button" className="primary" disabled={busy === 'gh-device'} onClick={startGhDevice}>
            {busy === 'gh-device' ? '处理中…' : '浏览器授权登录'}
          </button>
          <span className="muted">点一下，把验证码填到 github.com/login/device 即可</span>
        </div>

        <div className="row" style={{ marginTop: 12 }}>
          <input
            type="password"
            value={ghToken}
            onChange={(e) => setGhToken(e.target.value)}
            placeholder="或用 Personal Access Token（repo 权限）"
            style={{ flex: 1, minWidth: 240 }}
          />
          <button type="button" disabled={busy === 'gh-pat'} onClick={savePat}>
            {busy === 'gh-pat' ? '处理中…' : '用 token 登录'}
          </button>
        </div>

        {'detail' in activeGh && activeGh.detail ? <pre style={{ marginTop: 12, maxHeight: 180 }}>{activeGh.detail}</pre> : null}
      </div>
      ) : null}

      {tab === 'gitea' ? (
      <div className="card">
        <div className="card-head">
          <h2>Gitea 身份</h2>
          <span className="spacer" />
          {activeGitea?.configured ? (
            <span className="tag ok">已配置 {activeGitea.login ?? ''}</span>
          ) : (
            <span className="tag warn">未配置</span>
          )}
          {activeGitea ? (
            <button
              type="button"
              className="sm"
              disabled={busy === `gitea-clear:${activeGitea.id}`}
              onClick={async () => {
                setBusy(`gitea-clear:${activeGitea.id}`)
                try {
                  const result = await client.saveGiteaIdentity({ baseUrl: activeGitea.baseUrl, id: activeGitea.id, clear: true })
                  if (result.synced?.length) onMarkPendingRestart(result.synced, 'Gitea 凭据已删除')
                  const pending = result.unsynced?.length ? `；离线实例待同步：${result.unsynced.join('、')}` : ''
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
              删除此身份
            </button>
          ) : null}
        </div>
        <p className="muted" style={{ margin: '0 0 12px' }}>
          为每个 Gitea 站点单独保存 PAT。令牌只在服务端用于 Authorization 请求，不会回传浏览器。
        </p>

        <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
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
                className={`sm ${giteaSelectedId === item.id ? 'primary' : ''}`}
                onClick={() => {
                  setGiteaSelectedId(item.id)
                  setGiteaBaseUrl(item.baseUrl)
                  setGiteaToken('')
                }}
              >
                {host}
                {item.login ? ` (@${item.login})` : item.configured ? ' (已配置)' : ' (未配置)'}
              </button>
            )
          })}
          <button
            type="button"
            className={`sm ${giteaSelectedId === '__new__' ? 'primary' : ''}`}
            onClick={() => {
              setGiteaSelectedId('__new__')
              setGiteaBaseUrl('https://gitea.com')
              setGiteaToken('')
            }}
          >
            + 新增站点
          </button>
        </div>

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
            <label>PAT</label>
            <input
              type="password"
              value={giteaToken}
              onChange={(e) => setGiteaToken(e.target.value)}
              placeholder={activeGitea?.configured ? '已配置，留空则不修改' : '填写 Gitea Personal Access Token'}
            />
          </div>
        </div>
        <div className="row" style={{ marginTop: 12 }}>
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
                const pending = result.unsynced?.length ? `；离线或未同步实例：${result.unsynced.join('、')}` : ''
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
            {busy === 'gitea-save' ? '验证中…' : '保存并验证'}
          </button>
          <span className="muted">支持非默认端口和部署子路径</span>
        </div>
      </div>
      ) : null}

      {tab === 'feishu' ? (
      <div className="card">
        <div className="card-head">
          <h2>飞书机器人</h2>
          <span className="spacer" />
          {activeFeishu.botReady ? (
            <span className="tag ok">bot ready</span>
          ) : activeFeishu.configured ? (
            <span className="tag warn">已配置 · 未就绪</span>
          ) : (
            <span className="tag warn">未配置</span>
          )}
          {fsSelectedId !== '__new__' && activeFeishu.id !== 'default' ? (
            <button
              type="button"
              className="sm"
              disabled={busy === `fs-del:${activeFeishu.id}`}
              onClick={() => deleteFsIdentity(activeFeishu.id)}
            >
              删除此身份
            </button>
          ) : null}
        </div>
        <p className="muted" style={{ margin: '0 0 12px' }}>
          可配置多个飞书自建应用，在各 profile 的来源配置里按需选择；<b>已有应用</b> → 填 App ID + App Secret；<b>还没有应用</b> → 点下面的浏览器授权创建并保存凭证。
        </p>

        <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
          {feishuList.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`sm ${fsSelectedId === item.id ? 'primary' : ''}`}
              onClick={() => {
                setFsSelectedId(item.id)
                setFsLabel(item.label)
                setFsAppId(item.appId ?? '')
                setFsSecret('')
                setFsFlow(null)
                setProbe(null)
              }}
            >
              {item.label}
              {item.appId ? ` (${item.appId})` : ' (未配置)'}
            </button>
          ))}
          <button
            type="button"
            className={`sm ${fsSelectedId === '__new__' ? 'primary' : ''}`}
            onClick={() => {
              setFsSelectedId('__new__')
              setFsLabel('')
              setFsAppId('')
              setFsSecret('')
              setFsFlow(null)
              setProbe(null)
            }}
          >
            + 新增飞书机器人
          </button>
        </div>

        <div className="field" style={{ marginBottom: 12, maxWidth: 320 }}>
          <label>身份名称（备注）</label>
          <input
            value={fsLabel}
            onChange={(e) => setFsLabel(e.target.value)}
            placeholder={fsSelectedId === '__new__' ? '例如：研发群机器人、测试群机器人' : '默认飞书机器人'}
          />
        </div>

        {fsFlow ? (
          <div className="card" style={{ margin: '0 0 12px' }}>
            <div className="row" style={{ marginBottom: 8 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                {fsFlow.status === 'done'
                  ? '授权完成'
                  : fsFlow.status === 'error'
                    ? '失败'
                    : '等待你在飞书页面完成授权…'}
              </span>
              {fsFlow.code ? (
                <span className="muted" style={{ fontSize: 12 }}>
                  用户码 {fsFlow.code}
                </span>
              ) : null}
            </div>
            <div className="row" style={{ marginBottom: 8 }}>
              {fsFlow.url ? (
                <a className="btn primary" href={fsFlow.url} target="_blank" rel="noopener noreferrer">
                  打开飞书授权页
                </a>
              ) : (
                <span className="muted">正在生成链接…</span>
              )}
              <button
                type="button"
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
            {fsFlow.output ? <pre style={{ marginTop: 8, maxHeight: 120 }}>{fsFlow.output}</pre> : null}
          </div>
        ) : null}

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

        <div className="row" style={{ marginTop: 12 }}>
          <button type="button" className="primary" disabled={busy === 'fs-save'} onClick={saveFeishu}>
            {busy === 'fs-save' ? '处理中…' : '保存并验证'}
          </button>
          <button type="button" disabled={busy === 'fs-device'} onClick={startFsDevice}>
            {busy === 'fs-device' ? '处理中…' : '浏览器授权（新建应用）'}
          </button>
          <button type="button" disabled={busy === 'fs-probe'} onClick={runProbe}>
            {busy === 'fs-probe' ? '检查中…' : '检查能力'}
          </button>
          {activeFeishu.strictMode ? <span className="muted">strict-mode: {activeFeishu.strictMode}</span> : null}
        </div>

        <div className="hint" style={{ marginTop: 8 }}>
          「浏览器授权」仅创建新应用并写入凭证（<code>lark-cli</code> 不支持静默开通敏感权限），请按下方<b>四步配置指引</b>在飞书开放平台完成权限、长连接、发布与拉群。
        </div>

        {probe ? (
          <div style={{ marginTop: 10 }}>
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
            {probe.hint ? (
              <p className="hint" style={{ marginTop: 8 }}>
                {probe.hint}
              </p>
            ) : null}
          </div>
        ) : null}

        <details open={!probe || probe.historyOk !== true} className="scope-box" style={{ marginTop: 12 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600, userSelect: 'none' }}>
            飞书新建应用必做 4 步配置指引
            {activeFeishuAppId ? (
              <span className="muted" style={{ fontWeight: 400, marginLeft: 8, fontSize: 12 }}>
                当前应用：<code>{activeFeishuAppId}</code>
              </span>
            ) : null}
          </summary>

          <ol style={{ margin: '10px 0 0', paddingLeft: 20, lineHeight: 1.85 }}>
            <li style={{ marginBottom: 10 }}>
              <b>第 1 步：批量开通应用权限</b>
              <div className="row" style={{ margin: '6px 0', gap: 8 }}>
                <button
                  type="button"
                  className="sm primary"
                  onClick={async () => {
                    await copyToClipboard(FEISHU_BATCH_SCOPES_JSON)
                    onToast('已复制批量导入 JSON，去飞书后台点「批量导入/导出权限」粘贴即可')
                  }}
                >
                  复制批量导入权限 JSON
                </button>
                <a
                  className="btn sm"
                  href={feishuAppUrl('auth')}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开飞书权限管理页 ↗
                </a>
                <button
                  type="button"
                  className="sm"
                  onClick={async () => {
                    await copyToClipboard(FEISHU_SCOPE_LIST.map((s) => s.scope).join('\n'))
                    onToast('已复制权限名清单')
                  }}
                >
                  仅复制权限名
                </button>
              </div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                进入「开发配置 → 权限管理」，点击右上角<b>「批量导入/导出权限」</b>，直接粘贴上方复制的 JSON 并确认导入以下 5 个应用身份权限：
              </div>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                {FEISHU_SCOPE_LIST.map((s) => (
                  <li key={s.scope}>
                    <code>{s.scope}</code> — <span className="muted">{s.why}</span>
                  </li>
                ))}
              </ul>
            </li>

            <li style={{ marginBottom: 10 }}>
              <b>第 2 步：启用机器人能力并配置长连接事件</b>
              <div className="row" style={{ margin: '6px 0', gap: 8 }}>
                <a
                  className="btn sm"
                  href={feishuAppUrl('bot')}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开机器人能力页 ↗
                </a>
                <a
                  className="btn sm"
                  href={feishuAppUrl('event')}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开事件与回调页 ↗
                </a>
                <button
                  type="button"
                  className="sm"
                  onClick={async () => {
                    await copyToClipboard('im.message.receive_v1')
                    onToast('已复制事件名 im.message.receive_v1')
                  }}
                >
                  复制事件名 im.message.receive_v1
                </button>
              </div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                ① 在「应用能力 → 机器人」确认已添加机器人能力；
                <br />② 在「开发配置 → 事件与回调」将事件配置方式设为<b>「使用长连接接收事件」</b>，并在下方「已添加事件」中添加{' '}
                <code>im.message.receive_v1</code>（接收消息 v2.0）。
                <br />
                <span>
                  提示：若保存长连接时提示「未检测到应用连接」，先启动一次已开启飞书的 profile（让本机发起连接），再回飞书页面点击保存即可。
                </span>
              </div>
            </li>

            <li style={{ marginBottom: 10 }}>
              <b>第 3 步：创建版本并申请发布（权限生效必做）</b>
              <div className="row" style={{ margin: '6px 0', gap: 8 }}>
                <a
                  className="btn sm"
                  href={feishuAppUrl('version')}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开版本管理与发布页 ↗
                </a>
              </div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                权限勾选后<b>不会立即生效</b>，必须点击飞书后台顶部的<b>「创建版本」</b>，填写版本号保存后点击<b>「申请线上发布」</b>，由企业管理员审批通过。
              </div>
            </li>

            <li>
              <b>第 4 步：把机器人拉进目标群并检查能力</b>
              <div className="muted" style={{ fontSize: 12.5 }}>
                在飞书客户端打开目标群聊 →「群设置 → 群机器人 → 添加机器人」搜索并添加该应用，最后回到上方点击<b>「检查能力」</b>确认三项全部变绿。
              </div>
            </li>
          </ol>
        </details>

        {'detail' in activeFeishu && activeFeishu.detail ? <pre style={{ marginTop: 12, maxHeight: 220 }}>{activeFeishu.detail}</pre> : null}
      </div>
      ) : null}

      {tab === 'dingtalk' ? (
      <div className="card">
        <div className="card-head">
          <h2>钉钉机器人</h2>
          <span className="spacer" />
          {activeDingtalk.configured ? (
            <span className="tag ok">已配置 {activeDingtalk.clientId ?? ''}</span>
          ) : (
            <span className="tag warn">未配置</span>
          )}
          {dtSelectedId !== '__new__' && activeDingtalk.id !== 'default' ? (
            <button
              type="button"
              className="sm"
              disabled={busy === `dt-del:${activeDingtalk.id}`}
              onClick={() => deleteDtIdentity(activeDingtalk.id)}
            >
              删除此身份
            </button>
          ) : null}
        </div>
        <p className="muted" style={{ margin: '0 0 12px' }}>
          可配置多个钉钉企业内部应用凭证（Stream 长连接模式）；每个 profile 在来源配置页可选择对应机器人并按群或私聊隔离。
        </p>

        <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
          {dingtalkList.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`sm ${dtSelectedId === item.id ? 'primary' : ''}`}
              onClick={() => {
                setDtSelectedId(item.id)
                setDtLabel(item.label)
                setDtClientId(item.clientId ?? '')
                setDtClientSecret('')
                setDtProbe(null)
              }}
            >
              {item.label}
              {item.clientId ? ` (${item.clientId})` : ' (未配置)'}
            </button>
          ))}
          <button
            type="button"
            className={`sm ${dtSelectedId === '__new__' ? 'primary' : ''}`}
            onClick={() => {
              setDtSelectedId('__new__')
              setDtLabel('')
              setDtClientId('')
              setDtClientSecret('')
              setDtProbe(null)
            }}
          >
            + 新增钉钉机器人
          </button>
        </div>

        <div className="field" style={{ marginBottom: 12, maxWidth: 320 }}>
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

        <div className="row" style={{ marginTop: 12 }}>
          <button type="button" className="primary" disabled={busy === 'dt-save'} onClick={saveDingtalk}>
            {busy === 'dt-save' ? '验证中…' : '保存并验证'}
          </button>
          <a
            className="btn"
            href="https://open-dev.dingtalk.com/fe/app#/corp/app"
            target="_blank"
            rel="noopener noreferrer"
          >
            打开钉钉开放平台（新建应用）↗
          </a>
          <button type="button" disabled={busy === 'dt-probe'} onClick={runDingtalkProbe}>
            {busy === 'dt-probe' ? '检查中…' : '检查凭证'}
          </button>
        </div>

        <div className="hint" style={{ marginTop: 8 }}>
          钉钉开放平台暂不提供命令行扫码创建，请点击上方按钮在浏览器创建企业内部应用并添加「机器人」能力，再按下方<b>四步配置指引</b>完成配置。
        </div>

        {dtProbe ? (
          <div style={{ marginTop: 10 }}>
            <div className={`check ${dtProbe.ok ? 'ok' : 'fail'}`}>
              <span className={`dot ${dtProbe.ok ? 'ok' : 'fail'}`} />
              <span className="title">应用凭证</span>
              <span className="detail">{dtProbe.detail}</span>
            </div>
          </div>
        ) : null}

        <details open={!dingtalk?.configured} style={{ marginTop: 12 }}>
          <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 500 }}>
            钉钉机器人四步配置指引（创建应用、开启 Stream 模式、发布与拉群）
          </summary>

          <ol style={{ margin: '10px 0 0', paddingLeft: 20, lineHeight: 1.85 }}>
            <li style={{ marginBottom: 10 }}>
              <b>第 1 步：创建企业内部应用并添加机器人能力</b>
              <div className="row" style={{ margin: '6px 0', gap: 8 }}>
                <a
                  className="btn sm primary"
                  href="https://open-dev.dingtalk.com/fe/app#/corp/app"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开钉钉企业内部应用列表 ↗
                </a>
              </div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                点击右上角<b>「创建应用」</b>填写名称与描述；进入应用后在左侧<b>「添加应用能力」</b>中选择并添加<b>「机器人」</b>。
              </div>
            </li>

            <li style={{ marginBottom: 10 }}>
              <b>第 2 步：复制凭证并填写到上方「保存并验证」</b>
              <div className="muted" style={{ fontSize: 12.5 }}>
                在应用左侧<b>「基础信息 → 凭证与基础信息」</b>中复制 <code>Client ID (AppKey)</code> 和 <code>Client Secret (AppSecret)</code>，填入上方输入框并点击<b>「保存并验证」</b>确认绿灯。
              </div>
            </li>

            <li style={{ marginBottom: 10 }}>
              <b>第 3 步：配置机器人消息接收模式为 Stream 模式</b>
              <div className="muted" style={{ fontSize: 12.5 }}>
                进入应用左侧<b>「应用能力 → 机器人」</b>，开启「机器人配置」开关，将<b>「消息接收模式」</b>设为<b>「Stream 模式」</b>并保存配置（无需公网回调域名）。
              </div>
            </li>

            <li>
              <b>第 4 步：发布应用并拉入目标群聊</b>
              <div className="muted" style={{ fontSize: 12.5 }}>
                在左侧<b>「应用发布 → 版本管理与发布」</b>点击<b>「创建新版本」</b>并确认发布；随后在钉钉客户端目标群聊「群设置 → 机器人 → 添加机器人」中搜索添加该机器人，再到对应 Profile 的配置页开启钉钉来源即可。
              </div>
            </li>
          </ol>
        </details>
      </div>
      ) : null}
      </div>
    </>
  )
}
