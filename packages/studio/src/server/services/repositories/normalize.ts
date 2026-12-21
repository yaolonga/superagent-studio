import type { RepositoryProvider } from '../../../shared/repositories.js'

const REPO_PART = /^[A-Za-z0-9_.-]+$/

/**
 * 规范化托管站点地址。
 *
 * URL 的 pathname 被视为部署子路径，因此不会像简单 trim 那样丢失 Gitea
 * 安装在 /git 等反向代理路径下的信息。查询参数、片段和凭据一律拒绝。
 */
export function normalizeBaseUrl(value: string | null | undefined, fallback: string): string {
  const raw = String(value ?? '').trim() || fallback
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('代码库站点地址必须是 http(s) URL')
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('代码库站点地址只支持 http 或 https')
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('代码库站点地址不能包含凭据、查询参数或片段')
  }
  const path = parsed.pathname.replace(/\/+/g, '/').replace(/\/+$/, '')
  // URL 会抹掉 :80/:443；从原始 authority 恢复显式端口，避免两个反向代理入口被错误合并。
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1] ?? ''
  const explicitPort = /:(\d+)$/.exec(authority)?.[1]
  const port = explicitPort ? `:${explicitPort}` : parsed.port ? `:${parsed.port}` : ''
  const host = parsed.hostname.includes(':') ? `[${parsed.hostname}]` : parsed.hostname.toLowerCase()
  return `${parsed.protocol}//${host}${port}${path}`
}

export function canonicalRepoName(value: string): string {
  const clean = String(value ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
  const parts = clean.split('/').filter(Boolean)
  if (parts.length !== 2 || !parts.every((part) => REPO_PART.test(part))) {
    throw new Error('仓库必须是 owner/name 格式')
  }
  return `${parts[0]}/${parts[1]}`
}

export function repositoryKey(provider: RepositoryProvider, baseUrl: string, repo: string): string {
  // 平台仓库路径大小写不影响冲突判定；原始规范名称仍保存在 metadata 中。
  return `${provider}|${baseUrl.toLowerCase()}|${canonicalRepoName(repo).toLowerCase()}`
}

export function joinBasePath(baseUrl: string, suffix: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`
}

export function safeRepositoryError(status: number, body: unknown): string {
  if (status === 401) return '凭据无效或已过期'
  if (status === 403) return '凭据没有访问该资源的权限'
  if (status === 404) return '用户或仓库不存在，或当前凭据不可见'
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>
    const message = record.message ?? record.error ?? record.detail
    if (typeof message === 'string' && message.trim()) return message.slice(0, 240)
  }
  return `代码托管平台返回 HTTP ${status}`
}
