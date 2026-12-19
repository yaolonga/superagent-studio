/** Cross-platform npm CLI installer: installs to default global npm location with user-local (~/.npm-global) fallback. */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isExecutableFile } from '../../providers/shared/cli-candidates.ts'

export interface ManagedCliPackageSpec {
  readonly id: string
  readonly npmPackage?: string
  readonly command: string
  readonly companion?: { readonly npmPackage: string; readonly command: string }
  readonly installHint?: string
}

export const AGENT_HOST_CLI_PACKAGES: Readonly<Record<string, ManagedCliPackageSpec>> = {
  codex: { id: 'codex', npmPackage: '@openai/codex', command: 'codex' },
  'claude-code': { id: 'claude-code', npmPackage: '@anthropic-ai/claude-code', command: 'claude' },
  gemini: { id: 'gemini', npmPackage: '@google/gemini-cli', command: 'gemini' },
  codebuddy: { id: 'codebuddy', npmPackage: '@tencent-ai/codebuddy-code', command: 'codebuddy' },
  doubao: { id: 'doubao', npmPackage: '@bytedance/doubao-cli', command: 'doubao' },
  qwen: { id: 'qwen', npmPackage: '@qwen-code/qwen-code', command: 'qwen' },
  opencode: { id: 'opencode', npmPackage: '@opencode/cli', command: 'opencode' },
  kimi: { id: 'kimi', npmPackage: '@moonshot-ai/kimi-code', command: 'kimi' },
  copilot: { id: 'copilot', npmPackage: '@github/copilot', command: 'copilot' },
  qoder: { id: 'qoder', npmPackage: '@qoder-ai/qodercli', command: 'qodercli' },
  kilo: { id: 'kilo', npmPackage: '@kilocode/cli', command: 'kilo' },
  augment: { id: 'augment', npmPackage: '@augmentcode/auggie', command: 'auggie' },
  droid: { id: 'droid', npmPackage: 'droid', command: 'droid' },
  cline: { id: 'cline', npmPackage: 'cline', command: 'cline' },
  pi: { id: 'pi', npmPackage: 'pi-acp', command: 'pi-acp', companion: { npmPackage: '@earendil-works/pi-coding-agent', command: 'pi' } },
  amp: { id: 'amp', npmPackage: 'amp-acp', command: 'amp-acp', companion: { npmPackage: '@ampcode/cli', command: 'amp' } },
  grok: { id: 'grok', npmPackage: '@xai-official/grok', command: 'grok' },
  minimax: { id: 'minimax', npmPackage: '@minimax-ai/code-acp', command: 'code-acp' },
  deepagents: { id: 'deepagents', npmPackage: 'deepagents-acp', command: 'deepagents-acp' },
  antigravity: { id: 'antigravity', command: 'antigravity-acp', installHint: '独立发行二进制，请手动安装并通过 DSH_SUPERAGENT_ANTIGRAVITY_BIN 指定路径。' },
  cursor: { id: 'cursor', command: 'cursor-agent', installHint: '独立发行二进制，请在本机安装 Cursor CLI（cursor-agent）。' },
  trae: { id: 'trae', command: 'traecli', installHint: '独立发行二进制，请按 TRAE CLI 官方文档在本机安装 traecli。' },
  kiro: { id: 'kiro', command: 'kiro-cli', installHint: '独立发行二进制，请在本机安装 Kiro CLI（kiro-cli）。' },
  goose: { id: 'goose', command: 'goose', installHint: '独立发行二进制，请在本机安装 Goose CLI。' },
  vibe: { id: 'vibe', command: 'vibe-acp', installHint: '独立发行二进制，请在本机安装 Mistral Vibe（vibe-acp）。' },
  junie: { id: 'junie', command: 'junie', installHint: '独立发行二进制，请在本机安装 JetBrains Junie CLI。' },
  devin: { id: 'devin', command: 'devin', installHint: '独立发行二进制，请在本机安装 Devin CLI。' },
}

export type CliInstallScope = 'global' | 'user-local' | 'managed'

export interface ManagedCliMarker {
  readonly id: string
  readonly npmPackage: string
  readonly version: string
  readonly bin: string
  readonly prefix?: string
  readonly scope?: CliInstallScope
  readonly installedAt: string
}

