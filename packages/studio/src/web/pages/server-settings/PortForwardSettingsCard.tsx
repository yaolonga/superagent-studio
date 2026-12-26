import type { PortForwardSettings, PortForwardSettingsResponse } from '@shared/port-forward'
import { type FormEvent, useEffect, useState } from 'react'
import { client } from '../../api/client'
import { Dropdown } from '../../components/Dropdown'

export function PortForwardSettingsCard({ onToast }: { onToast(message: string, error?: boolean): void }) {
  const [settings, setSettings] = useState<PortForwardSettingsResponse | null>(null)
  const [draft, setDraft] = useState<PortForwardSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let current = true
    client.portForwardSettings().then(
      (value) => {
        if (!current) return
        setSettings(value)
        setDraft(value.saved ?? value.defaults)
      },
      (reason) => {
        if (current) setError(reason instanceof Error ? reason.message : String(reason))
      },
    )
    return () => {
      current = false
    }
  }, [])

  const refresh = async () => {
    if (busy) return
    setBusy(true)
    try {
      const value = await client.portForwardSettings()
      setSettings(value)
      setDraft((previous) => previous ?? value.saved ?? value.defaults)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || !draft) return
    setBusy(true)
    setError('')
    try {
      const value = await client.savePortForwardSettings(draft)
      setSettings(value)
      setDraft(value.saved ?? value.defaults)
      onToast(
        value.overrides.length
          ? '已保存，请注意启动环境变量的覆盖，并重启 Studio 生效'
          : value.pendingRestart
            ? '已保存，重启 Studio 后应用端口转发配置'
            : '已保存，配置与当前转发参数一致',
      )
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  if (!settings || !draft)
    return (
      <section className="card server-card">
        <h2>端口转发</h2>
        {error ? (
          <>
            <p role="alert" className="server-error">
              {error}
            </p>
            <button type="button" disabled={busy} onClick={() => void refresh()}>
              重新加载
            </button>
          </>
        ) : (
          <div className="skeleton compact" role="status">正在读取转发配置…</div>
        )}
      </section>
    )
  const baseline = settings.saved ?? settings.defaults
  const changed = Object.keys(baseline).some(
    (key) => baseline[key as keyof PortForwardSettings] !== draft[key as keyof PortForwardSettings],
  )
  const set = <K extends keyof PortForwardSettings>(key: K, value: PortForwardSettings[K]) =>
    setDraft({ ...draft, [key]: value })
  const active = settings.active
  const failed = Boolean(settings.startupError || settings.failures.length)
  const status = settings.pendingRestart
    ? '待重启生效'
    : failed
      ? '转发异常'
      : active
        ? '转发已开启'
        : '未开启'
  const address = (host: string) => (host.includes(':') ? `[${host}]` : host)
  const hasInterface = settings.interfaces.some((item) => item.address === draft.listenHost)

  return (
    <form className="card server-card server-forward" onSubmit={save}>
      <div className="card-head">
        <div className="server-head-title">
          <h2>端口转发</h2>
          <p className="muted">
            将宿主机网卡上的一组 TCP 端口转发到目标地址，适用于 Windows 与 WSL 的局域网访问
          </p>
        </div>
        <span className="spacer" />
        <span
          className={`tag ${settings.pendingRestart || failed ? 'warn' : active ? 'ok' : ''}`}
          aria-live="polite"
        >
          {status}
        </span>
        <button type="button" disabled={busy} onClick={() => void refresh()}>
          刷新状态
        </button>
      </div>

      <div className="server-listeners">
        <div className="server-listener-item">
          <span>当前转发</span>
          <code>
            {active
              ? `${address(active.listenHost)}:${active.startPort}–${active.endPort} → ${address(active.targetHost)}:相同端口`
              : '未运行'}
          </code>
        </div>
        <div className="server-listener-item">
          <span>成功监听端口</span>
          <code>{settings.activePorts.length ? settings.activePorts.join('、') : '无'}</code>
        </div>
      </div>
      {settings.warning && (
        <p className="server-error" role="alert">
          {settings.warning}
        </p>
      )}
      {settings.startupError && (
        <p className="server-error" role="alert">
          启动失败：{settings.startupError}
        </p>
      )}
      {settings.failures.length > 0 && (
        <div className="server-error" role="alert">
          {settings.failures.map((item) => (
            <p key={item.port}>
              端口 {item.port}：{item.message}
            </p>
          ))}
        </div>
      )}
      {settings.overrides.length > 0 && (
        <p className="server-note warn" aria-live="polite">
          启动环境变量优先于页面配置：<code>{settings.overrides.join('、')}</code>
          。如需使用此处配置，请在重新启动前移除对应环境变量。
        </p>
      )}

      <div className="forward-enable-row">
        <div>
          <label id="forward-enabled-label" htmlFor="forward-enabled">
            启用端口转发
          </label>
          <div className="hint">默认关闭；保存不会立即打开或中断当前连接。</div>
        </div>
        <button
          id="forward-enabled"
          type="button"
          role="switch"
          aria-checked={draft.enabled}
          aria-labelledby="forward-enabled-label"
          className={`forward-switch${draft.enabled ? ' on' : ''}`}
          disabled={busy}
          onClick={() => set('enabled', !draft.enabled)}
        >
          <span />
        </button>
      </div>
      <div className="form-2col">
        <div className="field">
          <label htmlFor="forward-host">监听网卡地址</label>
          <Dropdown
            id="forward-host"
            value={draft.listenHost}
            required={draft.enabled}
            disabled={busy || !draft.enabled}
            searchable={settings.interfaces.length > 8}
            options={[
              { value: '', label: '请选择本机网卡' },
              ...(draft.listenHost && !hasInterface
                ? [{ value: draft.listenHost, label: draft.listenHost, sub: '当前不可用', disabled: true }]
                : []),
              ...settings.interfaces.map((item) => ({ value: item.address, label: item.name, sub: item.address })),
            ]}
            onChange={(value) => set('listenHost', value)}
          />
          <div className="hint">
            选择需要使用的私网网卡 IP，不接受 0.0.0.0、:: 或回环地址。网卡地址变化后需重新保存并重启。
          </div>
          {draft.enabled && !hasInterface && (
            <div className="hint">
              {settings.interfaces.length
                ? '请选择当前可用的网卡；已失效的旧地址不能用于开启转发。'
                : '未发现可用网卡，请检查网络连接后刷新状态。'}
            </div>
          )}
        </div>
        <div className="field">
          <label htmlFor="forward-target">目标 IP 地址</label>
          <input
            id="forward-target"
            value={draft.targetHost}
            required
            disabled={busy || !draft.enabled}
            placeholder="127.0.0.1"
            onChange={(event) => set('targetHost', event.target.value)}
          />
          <div className="hint">
            默认连接宿主机 127.0.0.1；需确保此地址能够访问 WSL 服务，也可填写实际 WSL IP。
          </div>
        </div>
        <div className="field">
          <label htmlFor="forward-start">起始端口</label>
          <input
            id="forward-start"
            type="number"
            min={1024}
            max={65535}
            required
            value={draft.startPort}
            disabled={busy || !draft.enabled}
            onChange={(event) => set('startPort', Number(event.target.value))}
          />
        </div>
        <div className="field">
          <label htmlFor="forward-end">结束端口</label>
          <input
            id="forward-end"
            type="number"
            min={draft.startPort || 1024}
            max={65535}
            required
            value={draft.endPort}
            disabled={busy || !draft.enabled}
            onChange={(event) => set('endPort', Number(event.target.value))}
          />
          <div className="hint">包含首尾端口，最多 128 个；监听端口与目标端口一一对应。</div>
        </div>
      </div>
      <p className="server-note muted">
        这是透明 TCP 转发，不提供额外鉴权，也不会自动配置防火墙。请通过防火墙限制可信来源；项目 listener
        的连接开关与 token 仍在 SuperAgent 中配置。
      </p>
      {error && (
        <p role="alert" className="server-error">
          {error}
        </p>
      )}
      <div className="row server-save">
        <span className="muted">保存后重启 Studio 生效，无需重启项目实例。</span>
        <span className="spacer" />
        <button
          type="button"
          disabled={busy || !changed}
          onClick={() => {
            setDraft(baseline)
            setError('')
          }}
        >
          还原
        </button>
        <button
          className="primary"
          type="submit"
          disabled={busy || !changed || (draft.enabled && !hasInterface)}
        >
          {busy ? '保存中…' : '保存转发配置'}
        </button>
      </div>
    </form>
  )
}
