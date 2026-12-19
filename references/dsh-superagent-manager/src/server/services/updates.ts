import { existsSync, readFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  GitHubReleaseInfo,
  SuperagentApplyResult,
  SuperagentUpdateState,
  UpdateTargetState,
  UpdatesResponse,
} from '../../shared/types.js'
import { readJson } from '../infra/dsh-client.js'
import { PATHS, getProxyConfig, proxyEnv, run } from '../infra/exec.js'
import { rtEnsureWslRepositoryOwnership, rtExists, rtReadJson, rtWriteText } from '../infra/runtime.js'
import { overview } from './profile.js'
import { deployBundle, type BundleDeploymentOptions, type UpdateStateRecord } from './updates/deployment.js'
import { createBundleRunner, ensureBundleWritable } from './updates/repository.js'
import { fetchPrebuiltBundle } from './updates/release/network.js'
import { compareSemver } from './updates/semver.js'

export { compareSemver, isDshCompatible } from './updates/semver.js'

const CACHE_TTL_MS = 10 * 60 * 1000
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const TAG_RE = /^[A-Za-z0-9._/-]+$/

export const DEFAULT_MANAGER_REPO = 'yaolonga/dsh-superagent-manager'
export const DEFAULT_SUPERAGENT_REPO = 'yaolonga/dsh-superagent-prototype'
export const DEFAULT_SUPERAGENT_BRANCH = 'master'

let superagentOpInFlight = false

export const isSuperagentUpdateRunning = () => superagentOpInFlight

interface UpdateConfig {
  managerRepo?: string | null
  superagentRepo?: string | null
  superagentBranch?: string | null
}

let cachedResponse: { at: number; data: UpdatesResponse } | null = null
let configRevision = 0
let cachedManager: { key: string; at: number; data: UpdateTargetState } | null = null
const managerChecks = new Map<string, Promise<UpdateTargetState>>()

const BUNDLE_DIR = posix.join(PATHS.root, 'bundles', 'dsh-superagent')
const UPDATE_STATE_FILE = posix.join(PATHS.state, 'superagent-update.json')
const runBundle = createBundleRunner(BUNDLE_DIR, run)
const ensureWritableBundle = () => ensureBundleWritable(BUNDLE_DIR, {
  exists: rtExists, run: runBundle, repairOwnership: rtEnsureWslRepositoryOwnership,
})

function readManagerPackage(): { version: string; repo: string | null } {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(here, '../../package.json'), resolve(here, '../../../package.json')]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const pkg = JSON.parse(readFileSync(file, 'utf8'))
      const rawRepo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
      return {
        version: String(pkg.version || '0.0.0'),
        repo: parseGithubRepo(rawRepo),
      }
    } catch {
      /* try next */
    }
  }
  return { version: '0.0.0', repo: null }
}

export function parseGithubRepo(input: string | null | undefined): string | null {
  if (!input) return null
  const trimmed = input.trim().replace(/\.git$/, '')
  if (REPO_RE.test(trimmed)) return trimmed
  const match = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(trimmed)
  return match ? match[1] : null
}

function readUpdateConfig(): UpdateConfig {
  const config = readJson<any>(PATHS.configFile) ?? {}
  const rawBranch =
    typeof config.updates?.superagentBranch === 'string' ? config.updates.superagentBranch.trim() : ''
  return {
    managerRepo: parseGithubRepo(config.updates?.managerRepo),
    superagentRepo: parseGithubRepo(config.updates?.superagentRepo),
    superagentBranch: rawBranch && TAG_RE.test(rawBranch) ? rawBranch : null,
  }
}

function managerCheckTarget() {
  const pkg = readManagerPackage()
  const repo = readUpdateConfig().managerRepo ?? pkg.repo ?? DEFAULT_MANAGER_REPO
  return {
    repo,
    version: pkg.version,
    key: JSON.stringify([repo, pkg.version, configRevision]),
  }
}

