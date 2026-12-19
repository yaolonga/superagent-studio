/** The repository provider is selected by the control plane, never by worker tool parameters. */
import type { SourceContext } from '../host.ts'
import type { ForgeChangePort } from './changes/contract.ts'
import { GithubChangePort } from './changes/github.ts'
import { GiteaChangePort } from './changes/gitea.ts'

export * from './changes/contract.ts'

export function createForgeChangePort(ctx: Pick<SourceContext, 'commands' | 'deployment'>): ForgeChangePort {
  return ctx.deployment.provider === 'gitea' ? new GiteaChangePort(ctx.commands) : new GithubChangePort(ctx.commands)
}
