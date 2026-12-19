/** Gitea outbound channel: posts idempotent issue/PR comments via REST API. */
import type { OutboundMessage } from '@superagent-studio/core'
import { sameName } from '../../../infra/text.ts'
import { normalizeForgeBaseUrl } from '../provider.ts'
import { createGiteaIssueComment, listGiteaIssueComments } from './client.ts'
import type { SourceContext } from '../../host.ts'
import { hasPostedComment, replyMarker } from '../common.ts'

function matchesGiteaTarget(
  address: Record<string, string>,
  baseUrl: string,
  repository: string,
): boolean {
  if (address.provider && address.provider !== 'gitea') return false
  if (address.repository && !sameName(address.repository, repository)) return false
  const targetOrigin = normalizeForgeBaseUrl(baseUrl)
  if (address.baseUrl && normalizeForgeBaseUrl(address.baseUrl) !== targetOrigin) return false
  if (!address.provider) {
    // Legacy triggers created before `provider` was recorded must match the current Gitea host URL;
    // otherwise reject (e.g. old GitHub replies must not post to Gitea).
    if (!address.url || !targetOrigin || !address.url.startsWith(targetOrigin)) return false
  }
  return true
}

export async function sendGitea(
  host: Pick<SourceContext, 'commands'>,
  message: OutboundMessage,
): Promise<'sent' | 'gone'> {
  const { repository, gitea } = host.commands.deployment
  if (!gitea) throw new Error('Missing Gitea deployment configuration')
  if (!matchesGiteaTarget(message.channel.address, gitea.baseUrl, repository)) return 'gone'
  const number = Number(message.channel.address.number)
  if (!number) throw new Error('Missing repository reply target')
  const marker = replyMarker(message.id)
  try {
    const existing = await listGiteaIssueComments(gitea.baseUrl, gitea.token, repository, number, fetch, host.commands.signal)
    const normalized = existing.map(c => ({ author: c.user?.login ?? c.user?.username, body: c.body }))
    if (hasPostedComment(normalized, gitea.login, marker)) return 'sent'
    await createGiteaIssueComment(gitea.baseUrl, gitea.token, repository, number, `${message.text}\n\n${marker}`, fetch, host.commands.signal)
    return 'sent'
  } catch (error) {
    if (error instanceof Error && /Gitea API (404|410)/.test(error.message)) return 'gone'
    throw error
  }
}
