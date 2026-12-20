import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import type {
  GitHubReleaseInfo,
  SuperagentApplyResult,
  SuperagentUpdateState,
  StudioBundleManifest,
  UpdateTargetState,
  UpdatesResponse,
} from '../../shared/types.js'
import { readJson } from '../infra/dsh-client.js'
import { PATHS, getProxyConfig, proxyEnv, run } from '../infra/exec.js'
import { rtReadJson, rtWriteText } from '../infra/runtime.js'
import { locateStudioPackage } from './updates/studio/context.js'
import { compareSemver } from './updates/semver.js'

export { compareSemver, isDshCompatible } from './updates/semver.js'

const CACHE_TTL_MS = 10 * 60 * 1000
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const STUDIO_VERSION_TAG_RE = /^superagent-studio@v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/

export const DEFAULT_STUDIO_REPO = 'yaolonga/superagent-studio'

/** 插件随 Studio 整包交付；旧独立更新、分支和回滚入口保留路由兼容但始终拒绝。 */
export const STUDIO_UPDATE_REQUIRED = 'STUDIO_UPDATE_REQUIRED'
const STUDIO_UPDATE_REQUIRED_MESSAGE = '插件不能独立更新或回退，请通过 SuperAgent Studio 正式 Release 进行整包更新或回退'

export const isSuperagentUpdateRunning = () => false

interface UpdateConfig {
  studioRepo?: string | null
  /** 读取旧 Manager 配置，保存时迁移到 studioRepo。 */
  managerRepo?: string | null
}

let cachedResponse: { at: number; data: UpdatesResponse } | null = null
let configRevision = 0
let cachedStudio: { key: string; at: number; data: UpdateTargetState } | null = null
const studioChecks = new Map<string, Promise<UpdateTargetState>>()

const BUNDLE_DIR = posix.join(PATHS.root, 'bundles', 'dsh-superagent')

function readStudioPackage(): { version: string; repo: string | null } {
  try {
    const pkg = JSON.parse(readFileSync(resolve(locateStudioPackage(), 'package.json'), 'utf8'))
    const rawRepo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
    return {
      version: String(pkg.version || '0.0.0'),
      repo: parseGithubRepo(rawRepo),
    }
  } catch {
    return { version: '0.0.0', repo: null }
  }
}

