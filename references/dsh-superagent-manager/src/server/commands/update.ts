import type { ManagerCliArguments } from '../cli-args.js'
import {
  managerCommand,
  selectManagerActive,
  type ManagerContext,
} from '../services/updates/manager/context.js'
import { downloadManagerBytes, validateManagerTarget } from '../services/updates/manager/download.js'
import { installManagerNpm, installManagerRelease } from '../services/updates/manager/install.js'
import { compareSemver } from '../services/updates/semver.js'
import {
  DEFAULT_MANAGER_REGISTRY,
  normalizeManagerRegistry,
} from '../services/updates/manager/sources/npm.js'
import { createManagerStore } from '../services/updates/manager/store.js'

const DEFAULT_REPO = 'yaolonga/dsh-superagent-manager'

async function releaseTag(options: ManagerCliArguments, proxy?: string): Promise<string> {
  if (options.tag && options.tag !== 'latest') return options.tag
  if (options.version && options.version !== 'latest') return `v${options.version.replace(/^v/, '')}`
  const repo = options.repo ?? DEFAULT_REPO
  validateManagerTarget(repo, 'v0.0.0')
  const raw = await downloadManagerBytes(
    `https://api.github.com/repos/${repo}/releases/latest`,
    2 * 1024 * 1024,
    proxy,
  )
  let release: any
  try {
    release = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('无法解析最新正式 Release 信息')
  }
  if (
    !release ||
    release.draft !== false ||
    release.prerelease !== false ||
    typeof release.tag_name !== 'string'
  ) {
    throw new Error('该仓库没有可用的正式 Release')
  }
  validateManagerTarget(repo, release.tag_name)
  return release.tag_name
}

export async function runManagerCliUpdate(
  options: ManagerCliArguments,
  context: ManagerContext,
  proxy?: string,
): Promise<void> {
  const store = createManagerStore(context.storeDir)
  const previous = selectManagerActive(context, store.readActive())
  const currentVersion = previous?.version ?? context.version
  const prepared = store.readJob()
  const onChange = (job: { phase: string; to: string }) => {
    process.stdout.write(`${job.phase}: ${job.to}\n`)
  }
  let job
  if (options.source === 'npm') {
    const registry = normalizeManagerRegistry(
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
      : await installManagerNpm(
          {
            version: selector,
            registry,
            currentVersion,
            storeDir: context.storeDir,
            proxy,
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
      : await installManagerRelease(
          {
            repo,
            tag,
            currentVersion,
            storeDir: context.storeDir,
            proxy,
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
    const active = selectManagerActive(context, store.readActive())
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
  process.stdout.write(`启动命令：${managerCommand(context)}\n`)
}