export interface ManagedCliInfo {
  readonly installable: boolean
  readonly npmPackage?: string
  readonly installHint?: string
  readonly managedInstalled: boolean
  readonly managedBinary?: string
  readonly managedVersion?: string
  readonly installScope?: CliInstallScope
  readonly installPrefix?: string
  readonly managedRoot: string
}

const LEGACY_MARKER_FILE = '.agent-host-cli.json'
const REGISTRY_FILE = 'installed-cli.json'
const inFlight = new Set<string>()

export function managedCliBaseDir(stateDir: string): string {
  return join(resolve(stateDir), 'managed-cli')
}

export function managedCliRoot(stateDir: string, providerId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(providerId)) {
    throw new Error(`无效的智能体标识：${providerId}`)
  }
  return join(managedCliBaseDir(stateDir), providerId)
}

function registryPath(stateDir: string): string {
  return join(resolve(stateDir), REGISTRY_FILE)
}

function readRegistry(stateDir: string): Record<string, ManagedCliMarker> {
  const file = registryPath(stateDir)
  try {
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, ManagedCliMarker>
  } catch {
    return {}
  }
}

function writeRegistry(stateDir: string, data: Record<string, ManagedCliMarker>): void {
  mkdirSync(resolve(stateDir), { recursive: true })
  writeFileSync(registryPath(stateDir), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
}

function assertInsideManagedBase(stateDir: string, target: string): void {
  const base = resolve(managedCliBaseDir(stateDir))
  const resolved = resolve(target)
  const rel = relative(base, resolved)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('受限目录保护：拒绝修改非 AgentHost 托管目录')
  }
}

function relativeBinCandidates(command: string, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    return [`${command}.cmd`, `${command}.exe`, join('bin', `${command}.cmd`), join('bin', `${command}.exe`)]
  }
  return [join('bin', command), command]
}

function resolveInstalledBin(prefix: string, command: string, platform: NodeJS.Platform): string | undefined {
  for (const rel of relativeBinCandidates(command, platform)) {
    const candidate = join(prefix, rel)
    if (isExecutableFile(candidate, platform)) return candidate
  }
  return undefined
}

function readPackageJson(prefix: string, npmPackage: string, platform: NodeJS.Platform): { name?: string; version?: string } | undefined {
  const paths = platform === 'win32'
    ? [join(prefix, 'node_modules', ...npmPackage.split('/'), 'package.json'), join(prefix, 'lib', 'node_modules', ...npmPackage.split('/'), 'package.json')]
    : [join(prefix, 'lib', 'node_modules', ...npmPackage.split('/'), 'package.json'), join(prefix, 'node_modules', ...npmPackage.split('/'), 'package.json')]
  for (const file of paths) {
    try {
      if (!existsSync(file)) continue
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object') return parsed as { name?: string; version?: string }
    } catch { /* try next */ }
  }
  return undefined
}

function inspectLegacyManaged(stateDir: string, providerId: string, platform: NodeJS.Platform): Partial<ManagedCliInfo> | undefined {
  const root = managedCliRoot(stateDir, providerId)
  const markerPath = join(root, LEGACY_MARKER_FILE)
  try {
    if (!existsSync(markerPath)) return undefined
    const raw = JSON.parse(readFileSync(markerPath, 'utf8')) as Partial<ManagedCliMarker>
    if (raw.id !== providerId || typeof raw.bin !== 'string' || typeof raw.version !== 'string') return undefined
    const binPath = resolve(root, raw.bin)
    const rel = relative(root, binPath)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
    if (!isExecutableFile(binPath, platform)) return undefined
    return {
      managedInstalled: true,
      managedBinary: binPath,
      managedVersion: raw.version,
      installScope: 'managed',
      installPrefix: root,
    }
  } catch {
    return undefined
  }
}

