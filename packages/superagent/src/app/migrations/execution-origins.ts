/** Freezes the repository of legacy executions from historical evidence before recovery can run them. */
import type { ExecutionRepository } from '@superagent-studio/core'
import { canonicalRepoOrigin, triggerOriginOf } from '../../sources/repo/identity.ts'
import type { RepoOriginInput } from '../../sources/repo/identity.ts'
import type { Store } from '../store.ts'

/** Unknown legacy IM executions are explicitly blocked, never stamped with whichever repository is current on upgrade. */
export function migrateExecutionOrigins(store: Store): void {
  const history = store.settingsHistory(Number.MAX_SAFE_INTEGER)
    .filter(version => Number.isFinite(Date.parse(version.savedAt)))
    .sort((left, right) => Date.parse(right.savedAt) - Date.parse(left.savedAt))
  for (const ticket of store.tickets.list()) {
    if (!ticket.execution || ticket.execution.repositoryOrigin !== undefined) continue
    const trigger = store.triggers.get(ticket.origin.triggerId)
    const acceptedAt = Date.parse(ticket.createdAt)
    const version = history.find(item => Date.parse(item.savedAt) <= acceptedAt)
    const origin = trigger?.source === 'github' ? triggerOriginOf(trigger)
      : version ? canonicalRepoOrigin(version.settings.sources.github?.config as RepoOriginInput ?? {}) : undefined
    const repositoryOrigin: ExecutionRepository | null = origin?.repository ? { ...origin, repository: origin.repository } : null
    store.tickets.save({ ...ticket, execution: { ...ticket.execution, repositoryOrigin } })
  }
}
