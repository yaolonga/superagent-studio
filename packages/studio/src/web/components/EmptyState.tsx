import type { ReactNode } from 'react'
import type { IconName } from './Icons'
import { Icon } from './Icons'

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: IconName
  title: string
  description: string
  action?: ReactNode
}) {
  return (
    <section className="studio-empty-state" aria-label={title}>
      <span className="studio-empty-state-icon" aria-hidden="true">
        <Icon name={icon} size={22} />
      </span>
      <div className="studio-empty-state-copy">
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
      {action ? <div className="studio-empty-state-action">{action}</div> : null}
    </section>
  )
}
