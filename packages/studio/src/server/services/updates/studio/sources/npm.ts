import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { downloadStudioBytes, MAX_STUDIO_ARCHIVE, type StudioReleaseArchive } from '../download.js'
import { STUDIO_PACKAGE_NAME, STUDIO_RELEASE_ASSET_PREFIX } from '../identity.js'

export const MANAGER_NPM_PACKAGE = STUDIO_PACKAGE_NAME
export const DEFAULT_MANAGER_REGISTRY = 'https://registry.npmjs.org'
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const MAX_METADATA = 8 * 1024 * 1024
const HASH_BYTES = { sha512: 64, sha384: 48, sha256: 32, sha1: 20 } as const
type IntegrityAlgorithm = keyof typeof HASH_BYTES

export interface StudioNpmTarget {
  version: string
  registry: string
  tarball: string
  integrity?: string
  shasum?: string
}

function loopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return (
    host === 'localhost' ||
    (isIP(host) === 6 && host === '::1') ||
    (isIP(host) === 4 && Number(host.split('.')[0]) === 127)
  )
}

function safeUrl(value: string, label: string, allowLoopback: boolean): URL {
  if (typeof value !== 'string' || !value || /[\\\s]/.test(value)) throw new Error(`${label}地址不合法`)
  let target: URL
  try {
    target = new URL(value)
  } catch {
    throw new Error(`${label}地址不合法`)
  }
  const protocolAllowed =
    target.protocol === 'https:' ||
    (allowLoopback && target.protocol === 'http:' && loopback(target.hostname))
  if (!protocolAllowed || target.username || target.password || target.search || target.hash)
    throw new Error(`${label}必须使用无凭据、查询参数和片段的 HTTPS 地址`)
  const rawPath = /^[a-z]+:\/\/[^/]+(\/[^?#]*)?/i.exec(value)?.[1] ?? '/'
  try {
    const decodedPath = decodeURIComponent(rawPath)
    if (decodedPath.split('/').some((part) => part === '.' || part === '..') || decodedPath.includes('\\'))
      throw new Error('path')
  } catch {
    throw new Error(`${label}路径不能包含越界或无效转义`)
  }
  return target
}

export function normalizeStudioRegistry(registry = DEFAULT_MANAGER_REGISTRY): string {
  const target = safeUrl(registry, 'npm registry', true)
  return target.href.replace(/\/+$/, '')
}

function validateVersion(value: unknown): string {
  if (typeof value !== 'string' || !STABLE_VERSION.test(value))
    throw new Error('npm 更新仅支持稳定的完整版本号，例如 0.3.1')
  return value
}

function integrityEntries(value: string): Array<{ algorithm: IntegrityAlgorithm; digest: Buffer }> {
  const entries: Array<{ algorithm: IntegrityAlgorithm; digest: Buffer }> = []
  for (const token of value.trim().split(/\s+/)) {
    const match = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+={0,2})(?:\?[^\s]*)?$/.exec(token)
    if (!match) {
      if (/^(sha512|sha384|sha256|sha1)-/.test(token)) throw new Error('npm 包的 SRI 完整性信息无效')
      continue
    }
    const algorithm = match[1] as IntegrityAlgorithm
    const digest = Buffer.from(match[2], 'base64')
    const normalized = match[2].replace(/=+$/, '')
    if (
      digest.length !== HASH_BYTES[algorithm] ||
      digest.toString('base64').replace(/=+$/, '') !== normalized
    )
      throw new Error('npm 包的 SRI 完整性信息无效')
    entries.push({ algorithm, digest })
  }
  return entries
}

function validateIntegrity(target: Pick<StudioNpmTarget, 'integrity' | 'shasum'>) {
  if (target.integrity !== undefined) {
    if (typeof target.integrity !== 'string' || !integrityEntries(target.integrity).length)
      throw new Error('npm 包的 SRI 完整性信息无效')
  } else if (typeof target.shasum !== 'string' || !/^[a-f\d]{40}$/i.test(target.shasum)) {
    throw new Error('npm 包缺少可验证的完整性信息')
  }
}

export async function resolveStudioNpmTarget(
  selector = 'latest',
  registry = DEFAULT_MANAGER_REGISTRY,
  proxy?: string,
): Promise<StudioNpmTarget> {
  const requested = selector === 'latest' ? 'latest' : validateVersion(selector.replace(/^v/, ''))
  const normalized = normalizeStudioRegistry(registry)
  const raw = await downloadStudioBytes(`${normalized}/${encodeURIComponent(MANAGER_NPM_PACKAGE)}`, MAX_METADATA, proxy, {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
    allowHttpLoopback: true,
    unavailableMessage: '无法读取 npm 包信息，请检查 registry、宿主机网络和代理设置',
  })
  let metadata: any
  try {
    metadata = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('npm 包元数据无效')
  }
  if (
    !metadata ||
    metadata.name !== MANAGER_NPM_PACKAGE ||
    !metadata.versions ||
    typeof metadata.versions !== 'object'
  )
    throw new Error('npm 元数据不属于Studio软件包')
  const version = validateVersion(requested === 'latest' ? metadata['dist-tags']?.latest : requested)
  if (!Object.prototype.hasOwnProperty.call(metadata.versions, version))
    throw new Error(`npm registry 未提供Studio版本 ${version}`)
  const manifest = metadata.versions[version]
  if (
    !manifest ||
    manifest.name !== MANAGER_NPM_PACKAGE ||
    manifest.version !== version ||
    !manifest.dist ||
    typeof manifest.dist.tarball !== 'string'
  )
    throw new Error('npm 版本元数据的名称、版本或下载地址不符')
  const tarball = safeUrl(manifest.dist.tarball, 'npm tarball', false).href
  const target: StudioNpmTarget = {
    version,
    registry: normalized,
    tarball,
    ...(manifest.dist.integrity !== undefined ? { integrity: manifest.dist.integrity } : {}),
    ...(manifest.dist.shasum !== undefined ? { shasum: manifest.dist.shasum } : {}),
  }
  validateIntegrity(target)
  return target
}

export async function downloadStudioNpm(
  target: StudioNpmTarget,
  proxy?: string,
): Promise<StudioReleaseArchive> {
  const version = validateVersion(target.version)
  normalizeStudioRegistry(target.registry)
  const tarball = safeUrl(target.tarball, 'npm tarball', false).href
  validateIntegrity(target)
  const bytes = await downloadStudioBytes(tarball, MAX_STUDIO_ARCHIVE, proxy, {
    unavailableMessage: '无法下载 npm Studio软件包，请检查宿主机网络和代理设置',
  })
  if (target.integrity !== undefined) {
    const entries = integrityEntries(target.integrity)
    const algorithm = (Object.keys(HASH_BYTES) as IntegrityAlgorithm[]).find((candidate) =>
      entries.some((entry) => entry.algorithm === candidate),
    )!
    const actual = createHash(algorithm).update(bytes).digest()
    if (
      !entries
        .filter((entry) => entry.algorithm === algorithm)
        .some((entry) => timingSafeEqual(actual, entry.digest))
    )
      throw new Error('npm 包 SRI 完整性校验失败，保留当前Studio版本')
  } else if (createHash('sha1').update(bytes).digest('hex') !== target.shasum!.toLowerCase()) {
    throw new Error('npm 包 SHA-1 完整性校验失败，保留当前Studio版本')
  }
  return {
    bytes,
    filename: `${STUDIO_RELEASE_ASSET_PREFIX}-${version}.tgz`,
    version,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}