/** 本机状态轮询不重复访问 GitHub；目标来自当前仓库、运行版本最近一次 Release 检测。 */
export function managerUpdateSelection(): { repo: string; tag: string | null } {
  const target = managerCheckTarget()
  return {
    repo: target.repo,
    tag: cachedManager?.key === target.key ? (cachedManager.data.latest?.tag ?? null) : null,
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
  const managerRepo = input.managerRepo ? parseGithubRepo(input.managerRepo) : null
  const superagentRepo = input.superagentRepo ? parseGithubRepo(input.superagentRepo) : null
  const rawBranch = typeof input.superagentBranch === 'string' ? input.superagentBranch.trim() : ''
  if (input.managerRepo && !managerRepo) throw new Error('管理台更新源格式应为 owner/repo')
  if (input.superagentRepo && !superagentRepo) throw new Error('DSH SuperAgent 插件更新源格式应为 owner/repo')
  if (rawBranch && !TAG_RE.test(rawBranch)) throw new Error('分支名格式不合法')
  config.updates = {
    ...(config.updates ?? {}),
    managerRepo,
    superagentRepo,
    superagentBranch: rawBranch || null,
  }
  config.updatedAt = new Date().toISOString()
  rtWriteText(PATHS.configFile, `${JSON.stringify(config, null, 2)}\n`)
  cachedResponse = null
  cachedManager = null
  managerChecks.clear()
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

async function fetchReleases(
  repo: string,
): Promise<{ latest: GitHubReleaseInfo | null; releases: GitHubReleaseInfo[]; error: string | null }> {
  const url = `https://api.github.com/repos/${repo}/releases?per_page=10`
  const parseList = (
    raw: any,
  ): { latest: GitHubReleaseInfo | null; releases: GitHubReleaseInfo[]; error: string | null } => {
    if (!Array.isArray(raw)) return { latest: null, releases: [], error: '解析 GitHub Release 列表失败' }
    const releases = raw
      .filter((item) => item && !item.draft && item.tag_name)
      .map((item) => toReleaseInfo(repo, item))
    if (!releases.length) {
      return { latest: null, releases: [], error: '该仓库尚无已发布的 GitHub Release' }
    }
    const latest = releases.find((r) => !r.prerelease) ?? releases[0] ?? null
    return { latest, releases, error: null }
  }

  const proxy = getProxyConfig().effective
  if (proxy) {
    const curlRes = await run(
      'curl',
      [
        '-sS',
        '-w',
        '\n%{http_code}',
        '--max-time',
        '12',
        '-x',
        proxy,
        '-H',
        'Accept: application/vnd.github+json',
        '-H',
        'User-Agent: dsh-superagent-manager',
        url,
      ],
      16_000,
    )
    if (curlRes.ok && curlRes.stdout) {
      const idx = curlRes.stdout.lastIndexOf('\n')
      const code = idx >= 0 ? curlRes.stdout.slice(idx + 1).trim() : ''
      const body = idx >= 0 ? curlRes.stdout.slice(0, idx) : curlRes.stdout
      if (code === '200') {
        try {
          return parseList(JSON.parse(body))
        } catch {
          /* fall through to gh-agent */
        }
      }
    }
  } else {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'dsh-superagent-manager',
        },
        signal: AbortSignal.timeout(8_000),
      })
      if (res.status === 404) {
        return { latest: null, releases: [], error: '仓库不存在或无访问权限' }
      }
      if (res.ok) {
        return parseList(await res.json())
      }
    } catch {
      /* fall back to gh-agent */
    }
  }

  // Fallback via gh-agent (authenticated + WSL proxy aware, higher rate limit & works for private repos).
  const ghRes = await run(
    posix.join(PATHS.bin, 'gh-agent'),
    ['api', `repos/${repo}/releases?per_page=10`],
    15_000,
    proxyEnv(),
  )
  if (ghRes.ok && ghRes.stdout) {
    try {
      return parseList(JSON.parse(ghRes.stdout))
    } catch {
      return { latest: null, releases: [], error: '解析 GitHub Release 响应失败' }
    }
  }
  const combined = `${ghRes.stdout}\n${ghRes.stderr}`
  if (/404|Not Found/i.test(combined)) {
    return { latest: null, releases: [], error: '仓库不存在或无访问权限' }
  }
  return { latest: null, releases: [], error: '无法连接 GitHub Releases API（请检查网络或代理）' }
}

