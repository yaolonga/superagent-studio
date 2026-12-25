import type { ReactNode } from 'react'
import type { TicketExecutionRoute } from '@superagent-studio/core/model'
import { cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
import { Icon, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { CliIcon } from './settings/cli-workers.tsx'
import { modelLabel } from './settings-kit.tsx'
import { valueLabel } from './text.ts'
import { KeyValues } from './widgets.tsx'

/** Render only the frozen snapshot. An old Ticket must never borrow the current node or model settings. */
export function DispatchRecord({ route, preview = false }: { route: TicketExecutionRoute; preview?: boolean }) {
  const { t } = usePanel()
  const trace = route.trace
  if (!trace) return null
  const { assessor, sources, strength, requireImages, elapsedMs, candidates } = trace
  const name = (id?: string) => id ? cliTitle(id) : t('driverDsh')
  const node = (id?: string) => !id || id === 'self' ? t('executionRoutingLocal') : id
  const rows: [string, ReactNode][] = []
  if (preview) {
    rows.push([t('executionRoutingSendTo'), <strong>{name(route.providerId)} · {route.nodeName || node(route.nodeId)}</strong>],
      [t('executionRouteMethod'), t(`executionRouteSelectedBy.${route.selectedBy}`)])
    if (route.ruleId) rows.push([t('executionRouteRuleId'), route.ruleId])
    if (route.strategyInstruction) rows.push([t('executionRouteStrategy'), route.strategyInstruction])
    if (route.fallbackReason) rows.push([t('executionRouteFallback'), t(`executionRouteFallback.${route.fallbackReason}`)])
    rows.push([t('executionRouteModel'), route.model || t(route.kind === 'embedded-dsh' ? 'executionRouteDshDefault' : 'executionRouteInherit')])
  }
  rows.push([t('dispatchInputs'), [...sources.map(id => valueLabel(t, 'source', id)),
    t(strength === 'explicit' ? 'executionRoutingExplicit' : 'executionRoutingInferred'), ...(requireImages ? [t('dispatchImages')] : [])].join(' · ')],
  [t('dispatchAssessor'), assessor ? `${modelLabel(assessor)} (${t(assessor.source === 'configured' ? 'dispatchConfigured' : 'dispatchInherited')})` : t('dispatchSkipped')])
  if (trace.queueMs !== undefined) rows.push([t('dispatchQueued'), `${trace.queueMs} ms`])
  rows.push([t('dispatchElapsed'), `${elapsedMs} ms`])
  if (trace.modelMs !== undefined) rows.push([t('dispatchModelTime'), `${trace.modelMs} ms`])
  return <div className="dt-dispatch-record">
    <KeyValues rows={rows} />
    {([false, true] as const).map(excluded => {
      const group = candidates.filter(item => !!item.excluded === excluded)
      if (!group.length) return null
      return <div key={String(excluded)}>
        <strong>{t(excluded ? 'dispatchExcluded' : 'dispatchEligible')} <span className="dt-count">{group.length}</span></strong>
        <ul className="dt-plain-list">{group.map(item => <li key={item.targetId} className="dt-row-meta">
          {item.providerId ? <CliIcon id={item.providerId} /> : <Icon name="session" size={16} />}
          <span>{name(item.providerId)} · {node(item.nodeId)}</span>
          {item.excluded && <Tag tone="neutral">{t(`routingStatus.${item.excluded}`)}</Tag>}
          {item.lost && <Tag tone="warning">{t('dispatchRecheck')} · {t(`routingStatus.${item.lost}`)}</Tag>}
          {!item.lost && route.selectedBy === 'policy' && item.targetId === route.targetId && <Tag tone="info">{t('executionRouteSelectedBy.policy')}</Tag>}
        </li>)}</ul>
      </div>
    })}
  </div>
}
