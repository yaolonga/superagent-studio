import { posix } from 'node:path'
import type { LocalAgentRuntimeDeps } from '../types.js'
import { unpackBinary } from './binary-unpack.js'

export const maxBytes = 1024 ** 3

export interface Artifact {
  url: string
  sha256?: string
  size?: number
  gzipEntry?: string
}

interface Distribution {
  bin: string
  version: string
  artifacts: Artifact[]
}

export interface BinarySource {
  label: string
  manifestUrl: string
  resolve: (platform: Platform, manifest: unknown) => Distribution
  layout?: { linkFrom: string; metadata: { filename: string; values: Record<string, string | boolean> } }
}

function targetPlatform(output: string) {
  const [system, machine] = output.trim().toLowerCase().split(/\s+/)
  const arch = { arm64: 'aarch64', aarch64: 'aarch64', x86_64: 'x86_64', amd64: 'x86_64' }[machine]
  if (!arch || !['x86_64', 'aarch64'].includes(arch) || (system !== 'linux' && system !== 'darwin')) {
    throw new Error('暂不支持该运行平台，请使用 Linux 或 macOS 的 x64、arm64 环境')
  }
  return { system, arch, mac: system === 'darwin', arm: arch === 'aarch64' }
}

export type Platform = ReturnType<typeof targetPlatform>

export function versionOf(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(value)) {
    throw new Error('发行清单中的版本无效')
  }
  return value
}

export function validateHash(value: unknown, optional = false) {
  if (value === undefined && optional) return undefined
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) throw new Error('发行清单的 SHA-256 无效')
  return value.toLowerCase()
}

export function registrySource(registryId: string, archive: (version: string, platform: Platform) => {
  bin: string; url: string; optionalHash?: boolean
}): BinarySource {
  return {
    label: `预编译发行包 · ${registryId}`,
    manifestUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
    resolve: (platform, data) => registryRelease(registryId, archive, platform, data),
  }
}

function registryRelease(registryId: string, archive: Parameters<typeof registrySource>[1], platform: Platform, data: any): Distribution {
  const key = `${platform.system}-${platform.arch}`
  const entry = Array.isArray(data?.agents)
    ? data.agents.find((item: any) => item?.id === registryId)
    : undefined
  const asset = entry?.distribution?.binary?.[key]
  if (!asset || typeof asset.archive !== 'string') throw new Error(`发行清单缺少 ${key} 的安装包`)
  const version = versionOf(entry.version)
  const spec = archive(version, platform)
  const build = asset.archive.match(/\d+\.\d+\.\d+-([a-z0-9]{1,48})\//)?.[1] ?? ''
  const url = spec.url.replace('{build}', build)
  if ((spec.url.includes('{build}') && !build) || url !== asset.archive || asset.cmd !== `./${spec.bin}`) {
    throw new Error('安装包地址或启动入口与内置的发行规则不匹配，请更新 SuperAgent Studio')
  }
  const sha256 = validateHash(asset.sha256, spec.optionalHash)
  return { bin: spec.bin, version, artifacts: [{ url, sha256 }] }
}

async function download(deps: LocalAgentRuntimeDeps, url: string, file?: string) {
  const seconds = file ? 600 : 30
  const sizeLimit = file ? maxBytes : 4 * 1024 ** 2
  const args = [
    '-q',
    '-fsSL',
    '--proto',
    '=https',
    '--proto-redir',
    '=https',
    '--max-redirs',
    '4',
    '--connect-timeout',
    '15',
    '--max-time',
    String(seconds),
    '--max-filesize',
    String(sizeLimit),
    ...(file ? ['--output', file] : []),
    '--',
    url,
  ]
  const result = await deps.run('curl', args, (seconds + 5) * 1000, deps.proxyEnv())
  if (!result.ok) {
    const action = file ? '下载安装包' : '读取发行清单'
    throw new Error(`${action}失败（curl ${result.code}），请检查网络和运行环境`)
  }
  return result.stdout
}

export async function installBinary(
  deps: LocalAgentRuntimeDeps,
  source: BinarySource,
  staging: string,
): Promise<{ bin: string; version: string }> {
  const runtime = await deps.run('uname', ['-sm'], 5000)
  if (!runtime.ok) throw new Error('无法检测运行环境的操作系统和架构')
  const platform = targetPlatform(runtime.stdout)
  const response = await download(deps, source.manifestUrl)
  let manifest: unknown
  try {
    manifest = JSON.parse(response)
  } catch {
    throw new Error('发行清单不是有效 JSON，请检查网络和代理')
  }
  const { bin, version, artifacts } = source.resolve(platform, manifest)
  for (const [index, item] of artifacts.entries()) {
    await download(deps, item.url, posix.join(staging, `.package-${index}`))
  }
  const args = ['-I', '-c', unpackBinary, staging, bin, JSON.stringify(artifacts), JSON.stringify(source.layout ?? null)]
  const result = await deps.run('python3', args, 180_000)
  if (!result.ok) {
    if (result.code === 21) throw new Error('安装包大小或 SHA-256 校验失败')
    if (result.code === 22) throw new Error('安装包包含不安全的路径、链接或过大的文件')
    if (result.code === 23) throw new Error('安装包缺少有效的可执行入口')
    throw new Error('无法解压安装包，请检查运行环境中的 Python 3 和剩余磁盘空间')
  }
  return { bin, version }
}
