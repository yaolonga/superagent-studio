import { useState } from 'react'
import { Button } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { reasonLabel, valueLabel } from '../text.ts'
import { Hint, Section } from '../widgets.tsx'

export function ReportArtifacts({ ticket, version, items, deliveries, reload }: {
  ticket: string; version: string; items: { artifactId: string; fileName: string; caption?: string }[]
  deliveries: { id: string; artifactId: string; reportVersion: string; status: string; source: string; retryable: boolean; reason?: string }[]
  reload(): Promise<void>
}) {
  const { t, call } = usePanel()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const download = async (item: (typeof items)[number]) => {
    setError(''); setPending(true)
    try {
      const response = await fetch(`/orchestrator/api/tickets/${encodeURIComponent(ticket)}/artifacts/${encodeURIComponent(item.artifactId)}?version=${encodeURIComponent(version)}`,
        { headers: { 'x-orchestrator-request': '1' } })
      if (!response.ok) throw new Error(t('userError.reviewVersionStale'))
      const data = await response.blob()
      const url = URL.createObjectURL(data)
      const link = document.createElement('a')
      link.href = url; link.download = item.fileName; link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally { setPending(false) }
  }
  return <Section title={t('reportArtifacts')}>
    {error && <Hint>{error}</Hint>}
    <ul>{items.map(item => <li key={item.artifactId}>
      {item.fileName}{item.caption ? ` · ${item.caption}` : ''}{' '}
      <Button variant="outline" size="sm" disabled={pending} onClick={() => void download(item)}>{t('downloadArtifact')}</Button>
      {deliveries.filter(delivery => delivery.reportVersion === version && delivery.artifactId === item.artifactId).map(delivery => <div key={delivery.id}>
        {valueLabel(t, 'source', delivery.source)} · {delivery.reason ? reasonLabel(t, delivery.reason) : valueLabel(t, 'artifactDelivery', delivery.status)}{' '}
        {delivery.retryable && <Button variant="outline" size="sm" onClick={() => {
          void call('POST tickets/:id/artifact-deliveries/:receipt/retry', { id: ticket, receipt: delivery.id }).then(reload)
            .catch(error => setError(error instanceof Error ? error.message : String(error)))
        }}>{t('retry')}</Button>}
      </div>)}
    </li>)}</ul>
  </Section>
}
