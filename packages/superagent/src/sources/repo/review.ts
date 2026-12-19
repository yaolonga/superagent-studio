/** Review reads the deployment's forge, never a URL, checkout or filename supplied by a worker. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Commands } from '../../infra/commands.ts'
import { sameName } from '../../infra/text.ts'
import { getGiteaPull, getGiteaPullDiff } from './gitea/client.ts'
import { pullChecks } from './github/read.ts'
import type { CiSnapshot } from './common.ts'

const SHA = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const PullSchema = z.object({
  number: z.number().int().positive(), state: z.enum(['open', 'closed']), merged: z.boolean().optional(),
  head: z.object({ sha: SHA }),
  base: z.object({ sha: SHA, repo: z.object({ full_name: z.string() }).optional() }),
})
const DIFF_PREVIEW_CHARS = 64 * 1024

export interface PullReview {
  number: number
  head: string
  base: string
  state: string
  diff: string
  diffSha256: string
  truncated: boolean
  checks: CiSnapshot
}

/** The pull request changed while collecting evidence. Reviewers must inspect the new version. */
export class PullChanged extends Error {}

/** Bracket diff and checks with two reads of the PR. Discard results spanning a push, retarget or close. */
export async function readPullReview(commands: Commands, number: number): Promise<PullReview> {
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid PR number')
  const { provider, repository, gitea } = commands.deployment
  const server = provider === 'gitea' ? gitea : undefined
  if (provider === 'gitea' && !server) throw new Error('Missing Gitea configuration')
  const path = `pulls/${number}`
  const read = async () => {
    const result = server
      ? PullSchema.parse(await getGiteaPull(server.baseUrl, server.token, repository, number, fetch, commands.signal))
      : await commands.api(PullSchema, path)
    if (result.number !== number || result.base.repo && !sameName(result.base.repo.full_name, repository)) {
      throw new Error('Unexpected PR identity')
    }
    return { number, head: result.head.sha, base: result.base.sha, state: result.merged ? 'merged' : result.state }
  }
  const before = await read()
  const tally = { skipped: 0 }
  const [diff, checks] = await Promise.all([
    server ? getGiteaPullDiff(server.baseUrl, server.token, repository, number, fetch, commands.signal)
      : commands.api(path, '-H', 'Accept: application/vnd.github.diff'),
    pullChecks(commands, before.head, tally),
  ])
  if (tally.skipped || !/^diff --git /m.test(diff)) throw new Error('Incomplete PR evidence')
  const after = await read()
  if (before.head !== after.head || before.base !== after.base || before.state !== after.state) throw new PullChanged()
  return { ...before, checks, diff: diff.slice(0, DIFF_PREVIEW_CHARS), truncated: diff.length > DIFF_PREVIEW_CHARS,
    diffSha256: createHash('sha256').update(diff).digest('hex') }
}
