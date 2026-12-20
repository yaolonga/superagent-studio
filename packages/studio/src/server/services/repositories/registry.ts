import type { RepositoryProvider } from '../../../shared/repositories.js'
import { giteaStrategy } from './gitea.js'
import { githubStrategy } from './github.js'
import type { RepositoryProviderStrategy } from './types.js'

export const REPOSITORY_PROVIDER_STRATEGIES: readonly RepositoryProviderStrategy[] = [
  githubStrategy,
  giteaStrategy,
]

const byProvider = new Map<RepositoryProvider, RepositoryProviderStrategy>(
  REPOSITORY_PROVIDER_STRATEGIES.map((strategy) => [strategy.provider, strategy]),
)

export function getRepositoryStrategy(
  provider: RepositoryProvider | string,
): RepositoryProviderStrategy | undefined {
  return byProvider.get(provider as RepositoryProvider)
}

export function requireRepositoryStrategy(provider: RepositoryProvider | string): RepositoryProviderStrategy {
  const strategy = getRepositoryStrategy(provider)
  if (!strategy) throw new Error(`不支持的代码库平台：${provider}`)
  return strategy
}

export function normalizeRepositoryRef(input: {
  provider: RepositoryProvider | string
  baseUrl?: string | null
  repo: string
  identityRef?: string | null
  branch?: string | null
}) {
  const strategy = requireRepositoryStrategy(input.provider)
  return {
    provider: strategy.provider,
    baseUrl: strategy.normalizeBaseUrl(input.baseUrl),
    repo: strategy.canonicalRepo(input.repo),
    identityRef: input.identityRef ?? null,
    branch: String(input.branch ?? '').trim() || 'HEAD',
  }
}

export * from './types.js'
export * from './normalize.js'
export { giteaStrategy } from './gitea.js'
export { githubStrategy } from './github.js'
