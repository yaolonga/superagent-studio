import type { RepositoryRef } from '../../../shared/repositories.js'
import type { ProjectMeta } from '../../infra/dsh-client.js'
import { normalizeRepositoryRef } from './registry.js'

export function requireProjectRepository(project: ProjectMeta): RepositoryRef {
  const repository = project.repository
  if (!repository?.provider) throw new Error('项目未配置代码库平台')
  if (!repository.baseUrl?.trim()) throw new Error('项目未配置代码库站点 baseUrl')
  if (/[\\\0\r\n]/.test(repository.baseUrl)) throw new Error('仓库站点地址包含非法字符')
  const repo = repository.repo?.trim()
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some(part => part === '.' || part === '..'))
    throw new Error('项目缺少有效的 owner/repo 仓库地址')
  return normalizeRepositoryRef(repository)
}

export function readRepositoryRef(project: ProjectMeta): RepositoryRef | null {
  try {
    return requireProjectRepository(project)
  } catch {
    return null
  }
}

/** 管理 API 可能回传 Source token；Manager 对外响应始终脱敏。 */
export function redactRepositorySecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => redactRepositorySecrets(item)) as T
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (
      key === 'secrets'
      && item
      && typeof item === 'object'
      && !Array.isArray(item)
      && Object.values(item as Record<string, unknown>).every((v) => typeof v === 'boolean')
    ) {
      out[key] = { ...(item as Record<string, boolean>) }
    } else if (/token|secret|password|authorization/i.test(key)) {
      out[key] = typeof item === 'boolean' ? item : item ? '••••••' : item
    } else {
      out[key] = redactRepositorySecrets(item)
    }
  }
  return out as T
}