export function inspectManagedCli(
  stateDir: string,
  providerId: string,
  platform: NodeJS.Platform = process.platform,
): ManagedCliInfo {
  const spec = AGENT_HOST_CLI_PACKAGES[providerId]
  const root = managedCliRoot(stateDir, providerId)
  const base: ManagedCliInfo = {
    installable: Boolean(spec?.npmPackage),
    ...(spec?.npmPackage ? { npmPackage: spec.npmPackage } : {}),
    ...(spec?.installHint ? { installHint: spec.installHint } : {}),
    managedInstalled: false,
    managedRoot: root,
  }
  if (!spec?.npmPackage) return base

  const recorded = readRegistry(stateDir)[providerId]
  if (recorded && recorded.id === providerId && typeof recorded.bin === 'string') {
    const binPath = recorded.bin
    if (isExecutableFile(binPath, platform)) {
      const pkg = recorded.prefix ? readPackageJson(recorded.prefix, spec.npmPackage, platform) : undefined
      return {
        ...base,
        managedInstalled: true,
        managedBinary: binPath,
        managedVersion: pkg?.version || recorded.version,
        installScope: recorded.scope ?? 'global',
        ...(recorded.prefix ? { installPrefix: recorded.prefix } : {}),
      }
    }
  }

  const legacy = inspectLegacyManaged(stateDir, providerId, platform)
  if (legacy) return { ...base, ...legacy }
  return base
}

export function findNpmRunner(
  execPath = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { command: string; prefixArgs: string[] } {
  const nodeDir = dirname(execPath)
  const jsCandidates = [
    env.npm_execpath,
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  for (const candidate of jsCandidates) {
    if (!candidate) continue
    try {
      if (candidate.endsWith('npm-cli.js') && statSync(candidate).isFile()) {
        return { command: execPath, prefixArgs: [candidate] }
      }
    } catch { /* ignore */ }
  }
  const npmName = platform === 'win32' ? 'npm.cmd' : 'npm'
  const direct = join(nodeDir, npmName)
  if (existsSync(direct)) return { command: direct, prefixArgs: [] }
  return { command: npmName, prefixArgs: [] }
}

export interface NpmExecOptions {
  readonly runNpm?: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<{ ok: boolean; code: number; stdout: string; stderr: string }>
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly execPath?: string
  readonly homeDir?: string
  readonly fetchImpl?: typeof fetch
}

function defaultRunNpm(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  execPath: string,
  platform: NodeJS.Platform,
): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  const runner = findNpmRunner(execPath, env, platform)
  const useShell = platform === 'win32' && /\.(?:cmd|bat)$/i.test(runner.command)
  return new Promise((resolvePromise) => {
    const child = spawn(runner.command, [...runner.prefixArgs, ...args], {
      env,
      shell: useShell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const limit = 256 * 1024
    child.stdout?.setEncoding('utf8').on('data', chunk => { if (stdout.length < limit) stdout += chunk })
    child.stderr?.setEncoding('utf8').on('data', chunk => { if (stderr.length < limit) stderr += chunk })
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
    }, 10 * 60_000)
    timer.unref?.()
    child.once('error', error => {
      clearTimeout(timer)
      resolvePromise({ ok: false, code: -1, stdout, stderr: error.message })
    })
    child.once('close', code => {
      clearTimeout(timer)
      resolvePromise({ ok: code === 0, code: code ?? -1, stdout, stderr })
    })
  })
}

function isPermissionError(output: string): boolean {
  return /\b(EACCES|EPERM|EROFS)\b|permission denied|access is denied|read-only file system/i.test(output)
}

function isInterruptedDirError(output: string): boolean {
  return /\b(ENOTEMPTY|EEXIST)\b|directory not empty/i.test(output)
}

function cleanupInterruptedNpmTempDirs(prefix: string, npmPackage: string, platform: NodeJS.Platform): boolean {
  const parts = npmPackage.split('/')
  const pkgName = parts[parts.length - 1]!
  const scopeParts = parts.slice(0, -1)
  const parentDirs = platform === 'win32'
    ? [join(prefix, 'node_modules', ...scopeParts), join(prefix, 'lib', 'node_modules', ...scopeParts)]
    : [join(prefix, 'lib', 'node_modules', ...scopeParts), join(prefix, 'node_modules', ...scopeParts)]
  let cleaned = false
  for (const parent of parentDirs) {
    try {
      if (!existsSync(parent)) continue
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith(`.${pkgName}-`)) {
          rmSync(join(parent, entry.name), { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
          cleaned = true
        }
      }
    } catch { /* ignore */ }
  }
  return cleaned
}

const SEMVER_RE = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/

export function extractSemver(raw?: string): string | undefined {
  if (!raw) return undefined
  const match = SEMVER_RE.exec(raw)
  return match?.[1]
}

export function compareSemver(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = v.split('-', 2)
    const nums = core!.split('.').map(n => Number.parseInt(n, 10) || 0)
    return { nums, pre: pre ?? '' }
  }
  const pa = split(a)
  const pb = split(b)
  for (let i = 0; i < 3; i++) {
    const diff = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true })
}

