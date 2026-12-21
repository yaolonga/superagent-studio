import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractSemver, isNewerVersion } from './cli-installer.ts'

declare const __AGENT_HOST_VERSION__: string | undefined

export const AGENT_HOST_PACKAGE = '@superagent-studio/agent-host'
export const SELF_UPDATE_PROTOCOL_VERSION = 1

const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const UPDATE_CACHE_TTL_MS = 30 * 60 * 1000
const REGISTRY_CACHE_TTL_MS = 10 * 60 * 1000

export interface AgentHostUpdateCheckResult {
  readonly packageName: string
  readonly current: string
  readonly latest?: string
  readonly updateAvailable: boolean
  readonly registry?: string
  readonly checkedAt: string
  readonly status: 'up-to-date' | 'update-available' | 'unpublished' | 'unavailable'
  readonly error?: string
}

export interface AgentHostSelfUpdateResult {
  readonly ok: boolean
  readonly packageName: string
  readonly from: string
  readonly to: string
  readonly registry?: string
  readonly restarting: boolean
  readonly message: string
}

export interface SelfUpdateOptions {
  readonly currentVersion?: string
  readonly registry?: string
  readonly refresh?: boolean
  readonly fetchImpl?: typeof fetch
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly runNpm?: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }>
}

const updateCache = new Map<string, { at: number; value: AgentHostUpdateCheckResult }>()
let cachedRegistry: { at: number; value: string } | undefined
let updateInFlight = false

export function readAgentHostVersion(): string {
  try {
    if (typeof __AGENT_HOST_VERSION__ === 'string' && __AGENT_HOST_VERSION__.trim()) {
      return __AGENT_HOST_VERSION__.trim()
    }
  } catch { /* unbundled runtime without define */ }
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'package.json')
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown }
        if (pkg.name === AGENT_HOST_PACKAGE && typeof pkg.version === 'string' && pkg.version.trim()) {
          return pkg.version.trim()
        }
      } catch { /* ignore unreadable package.json */ }
    }
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return '0.2.0'
}

export function clearSelfUpdateCache(): void {
  updateCache.clear()
  cachedRegistry = undefined
}

function defaultRunNpm(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    const command = platform === 'win32' ? 'npm.cmd' : 'npm'
    const child = spawn(command, [...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: platform === 'win32',
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }, 180_000)
    child.stdout?.on('data', chunk => { stdout += String(chunk); if (stdout.length > 16_384) stdout = stdout.slice(-16_384) })
    child.stderr?.on('data', chunk => { stderr += String(chunk); if (stderr.length > 16_384) stderr = stderr.slice(-16_384) })
    child.once('error', error => {
      clearTimeout(timer)
      resolvePromise({ ok: false, code: null, stdout, stderr: error.message })
    })
    child.once('close', code => {
      clearTimeout(timer)
      resolvePromise({ ok: code === 0, code, stdout, stderr })
    })
  })
}

async function resolveNpmRegistry(options: SelfUpdateOptions): Promise<string> {
  if (options.registry?.trim()) {
    return options.registry.trim().replace(/\/+$/, '')
  }
  const envRegistry = options.env?.npm_config_registry ?? process.env.npm_config_registry
  if (envRegistry?.trim()) {
    return envRegistry.trim().replace(/\/+$/, '')
  }
  if (!options.refresh && cachedRegistry && Date.now() - cachedRegistry.at < REGISTRY_CACHE_TTL_MS) {
    return cachedRegistry.value
  }
  const run = options.runNpm ?? ((args, env) => defaultRunNpm(args, env, options.platform))
  try {
    const res = await run(['config', 'get', 'registry'], options.env ?? process.env)
    const value = res.stdout.trim().replace(/\/+$/, '')
    if (res.ok && /^https?:\/\//i.test(value)) {
      cachedRegistry = { at: Date.now(), value }
      return value
    }
  } catch { /* fallback to npmjs */ }
  return 'https://registry.npmjs.org'
}