export function parseGithubRepo(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim().replace(/\/$/, '').replace(/\.git$/, '')
  const validRepo = (value: string) => REPO_RE.test(value) && value.split('/').every(part => part !== '.' && part !== '..')
  if (validRepo(trimmed)) return trimmed
  const match = /^(?:(?:git\+)?https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(trimmed)
  return match && validRepo(match[1]) ? match[1] : null
}

function readUpdateConfig(): UpdateConfig {
  const config = readJson<any>(PATHS.configFile) ?? {}
  return { studioRepo: parseGithubRepo(config.updates?.studioRepo) ?? parseGithubRepo(config.updates?.managerRepo) }
}

function studioCheckTarget() {
  const pkg = readStudioPackage()
  const repo = readUpdateConfig().studioRepo ?? pkg.repo ?? DEFAULT_STUDIO_REPO
  return {
    repo,
    version: pkg.version,
    key: JSON.stringify([repo, pkg.version, configRevision]),
  }
}

/** 本机状态轮询不重复访问 GitHub；tag 保留正式 Release 的真实 superagent-studio@v 标签。 */
export function studioUpdateSelection(): { repo: string; tag: string | null } {
  const target = studioCheckTarget()
  return {
    repo: target.repo,
    tag: cachedStudio?.key === target.key ? (cachedStudio.data.latest?.tag ?? null) : null,
  }
}

export function saveUpdateConfig(input: UpdateConfig): UpdateConfig {
  const config = readJson<any>(PATHS.configFile) ?? {
    version: 1,
    port: 3090,
    dshHome: null,
    market: { indexes: ['https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'] },
    managedProfiles: [],
  }
  const requestedRepo = input?.studioRepo
  const studioRepo = requestedRepo ? parseGithubRepo(requestedRepo) : null
  if ((requestedRepo != null && typeof requestedRepo !== 'string') || (requestedRepo && !studioRepo)) {
    throw new Error('Studio更新源格式应为 owner/repo')
  }
  // 清理旧版插件仓库与分支配置，避免它们再次成为更新源。
  config.updates = { studioRepo }
  config.updatedAt = new Date().toISOString()
  rtWriteText(PATHS.configFile, `${JSON.stringify(config, null, 2)}\n`)
  cachedResponse = null
  cachedStudio = null
  studioChecks.clear()
  configRevision++
  return config.updates
}

function toReleaseInfo(repo: string, data: any): GitHubReleaseInfo {
  return {
    tag: String(data.tag_name || ''),
    name: String(data.name || data.tag_name || ''),
    url: String(data.html_url || `https://github.com/${repo}/releases`),
    publishedAt: data.published_at ? String(data.published_at) : null,
    body: String(data.body || '').trim(),
    prerelease: Boolean(data.prerelease),
  }
}

function studioReleaseVersion(tag: string): string | null {
  const match = STUDIO_VERSION_TAG_RE.exec(tag)
  return match?.[1] ?? null
}

async function fetchStudioReleases(
  repo: string,
): Promise<{ latest: GitHubReleaseInfo | null; releases: GitHubReleaseInfo[]; error: string | null }> {
  const url = `https://api.github.com/repos/${repo}/releases?per_page=100`
  const parseList = (raw: any): { latest: GitHubReleaseInfo | null; releases: GitHubReleaseInfo[]; error: string | null } => {
    if (!Array.isArray(raw)) return { latest: null, releases: [], error: '解析 GitHub Release 列表失败' }
    const releases = raw
      .filter((item) => item && item.draft === false && item.prerelease === false && typeof item.tag_name === 'string')
      .map((item) => toReleaseInfo(repo, item))
      .filter((release) => studioReleaseVersion(release.tag) !== null)
      .sort((left, right) => compareSemver(
        studioReleaseVersion(right.tag)!,
        studioReleaseVersion(left.tag)!,
      ))
    if (!releases.length) {
      return { latest: null, releases: [], error: '该仓库尚无Studio正式 Release' }
    }
    return { latest: releases[0]!, releases, error: null }
  }

  const proxy = getProxyConfig().effective
  if (proxy) {
    const curlRes = await run(
      'curl',
      [
        '-sS', '-w', '\n%{http_code}', '--max-time', '12', '-x', proxy,
        '-H', 'Accept: application/vnd.github+json', '-H', 'User-Agent: superagent-studio', url,
      ],
      16_000,
    )
    if (curlRes.ok && curlRes.stdout) {
      const idx = curlRes.stdout.lastIndexOf('\n')
      const code = idx >= 0 ? curlRes.stdout.slice(idx + 1).trim() : ''
      const body = idx >= 0 ? curlRes.stdout.slice(0, idx) : curlRes.stdout
      if (code === '200') {
        try { return parseList(JSON.parse(body)) } catch { /* fall through to gh-agent */ }
      }
    }
  } else {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'superagent-studio' },
        signal: AbortSignal.timeout(8_000),
      })
      if (res.status === 404) return { latest: null, releases: [], error: '仓库不存在或无访问权限' }
      if (res.ok) return parseList(await res.json())
    } catch {
      // Fall back to gh-agent below.
    }
  }

  const ghRes = await run(
    posix.join(PATHS.bin, 'gh-agent'),
    ['api', `repos/${repo}/releases?per_page=100`],
    15_000,
    proxyEnv(),
  )
  if (ghRes.ok && ghRes.stdout) {
    try { return parseList(JSON.parse(ghRes.stdout)) } catch {
      return { latest: null, releases: [], error: '解析 GitHub Release 响应失败' }
    }
  }
  const combined = `${ghRes.stdout}\n${ghRes.stderr}`
  if (/404|Not Found/i.test(combined)) return { latest: null, releases: [], error: '仓库不存在或无访问权限' }
  return { latest: null, releases: [], error: '无法连接 GitHub Releases API（请检查网络或代理）' }
}

/** 仅检测Studio；不探测插件仓库、Release 或 Git 分支。 */
export async function checkStudioUpdates(fresh = false): Promise<UpdateTargetState> {
  const target = studioCheckTarget()
  if (!fresh && cachedStudio?.key === target.key && Date.now() - cachedStudio.at < CACHE_TTL_MS) {
    return cachedStudio.data
  }
  const inFlight = studioChecks.get(target.key)
  if (inFlight) return inFlight
  const revision = configRevision
  const checking = fetchStudioReleases(target.repo)
    .then((result) => {
      const latestVersion = result.latest ? studioReleaseVersion(result.latest.tag) : null
      const data: UpdateTargetState = {
        repo: target.repo,
        currentVersion: target.version,
        latest: result.latest,
        releases: result.releases,
        hasUpdate: Boolean(latestVersion && compareSemver(latestVersion, target.version) > 0),
        error: result.error,
      }
      if (revision === configRevision) cachedStudio = { key: target.key, at: Date.now(), data }
      return data
    })
    .finally(() => {
      if (studioChecks.get(target.key) === checking) studioChecks.delete(target.key)
    })
  studioChecks.set(target.key, checking)
  return checking
}

