import { createHash } from 'node:crypto'
import { downloadPackageBytes } from './download.js'

export const MAX_RELEASE_ARCHIVE = 64 * 1024 * 1024
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const STABLE_TAG = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const PRODUCT_STABLE_TAG = /^(superagent-studio|agent-host|superagent)@v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/
export type GithubReleaseProduct = 'superagent-studio' | 'agent-host' | 'superagent'

interface ReleaseAsset {
  name: string
  size: number
  browser_download_url: string
  digest?: string | null
}

export interface GithubReleaseArchive {
  bytes: Buffer
  filename: string
  version: string
  sha256: string
}

export function validateGithubReleaseTarget(
  repo: string,
  tag: string,
  product?: GithubReleaseProduct,
): string {
  if (!REPO.test(repo) || repo.split('/').some(part => part === '.' || part === '..'))
    throw new Error('更新源格式应为 owner/repo')
  if (STABLE_TAG.test(tag)) return tag.replace(/^v/, '')
  const productTag = PRODUCT_STABLE_TAG.exec(tag)
  if (productTag) {
    if (product && productTag[1] !== product)
      throw new Error(`所选 Release 标签属于 ${productTag[1]}，不属于 ${product}`)
    return productTag[2]!
  }
  throw new Error('只能安装正式语义版本的 Release 标签，例如 v0.3.1、superagent-studio@v0.3.1 或 agent-host@v0.3.1')
}

function assertAssetUrl(url: string, repo: string, tag: string, filename: string) {
  let target: URL
  try { target = new URL(url) } catch { throw new Error('Release 构建包下载地址不属于所选仓库和版本') }
  const expectedPaths = [
    `/${repo}/releases/download/${tag}/${encodeURIComponent(filename)}`,
    `/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`,
  ]
  if (target.protocol !== 'https:' || target.hostname !== 'github.com' || !expectedPaths.includes(target.pathname) ||
    target.username || target.password || target.search || target.hash || target.port)
    throw new Error('Release 构建包下载地址不属于所选仓库和版本')
}

/** 下载固定版本的发布资产，体积、归属和 SHA256 校验均在返回之前完成。 */
export async function downloadGithubRelease(
  repo: string,
  tag: string,
  packageName: string,
  proxy?: string,
  metadata?: unknown,
  downloadAsset: typeof downloadPackageBytes = downloadPackageBytes,
  product?: GithubReleaseProduct,
): Promise<GithubReleaseArchive> {
  const version = validateGithubReleaseTarget(repo, tag, product)
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(packageName)) throw new Error('Release 构建包名称不合法')
  let release: { tag_name: string; draft: boolean; prerelease: boolean; assets: ReleaseAsset[] }
  if (metadata === undefined) {
    const raw = await downloadPackageBytes(
      `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
      2 * 1024 * 1024,
      proxy,
      {
        headers: { Accept: 'application/vnd.github+json' },
        unavailableMessage: '无法下载正式 Release，请检查宿主机网络、curl 和代理设置',
      },
    )
    try { release = JSON.parse(raw.toString('utf8')) } catch { throw new Error('正式 Release 元数据无效') }
  } else release = metadata as typeof release
  if (!release || release.tag_name !== tag || release.draft !== false || release.prerelease !== false ||
    !Array.isArray(release.assets)) throw new Error('所选版本不是已发布的正式 Release')
  const filename = `${packageName}-${version}.tgz`
  const assets = release.assets.filter(item => item?.name === filename)
  if (assets.length !== 1) throw new Error(`该 Release 未提供唯一构建包 ${filename}，请等待完整发布`)
  const asset = assets[0]
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_RELEASE_ARCHIVE)
    throw new Error('Release 构建包大小不合法或超过 64 MiB')
  assertAssetUrl(asset.browser_download_url, repo, tag, filename)
  let expected = /^sha256:([a-f\d]{64})$/i.exec(asset.digest ?? '')?.[1]?.toLowerCase()
  if (!expected) {
    const sums = release.assets.filter(item => item?.name === 'SHA256SUMS.txt')
    if (sums.length !== 1 || !Number.isSafeInteger(sums[0].size) || sums[0].size <= 0 || sums[0].size > 64 * 1024)
      throw new Error('该 Release 缺少 SHA256 校验信息，拒绝自动更新')
    assertAssetUrl(sums[0].browser_download_url, repo, tag, 'SHA256SUMS.txt')
    const checksumBytes = await downloadAsset(sums[0].browser_download_url, 64 * 1024, proxy)
    if (checksumBytes.length > 64 * 1024) throw new Error('Release 校验清单下载内容超过大小上限')
    const checksumText = checksumBytes.toString('utf8').replace(/^\uFEFF/, '')
    const values = checksumText.split(/\r?\n/)
      .map(line => /^([a-f\d]{64})\s+\*?(.+?)\s*$/i.exec(line))
      .filter(match => match?.[2] === filename)
    if (values.length !== 1) throw new Error('Release 构建包没有唯一 SHA256 校验记录')
    expected = values[0]![1].toLowerCase()
  }
  const bytes = await downloadAsset(asset.browser_download_url, MAX_RELEASE_ARCHIVE, proxy, {
    unavailableMessage: '无法下载正式 Release，请检查宿主机网络、curl 和代理设置',
  })
  if (bytes.length !== asset.size) throw new Error('Release 构建包下载不完整，文件大小与元数据不符')
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) throw new Error('Release 构建包 SHA256 校验失败，保留当前版本')
  return { bytes, filename, version, sha256: actual }
}
