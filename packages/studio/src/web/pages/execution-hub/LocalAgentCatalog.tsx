import type { LocalAgentProbeOutcome as Agent } from '@shared/types'
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { AgentStrategyIcon } from '../../components/agent-icons'
import '../../styles/local-agents.css'

interface Props {
  agents: Agent[]
  busyAction: string | null
  loading: boolean
  runAction: (
    agent: Agent,
    action: 'probe' | 'install' | 'upgrade' | 'uninstall',
    checkUpdate?: boolean,
  ) => Promise<void>
  selectedId?: string
  onSelect: (agent?: Agent) => void
  onTest: (agent: Agent) => void
  onLogin?: (agent: Agent) => void
  children: ReactNode
  defaults?: ReactNode
}

export function installed(agent: Agent) {
  return agent.available || agent.managedInstalled || agent.source === 'system'
}

function subtitle(agent: Agent) {
  if (agent.error) return agent.error
  if (agent.probeFailed) return '检测失败'
  if (agent.compatibilityWarning && !installed(agent)) return agent.compatibilityWarning
  if (!installed(agent)) return agent.capabilities.executable || agent.npmPackage
  const source = agent.source === 'system' ? '系统安装' : 'SuperAgent Studio 托管'
  return [source, agent.version, agent.hasUpdate ? '有可用更新' : null].filter(Boolean).join(' · ')
}

function AgentManagementDialog({
  agent,
  onClose,
  children,
}: { agent: Agent; onClose: () => void; children: ReactNode }) {
  const dialogRef = useRef<HTMLElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusDialog = () => {
      if (document.querySelector('dialog[open]')) return
      const confirmation = document.getElementById('dialog')
      if (confirmation) {
        if (!confirmation.contains(document.activeElement)) {
          confirmation.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus()
        }
        return
      }
      if (!dialogRef.current?.contains(document.activeElement)) closeRef.current?.focus()
    }
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Node) || dialogRef.current?.contains(event.target)) return
      focusDialog()
    }
    const observer = new MutationObserver(focusDialog)
    closeRef.current?.focus()
    document.addEventListener('focusin', onFocusIn)
    observer.observe(document.getElementById('root') ?? document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      document.removeEventListener('focusin', onFocusIn)
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (document.getElementById('dialog') || document.querySelector('dialog[open]')) return
    if (event.key === 'Escape') {
      // 先交给配置中的下拉菜单处理；再次按下才关闭管理弹框。
      if (dialogRef.current?.querySelector('.dd.open')) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    } else if (event.key === 'Tab') {
      const focusable = Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((element) => element.getClientRects().length > 0)
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first?.focus()
      }
    }
  }

  return createPortal(
    <div className="modal open local-agent-modal" onClick={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <section
        ref={dialogRef}
        className="modal-card wide local-agent-management"
        role="dialog"
        aria-modal="true"
        aria-labelledby="local-agent-management-title"
        onKeyDown={handleKeyDown}
      >
        <header className="modal-head local-agent-management-header">
          <div>
            <AgentStrategyIcon id={agent.id} size={28} />
            <span>
              <h2 id="local-agent-management-title">{agent.name} 管理</h2>
              <small>{subtitle(agent)}</small>
            </span>
          </div>
          <button ref={closeRef} type="button" className="icon-btn" onClick={onClose} aria-label="关闭管理弹框">
            ✕
          </button>
        </header>
        <div className="modal-body-scroll local-agent-management-scroll">{children}</div>
      </section>
    </div>,
    document.body,
  )
}