/** 只认运行根中实际生效的随包清单；commit 为空表示构建时没有 Git 提交可记录。 */
function readStudioBundleManifest(): StudioBundleManifest | null {
  const raw = rtReadJson<any>(posix.join(BUNDLE_DIR, '.studio-bundle.json'))
  if (!raw || raw.schema !== 1) return null
  if (
    typeof raw.studioVersion !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(raw.studioVersion) ||
    raw.pluginName !== 'dsh-superagent' ||
    typeof raw.pluginVersion !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(raw.pluginVersion) ||
    typeof raw.archiveSha256 !== 'string' || !/^[a-f\d]{64}$/i.test(raw.archiveSha256) ||
    !Number.isSafeInteger(raw.archiveBytes) || raw.archiveBytes <= 0 ||
    (raw.commit !== undefined && raw.commit !== null && raw.commit !== '' &&
      (typeof raw.commit !== 'string' || !/^[a-f\d]{40}(?:[a-f\d]{24})?$/i.test(raw.commit)))
  ) return null
  return {
    schema: 1,
    studioVersion: raw.studioVersion,
    pluginName: raw.pluginName,
    pluginVersion: raw.pluginVersion,
    archiveSha256: raw.archiveSha256,
    archiveBytes: raw.archiveBytes,
    commit: raw.commit || null,
    ...(typeof raw.createdAt === 'string' ? { createdAt: raw.createdAt } : {}),
  }
}

async function detectSuperagentLocal() {
  const pkg = rtReadJson<any>(posix.join(BUNDLE_DIR, 'package.json'))
  const manifest = readStudioBundleManifest()
  const version = manifest?.pluginVersion || String(pkg?.version || '0.0.0')
  const enginesDsh = pkg?.engines?.dsh ? String(pkg.engines.dsh) : null
  const dshRes = await run(posix.join(PATHS.dsh, 'bin', 'dsh'), ['--version'], 10_000)
  const dshVersion = dshRes.ok ? (dshRes.stdout.trim().split(/\r?\n/).pop()?.trim() ?? null) : null
  return {
    version,
    enginesDsh,
    commit: manifest?.commit || null,
    dshVersion,
    manifest,
    error: manifest ? null : '未找到 Studio 随包清单，无法核对当前 SuperAgent；请通过 Studio 正式包更新',
  }
}

export async function checkUpdates(fresh = false): Promise<UpdatesResponse> {
  if (!fresh && cachedResponse && Date.now() - cachedResponse.at < CACHE_TTL_MS) {
    return { ...cachedResponse.data, studio: await checkStudioUpdates() }
  }
  const revision = configRevision
  const localSa = await detectSuperagentLocal()
  // 正式版只检查 Studio Release；这里绝不请求插件仓库、Release 或 Git 分支。
  const studio = await checkStudioUpdates(fresh)
  const superagent: SuperagentUpdateState = {
    repo: null,
    branch: null,
    remoteCommit: null,
    hasBranchUpdate: false,
    currentVersion: localSa.version,
    currentCommit: localSa.commit,
    currentTag: null,
    latest: null,
    releases: [],
    hasUpdate: false,
    error: localSa.error,
    dshVersion: localSa.dshVersion,
    enginesDsh: localSa.enginesDsh,
    previousCommit: null,
    previousTag: null,
    updatedAt: null,
    pluginName: localSa.manifest?.pluginName ?? null,
    pluginVersion: localSa.manifest?.pluginVersion ?? localSa.version,
    bundleManifest: localSa.manifest,
    updateHint: STUDIO_UPDATE_REQUIRED_MESSAGE,
  }
  const data: UpdatesResponse = { checkedAt: new Date().toISOString(), studio, superagent }
  if (revision === configRevision) cachedResponse = { at: Date.now(), data }
  return data
}

function rejectIndependentPluginUpdate(): never {
  throw Object.assign(new Error(`${STUDIO_UPDATE_REQUIRED}: ${STUDIO_UPDATE_REQUIRED_MESSAGE}`), {
    code: STUDIO_UPDATE_REQUIRED,
  })
}

/** @deprecated SuperAgent 随 Studio 整包更新。 */
export async function applySuperagentUpdate(_requestedTag?: string): Promise<SuperagentApplyResult> {
  return rejectIndependentPluginUpdate()
}

/** @deprecated SuperAgent 不支持独立源码分支更新。 */
export async function applySuperagentSourceUpdate(_requestedBranch?: string): Promise<SuperagentApplyResult> {
  return rejectIndependentPluginUpdate()
}

/** @deprecated SuperAgent 不支持独立插件回滚。 */
export async function rollbackSuperagent(): Promise<SuperagentApplyResult> {
  return rejectIndependentPluginUpdate()
}
