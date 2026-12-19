import { posix } from 'node:path'
import type { PackageArchiveFile } from '../packages/archive.js'
import { readPackageArchive } from '../packages/archive.js'
import { downloadPackageBytes } from '../packages/download.js'
import { downloadGithubRelease } from '../packages/release.js'

export interface ReleaseSource {
  repo: string
  tag: string
  sha256: string
}

export interface PrebuiltBundle extends ReleaseSource {
  version: string
  files: PackageArchiveFile[]
}

export function readPrebuiltBundle(
  bytes: Buffer,
  source: ReleaseSource,
  version: string,
): PrebuiltBundle {
  const files = readPackageArchive(bytes)
  const manifest = files.find(file => file.path === 'package.json')
  const entry = files.find(file => file.path === 'lib/index.js')
  if (!manifest || !entry?.data.length) throw new Error('Release 构建包缺少 package.json 或 lib/index.js')
  let pkg: any
  try { pkg = JSON.parse(manifest.data.toString('utf8')) } catch { throw new Error('Release 构建包 package.json 无效') }
  if (pkg.name !== 'dsh-superagent' || pkg.version !== version || pkg.main !== 'lib/index.js')
    throw new Error('Release 构建包名称、版本或入口与所选插件版本不符')
  const names = new Set(files.filter(file => file.data.length).map(file => file.path))
  const checkExport = (value: unknown): void => {
    if (typeof value === 'string' && value.startsWith('./')) {
      const name = value.slice(2)
      if (!name.includes('*') && !names.has(name)) throw new Error(`Release 构建包缺少声明的入口：${name}`)
    } else if (value && typeof value === 'object') Object.values(value).forEach(checkExport)
  }
  checkExport(pkg.exports)
  for (const file of files.filter(file => /\.[cm]?js$/.test(file.path))) {
    const imports = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["'](\.[^"']+)["']/g
    for (const match of file.data.toString('utf8').matchAll(imports)) {
      const name = posix.normalize(posix.join(posix.dirname(file.path), match[1].split(/[?#]/)[0]))
      if (name.startsWith('../') || !names.has(name)) throw new Error(`Release 构建包缺少引用文件：${file.path} → ${match[1]}`)
    }
  }
  return { ...source, version, files }
}

export async function downloadPrebuiltBundle(
  repo: string,
  tag: string,
  proxy?: string,
  metadataFallback?: () => Promise<unknown>,
  assetFallback?: (filename: string, maxBytes: number) => Promise<Buffer>,
): Promise<PrebuiltBundle> {
  const downloadAsset: typeof downloadPackageBytes = async (url, maxBytes, transportProxy, options) => {
    try { return await downloadPackageBytes(url, maxBytes, transportProxy, options) } catch (error: any) {
      if (!assetFallback || !/HTTP (?:401|403|404|429)|无法下载/.test(String(error?.message))) throw error
      return assetFallback(decodeURIComponent(new URL(url).pathname.split('/').at(-1)!), maxBytes)
    }
  }
  const archive = await downloadGithubRelease(repo, tag, 'dsh-superagent', proxy, undefined, downloadAsset).catch(async error => {
    if (!metadataFallback || !/HTTP (?:401|403|404|429)|无法下载/.test(String(error?.message))) throw error
    const metadata = await metadataFallback()
    return downloadGithubRelease(repo, tag, 'dsh-superagent', proxy, metadata, downloadAsset)
  })
  return readPrebuiltBundle(archive.bytes, { repo, tag, sha256: archive.sha256 }, archive.version)
}
