import type { TicketPageView } from '../api.ts'
import { Button, Tag, type TagTone } from '../controls.tsx'
import { useAction, usePanel } from '../provider.tsx'
import { reasonLabel, valueLabel } from '../text.ts'
import { Hint, Section } from '../widgets.tsx'

type ReportDelivery = NonNullable<TicketPageView['reportDelivery']>
type Receipt = ReportDelivery['body']
const tones = { missing: 'quiet', pending: 'neutral', dropped: 'danger', unknown: 'warning', sent: 'success',
  partial: 'warning', queued: 'info', partiallyQueued: 'warning' } satisfies Record<string, TagTone>

function deliveryState(receipt: Receipt) {
  if (!receipt) return 'missing'
  if (receipt.reason === 'messageDeliveryUnknown' || receipt.reason === 'artifactDeliveryUnknown') return 'unknown'
  if (receipt.status === 'sent' && receipt.source === 'studio') return 'queued'
  return receipt.status
}

function ReceiptLabel({ receipt }: { receipt: Receipt }) {
  const { t } = usePanel()
  const state = deliveryState(receipt)
  return <div className="dt-row-meta">
    {receipt && <span>{valueLabel(t, 'source', receipt.source)}</span>}
    <Tag tone={tones[state]}>{t(`artifactDelivery.${state}`)}</Tag>
    {receipt?.reason && <span>{reasonLabel(t, receipt.reason)}</span>}
  </div>
}

export function ReportArtifacts({ ticket, report, items, deliveries, reload }: {
  ticket: string; report: ReportDelivery; items: NonNullable<TicketPageView['artifacts']>
  deliveries: NonNullable<TicketPageView['artifactDeliveries']>
  reload(): Promise<void>
}) {
  const { t, call } = usePanel()
  const { version, body } = report
  const files = new Map(items.map(item => [item.artifactId, item]))
  const receipts = new Map(deliveries.filter(item => item.reportVersion === version).map(item => [item.artifactId, item]))
  const rows = report.artifactIds.map(id => ({ id, file: files.get(id), receipt: receipts.get(id) }))
  const done = rows.filter(row => row.receipt?.status === 'sent').length
  const bodyState = deliveryState(body)
  let summary: keyof typeof tones = bodyState
  if (done < rows.length && bodyState === 'sent') summary = 'partial'
  if (done < rows.length && bodyState === 'queued') summary = 'partiallyQueued'
  const download = useAction(async (item: (typeof items)[number]) => {
    const response = await fetch(`/orchestrator/api/tickets/${encodeURIComponent(ticket)}/artifacts/${encodeURIComponent(item.artifactId)}?version=${encodeURIComponent(version)}`,
      { headers: { 'x-orchestrator-request': '1' } })
    if (!response.ok) throw new Error(t('userError.reviewVersionStale'))
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url; link.download = item.fileName; link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  })
  const retry = useAction((receipt: string) => call('POST tickets/:id/artifact-deliveries/:receipt/retry', { id: ticket, receipt }), { reload })
  return <Section title={t('reportReceipts')} icon="message" badge={<Tag tone={tones[summary]}>{t(`artifactDelivery.${summary}`)}</Tag>}
    count={rows.length ? t('reportArtifactCount', { done, total: rows.length }) : undefined}>
    {body?.source === 'studio' && <Hint>{t('studioDeliveryHint')}</Hint>}
    <ul className="dt-list">
      <li className="dt-row"><div className="dt-row-main">
        <div className="dt-row-title">{t('reportBody')}</div>
        <ReceiptLabel receipt={body} />
      </div></li>
      {rows.map(({ id, file, receipt }) => <li className="dt-row" key={id}>
        <div className="dt-row-main">
          <div className="dt-row-title">{file?.fileName ?? id}</div>
          {file?.caption && <span className="dt-detail">{file.caption}</span>}
          {!file && <span className="dt-detail">{t('reportArtifactMissing')}</span>}
          <ReceiptLabel receipt={receipt} />
        </div>
        {file && <Button variant="outline" size="sm" disabled={download.busy} onClick={() => void download.run(file)}>{t('downloadArtifact')}</Button>}
        {receipt?.retryable && <Button variant="outline" size="sm" disabled={retry.busy}
          onClick={() => void retry.run(receipt.id)}>{t('retryArtifact')}</Button>}
      </li>)}
    </ul>
  </Section>
}
