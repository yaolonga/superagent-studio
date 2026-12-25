import { Button, Icon } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { localized } from './text.ts'

/** Keep repeated polling bounded to one page, regardless of how far into history we browse. */
export function PageButtons({ offset, limit, total, onPage }: {
  offset: number; limit: number; total: number; onPage(offset: number): void
}) {
  const { t } = usePanel()
  if (total <= limit) return null
  return <div className="dt-row-meta">
    <Button variant="outline" size="sm" disabled={!offset} onClick={() => onPage(Math.max(0, offset - limit))}>
      <Icon name="chevron-left" size={13} />{localized(t, { zh: '上一页', en: 'Previous' })}
    </Button>
    <span className="dt-hint">{Math.floor(offset / limit) + 1} / {Math.ceil(total / limit)}</span>
    <Button variant="outline" size="sm" disabled={offset + limit >= total} onClick={() => onPage(offset + limit)}>
      {localized(t, { zh: '下一页', en: 'Next' })}<Icon name="chevron-right" size={13} />
    </Button>
  </div>
}
