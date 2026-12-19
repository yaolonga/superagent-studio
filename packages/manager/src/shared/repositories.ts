/** 通用代码库模型。该模型与 IM Source 的聊天范围保持独立。 */

export type RepositoryProvider = 'github' | 'gitea'

export interface RepositoryIdentityRef {
  /** 凭据存储中的稳定引用，不在 profile metadata 中保存 PAT。 */
  id: string
  provider: RepositoryProvider
  baseUrl: string
}

export interface RepositoryRef {
  provider: RepositoryProvider
  /** 规范化站点地址，保留非默认端口和部署子路径。 */
  baseUrl: string
  /** owner/name 形式的规范仓库全名。 */
  repo: string
  identityRef?: string | null
  branch: string
}

export interface RepositoryAccess {
  ok: boolean
  user?: string | null
  repository?: string | null
  canPush?: boolean
  detail: string
}

export interface RepositoryCapability {
  provider: RepositoryProvider
  supported: boolean
  configured: boolean
  canRead: boolean
  canPush: boolean
  detail?: string
}

/** 将凭据编辑草稿应用到旧值；空字符串保留旧值，clear 才会显式删除。 */
export interface SecretPatch {
  value?: string | null
  clear?: boolean
}

export function applySecretPatch(
  previous: string | null | undefined,
  patch: SecretPatch | undefined,
): string | null {
  if (!patch) return previous ?? null
  if (patch.clear === true) return null
  if (patch.value === undefined || patch.value === null || patch.value.trim() === '') return previous ?? null
  return patch.value.trim()
}
