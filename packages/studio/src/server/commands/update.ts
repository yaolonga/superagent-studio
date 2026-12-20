import type { StudioCliArguments } from '../cli-args.js'
import {
  describeStudioInstallation,
  studioCommand,
  selectStudioActive,
  type StudioContext,
} from '../services/updates/studio/context.js'
import { downloadStudioBytes, validateStudioTarget } from '../services/updates/studio/download.js'
import { installStudioNpm, installStudioRelease } from '../services/updates/studio/install.js'
import { compareSemver } from '../services/updates/semver.js'
import {
  DEFAULT_MANAGER_REGISTRY,
  normalizeStudioRegistry,
} from '../services/updates/studio/sources/npm.js'
import { createStudioStore } from '../services/updates/studio/store.js'
import { STUDIO_RELEASE_TAG_PREFIX } from '../services/updates/studio/identity.js'

const DEFAULT_REPO = 'yaolonga/superagent-studio'

async function releaseTag(options: StudioCliArguments, proxy?: string): Promise<string> {
  if (options.tag && options.tag !== 'latest') return options.tag
  if (options.version && options.version !== 'latest')
    return `${STUDIO_RELEASE_TAG_PREFIX}${options.version.replace(/^v/, '')}`
  const repo = options.repo ?? DEFAULT_REPO
  validateStudioTarget(repo, 'v0.0.0')
  const raw = await downloadStudioBytes(
    `https://api.github.com/repos/${repo}/releases?per_page=100`,
    2 * 1024 * 1024,
    proxy,
  )
  let releases: any
  try {
    releases = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('无法解析最新正式 Release 信息')
  }
  if (!Array.isArray(releases)) throw new Error('无法解析最新正式 Release 信息')
  const candidates = releases
    .filter((release) => release && release.draft === false && release.prerelease === false
      && typeof release.tag_name === 'string' && release.tag_name.startsWith(STUDIO_RELEASE_TAG_PREFIX))
    .flatMap((release) => {
      try {
        return [{ tag: release.tag_name as string, version: validateStudioTarget(repo, release.tag_name) }]
      } catch {
        return []
      }
    })
    .sort((left, right) => compareSemver(right.version, left.version))
  if (!candidates.length) throw new Error('该仓库没有可用的管理台正式 Release')
  return candidates[0]!.tag
}

export async function runStudioCliUpdate(
  options: StudioCliArguments,
  context: StudioContext,
  proxy?: string,
): Promise<void> {
  const installation = describeStudioInstallation(context)
  if (!installation.canUpdate) throw new Error(installation.reason ?? '当前安装缺少完整管理台 CLI')
  const store = createStudioStore(context.storeDir)
  const previous = selectStudioActive(context, store.readActive())
  const currentVersion = previous?.version ?? context.version
  const prepared = store.readJob()
  const onChange = (job: { phase: string; to: string }) => {
    process.stdout.write(`${job.phase}: ${job.to}\n`)
  }
  let job
  if (options.source === 'npm') {
    const registry = normalizeStudioRegistry(
      options.registry ?? process.env.npm_config_registry ?? DEFAULT_MANAGER_REGISTRY,
    )
    const selector = options.version ?? 'latest'
    const reusable =
      prepared?.phase === 'ready' &&
      prepared.source === 'npm' &&
      prepared.registry === registry &&
      (selector === 'latest' || prepared.to === selector.replace(/^v/, ''))
    job = reusable
      ? prepared
      : await installStudioNpm(
          {
            version: selector,
            registry,
            currentVersion,
            storeDir: context.storeDir,
            proxy,
            bundleContext: context,
          },
          onChange,
        )
  } else {
    const repo = options.repo ?? DEFAULT_REPO
    const tag = await releaseTag(options, proxy)
    const reusable =
      prepared?.phase === 'ready' &&
      prepared.source !== 'npm' &&
      prepared.repo === repo &&
      prepared.tag === tag
    job = reusable
      ? prepared
      : await installStudioRelease(
          {
            repo,
            tag,
            currentVersion,
            storeDir: context.storeDir,
            proxy,
            bundleContext: context,
          },
          onChange,
        )
  }
  if (job.phase !== 'ready' || !job.candidateRoot) throw new Error(job.error || '管理台更新未完成')
  if (compareSemver(job.to, currentVersion) < 0)
    throw new Error('管理台更新不支持降级，请选择当前或较新的正式版本')
  const unlock = store.acquireLock(job.id)
  try {
    const latest = store.readJob()
    if (latest?.id !== job.id || latest.phase !== 'ready' || latest.candidateRoot !== job.candidateRoot) {
      throw new Error('待应用任务已经变化，请重新检查管理台更新状态')
    }
    const active = selectStudioActive(context, store.readActive())
    const sameCandidate =
      active?.packageRoot === job.candidateRoot && active.version === job.to.replace(/^v/, '')
    if (!sameCandidate || active.launcherVersion !== context.launcherVersion) {
      store.writeActive({
        packageRoot: job.candidateRoot,
        version: job.to.replace(/^v/, ''),
        launcherVersion: context.launcherVersion,
        previousRoot: sameCandidate ? active.previousRoot : (active?.packageRoot ?? context.packageRoot),
        previousVersion: sameCandidate ? active.previousVersion : (active?.version ?? context.version),
      })
    }
  } finally {
    unlock()
  }
  process.stdout.write(
    `管理台 ${job.to} 已安装；下次启动生效。若管理台仍在运行，请先停止原 CLI 再启动，或在更新页点击“重启并应用”。\n`,
  )
  process.stdout.write(`启动命令：${studioCommand(context)}\n`)
}