/** 仅检测管理台，不探测插件或 DSH 环境；并发页面共享同一次网络请求。 */
export async function checkManagerUpdates(fresh = false): Promise<UpdateTargetState> {
  const target = managerCheckTarget()
  if (!fresh && cachedManager?.key === target.key && Date.now() - cachedManager.at < CACHE_TTL_MS) {
    return cachedManager.data
  }
  const inFlight = managerChecks.get(target.key)
  if (inFlight) return inFlight
  const revision = configRevision
  const checking = fetchReleases(target.repo)
    .then((result) => {
      const data: UpdateTargetState = {
        repo: target.repo,
        currentVersion: target.version,
        latest: result.latest,
        releases: result.releases,
        hasUpdate: Boolean(result.latest?.tag && compareSemver(result.latest.tag, target.version) > 0),
        error: result.error,
      }
      // 保存更新源时，旧请求允许结束，但不能恢复失效缓存或覆盖新的目标。
      if (revision === configRevision) cachedManager = { key: target.key, at: Date.now(), data }
      return data
    })
    .finally(() => {
      if (managerChecks.get(target.key) === checking) managerChecks.delete(target.key)
    })
  managerChecks.set(target.key, checking)
  return checking
}

async function detectSuperagentLocal() {
  const pkg = rtReadJson<any>(posix.join(BUNDLE_DIR, 'package.json'))
  const version = String(pkg?.version || '0.0.0')
  const enginesDsh = pkg?.engines?.dsh ? String(pkg.engines.dsh) : null
  const [headRes, tagRes, remoteRes, dshRes] = await Promise.all([
    rtExists(BUNDLE_DIR) ? runBundle('git', ['-C', BUNDLE_DIR, 'rev-parse', '--short', 'HEAD'], 10_000) : null,
    rtExists(BUNDLE_DIR)
      ? runBundle('git', ['-C', BUNDLE_DIR, 'describe', '--tags', '--exact-match'], 10_000)
      : null,
    rtExists(BUNDLE_DIR) ? runBundle('git', ['-C', BUNDLE_DIR, 'remote', 'get-url', 'origin'], 10_000) : null,
    run(posix.join(PATHS.dsh, 'bin', 'dsh'), ['--version'], 10_000),
  ])
  const dshVersion = dshRes.ok ? (dshRes.stdout.split('\n').pop()?.trim() ?? null) : null
  return {
    version,
    enginesDsh,
    commit: headRes?.ok ? headRes.stdout.trim() : null,
    tag: tagRes?.ok ? tagRes.stdout.trim() : null,
    originRepo: remoteRes?.ok ? parseGithubRepo(remoteRes.stdout) : null,
    dshVersion,
  }
}

async function fetchRemoteBranchHead(repo: string | null, branch: string): Promise<string | null> {
  if (!repo || !rtExists(BUNDLE_DIR)) return null
  const remoteUrl = `https://github.com/${repo}.git`
  const args = ['-C', BUNDLE_DIR, 'ls-remote', '--heads', remoteUrl, `refs/heads/${branch}`]
  let res = await runBundle('git', args, 15_000)
  if (!res.ok) res = await runBundle('git', args, 15_000, proxyEnv())
  if (!res.ok || !res.stdout) return null
  const sha = res.stdout.trim().split(/\s+/)[0]
  return sha && /^[a-f0-9]{7,40}$/i.test(sha) ? sha.slice(0, 7) : null
}

export async function checkUpdates(fresh = false): Promise<UpdatesResponse> {
  if (!fresh && cachedResponse && Date.now() - cachedResponse.at < CACHE_TTL_MS) {
    return { ...cachedResponse.data, manager: await checkManagerUpdates() }
  }
  const revision = configRevision
  const cfg = readUpdateConfig()
  const localSa = await detectSuperagentLocal()
  const savedState = rtReadJson<UpdateStateRecord>(UPDATE_STATE_FILE)

  const superagentRepo = cfg.superagentRepo ?? localSa.originRepo ?? DEFAULT_SUPERAGENT_REPO
  const superagentBranch = cfg.superagentBranch ?? DEFAULT_SUPERAGENT_BRANCH

  const [manager, saRelease, remoteCommit] = await Promise.all([
    checkManagerUpdates(fresh),
    superagentRepo
      ? fetchReleases(superagentRepo)
      : Promise.resolve({ latest: null, releases: [], error: null }),
    fetchRemoteBranchHead(superagentRepo, superagentBranch),
  ])

  const saCurrentRef = localSa.tag || localSa.version
  const hasBranchUpdate = Boolean(remoteCommit && localSa.commit && remoteCommit !== localSa.commit)
  const superagent: SuperagentUpdateState = {
    repo: superagentRepo,
    branch: superagentBranch,
    remoteCommit,
    hasBranchUpdate,
    currentVersion: localSa.version,
    currentCommit: localSa.commit,
    currentTag: localSa.tag,
    latest: saRelease.latest,
    releases: saRelease.releases,
    hasUpdate: Boolean(
      saRelease.latest?.tag &&
        saRelease.latest.tag !== localSa.tag &&
        compareSemver(saRelease.latest.tag, saCurrentRef) > 0,
    ),
    error: saRelease.error,
    dshVersion: localSa.dshVersion,
    enginesDsh: localSa.enginesDsh,
    previousCommit: savedState?.previousCommit ?? null,
    previousTag: savedState?.previousTag ?? null,
    updatedAt: savedState?.updatedAt ?? null,
  }

  const data: UpdatesResponse = {
    checkedAt: new Date().toISOString(),
    manager,
    superagent,
  }
  if (revision === configRevision) cachedResponse = { at: Date.now(), data }
  return data
}

