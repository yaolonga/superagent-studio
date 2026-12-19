/** Canonical identity helpers for the one repository configured on this deployment. */
import type { Deployment } from '../../deployment.ts'
import { sameName } from '../../infra/text.ts'
import { normalizeForgeBaseUrl, type ForgeKind } from './provider.ts'
import type { ForgeOrigin } from './github/trigger.ts'
import type { Thread, Trigger } from '@superagent-studio/core'
import { repoThreadNumber } from './github/trigger.ts'

export type RepoOriginInput = {
  provider?: ForgeKind
  baseUrl?: string
  repository?: string
  gitea?: { baseUrl?: string }
}

/** Resolves deployment or repository settings into the canonical provider/host/repository tuple. */
export function repoOriginOf(input: RepoOriginInput | Pick<Deployment, 'provider' | 'repository' | 'gitea'>): ForgeOrigin {
  const provider = input.provider ?? (input.gitea ? 'gitea' : 'github')
  const baseUrl = provider === 'gitea' ? normalizeForgeBaseUrl(('baseUrl' in input ? input.baseUrl : undefined) ?? input.gitea?.baseUrl ?? '') : undefined
  return { provider, ...(baseUrl ? { baseUrl } : {}), ...(input.repository ? { repository: input.repository.trim() } : {}) }
}

/** Repository names ignore case; self-hosted deployment paths remain case-sensitive. */
export function sameRepoOrigin(left: ForgeOrigin | undefined, right: ForgeOrigin | undefined): boolean {
  if (!left?.repository || !right?.repository || left.provider !== right.provider || !sameName(left.repository, right.repository)) return false
  if (left.provider === 'github') return true
  try {
    return normalizeForgeBaseUrl(left.baseUrl ?? '') === normalizeForgeBaseUrl(right.baseUrl ?? '')
  } catch { return false }
}

/** Reads identity on current and legacy repository Triggers, including older Gitea channel addresses. */
export function triggerOriginOf(trigger: Pick<Trigger, 'meta' | 'channel' | 'url' | 'source'>): ForgeOrigin | undefined {
  const meta = trigger.meta.origin
  if (meta && typeof meta === 'object') {
    const raw = meta as Record<string, unknown>
    if (raw.provider === 'github' || raw.provider === 'gitea') {
      const addr = trigger.channel?.address ?? {}
      return canonicalRepoOrigin({ provider: raw.provider, baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : addr.baseUrl,
        repository: typeof raw.repository === 'string' ? raw.repository : addr.repository })
    }
  }
  const address = trigger.channel?.address
  if (address?.provider === 'gitea' || address?.provider === 'github') {
    return canonicalRepoOrigin({ provider: address.provider, baseUrl: address.baseUrl, repository: address.repository })
  }
  if (trigger.source === 'github' && typeof trigger.url === 'string') {
    try {
      const url = new URL(trigger.url)
      if (url.hostname === 'github.com' || url.hostname === 'api.github.com') {
        const match = /^\/(?:repos\/)?([^/]+\/[^/]+)\/(?:issues|pulls?|commit)\//.exec(url.pathname)
        if (match) return canonicalRepoOrigin({ provider: 'github', repository: match[1] })
      }
    } catch { /* Non-URL source links do not identify a repository. */ }
  }
  return undefined
}

/** A legacy Thread is readable only when retained evidence identifies the exact current repository. */
export function repositoryThreadNumber(thread: Pick<Thread, 'ref' | 'meta'>, origin: ForgeOrigin, latest?: Trigger): number | undefined {
  const scoped = repoThreadNumber(thread.ref.id, origin)
  if (scoped) return scoped
  if (!/^\d+$/.test(thread.ref.id)) return undefined
  const meta = thread.meta.origin
  const evidence = meta && typeof meta === 'object' ? meta as ForgeOrigin : undefined
  if (evidence && !sameRepoOrigin(evidence, origin)) return undefined
  const triggerOrigin = latest && triggerOriginOf(latest)
  if (triggerOrigin && !sameRepoOrigin(triggerOrigin, origin)) return undefined
  if (evidence || triggerOrigin) return Number(thread.ref.id)
  const raw = thread.meta.url
  if (typeof raw !== 'string' || !origin.repository) return undefined
  try {
    const url = new URL(raw)
    const base = new URL(origin.provider === 'gitea' ? origin.baseUrl ?? '' : 'https://github.com')
    if (url.origin !== base.origin) return undefined
    const prefix = `${base.pathname.replace(/\/$/, '')}/`
    if (!url.pathname.startsWith(prefix)) return undefined
    const match = /^([^/]+\/[^/]+)\/(?:issues|pulls?)\/(\d+)(?:\/|$)/i.exec(url.pathname.slice(prefix.length))
    return match && sameName(match[1]!, origin.repository) && match[2] === thread.ref.id ? Number(thread.ref.id) : undefined
  } catch { return undefined }
}

/** Freezes a usable execution identity; malformed or unidentified origins fail closed. */
export function canonicalRepoOrigin(input: RepoOriginInput): ForgeOrigin | undefined {
  try {
    const origin = repoOriginOf(input)
    if (origin.provider !== 'github' && origin.provider !== 'gitea') return undefined
    if (!origin.repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(origin.repository)) return undefined
    if (origin.provider === 'gitea' && !origin.baseUrl) return undefined
    return { ...origin, repository: origin.repository.toLowerCase() }
  } catch { return undefined }
}
