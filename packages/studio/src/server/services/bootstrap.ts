import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BootstrapJobState } from '../../shared/types.js'
import { PATHS, proxyEnv, run, runStreaming } from '../infra/exec.js'
import { IS_WIN_HOST, WSL_INFO, rtExists } from '../infra/runtime.js'
import { ensureStudioBundle } from './updates/studio/bundle.js'
import { compareSemver } from './updates/semver.js'

const MAX_LOG_CHARS = 120_000
const MAX_JOBS = 10
const jobs = new Map<string, BootstrapJobState>()
let latestJobId: string | null = null

function locatePackageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(here, '../..'), resolve(here, '../../..')]
  for (const dir of candidates) {
    if (existsSync(resolve(dir, 'scripts', 'init.sh'))) return dir
  }
  return process.cwd()
}

export async function bootstrapNodeStatus() {
  const manifest = resolve(locatePackageRoot(), 'scripts', 'node-runtime.sha256')
  const target = existsSync(manifest)
    ? (readFileSync(manifest, 'utf8').match(/^[a-f0-9]{64}\s+node-(v\d+\.\d+\.\d+)-/)?.[1] ?? null)
    : null
  const executable = posix.join(PATHS.node, 'bin', 'node')
  const installed = rtExists(executable)
  const result = installed ? await run(executable, ['--version'], 5000).catch(() => null) : null
  const version = result?.ok && /^v\d+\.\d+\.\d+$/.test(result.stdout.trim()) ? result.stdout.trim() : null
  const canUpgrade = Boolean(installed && target && (!version || compareSemver(version, target) < 0))
  return { installed, version, target, canUpgrade }
}

function toRuntimeScriptPath(hostPath: string): string {
  if (!IS_WIN_HOST) return hostPath
  const winDrive = /^([A-Za-z]):[\\/](.*)$/.exec(hostPath)
  if (winDrive) {
    return `/mnt/${winDrive[1].toLowerCase()}/${winDrive[2].replace(/\\/g, '/')}`
  }
  return hostPath.replace(/\\/g, '/')
}

export function ensureBundledSuperagent(): void {
  if (process.env.SUPERAGENT_MANAGER_SKIP_BUNDLE_SETUP === '1' || (IS_WIN_HOST && !WSL_INFO.available)) return
  if (process.env.SUPERAGENT_MANAGER_SUPERVISED !== '1' || typeof process.send !== 'function') {
    throw new Error('管理台服务必须通过 superagent-studio start 启动，禁止直接运行 server/index 进行随包更新')
  }
  const packageRoot = locatePackageRoot()
  ensureStudioBundle({ packageRoot, runtimeRoot: PATHS.root }, packageRoot, packageRoot)
}

export function readBootstrapJob(id: string): BootstrapJobState | null {
  return jobs.get(id) ?? null
}

export function latestBootstrapJob(): BootstrapJobState | null {
  return latestJobId ? (jobs.get(latestJobId) ?? null) : null
}

export function startBootstrapJob(
  opts: { withLark?: boolean; withBrowser?: boolean; upgradeNode?: boolean } = {},
): BootstrapJobState {
  if (IS_WIN_HOST && !WSL_INFO.available) {
    throw new Error('尚未检测到 WSL2，请先在 Windows 管理员 PowerShell 中运行：wsl --install -d Ubuntu-22.04')
  }
  const upgradeNode = opts.upgradeNode === true
  const withLark = !upgradeNode && Boolean(opts.withLark)
  const withBrowser = !upgradeNode && Boolean(opts.withBrowser)
  const existing = latestBootstrapJob()
  if (existing && existing.status === 'running') {
    if (
      existing.upgradeNode !== upgradeNode
      || existing.withLark !== withLark
      || Boolean(existing.withBrowser) !== withBrowser
    ) {
      throw new Error('已有运行环境任务正在执行，请等待完成后再操作')
    }
    return existing
  }

  const pkgRoot = locatePackageRoot()
  const hostScript = resolve(pkgRoot, 'scripts', 'init.sh')
  if (!existsSync(hostScript)) {
    throw new Error(`找不到初始化脚本：${hostScript}`)
  }

  const id = randomBytes(6).toString('hex')
  const job: BootstrapJobState = {
    id,
    status: 'running',
    withLark,
    withBrowser,
    upgradeNode,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    log: '',
  }
  jobs.set(id, job)
  latestJobId = id
  while (jobs.size > MAX_JOBS) {
    const oldest = jobs.keys().next().value
    if (!oldest || oldest === id) break
    jobs.delete(oldest)
  }

  const runtimeScript = toRuntimeScriptPath(hostScript)
  const args = [runtimeScript, '--root', PATHS.root]
  if (upgradeNode) args.push('--upgrade-node')
  if (withLark) args.push('--with-lark')
  if (withBrowser) args.push('--with-browser')

  const pEnv = proxyEnv()
  const runEnv: Record<string, string> = Object.keys(pEnv).length
    ? pEnv
    : { HTTPS_PROXY: '', HTTP_PROXY: '', https_proxy: '', http_proxy: '', ALL_PROXY: '', all_proxy: '' }

  void runStreaming('bash', args, 15 * 60 * 1000, runEnv, (chunk) => {
    // Strip UTF-16LE / NUL noise and WSL NAT proxy warning lines.
    const clean = chunk
      .replace(/\0/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/^wsl:[^\n]*\n?/gim, '')
    job.log = (job.log + clean).slice(-MAX_LOG_CHARS)
  })
    .then((res) => {
      job.status = res.ok ? 'done' : 'failed'
      job.exitCode = res.code
      job.endedAt = new Date().toISOString()
      if (!res.ok && res.stderr && !job.log.includes(res.stderr.trim())) {
        job.log = `${job.log}\n${res.stderr}`.slice(-MAX_LOG_CHARS)
      }
    })
    .catch((error) => {
      job.status = 'failed'
      job.endedAt = new Date().toISOString()
      job.log = `${job.log}\n${error instanceof Error ? error.message : String(error)}`.slice(-MAX_LOG_CHARS)
    })

  return job
}