export function isNewerVersion(current: string | undefined, latest: string | undefined): boolean {
  const cur = extractSemver(current)
  const lat = extractSemver(latest)
  if (!cur || !lat) return false
  return compareSemver(lat, cur) > 0
}

const UPDATE_CACHE_TTL_MS = 15 * 60_000
const latestVersionCache = new Map<string, { version?: string; expiresAt: number }>()
let cachedRegistryUrl: { url: string; expiresAt: number } | undefined

async function resolveNpmRegistryUrl(options: NpmExecOptions): Promise<string> {
  const now = Date.now()
  if (cachedRegistryUrl && cachedRegistryUrl.expiresAt > now) return cachedRegistryUrl.url
  const env = options.env ?? process.env
  const envReg = env.npm_config_registry?.trim() || env.NPM_CONFIG_REGISTRY?.trim()
  if (envReg && /^https?:\/\//i.test(envReg)) {
    const url = envReg.replace(/\/+$/, '')
    cachedRegistryUrl = { url, expiresAt: now + UPDATE_CACHE_TTL_MS }
    return url
  }
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  const run = options.runNpm ?? ((args: readonly string[], runEnv: NodeJS.ProcessEnv) => defaultRunNpm(args, runEnv, execPath, platform))
  try {
    const res = await run(['config', 'get', 'registry'], env)
    const line = res.ok ? res.stdout.trim().split(/\r?\n/).map(s => s.trim()).find(s => /^https?:\/\//i.test(s)) : undefined
    if (line) {
      const url = line.replace(/\/+$/, '')
      cachedRegistryUrl = { url, expiresAt: now + UPDATE_CACHE_TTL_MS }
      return url
    }
  } catch { /* fallback to default */ }
  const fallback = 'https://registry.npmjs.org'
  cachedRegistryUrl = { url: fallback, expiresAt: now + UPDATE_CACHE_TTL_MS }
  return fallback
}

export async function checkCliUpdates(
  providerIds: readonly string[],
  options: NpmExecOptions & { refresh?: boolean } = {},
): Promise<Record<string, { latestVersion: string }>> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') return {}
  const targets = providerIds
    .map(id => AGENT_HOST_CLI_PACKAGES[id])
    .filter((spec): spec is ManagedCliPackageSpec & { npmPackage: string } => Boolean(spec?.npmPackage))
  if (!targets.length) return {}

  const registry = await resolveNpmRegistryUrl(options)
  const now = Date.now()
  const out: Record<string, { latestVersion: string }> = {}

  await Promise.all(targets.map(async spec => {
    const cacheKey = `${registry}::${spec.npmPackage}`
    const cached = !options.refresh ? latestVersionCache.get(cacheKey) : undefined
    if (cached && cached.expiresAt > now) {
      if (cached.version) out[spec.id] = { latestVersion: cached.version }
      return
    }
    try {
      const encoded = spec.npmPackage.split('/').map(encodeURIComponent).join('/')
      const res = await fetchFn(`${registry}/${encoded}/latest`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) return
      const body = await res.json() as { version?: unknown }
      const latest = typeof body?.version === 'string' ? extractSemver(body.version) : undefined
      latestVersionCache.set(cacheKey, { version: latest, expiresAt: now + UPDATE_CACHE_TTL_MS })
      if (latest) out[spec.id] = { latestVersion: latest }
    } catch {
      // Non-blocking: offline or slow registries simply skip update hints.
    }
  }))

  return out
}

function formatNpmError(npmPackage: string, result: { code: number; stdout: string; stderr: string }): string {
  const tail = [result.stderr, result.stdout].filter(Boolean).join('\n')
    .split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-5).join(' ')
  return `安装 ${npmPackage} 失败：${tail.slice(0, 360) || `npm 退出码 ${result.code}`}`
}

