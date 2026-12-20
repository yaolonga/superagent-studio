import type { RepositoryAccess } from '../../../shared/repositories.js'
import {
  canonicalRepoName,
  joinBasePath,
  normalizeBaseUrl,
  repositoryKey,
  safeRepositoryError,
} from './normalize.js'
import type { RepositoryProviderStrategy, RepositoryRef, RepositoryTransport } from './types.js'

function readMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const value = (body as Record<string, unknown>).message
  return typeof value === 'string' ? value : undefined
}

export const githubStrategy: RepositoryProviderStrategy = {
  provider: 'github',
  title: 'GitHub',
  defaultBaseUrl: 'https://github.com',
  normalizeBaseUrl(value) {
    return normalizeBaseUrl(value, this.defaultBaseUrl)
  },
  canonicalRepo: canonicalRepoName,
  repoKey(ref) {
    return repositoryKey(this.provider, this.normalizeBaseUrl(ref.baseUrl), ref.repo)
  },
  apiBaseUrl(baseUrl) {
    const normalized = this.normalizeBaseUrl(baseUrl)
    return new URL(normalized).hostname === 'github.com'
      ? 'https://api.github.com'
      : joinBasePath(normalized, 'api/v3')
  },
  userApiUrl(baseUrl) {
    return joinBasePath(this.apiBaseUrl(baseUrl), 'user')
  },
  repositoryApiUrl(baseUrl, repo) {
    return joinBasePath(this.apiBaseUrl(baseUrl), `repos/${canonicalRepoName(repo)}`)
  },
  cloneUrl(baseUrl, repo) {
    return `${this.normalizeBaseUrl(baseUrl)}/${canonicalRepoName(repo)}.git`
  },
  authHeaders(token) {
    return { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` }
  },
  async checkAccess(
    ref: RepositoryRef,
    token: string,
    transport: RepositoryTransport,
  ): Promise<RepositoryAccess> {
    if (!token.trim()) return { ok: false, canPush: false, detail: 'PAT 为空' }
    const headers = this.authHeaders(token)
    const user = await transport(this.userApiUrl(ref.baseUrl), { headers })
    if (user.status < 200 || user.status >= 300) {
      return { ok: false, canPush: false, detail: safeRepositoryError(user.status, user.json) }
    }
    const repo = canonicalRepoName(ref.repo)
    const target = await transport(this.repositoryApiUrl(ref.baseUrl, repo), { headers })
    if (target.status < 200 || target.status >= 300) {
      return {
        ok: false,
        user: readMessage(user.json) ?? null,
        canPush: false,
        detail: safeRepositoryError(target.status, target.json),
      }
    }
    const permissions = (target.json as { permissions?: Record<string, unknown> } | null)?.permissions
    const canPush =
      permissions?.push === true || permissions?.admin === true || permissions?.maintain === true
    return {
      ok: true,
      user: String((user.json as { login?: unknown })?.login ?? '') || null,
      repository: repo,
      canPush,
      detail: canPush ? '身份有效，仓库可读写' : '身份有效，但没有仓库 push 权限',
    }
  },
}
