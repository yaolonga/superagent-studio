/** Repository-scoped GitHub polling state; legacy unscoped records are migrated only with evidence. */
import { key } from '@superagent-studio/core'
import { family, record } from '../../../kv.ts'
import type { Retry } from './index.ts'
import type { ForgeOrigin } from './trigger.ts'

export function githubState(origin: ForgeOrigin) {
  const prefix = `repository-state:${key(origin.provider, origin.baseUrl ?? 'https://github.com', origin.repository?.toLowerCase() ?? '')}:`
  return {
    since: record<string>(`${prefix}since`),
    retries: record<Record<string, Retry>>(`${prefix}retries`),
    cursor: family<string, [number: number]>(`${prefix}cursor:`),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>(`${prefix}stream:`),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>(`${prefix}branch-ci`),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>(`${prefix}ci:`),
  }
}
