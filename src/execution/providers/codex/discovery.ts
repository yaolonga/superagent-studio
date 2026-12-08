/**
 * Read-only local Codex CLI runtime discovery and probe helper.
 * Completely decoupled from any external launcher directory layout.
 * Precedence:
 * 1. Explicit env override (`DSH_SUPERAGENT_CODEX_BIN` or `CODEX_BIN`)
 * 2. Native OS `PATH` entries (ignoring worker shims and cross-mounted `/mnt/*` Windows wrappers on Linux/WSL)
 * 3. Standard Node / package-manager / default Codex install locations
 */
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { workerBin } from '../../../infra/environment.ts'

const execFileAsync = promisify(execFile)

export const CODEX_ENV_BIN = 'DSH_SUPERAGENT_CODEX_BIN'
export const CODEX_ALT_ENV_BIN = 'CODEX_BIN'
export const CODEX_ENV_HOME = 'DSH_SUPERAGENT_CODEX_HOME'

export type CodexRuntimeSource = 'env-override' | 'system-path' | 'default-install' | 'none'

export interface CodexRuntimeStatus {
  readonly state: 'available' | 'missing' | 'misconfigured'
  readonly source: CodexRuntimeSource
  readonly binaryPath?: string
  readonly binaryVersion?: string
  readonly authentication: 'known-valid' | 'required' | 'unknown'
  readonly codexHome?: string
  readonly detail?: string
  readonly checkedAt: string
}

export interface CodexCandidate {
  readonly source: Exclude<CodexRuntimeSource, 'none'>
  readonly path: string
}

export function codexHomeOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const custom = env[CODEX_ENV_HOME]?.trim()
  return custom ? custom : undefined
}

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string {
  return codexHomeOverride(env) ?? (env.CODEX_HOME?.trim() || join(homeDir, '.codex'))
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!existsSync(filePath)) return false
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if (platform !== 'win32') accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveCodexCandidates(options: {
  env?: NodeJS.ProcessEnv
  stateDir: string
  homeDir?: string
  platform?: NodeJS.Platform
  execPath?: string
}): CodexCandidate[] {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  const binNames = platform === 'win32' ? ['codex.exe', 'codex'] : ['codex']
  const candidates: CodexCandidate[] = []
  const seen = new Set<string>()
  const pushUnique = (source: CodexCandidate['source'], rawPath: string) => {
    const normalized = rawPath.trim()
    if (!normalized) return
    const key = resolve(normalized)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ source, path: normalized })
  }

  // 1. Explicit environment override (`DSH_SUPERAGENT_CODEX_BIN` or `CODEX_BIN`)
  const injected = env[CODEX_ENV_BIN]?.trim() || env[CODEX_ALT_ENV_BIN]?.trim()
  if (injected) pushUnique('env-override', injected)

  // 2. Native OS PATH entries (skipping worker-bin shims and Linux/WSL cross-mounted `/mnt/*` wrappers)
  const shimDir = resolve(workerBin(options.stateDir))
  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    const resolvedDir = resolve(trimmed)
    if (resolvedDir === shimDir) continue
    if (platform === 'linux' && resolvedDir.startsWith('/mnt/')) continue
    for (const binName of binNames) {
      const candidate = join(trimmed, binName)
      if (isExecutableFile(candidate, platform)) pushUnique('system-path', candidate)
    }
  }

  // 3. Standard default installation locations (active Node bin dir, user local/npm/pnpm, POSIX standard bins)
  const defaultDirs = platform === 'win32'
    ? [
      dirname(execPath),
      ...(env.APPDATA ? [join(env.APPDATA, 'npm')] : []),
      ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'codex')] : []),
    ]
    : [
      dirname(execPath),
      join(homeDir, '.local', 'bin'),
      join(homeDir, '.npm-global', 'bin'),
      join(homeDir, '.local', 'share', 'pnpm'),
      join(homeDir, '.bun', 'bin'),
      join(homeDir, '.cargo', 'bin'),
      '/usr/local/bin',
      '/usr/bin',
    ]
  for (const dir of defaultDirs) {
    if (!dir) continue
    for (const binName of binNames) {
      const candidate = join(dir, binName)
      if (isExecutableFile(candidate, platform)) pushUnique('default-install', candidate)
    }
  }

  return candidates
}

export function detectCodexAuth(codexHome: string): CodexRuntimeStatus['authentication'] {
  try {
    return existsSync(join(codexHome, 'auth.json')) ? 'known-valid' : 'required'
  } catch {
    return 'unknown'
  }
}

export async function discoverCodexRuntime(options: {
  env?: NodeJS.ProcessEnv
  stateDir: string
  homeDir?: string
  platform?: NodeJS.Platform
  execPath?: string
  signal?: AbortSignal
  execProbe?: (binaryPath: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string }>
}): Promise<CodexRuntimeStatus> {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const platform = options.platform ?? process.platform
  const codexHome = resolveCodexHome(env, homeDir)
  const authentication = detectCodexAuth(codexHome)
  const checkedAt = new Date().toISOString()

  const runProbe = options.execProbe ?? (async (binaryPath: string, args: string[], signal?: AbortSignal) => {
    const { stdout } = await execFileAsync(binaryPath, args, {
      timeout: 8000,
      ...(signal ? { signal } : {}),
      windowsHide: true,
    })
    return { stdout }
  })

  const candidates = resolveCodexCandidates({
    env,
    stateDir: options.stateDir,
    homeDir,
    platform,
    ...(options.execPath ? { execPath: options.execPath } : {}),
  })
  let overrideFailure: string | undefined

  for (const candidate of candidates) {
    try {
      const { stdout } = await runProbe(candidate.path, ['--version'], options.signal)
      const version = stdout.trim()
      if (!version) continue
      return {
        state: 'available',
        source: candidate.source,
        binaryPath: candidate.path,
        binaryVersion: version,
        authentication,
        codexHome,
        checkedAt,
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (candidate.source === 'env-override') overrideFailure = msg
    }
  }

  if (overrideFailure) {
    const overridePath = env[CODEX_ENV_BIN]?.trim() || env[CODEX_ALT_ENV_BIN]?.trim()
    return {
      state: 'misconfigured',
      source: 'env-override',
      ...(overridePath ? { binaryPath: overridePath } : {}),
      authentication,
      codexHome,
      detail: `Explicit Codex binary override failed probe: ${overrideFailure}`,
      checkedAt,
    }
  }

  return {
    state: 'missing',
    source: 'none',
    authentication,
    codexHome,
    detail: 'No native codex CLI detected in PATH, default install directories, or env override.',
    checkedAt,
  }
}
