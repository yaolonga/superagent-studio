/** Strategy registry for Git code hosting platforms (GitHub, Gitea, and future Gitee/GitLab adapters). */

export type ForgeKind = 'github' | 'gitea'

export interface ForgeOption {
  readonly value: ForgeKind
  readonly label: { readonly zh: string; readonly en: string }
}

export const FORGE_OPTIONS: readonly ForgeOption[] = [
  { value: 'github', label: { zh: 'GitHub', en: 'GitHub' } },
  { value: 'gitea', label: { zh: 'Gitea', en: 'Gitea' } },
]

export interface ForgeProviderMeta {
  readonly kind: ForgeKind
  readonly supportsCli: boolean
  readonly supportsGraphql: boolean
  readonly urlOrigin: (baseUrl?: string) => string
}

const PROVIDERS: Record<ForgeKind, ForgeProviderMeta> = {
  github: {
    kind: 'github',
    supportsCli: true,
    supportsGraphql: true,
    urlOrigin: () => 'https://github.com',
  },
  gitea: {
    kind: 'gitea',
    supportsCli: false,
    supportsGraphql: false,
    urlOrigin: (baseUrl = '') => normalizeForgeBaseUrl(baseUrl),
  },
}

/** Normalizes a self-hosted forge base URL (strips trailing slashes). */
export function normalizeForgeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  const parsed = new URL(trimmed)
  return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
}

export function forgeProvider(kind: ForgeKind): ForgeProviderMeta {
  return PROVIDERS[kind]
}
