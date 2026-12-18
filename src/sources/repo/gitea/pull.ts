/** Gitea pull request reader returning the normalized `Pull` shape used by `github-pull.ts`. */
import { getGiteaPull } from './client.ts'
import type { Pull } from '../github/pull.ts'
import type { SourceContext } from '../../host.ts'

export async function readGiteaPull(ctx: SourceContext, number: number, signal?: AbortSignal): Promise<Pull> {
  const gitea = ctx.deployment.gitea
  if (!gitea) throw new Error('Missing Gitea deployment configuration')
  const { baseUrl, token } = gitea
  const pr = await getGiteaPull(baseUrl, token, ctx.deployment.repository, number, fetch, signal)
  return {
    number,
    title: pr.title,
    state: pr.state,
    html_url: pr.html_url ?? `${baseUrl}/${ctx.deployment.repository}/pulls/${number}`,
    user: { login: pr.user?.login ?? pr.user?.username ?? '', type: 'User' },
    body: pr.body ?? '',
    created_at: pr.created_at,
    merged: pr.merged ?? false,
    merged_at: pr.merged_at ?? null,
    head: {
      sha: pr.head?.sha ?? '',
      ref: pr.head?.ref ?? '',
      repo: pr.head?.repo?.full_name ? { full_name: pr.head.repo.full_name } : null,
    },
    base: {
      ...(pr.base?.ref ? { ref: pr.base.ref } : {}),
      ...(pr.base?.repo?.full_name ? { repo: { full_name: pr.base.repo.full_name } } : {}),
    },
  }
}
