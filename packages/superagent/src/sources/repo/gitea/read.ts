/** Read-only Gitea issue, PR, comment, and commit-status inspection for assessments and workers. */
import type { Commands } from '../../../infra/commands.ts'
import { getGiteaContents, getGiteaIssue, getGiteaPull, listGiteaCommitStatuses, listGiteaIssueComments, type GiteaStatus } from './client.ts'
import type { CiSnapshot } from '../common.ts'
import type { ContextMessage } from '../../kind.ts'

export async function readGiteaPath(commands: Commands, path: string, kind: 'file' | 'directory', signal = commands.signal): Promise<string> {
  const gitea = commands.deployment.gitea
  if (!gitea) throw new Error('Missing Gitea deployment configuration')
  const parts = path.split('/').filter(part => part && part !== '.')
  if (parts.some(part => part === '..' || part.startsWith('.') || part === 'node_modules')) {
    throw new Error('Only non-hidden repository source paths are available')
  }
  const result = await getGiteaContents(gitea.baseUrl, gitea.token, commands.deployment.repository, parts.join('/'), fetch, signal)
  if (kind === 'file') {
    if (Array.isArray(result) || result.type !== 'file') throw new Error(`${path} is not a file`)
    if (result.encoding === 'base64' && typeof result.content === 'string') {
      return Buffer.from(result.content.replace(/\s+/g, ''), 'base64').toString('utf8')
    }
    return result.content ?? ''
  }
  if (!Array.isArray(result)) throw new Error(`${path} is not a directory`)
  return result.map(entry => entry.name).filter(name => !name.startsWith('.') && name !== 'node_modules').sort().join('\n')
}

export async function pullGiteaChecks(
  baseUrl: string,
  token: string,
  repository: string,
  head: string,
  signal?: AbortSignal,
): Promise<CiSnapshot> {
  const raw = await listGiteaCommitStatuses(baseUrl, token, repository, head, fetch, signal)
  const latest = new Map<string, GiteaStatus>()
  for (const status of raw) {
    if (!status.context) continue
    const previous = latest.get(status.context)
    const at = Date.parse(status.created_at ?? ''), before = Date.parse(previous?.created_at ?? '')
    const newer = Number.isFinite(at) && Number.isFinite(before) && at !== before ? at > before : status.id > (previous?.id ?? -1)
    if (!previous || newer) latest.set(status.context, status)
  }
  return {
    head,
    checks: [],
    statuses: [...latest].map(([context, status]) => ({ context, state: status.status })).sort((a, b) => a.context.localeCompare(b.context)),
  }
}

export async function readGitea(
  commands: Commands,
  kind: 'issues' | 'pulls',
  number: number,
  section: string | undefined,
  signal = commands.signal,
): Promise<unknown> {
  const gitea = commands.deployment.gitea
  if (!gitea) throw new Error('Missing Gitea deployment configuration')
  const { baseUrl, token } = gitea
  const repo = commands.deployment.repository
  if (section === 'checks') {
    const pr = await getGiteaPull(baseUrl, token, repo, number, fetch, signal)
    return pullGiteaChecks(baseUrl, token, repo, pr.head?.sha ?? '', signal)
  }
  if (!section) {
    if (kind === 'pulls') {
      const pr = await getGiteaPull(baseUrl, token, repo, number, fetch, signal)
      return {
        number: pr.number,
        title: pr.title,
        state: pr.state,
        ...(pr.merged ? { merged: true } : {}),
        ...(pr.head?.ref ? { head: pr.head.ref } : {}),
        ...(pr.base?.ref ? { base: pr.base.ref } : {}),
        id: String(pr.number),
        from: pr.user?.login ?? pr.user?.username ?? '',
        at: pr.created_at,
        text: pr.body ?? '',
      }
    }
    const issue = await getGiteaIssue(baseUrl, token, repo, number, fetch, signal)
    return {
      number: issue.number,
      title: issue.title,
      state: issue.state,
      id: String(issue.number),
      from: issue.user?.login ?? issue.user?.username ?? '',
      at: issue.created_at,
      text: issue.body ?? '',
    }
  }
  if (section === 'comments') {
    const comments = await listGiteaIssueComments(baseUrl, token, repo, number, fetch, signal)
    return {
      messages: comments.map(c => ({
        id: String(c.id),
        from: c.user?.login ?? c.user?.username ?? '',
        at: c.created_at,
        text: c.body ?? '',
        ...(c.html_url ? { url: c.html_url } : {}),
      })),
    }
  }
  return { messages: [] }
}

export async function giteaConversationPage(
  commands: Commands,
  number: number,
  page: number,
  signal = commands.signal,
): Promise<{ messages: ContextMessage[]; next_resource: string | null }> {
  const gitea = commands.deployment.gitea
  if (!gitea) throw new Error('Missing Gitea deployment configuration')
  const { baseUrl, token } = gitea
  const repo = commands.deployment.repository
  const messages: ContextMessage[] = []
  if (page === 1) {
    const issue = await getGiteaIssue(baseUrl, token, repo, number, fetch, signal)
    messages.push({
      id: issue.html_url ?? String(issue.number),
      from: issue.user?.login ?? issue.user?.username ?? '',
      at: issue.created_at,
      text: `${issue.title}\n\n${issue.body ?? ''}`,
      ...(issue.html_url ? { url: issue.html_url } : {}),
    })
    const comments = await listGiteaIssueComments(baseUrl, token, repo, number, fetch, signal)
    messages.push(...comments.map(c => ({
      id: c.html_url ?? String(c.id),
      from: c.user?.login ?? c.user?.username ?? '',
      at: c.created_at,
      text: c.body ?? '',
      ...(c.html_url ? { url: c.html_url } : {}),
    })))
  }
  return { messages, next_resource: null }
}
