/** Repository deployment checks for restoring and launching a persisted worker assignment. */
import type { ExecutionRepository, Ticket, Trigger } from '@superagent-studio/core'
import type { Deployment } from '../../deployment.ts'
import { canonicalRepoOrigin, sameRepoOrigin, triggerOriginOf } from '../../sources/repo/identity.ts'

type RepositoryDeployment = Pick<Deployment, 'provider' | 'repository'> & { gitea?: Pick<NonNullable<Deployment['gitea']>, 'baseUrl'> }

/** Returns a complete immutable repository identity, or undefined while setup has no repository. */
export function executionRepository(deployment?: RepositoryDeployment): ExecutionRepository | undefined {
  if (!deployment?.repository) return undefined
  const origin = canonicalRepoOrigin(deployment)
  if (!origin?.repository) return undefined
  return { ...origin, repository: origin.repository }
}

/**
 * 校验代码库 Trigger 的来源证据；无法恢复来源的旧代码库 Trigger 默认拒绝。
 * IM Trigger 本身不携带执行仓库，所有执行入口还必须调用 executionMatchesDeployment 校验冻结身份。
 */
export function ticketMatchesDeployment(trigger: Trigger | undefined, deployment?: RepositoryDeployment): boolean {
  if (!deployment || !trigger || trigger.source !== 'github') return true
  const origin = triggerOriginOf(trigger)
  return !!origin && sameRepoOrigin(origin, canonicalRepoOrigin(deployment))
}

/** Guards every worker entry using frozen execution identity; legacy repository triggers may supply provable identity. */
export function executionMatchesDeployment(ticket: Pick<Ticket, 'execution'>, trigger: Trigger | undefined, deployment?: RepositoryDeployment): boolean {
  if (!deployment) return true
  const saved = ticket.execution?.repositoryOrigin
  if (saved === null) return false
  if (saved) {
    if (saved.provider !== 'github' && saved.provider !== 'gitea') return false
    const current = executionRepository(deployment)
    if (!current || !sameRepoOrigin(canonicalRepoOrigin({ ...saved, provider: saved.provider }), current)) return false
    return !trigger || trigger.source !== 'github' || ticketMatchesDeployment(trigger, deployment)
  }
  // An IM source identifies the conversation, never the repository it was allowed to execute against.
  return trigger?.source === 'github' && ticketMatchesDeployment(trigger, deployment)
}
