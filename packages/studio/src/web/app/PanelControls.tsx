import type { ProfileSummary } from '@shared/types'
import { resolvePanelUrl } from './navigation'
import { Icon } from '../components/Icons'
import { ServiceActions, type ServiceAction } from '../components/ServiceActions'

interface PanelControlsProps {
  profile: ProfileSummary
  proxyEnabled: boolean
  toggling: boolean
  busy?: string
  onToggleProxy: () => void
  onServiceAction: (name: string, action: ServiceAction) => void
}

export function PanelControls({
  profile,
  proxyEnabled,
  toggling,
  busy,
  onToggleProxy,
  onServiceAction,
}: PanelControlsProps) {
  const { panelUrl, directPanelUrl, name, port } = profile
  const proxiedAddress = `${window.location.origin}${panelUrl?.split('?')[0] || `/panel/${encodeURIComponent(name)}/`}`
  const directAddress = port ? `http://127.0.0.1:${port}/` : '未分配端口'
  const activeHref = resolvePanelUrl(proxyEnabled ? panelUrl : directPanelUrl)

  return (
    <>
      <div className="panel-head-meta">
        <div className={`panel-addr${proxyEnabled ? ' active' : ' dim'}`}>
          <span className="panel-addr-tag">代理</span>
          {panelUrl && proxyEnabled ? (
            <a href={panelUrl} target="_blank" rel="noopener noreferrer" title={proxiedAddress}>
              <code>{proxiedAddress}</code>
            </a>
          ) : (
            <code title={proxiedAddress}>
              {proxiedAddress}
              {!proxyEnabled && '（已关）'}
            </code>
          )}
        </div>
        <div className={`panel-addr${proxyEnabled ? '' : ' active'}`}>
          <span className="panel-addr-tag">原始</span>
          {directPanelUrl ? (
            <a href={directPanelUrl} target="_blank" rel="noopener noreferrer" title={directAddress}>
              <code>{directAddress}</code>
            </a>
          ) : (
            <code>{directAddress}</code>
          )}
        </div>
      </div>
      <span className="spacer" />
      <span className="head-actions">
        <button
          type="button"
          role="switch"
          aria-checked={proxyEnabled}
          disabled={toggling}
          className={`panel-switch${proxyEnabled ? ' on' : ''}`}
          onClick={onToggleProxy}
          title={proxyEnabled ? '点击关闭反代，改为直连 127.0.0.1' : '点击开启反代，统一经由入口端口转发'}
        >
          <span className="panel-switch-track">
            <span className="panel-switch-thumb" />
          </span>
          <span className="panel-switch-label">反代</span>
        </button>
        {activeHref ? (
          <a
            className="btn sm"
            href={activeHref}
            target="_blank"
            rel="noopener noreferrer"
            style={busy ? { pointerEvents: 'none', opacity: 0.45 } : undefined}
          >
            <Icon name="external" size={13} />
            <span>新标签</span>
          </a>
        ) : null}
        <span className="studio-action-divider" aria-hidden="true" />
        <ServiceActions
          profile={profile}
          busy={busy}
          compact
          emphasis="soft"
          onAction={onServiceAction}
        />
      </span>
    </>
  )
}