export async function checkAgentHostUpdate(options: SelfUpdateOptions = {}): Promise<AgentHostUpdateCheckResult> {
  const current = options.currentVersion?.trim() || readAgentHostVersion()
  const registry = await resolveNpmRegistry(options)
  const cacheKey = `${current}@${registry}`
  if (!options.refresh) {
    const cached = updateCache.get(cacheKey)
    if (cached && Date.now() - cached.at < UPDATE_CACHE_TTL_MS) return cached.value
  }
  const checkedAt = new Date().toISOString()
  const fetchFn = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetchFn(`${registry}/${encodeURIComponent(AGENT_HOST_PACKAGE)}/latest`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
    if (response.status === 404) {
      const value: AgentHostUpdateCheckResult = {
        packageName: AGENT_HOST_PACKAGE,
        current,
        updateAvailable: false,
        registry,
        checkedAt,
        status: 'unpublished',
      }
      updateCache.set(cacheKey, { at: Date.now(), value })
      return value
    }
    if (!response.ok) {
      return {
        packageName: AGENT_HOST_PACKAGE,
        current,
        updateAvailable: false,
        registry,
        checkedAt,
        status: 'unavailable',
        error: `HTTP ${response.status}`,
      }
    }
    const body = await response.json() as { version?: unknown }
    const latest = typeof body?.version === 'string' ? extractSemver(body.version) : undefined
    const updateAvailable = !!latest && isNewerVersion(current, latest)
    const value: AgentHostUpdateCheckResult = {
      packageName: AGENT_HOST_PACKAGE,
      current,
      ...(latest ? { latest } : {}),
      updateAvailable,
      registry,
      checkedAt,
      status: updateAvailable ? 'update-available' : 'up-to-date',
    }
    updateCache.set(cacheKey, { at: Date.now(), value })
    return value
  } catch (error) {
    return {
      packageName: AGENT_HOST_PACKAGE,
      current,
      updateAvailable: false,
      registry,
      checkedAt,
      status: 'unavailable',
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function installAgentHostUpdate(
  options: SelfUpdateOptions & {
    readonly targetVersion?: string
    readonly activeCount?: number
    readonly scheduleRestart?: () => void
  } = {},
): Promise<AgentHostSelfUpdateResult> {
  if (updateInFlight) {
    throw new Error('AgentHost 正在执行更新，请稍候重试')
  }
  const activeCount = options.activeCount ?? 0
  if (activeCount > 0) {
    throw new Error(`当前有 ${activeCount} 个运行中的任务，请等待任务空闲后再更新 AgentHost`)
  }
  const current = options.currentVersion?.trim() || readAgentHostVersion()
  const registry = await resolveNpmRegistry(options)
  let target = options.targetVersion?.trim().replace(/^v/, '')
  if (!target) {
    const check = await checkAgentHostUpdate({ ...options, currentVersion: current, registry, refresh: true })
    if (check.status === 'unpublished') {
      throw new Error(`${AGENT_HOST_PACKAGE} 尚未发布到当前 npm 源（${registry}）`)
    }
    if (check.status === 'unavailable' || !check.latest) {
      throw new Error(`无法检查最新版本：${check.error || '请检查网络与 npm 源设置'}`)
    }
    target = check.latest
  }
  if (!STABLE_SEMVER.test(target)) {
    throw new Error('仅支持更新到正式语义版本（例如 0.2.1）')
  }
  if (!isNewerVersion(current, target) && target !== extractSemver(current)) {
    throw new Error(`不支持降级更新（当前 ${current}，目标 ${target}）`)
  }
  if (target === extractSemver(current)) {
    return {
      ok: true,
      packageName: AGENT_HOST_PACKAGE,
      from: current,
      to: target,
      registry,
      restarting: false,
      message: `当前已是最新版本 ${current}`,
    }
  }
  updateInFlight = true
  try {
    const run = options.runNpm ?? ((args, env) => defaultRunNpm(args, env, options.platform))
    const args = ['install', '--global', `${AGENT_HOST_PACKAGE}@${target}`]
    if (options.registry?.trim()) {
      args.push('--registry', registry)
    }
    const result = await run(args, options.env ?? process.env)
    if (!result.ok) {
      const detail = [result.stderr, result.stdout].filter(Boolean).join('\n')
        .split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-5).join(' ')
      throw new Error(`更新 ${AGENT_HOST_PACKAGE}@${target} 失败：${detail.slice(0, 360) || `npm 退出码 ${result.code}`}`)
    }
    clearSelfUpdateCache()
    const restarting = typeof options.scheduleRestart === 'function'
    if (restarting) {
      setTimeout(() => { options.scheduleRestart?.() }, 350).unref?.()
    }
    return {
      ok: true,
      packageName: AGENT_HOST_PACKAGE,
      from: current,
      to: target,
      registry,
      restarting,
      message: restarting
        ? `已更新到 ${AGENT_HOST_PACKAGE} ${target}，正在重启服务…`
        : `已更新到 ${AGENT_HOST_PACKAGE} ${target}，请重启 AgentHost 生效`,
    }
  } finally {
    updateInFlight = false
  }
}