async function runPnpm(cwd: string, args: string[], timeoutMs = 300_000, useProxy = false) {
  const nodeBin = posix.join(PATHS.node, 'bin', 'node')
  const base = posix.join(PATHS.dsh, 'lib', 'node_modules', 'pnpm', 'bin')
  const entry = rtExists(posix.join(base, 'pnpm.cjs'))
    ? posix.join(base, 'pnpm.cjs')
    : rtExists(posix.join(base, 'pnpm.mjs'))
      ? posix.join(base, 'pnpm.mjs')
      : posix.join(PATHS.dsh, 'bin', 'pnpm')
  return run(nodeBin, [entry, ...args], timeoutMs, useProxy ? proxyEnv() : {}, cwd)
}

async function listRunningProfiles(): Promise<string[]> {
  try {
    const ov = await overview()
    return ov.profiles
      .filter(
        (p) => !p.orphan && p.health?.state && p.health.state !== 'stopped' && p.health.state !== 'down',
      )
      .map((p) => p.name)
  } catch {
    return []
  }
}

async function gitFetchRef(remoteUrl: string, refspec: string) {
  const args = ['-C', BUNDLE_DIR, 'fetch', '--force', remoteUrl, refspec]
  let res = await runBundle('git', args, 60_000)
  if (!res.ok) {
    res = await runBundle('git', args, 60_000, proxyEnv())
  }
  return res
}

export async function applySuperagentUpdate(requestedTag?: string): Promise<SuperagentApplyResult> {
  if (superagentOpInFlight) {
    throw new Error('DSH SuperAgent 插件正在执行更新或回滚，请稍候')
  }
  superagentOpInFlight = true
  try {
    await ensureWritableBundle()
    return await doApplySuperagentRelease(requestedTag)
  } finally {
    superagentOpInFlight = false
  }
}

export async function applySuperagentSourceUpdate(requestedBranch?: string): Promise<SuperagentApplyResult> {
  if (superagentOpInFlight) {
    throw new Error('DSH SuperAgent 插件正在执行更新或回滚，请稍候')
  }
  superagentOpInFlight = true
  try {
    await ensureWritableBundle()
    return await doApplySuperagentSource(requestedBranch)
  } finally {
    superagentOpInFlight = false
  }
}

async function applySuperagentCommit(
  opts: Omit<BundleDeploymentOptions, 'bundleDir' | 'stateFile'>,
): Promise<SuperagentApplyResult> {
  const result = await deployBundle(
    { currentState: rtReadJson<UpdateStateRecord>(UPDATE_STATE_FILE), ...opts, bundleDir: BUNDLE_DIR, stateFile: UPDATE_STATE_FILE },
    { exists: rtExists, run: runBundle, pnpm: runPnpm, writeText: rtWriteText },
  )
  cachedResponse = null
  if (result.ok && result.needRestart) result.runningProfiles = await listRunningProfiles()
  return result
}

async function doApplySuperagentRelease(requestedTag?: string): Promise<SuperagentApplyResult> {
  if (!rtExists(BUNDLE_DIR)) {
    throw new Error(`找不到 DSH SuperAgent 插件目录：${BUNDLE_DIR}`)
  }
  const status = await checkUpdates(true)
  const targetTag = (requestedTag || status.superagent.latest?.tag || '').trim()
  if (!targetTag) throw new Error('没有可用的 GitHub Release 版本可更新')
  if (!TAG_RE.test(targetTag)) throw new Error(`非法的 Release 标签：${targetTag}`)
  const repo = status.superagent.repo
  if (!repo) throw new Error('未配置 DSH SuperAgent 插件更新源')
  return applySuperagentCommit({
    ...await prepareRelease(repo, targetTag),
    targetLabel: targetTag,
    dshVersion: status.superagent.dshVersion,
  })
}