export function LocalAgentCatalog({
  agents,
  busyAction,
  loading,
  runAction,
  selectedId,
  onSelect,
  onTest,
  onLogin,
  children,
  defaults,
}: Props) {
  const present = agents.filter(installed)
  const missing = agents.filter((agent) => !installed(agent) && !agent.probeFailed && !agent.error)
  const failed = agents.filter((agent) => !installed(agent) && (agent.probeFailed || agent.error))
  const selected = agents.find((agent) => agent.id === selectedId && (installed(agent) || agent.supportsExecutionDefaults))
  const locked = !!busyAction || loading

  const group = (title: string, items: Agent[], count = items.length) => {
    if (!count) return null
    return (
      <section className="local-agent-section" aria-label={title}>
        <h3>
          {title}
          <span>{count}</span>
        </h3>
        {items.length > 0 && (
          <div className="local-agent-grid">
            {items.map((agent) => {
              const { id, name } = agent
              const isInstalled = installed(agent)
              const canManage = isInstalled || agent.supportsExecutionDefaults
              const failed = agent.probeFailed || !!agent.error
              const expanded = selectedId === id
              const busy = busyAction?.startsWith(`${id}:`)
              const toggle = () => onSelect(canManage || !expanded ? agent : undefined)
              const source = agent.capabilities.installSource || `npm · ${agent.npmPackage}`
              return (
                <div className={`local-agent-tile${expanded ? ' is-selected' : ''}`} key={id}>
                  <div className="local-agent-summary">
                    <button
                      type="button"
                      className="local-agent-name"
                      onClick={toggle}
                      aria-haspopup={canManage ? 'dialog' : undefined}
                      aria-expanded={!canManage ? expanded : undefined}
                    >
                      <AgentStrategyIcon id={id} size={32} />
                      <span>
                        <strong>{name}</strong>
                        <small className={failed ? 'local-warning' : undefined}>
                          {subtitle(agent)}
                        </small>
                      </span>
                    </button>
                    {isInstalled ? (
                      <button type="button" className="sm" onClick={toggle} aria-haspopup="dialog">
                        管理
                      </button>
                    ) : agent.probeFailed ? (
                      <button
                        type="button"
                        className="sm"
                        disabled={locked}
                        onClick={() => void runAction(agent, 'probe')}
                      >
                        {busy ? '检测中…' : '重试'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="sm local-install"
                        disabled={locked}
                        onClick={() => void runAction(agent, 'install')}
                        aria-label={`${failed ? '修复' : '安装'} ${name}`}
                      >
                        {busy ? '安装中…' : failed ? '修复' : '安装'}
                      </button>
                    )}
                  </div>
                  {!canManage && expanded && (
                    <div className="local-agent-facts">
                      <strong>{source}</strong>
                      <span>{agent.error || agent.description}</span>
                      {agent.id === 'kimi' && (
                        <a href="#/g/bootstrap">需要 Node.js 24.15+ · 管理运行环境</a>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>
    )
  }

  return (
    <div className="local-agent-catalog">
      {group('已安装', present)}
      {selected && (
        <AgentManagementDialog key={selected.id} agent={selected} onClose={() => onSelect()}>
          <div className="local-agent-management-actions">
            {selected.available && selected.capabilities.authentication?.managerTerminal && onLogin
              && !selected.capabilities.supportedAuthModes?.length && (
                <button type="button" className="sm" disabled={locked} aria-haspopup="dialog" onClick={() => onLogin(selected)}>
                  CLI 登录
                </button>
              )}
            {installed(selected) && (
              <button type="button" className="sm" aria-haspopup="dialog" disabled={locked || !selected.agentModelTest}
                aria-describedby={selected.agentModelTest ? undefined : 'local-agent-model-test-unavailable'}
                onClick={() => onTest(selected)}>
                模型测试
              </button>
            )}
            {!installed(selected) && !selected.probeFailed && (
              <button type="button" className="sm primary" disabled={locked} onClick={() => void runAction(selected, 'install')}>
                {busyAction === `${selected.id}:install` ? '安装中…' : selected.error ? '修复' : '安装'}
              </button>
            )}
            <button type="button" className="sm" disabled={locked} onClick={() => void runAction(selected, 'probe')}>
              {busyAction === `${selected.id}:probe` ? '检测中…' : '重新检测'}
            </button>
            {selected.capabilities.supportsUpdateCheck && (
              <button type="button" className="sm" disabled={locked} onClick={() => void runAction(selected, 'probe', true)}>
                检查更新
              </button>
            )}
            {selected.managedInstalled && (
              <>
                <button
                  type="button"
                  className={`sm${selected.hasUpdate ? ' primary' : ''}`}
                  disabled={locked}
                  onClick={() => void runAction(selected, 'upgrade')}
                >
                  {busyAction === `${selected.id}:upgrade` ? '升级中…' : '升级托管副本'}
                </button>
                <button
                  type="button"
                  className="sm danger"
                  disabled={locked}
                  onClick={() => void runAction(selected, 'uninstall')}
                >
                  {busyAction === `${selected.id}:uninstall` ? '卸载中…' : '卸载托管副本'}
                </button>
              </>
            )}
          </div>
          <div className="local-agent-management-content">
            {installed(selected) && !selected.agentModelTest && (
              <p className="muted" id="local-agent-model-test-unavailable">模型测试需要支持此功能的 SuperAgent 插件和智能体。</p>
            )}
            {selected.latestVersion && (
              <p className="muted" role="status">
                {selected.hasUpdate ? `发现新版本 ${selected.latestVersion}` : `当前已是最新版本 ${selected.latestVersion}`}
              </p>
            )}
            {selected.updateError && <p className="local-warning" role="alert">检查更新失败：{selected.updateError}</p>}
            {defaults}
            {installed(selected) && (selected.capabilities.supportedAuthModes ?? []).length ? children : (
              <>
                <p>{selected.description}</p>
                <dl className="kv">
                  <dt>生效路径</dt>
                  <dd className="mono">{selected.binPath ?? '未检测到'}</dd>
                  <dt>安装来源</dt>
                  <dd>{selected.source === 'managed' ? 'SuperAgent Studio 托管' : selected.source === 'system' ? '系统安装' : '尚未安装'}</dd>
                  {selected.managedInstalled && (
                    <>
                      <dt>托管副本</dt>
                      <dd className="mono">{[selected.managedVersion, selected.managedBinPath].filter(Boolean).join(' · ')}</dd>
                    </>
                  )}
                  {selected.capabilities.configFormatHint && (
                    <>
                      <dt>配置格式</dt>
                      <dd className="mono">{selected.capabilities.configFormatHint}</dd>
                    </>
                  )}
                </dl>
                <p className="muted">请在该智能体所在的执行环境中完成认证和配置。</p>
              </>
            )}
          </div>
        </AgentManagementDialog>
      )}
      {group('需要检查', failed)}
      {group('未安装', missing)}
    </div>
  )
}
