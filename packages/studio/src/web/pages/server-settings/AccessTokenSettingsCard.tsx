import type { StudioAccessTokenResponse } from '@shared/types'
import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { client, copyToClipboard } from '../../api/client'
import { Icon } from '../../components/Icons'

interface Props {
  onToast(message: string, error?: boolean): void
  onConfirm(opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }): Promise<boolean>
}

const SOURCE_META: Record<StudioAccessTokenResponse['source'], { label: string; tone: string }> = {
  file: { label: '已持久化', tone: 'ok' },
  env: { label: '环境变量覆盖', tone: 'warn' },
  ephemeral: { label: '临时密钥', tone: 'warn' },
}

export function AccessTokenSettingsCard({ onToast, onConfirm }: Props) {
  const [info, setInfo] = useState<StudioAccessTokenResponse | null>(null)
  const [showCurrent, setShowCurrent] = useState(false)
  const [showDraft, setShowDraft] = useState(false)
  const [nextToken, setNextToken] = useState('')
  const [confirmToken, setConfirmToken] = useState('')
  const [busy, setBusy] = useState<'load' | 'save' | 'reset' | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setBusy('load')
    setError('')
    try {
      setInfo(await client.accessToken())
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(null)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const copyText = async (value: string, successLabel: string) => {
    const ok = await copyToClipboard(value).catch(() => false)
    onToast(ok ? successLabel : '复制失败，请手动复制', !ok)
  }

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const trimmed = nextToken.trim()
    if (trimmed.length < 6) {
      setError('访问密钥长度至少为 6 位')
      return
    }
    if (trimmed !== confirmToken.trim()) {
      setError('两次输入的访问密钥不一致')
      return
    }
    const yes = await onConfirm({
      title: '更新访问密钥',
      message: '新密钥会立即生效并保存到密钥文件。当前浏览器会自动更新登录态，其他已登录设备需使用新密钥重新登录。',
      confirmLabel: '确认更新',
    })
    if (!yes) return

    setBusy('save')
    setError('')
    try {
      const updated = await client.saveAccessToken(trimmed)
      setInfo(updated)
      setNextToken('')
      setConfirmToken('')
      setShowCurrent(true)
      onToast(
        updated.envOverride
          ? '已更新并写入文件；重启前请移除外部 PM_TOKEN 环境变量'
          : '访问密钥已更新并立即生效',
      )
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(null)
    }
  }

  const handleReset = async () => {
    if (busy) return
    const yes = await onConfirm({
      title: '重新生成随机密钥',
      message: '将生成新的随机默认密钥并立即生效。当前浏览器会自动更新登录态，旧密钥及其他设备将立即失效。',
      confirmLabel: '重新生成',
      danger: true,
    })
    if (!yes) return

    setBusy('reset')
    setError('')
    try {
      const updated = await client.resetAccessToken()
      setInfo(updated)
      setNextToken('')
      setConfirmToken('')
      setShowCurrent(true)
      onToast(
        updated.envOverride
          ? '已生成新密钥并写入文件；重启前请移除外部 PM_TOKEN 环境变量'
          : '已重新生成随机访问密钥并立即生效',
      )
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(null)
    }
  }

  if (!info) {
    return (
      <section className="card server-card">
        <h2>管理台访问密钥</h2>
        {error ? (
          <>
            <p role="alert" className="server-error">{error}</p>
            <button type="button" disabled={busy === 'load'} onClick={() => void load()}>
              重新加载
            </button>
          </>
        ) : (
          <div className="skeleton compact" role="status">正在读取访问密钥状态…</div>
        )}
      </section>
    )
  }

  const meta = SOURCE_META[info.source]
  const accessUrl = `${window.location.origin}/?token=${encodeURIComponent(info.token)}`
  const canSubmit = nextToken.trim().length > 0 && confirmToken.trim().length > 0 && !busy

  return (
    <div className="studio-cfg-stack">
      <section className="card server-card">
        <div className="card-head">
          <div className="server-head-title">
            <h2>管理台访问密钥</h2>
            <p className="muted">首次启动自动生成默认随机密钥；你可在此查看、改为自定义密钥或随时重置。</p>
          </div>
          <span className="spacer" />
          <span className={`tag ${meta.tone}`} aria-live="polite">{meta.label}</span>
        </div>

        <div className="server-listeners">
          <div className="server-listener-item">
            <span>存储位置</span>
            <code>{info.filePath}</code>
          </div>
          <div className="server-listener-item">
            <span>登录方式</span>
            <span>Cookie 会话（支持 <code>?token=</code> 直登）</span>
          </div>
        </div>

        {info.warning ? (
          <p role="alert" className="server-note warn" aria-live="polite">{info.warning}</p>
        ) : null}

        <div className="field">
          <label htmlFor="studio-current-token">当前生效密钥</label>
          <div className="studio-token-row">
            <input
              id="studio-current-token"
              type={showCurrent ? 'text' : 'password'}
              value={info.token}
              readOnly
              autoComplete="off"
              className="studio-token-input"
            />
            <button
              type="button"
              onClick={() => setShowCurrent((prev) => !prev)}
              aria-label={showCurrent ? '隐藏当前密钥' : '显示当前密钥'}
            >
              <Icon name={showCurrent ? 'eyeOff' : 'eye'} size={14} />
              {showCurrent ? '隐藏' : '显示'}
            </button>
            <button type="button" onClick={() => void copyText(info.token, '已复制访问密钥')}>
              <Icon name="copy" size={14} />
              复制密钥
            </button>
            <button type="button" onClick={() => void copyText(accessUrl, '已复制带密钥的访问链接')}>
              <Icon name="external" size={14} />
              复制链接
            </button>
          </div>
          <div className="hint">
            也可在终端执行 <code>superagent-studio --print-token</code> 查看带密钥的完整登录地址。
          </div>
        </div>
      </section>

      <form className="card server-card" onSubmit={handleSave}>
        <div className="card-head">
          <div className="server-head-title">
            <h2>设置自定义密钥</h2>
            <p className="muted">保存后立即生效，无需重启 Studio；当前浏览器会自动刷新登录态。</p>
          </div>
          <span className="spacer" />
          <button
            type="button"
            className="sm"
            onClick={() => setShowDraft((prev) => !prev)}
            aria-label={showDraft ? '隐藏新密钥' : '显示新密钥'}
          >
            <Icon name={showDraft ? 'eyeOff' : 'eye'} size={14} />
            {showDraft ? '隐藏输入' : '显示输入'}
          </button>
        </div>

        <div className="form-2col">
          <div className="field">
            <label htmlFor="studio-new-token">新访问密钥</label>
            <input
              id="studio-new-token"
              type={showDraft ? 'text' : 'password'}
              value={nextToken}
              disabled={Boolean(busy)}
              minLength={6}
              maxLength={128}
              autoComplete="new-password"
              placeholder="至少 6 位，支持字母、数字与常见符号"
              onChange={(event) => {
                setNextToken(event.target.value)
                if (error) setError('')
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="studio-confirm-token">确认新密钥</label>
            <input
              id="studio-confirm-token"
              type={showDraft ? 'text' : 'password'}
              value={confirmToken}
              disabled={Boolean(busy)}
              minLength={6}
              maxLength={128}
              autoComplete="new-password"
              placeholder="再次输入新密钥"
              onChange={(event) => {
                setConfirmToken(event.target.value)
                if (error) setError('')
              }}
            />
          </div>
        </div>

        <div className="hint">
          长度为 6–128 位，不支持空格、分号（<code>;</code>）、等号（<code>=</code>）、引号、逗号或反斜杠。
        </div>

        {error ? (
          <p role="alert" className="server-error">{error}</p>
        ) : null}

        <div className="row server-save">
          <span className="muted">忘记自定义密钥时，可随时在服务器终端查看 <code>{info.filePath}</code>。</span>
          <span className="spacer" />
          <button type="button" disabled={Boolean(busy)} onClick={() => void handleReset()}>
            <Icon name="refresh" size={14} />
            {busy === 'reset' ? '重置中…' : '重新生成随机密钥'}
          </button>
          <button className="primary" type="submit" disabled={!canSubmit}>
            {busy === 'save' ? '保存中…' : '保存自定义密钥'}
          </button>
        </div>
      </form>
    </div>
  )
}
