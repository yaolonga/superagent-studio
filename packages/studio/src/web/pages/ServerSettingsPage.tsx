import { formatServerAddress, localServerUrl } from '@shared/server-address'
import type { StudioServerSettingsResponse } from '@shared/types'
import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { client, copyToClipboard } from '../api/client'
import { AccessTokenSettingsCard } from './server-settings/AccessTokenSettingsCard'
import { AssistantImSettingsCard } from './server-settings/AssistantImSettingsCard'
import { McpServerSettingsCard } from './server-settings/McpServerSettingsCard'
import { PortForwardSettingsCard } from './server-settings/PortForwardSettingsCard'
import { Dropdown } from '../components/Dropdown'

interface Props {
  onToast(message: string, error?: boolean): void
  onConfirm(opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }): Promise<boolean>
}

const SERVER_TABS = [
  { id: 'listener', label: '服务监听' },
  { id: 'forward', label: '端口转发' },
  { id: 'token', label: '访问密钥' },
  { id: 'mcp', label: 'MCP 接入' },
  { id: 'assistant-im', label: '助手 IM 接入' },
] as const

export function ServerSettingsPage({ onToast, onConfirm }: Props) {
  const [tab, setTab] = useState<'listener' | 'forward' | 'token' | 'mcp' | 'assistant-im'>('listener')
  const [settings, setSettings] = useState<StudioServerSettingsResponse | null>(null)
  const [host, setHost] = useState('')
  const [port, setPort] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const reset = useCallback((next: StudioServerSettingsResponse) => {
    const value = next.saved ?? next.active
    setSettings(next)
    setHost(value.host)
    setPort(String(value.port))
    setError('')
  }, [])

  useEffect(() => {
    let current = true
    client.studioServerSettings().then(
      (value) => {
        if (current) reset(value)
      },
      (reason) => {
        if (current) setError(String(reason))
      },
    )
    return () => {
      current = false
    }
  }, [reset])

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const value = await client.saveStudioServerSettings({ host: host.trim(), port: Number(port) })
      reset(value)
      onToast(
        value.pendingRestart
          ? '已保存，请重启 SuperAgent Studio 使配置生效'
          : '已保存，当前监听地址与配置一致',
      )
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }
  const copyCommand = async (command: string) => {
    const ok = await copyToClipboard(command).catch(() => false)
    onToast(ok ? '已复制启动命令' : '复制失败，请手动复制', !ok)
  }

  if (!settings)
    return error ? (
      <div role="alert" className="card">
        {error}
      </div>
    ) : (
      <div className="skeleton">加载中…</div>
    )
  const { active, saved, pendingRestart, startCommand, overrides } = settings
  const changed = !saved || saved.host !== host.trim() || saved.port !== Number(port)
  return (
    <div className="page-stack server-settings">
      <div className="tabs" role="tablist" aria-label="服务器配置分类">
        {SERVER_TABS.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`server-tab-${item.id}`}
            aria-controls={`server-panel-${item.id}`}
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            className={tab === item.id ? 'active' : ''}
            onClick={() => setTab(item.id)}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const nextIndex =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? SERVER_TABS.length - 1
                    : event.key === 'ArrowRight'
                      ? (index + 1) % SERVER_TABS.length
                      : (index - 1 + SERVER_TABS.length) % SERVER_TABS.length
              const next = SERVER_TABS[nextIndex]!.id
              setTab(next)
              document.getElementById(`server-tab-${next}`)?.focus()
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="scroll-pane">
        <section
          id="server-panel-listener"
          role="tabpanel"
          aria-labelledby="server-tab-listener"
          hidden={tab !== 'listener'}
        >
          <form className="card server-card" onSubmit={save}>
            <div className="card-head">
              <div className="server-head-title">
                <h2>SuperAgent Studio 与执行器 Hub</h2>
                <p className="muted">配置管理台 Web 与远程执行器 Hub 的监听地址和端口</p>
              </div>
              <span className="spacer" />
              <span className={`tag ${pendingRestart ? 'warn' : 'ok'}`} aria-live="polite">
                {pendingRestart ? '待重启生效' : '当前运行中'}
              </span>
            </div>

            <div className="server-listeners">
              <div className="server-listener-item">
                <span>当前监听</span>
                <code>{formatServerAddress(active)}</code>
              </div>
              <div className="server-listener-item">
                <span>已保存配置</span>
                <code>{saved ? formatServerAddress(saved) : '暂无配置（使用默认监听）'}</code>
              </div>
            </div>

            {settings.warning && (
              <p role="alert" className="server-error">
                {settings.warning}
              </p>
            )}

            <div className="form-2col">
              <div className="field">
                <label htmlFor="server-host">监听地址</label>
                <Dropdown editable
                  id="server-host"
                  value={host}
                  required
                  disabled={busy}
                  placeholder="127.0.0.1"
                  onChange={setHost}
                  options={[
                    { value: '127.0.0.1', label: '127.0.0.1', sub: '仅本机' },
                    { value: '0.0.0.0', label: '0.0.0.0', sub: '所有 IPv4 网卡' },
                    { value: '::1', label: '::1', sub: '仅本机 IPv6' },
                    { value: '::', label: '::', sub: '所有 IPv6 网卡' },
                  ]}
                />
                <div className="hint">
                  仅本机访问用 127.0.0.1；局域网或 WSL 跨主机连接可填本机网卡 IP 或 0.0.0.0。
                </div>
              </div>
              <div className="field">
                <label htmlFor="server-port">监听端口</label>
                <input
                  id="server-port"
                  value={port}
                  type="number"
                  min={1024}
                  max={65535}
                  required
                  disabled={busy}
                  placeholder="3090"
                  onChange={(event) => setPort(event.target.value)}
                />
                <div className="hint">使用 1024 至 65535 之间的可用端口，默认 3090。</div>
              </div>
            </div>

            {error && (
              <p role="alert" className="server-error">
                {error}
              </p>
            )}

            <div className="row server-save">
              <span className="muted">保存后需重启整个 SuperAgent Studio 进程才会切换监听地址。</span>
              <span className="spacer" />
              <button type="button" disabled={busy || !changed} onClick={() => reset(settings)}>
                还原
              </button>
              <button className="primary" type="submit" disabled={!changed || !host.trim() || busy}>
                {busy ? '保存中…' : '保存配置'}
              </button>
            </div>
          </form>
        </section>

        <section
          id="server-panel-forward"
          role="tabpanel"
          aria-labelledby="server-tab-forward"
          hidden={tab !== 'forward'}
        >
          <PortForwardSettingsCard onToast={onToast} />
        </section>

        <section
          id="server-panel-token"
          role="tabpanel"
          aria-labelledby="server-tab-token"
          hidden={tab !== 'token'}
        >
          <AccessTokenSettingsCard onToast={onToast} onConfirm={onConfirm} />
        </section>

        <section
          id="server-panel-mcp"
          role="tabpanel"
          aria-labelledby="server-tab-mcp"
          hidden={tab !== 'mcp'}
        >
          <McpServerSettingsCard onToast={onToast} onConfirm={onConfirm} />
        </section>

        <section
          id="server-panel-assistant-im"
          role="tabpanel"
          aria-labelledby="server-tab-assistant-im"
          hidden={tab !== 'assistant-im'}
        >
          <AssistantImSettingsCard onToast={onToast} />
        </section>

        <details className="server-start" hidden={tab === 'token' || tab === 'mcp' || tab === 'assistant-im'}>
          <summary>如何重启 SuperAgent Studio</summary>
          <div className="card-head">
            <div className="server-head-title">
              <p className="muted">
                在原终端按 Ctrl+C 停止 SuperAgent Studio 后，执行以下命令即可应用已保存的配置
              </p>
            </div>
            <span className="spacer" />
            <button type="button" onClick={() => void copyCommand(startCommand)}>
              复制启动命令
            </button>
          </div>

          <pre className="server-command">
            <code>{startCommand}</code>
          </pre>

          <div className="server-notes">
            <p className="server-note muted">
              重启单个项目或 agent-host 不会改变 SuperAgent Studio 的监听端口；如通过 npm
              全局安装，也可直接运行 <code>superagent-studio start</code>。
            </p>
            {overrides.length > 0 && (
              <p className="server-note warn" aria-live="polite">
                本次启动使用了 <code>{overrides.join('、')}</code>{' '}
                临时覆盖了配置，重新启动时请去掉对应参数或环境变量。
              </p>
            )}
            {saved && (
              <p className="server-note">
                按新配置重启后，本机可访问 <code>{localServerUrl(saved)}</code>，并可前往{' '}
                <a href="#/g/execution-hub">执行器 Hub</a> 查看远程连接地址。
              </p>
            )}
          </div>
        </details>
      </div>
    </div>
  )
}