async function resolveDefaultGlobalPrefix(
  run: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<{ ok: boolean; code: number; stdout: string; stderr: string }>,
  env: NodeJS.ProcessEnv,
  execPath: string,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  try {
    const res = await run(['prefix', '-g'], env)
    const line = res.ok ? res.stdout.trim().split(/\r?\n/).map(item => item.trim()).find(Boolean) : undefined
    if (line && isAbsolute(line)) return resolve(line)
  } catch { /* fallback below */ }

  const envPrefix = env.npm_config_prefix?.trim() || env.NPM_CONFIG_PREFIX?.trim()
  if (envPrefix && isAbsolute(envPrefix)) return resolve(envPrefix)
  if (platform === 'win32') {
    if (env.APPDATA) {
      const appDataNpm = join(env.APPDATA, 'npm')
      if (existsSync(appDataNpm)) return appDataNpm
    }
    return dirname(execPath)
  }
  return resolve(dirname(execPath), '..')
}

function findInstalledLocation(
  prefixes: readonly (string | undefined)[],
  spec: ManagedCliPackageSpec,
  platform: NodeJS.Platform,
): { prefix: string; binPath: string; version?: string } | undefined {
  const seen = new Set<string>()
  for (const rawPrefix of prefixes) {
    if (!rawPrefix) continue
    const prefix = resolve(rawPrefix)
    if (seen.has(prefix)) continue
    seen.add(prefix)
    const binPath = resolveInstalledBin(prefix, spec.command, platform)
    if (!binPath) continue
    const pkg = spec.npmPackage ? readPackageJson(prefix, spec.npmPackage, platform) : undefined
    return { prefix, binPath, version: pkg?.version }
  }
  return undefined
}

function cleanupLegacyManaged(stateDir: string, providerId: string): void {
  const root = managedCliRoot(stateDir, providerId)
  if (!existsSync(root)) return
  assertInsideManagedBase(stateDir, root)
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

export async function installManagedCli(
  stateDir: string,
  providerId: string,
  options: NpmExecOptions = {},
): Promise<ManagedCliInfo> {
  const spec = AGENT_HOST_CLI_PACKAGES[providerId]
  if (!spec?.npmPackage) {
    throw new Error(spec?.installHint || `智能体 ${providerId} 暂不支持界面一键安装`)
  }
  const lockKey = `${resolve(stateDir)}:${providerId}`
  if (inFlight.has(lockKey)) throw new Error(`${providerId} 正在执行安装或卸载操作，请稍候`)
  inFlight.add(lockKey)

  const platform = options.platform ?? process.platform
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), DOUBAO_CLI_NO_UPDATE_CHECK: '1' }
  const execPath = options.execPath ?? process.execPath
  const home = options.homeDir ?? homedir()
  const run = options.runNpm ?? ((args: readonly string[], runEnv: NodeJS.ProcessEnv) => defaultRunNpm(args, runEnv, execPath, platform))

  try {
    const packages = [
      `${spec.npmPackage}@latest`,
      ...(spec.companion ? [`${spec.companion.npmPackage}@latest`] : []),
    ]

    // 1. Prefer standard global npm installation so terminals, Manager, and AgentHost all detect the same CLI.
    let scope: CliInstallScope = 'global'
    let explicitPrefix: string | undefined
    const globalArgs = ['install', '--global', '--no-audit', '--no-fund', ...packages]
    let result = await run(globalArgs, env)

    // Recover from stale npm temp dirs left behind by an interrupted previous upgrade (ENOTEMPTY).
    if (!result.ok && isInterruptedDirError(`${result.stderr}\n${result.stdout}`)) {
      const prefixHint = await resolveDefaultGlobalPrefix(run, env, execPath, platform)
      if (prefixHint && cleanupInterruptedNpmTempDirs(prefixHint, spec.npmPackage, platform)) {
        result = await run(globalArgs, env)
      }
    }

    // 2. Only fall back to ~/.npm-global when the default global prefix is not writable (e.g. non-root Linux).
    if (!result.ok && isPermissionError(`${result.stderr}\n${result.stdout}`)) {
      const userGlobalPrefix = join(home, '.npm-global')
      mkdirSync(userGlobalPrefix, { recursive: true })
      const fallbackArgs = ['install', '--global', '--prefix', userGlobalPrefix, '--no-audit', '--no-fund', ...packages]
      const fallbackResult = await run(fallbackArgs, env)
      if (fallbackResult.ok) {
        result = fallbackResult
        scope = 'user-local'
        explicitPrefix = userGlobalPrefix
      } else {
        throw new Error(formatNpmError(spec.npmPackage, fallbackResult))
      }
    }

    if (!result.ok) {
      throw new Error(formatNpmError(spec.npmPackage, result))
    }

    const globalPrefix = explicitPrefix ?? await resolveDefaultGlobalPrefix(run, env, execPath, platform)
    const fallbackPrefixes = platform === 'win32'
      ? [globalPrefix, dirname(execPath), env.APPDATA ? join(env.APPDATA, 'npm') : undefined]
      : [globalPrefix, resolve(dirname(execPath), '..'), '/usr/local', join(home, '.npm-global')]

    const located = findInstalledLocation(fallbackPrefixes, spec, platform)
    if (!located) {
      throw new Error(`安装完成但未在全局目录中找到可执行入口 ${spec.command}（prefix: ${globalPrefix ?? 'unknown'}）`)
    }
    if (spec.companion && !resolveInstalledBin(located.prefix, spec.companion.command, platform)) {
      throw new Error(`安装完成但未找到配套可执行程序 ${spec.companion.command}`)
    }

    // Remove any legacy managed-cli copy so only the single global installation remains active.
    try { cleanupLegacyManaged(stateDir, providerId) } catch { /* ignore legacy cleanup failure */ }

    const registry = readRegistry(stateDir)
    registry[providerId] = {
      id: providerId,
      npmPackage: spec.npmPackage,
      version: located.version ?? 'latest',
      bin: located.binPath,
      prefix: located.prefix,
      scope,
      installedAt: new Date().toISOString(),
    }
    writeRegistry(stateDir, registry)
    return inspectManagedCli(stateDir, providerId, platform)
  } finally {
    inFlight.delete(lockKey)
  }
}

