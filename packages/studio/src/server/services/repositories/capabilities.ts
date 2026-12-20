import type { RepositoryCapabilitiesResponse } from '../../../shared/types.js'

/** 从插件 settings Source 描述探测能力，不依赖 semver。 */
export function detectRepositoryCapabilities(
  settings: any,
  provider: 'github' | 'gitea',
): RepositoryCapabilitiesResponse {
  const source = (settings?.sources ?? []).find((item: any) => item.id === 'github' || item.kind === 'github')
  if (!source) {
    return {
      installed: false,
      supported: false,
      provider,
      canRead: false,
      canPush: false,
      revision: null,
      detail: '代码库 Source 未安装或插件版本过旧，请先升级',
      fields: [],
      facts: {},
      subpathSupported: false,
    }
  }
  const fields = Array.isArray(source.fields)
    ? source.fields
        .map((field: any) => (typeof field === 'string' ? field : String(field?.key ?? '')))
        .filter(Boolean)
    : []
  const config = source.value?.config ?? {}
  const supported =
    provider === 'github' || fields.includes('provider') || typeof config.provider === 'string'
  const canRead = supported && source.installed !== false
  const canPush = canRead && (fields.includes('token') || provider === 'github')
  const subpathSupported = provider === 'github' || source.facts?.giteaSubpathCredentials === true
  return {
    installed: source.installed !== false,
    supported,
    provider,
    canRead,
    canPush,
    revision: Number.isFinite(Number(source.revision)) ? Number(source.revision) : null,
    detail: !supported
      ? '当前插件不支持 Gitea，请升级插件后再配置'
      : !subpathSupported
        ? '当前插件的 Gitea Git 凭据助手不支持部署子路径，请升级插件后再配置该站点'
        : '已根据 Source 描述检测到平台能力',
    fields,
    facts: source.facts && typeof source.facts === 'object' ? source.facts : {},
    subpathSupported,
  }
}
