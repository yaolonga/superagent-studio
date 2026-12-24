import type { ProfileSummary } from '@shared/types'
import { resolvePanelUrl } from './navigation'
import { Icon } from '../components/Icons'
import { ServiceActions, type ServiceAction } from '../components/ServiceActions'
import { Status } from '../pages/OverviewPage'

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
  const currentAddress = proxyEnabled ? proxiedAddress : directAddress
  const activeHref = resolvePanelUrl(proxyEnabled ? panelUrl : directPanelUrl)

  return (
    <>
      <div className="panel-head-meta">
        <div className="panel-addr active">
          {activeHref ? (
            <a href={activeHref} target="_blank" rel="noopener noreferrer" title={currentAddress}>
              <code>{currentAddress}</code>
            </a>
          ) : (
            <code title={currentAddress}>{currentAddress}</code>
          )}
        </div>
      </div>
      <span className="spacer" />
      <span className="head-actions">
        <div className="studio-segments panel-proxy-switch" role="group" aria-label="面板连接方式">
          <button
            type="button"
            aria-pressed={proxyEnabled}
            disabled={toggling}
            title={`经由入口反代访问：${proxiedAddress}`}
            onClick={() => {
              if (!proxyEnabled) onToggleProxy()
            }}
          >
            代理
          </button>
          <button
            type="button"
            aria-pressed={!proxyEnabled}
            disabled={toggling}
            title={`直连项目端口：${directAddress}`}
            onClick={() => {
              if (proxyEnabled) onToggleProxy()
            }}
          >
            直连
          </button>
        </div>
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
        <Status profile={profile} />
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
