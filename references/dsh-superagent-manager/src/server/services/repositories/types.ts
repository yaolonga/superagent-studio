import type { RepositoryAccess, RepositoryProvider, RepositoryRef } from '../../../shared/repositories.js'

export type { RepositoryRef } from '../../../shared/repositories.js'

export interface RepositoryRequestResult {
  status: number
  json: unknown
}

/** 供 GitHub/Gitea 策略使用的最小 HTTP 适配器，便于测试时注入 mock。 */
export type RepositoryTransport = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<RepositoryRequestResult>

export interface RepositoryProviderStrategy {
  readonly provider: RepositoryProvider
  readonly title: string
  readonly defaultBaseUrl: string
  normalizeBaseUrl(value?: string | null): string
  canonicalRepo(value: string): string
  repoKey(ref: Pick<RepositoryRef, 'baseUrl' | 'repo'>): string
  apiBaseUrl(baseUrl: string): string
  userApiUrl(baseUrl: string): string
  repositoryApiUrl(baseUrl: string, repo: string): string
  cloneUrl(baseUrl: string, repo: string): string
  authHeaders(token: string): Record<string, string>
  checkAccess(ref: RepositoryRef, token: string, transport: RepositoryTransport): Promise<RepositoryAccess>
}