async function prepareRelease(repo: string, targetTag: string) {
  const release = await fetchPrebuiltBundle(BUNDLE_DIR, repo, targetTag)
  // 保留 tag 的源码与控制脚本，维持既有干净工作区及 Git 回滚契约；产物始终来自正式包。
  const remoteUrl = `https://github.com/${repo}.git`
  const fetchRes = await gitFetchRef(remoteUrl, `refs/tags/${targetTag}:refs/tags/${targetTag}`)
  if (!fetchRes.ok) {
    throw new Error(`拉取 Release ${targetTag} 失败：${fetchRes.stderr || fetchRes.stdout}`)
  }

  const targetCommitRes = await runBundle('git', ['-C', BUNDLE_DIR, 'rev-parse', `${targetTag}^{commit}`], 10_000)
  if (!targetCommitRes.ok) {
    throw new Error(`无法解析标签 ${targetTag}：${targetCommitRes.stderr}`)
  }
  return { targetCommit: targetCommitRes.stdout.trim(), release }
}

async function doApplySuperagentSource(requestedBranch?: string): Promise<SuperagentApplyResult> {
  if (!rtExists(BUNDLE_DIR)) {
    throw new Error(`找不到 DSH SuperAgent 插件目录：${BUNDLE_DIR}`)
  }
  const status = await checkUpdates(true)
  const branch = (requestedBranch || status.superagent.branch || DEFAULT_SUPERAGENT_BRANCH).trim()
  if (!TAG_RE.test(branch)) throw new Error(`非法的分支名：${branch}`)
  const repo = status.superagent.repo
  if (!repo) throw new Error('未配置 DSH SuperAgent 插件更新源')

  const remoteUrl = `https://github.com/${repo}.git`
  const fetchRes = await gitFetchRef(remoteUrl, `refs/heads/${branch}`)
  if (!fetchRes.ok) {
    throw new Error(`拉取分支 ${branch} 失败：${fetchRes.stderr || fetchRes.stdout}`)
  }

  const targetCommitRes = await runBundle('git', ['-C', BUNDLE_DIR, 'rev-parse', 'FETCH_HEAD'], 10_000)
  if (!targetCommitRes.ok) {
    throw new Error(`无法解析分支 ${branch}：${targetCommitRes.stderr}`)
  }
  const targetCommit = targetCommitRes.stdout.trim()
  return applySuperagentCommit({
    targetCommit,
    targetLabel: `${branch}@${targetCommit.slice(0, 7)}`,
    dshVersion: status.superagent.dshVersion,
  })
}

export async function rollbackSuperagent(): Promise<SuperagentApplyResult> {
  if (superagentOpInFlight) {
    throw new Error('DSH SuperAgent 插件正在执行更新或回滚，请稍候')
  }
  superagentOpInFlight = true
  try {
    await ensureWritableBundle()
    return await doRollbackSuperagent()
  } finally {
    superagentOpInFlight = false
  }
}

async function doRollbackSuperagent(): Promise<SuperagentApplyResult> {
  const record = rtReadJson<UpdateStateRecord>(UPDATE_STATE_FILE)
  if (!record?.previousCommit) throw new Error('没有可回滚的上一版本记录')
  const local = await detectSuperagentLocal()
  if (record.currentCommit && local.commit !== record.currentCommit.slice(0, local.commit?.length ?? 0))
    throw new Error('插件版本与更新记录不一致，请先重新检测并更新后再回滚')
  let prepared: Awaited<ReturnType<typeof prepareRelease>> | undefined
  if (record.previousRelease) {
    prepared = await prepareRelease(record.previousRelease.repo, record.previousRelease.tag)
    if (prepared.targetCommit !== record.previousCommit || prepared.release.sha256 !== record.previousRelease.sha256)
      throw new Error('上一版本 Release 的提交或发布包摘要已变化，已停止回滚')
  }
  const result = await applySuperagentCommit({
    ...prepared,
    targetCommit: record.previousCommit,
    targetLabel: record.previousTag || record.previousCommit.slice(0, 7),
    targetStateTag: record.previousTag,
    currentTag: record.currentTag,
    dshVersion: local.dshVersion,
    forceRestart: true,
  })
  if (!result.ok) throw new Error(result.error || '回滚失败')
  return result
}