export async function uninstallManagedCli(
  stateDir: string,
  providerId: string,
  optionsOrPlatform: NpmExecOptions | NodeJS.Platform = process.platform,
): Promise<ManagedCliInfo> {
  const options: NpmExecOptions = typeof optionsOrPlatform === 'string'
    ? { platform: optionsOrPlatform }
    : optionsOrPlatform
  const platform = options.platform ?? process.platform
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), DOUBAO_CLI_NO_UPDATE_CHECK: '1' }
  const execPath = options.execPath ?? process.execPath
  const run = options.runNpm ?? ((args: readonly string[], runEnv: NodeJS.ProcessEnv) => defaultRunNpm(args, runEnv, execPath, platform))

  const spec = AGENT_HOST_CLI_PACKAGES[providerId]
  if (!spec?.npmPackage) {
    throw new Error(spec?.installHint || `智能体 ${providerId} 暂不支持界面卸载`)
  }
  const lockKey = `${resolve(stateDir)}:${providerId}`
  if (inFlight.has(lockKey)) throw new Error(`${providerId} 正在执行安装或卸载操作，请稍候`)
  inFlight.add(lockKey)
  try {
    const registry = readRegistry(stateDir)
    const recorded = registry[providerId]
    const legacyRoot = managedCliRoot(stateDir, providerId)
    const hadLegacy = existsSync(legacyRoot)

    if (hadLegacy) {
      cleanupLegacyManaged(stateDir, providerId)
    }

    const packages = [
      spec.npmPackage,
      ...(spec.companion ? [spec.companion.npmPackage] : []),
    ]
    const uninstallArgs = recorded?.scope === 'user-local' && recorded.prefix
      ? ['uninstall', '--global', '--prefix', recorded.prefix, ...packages]
      : ['uninstall', '--global', ...packages]
    const result = await run(uninstallArgs, env)
    if (!result.ok && !hadLegacy) {
      const tail = [result.stderr, result.stdout].filter(Boolean).join('\n')
        .split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-5).join(' ')
      throw new Error(`卸载 ${spec.npmPackage} 失败：${tail.slice(0, 360) || `npm 退出码 ${result.code}`}`)
    }

    if (recorded) {
      delete registry[providerId]
      writeRegistry(stateDir, registry)
    }
    return inspectManagedCli(stateDir, providerId, platform)
  } finally {
    inFlight.delete(lockKey)
  }
}
