/**
 * Shared read-only CLI binary candidate resolution across hosted external agent providers.
 * Precedence: env overrides > native OS `PATH` (skipping worker shims & WSL `/mnt/*` wrappers) > default install dirs.
 */
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { workerBin } from '../../../infra/environment.ts'

export type CliRuntimeSource = 'env-override' | 'system-path' | 'default-install' | 'none'

export interface CliCandidate {
  readonly source: Exclude<CliRuntimeSource, 'none'>
  readonly path: string
}

export function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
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

export function nvmNodeBinDirs(homeDir: string): string[] {
  const versionsDir = join(homeDir, '.nvm', 'versions', 'node')
  try {
    if (!existsSync(versionsDir)) return []
    return readdirSync(versionsDir)
      .filter(name => /^v?\d+/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map(name => join(versionsDir, name, 'bin'))
  } catch {
    return []
  }
}

export function resolveCliCandidates(options: {
  readonly env?: NodeJS.ProcessEnv
  readonly stateDir: string
  readonly homeDir?: string
  readonly platform?: NodeJS.Platform
  readonly execPath?: string
  readonly envBinKeys: readonly string[]
  readonly binNamesWin32: readonly string[]
  readonly binNamesPosix: readonly string[]
  readonly extraWinDirs?: readonly string[]
}): CliCandidate[] {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  const binNames = platform === 'win32' ? options.binNamesWin32 : options.binNamesPosix
  const candidates: CliCandidate[] = []
  const seen = new Set<string>()
  const pushUnique = (source: CliCandidate['source'], rawPath: string) => {
    const normalized = rawPath.trim()
    if (!normalized) return
    const key = resolve(normalized)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ source, path: normalized })
  }

  for (const key of options.envBinKeys) {
    const val = env[key]?.trim()
    if (val) {
      pushUnique('env-override', val)
      break
    }
  }

  const shimDir = resolve(workerBin(options.stateDir))
  const pathDelim = platform === 'win32' ? ';' : ':'
  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(pathDelim)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    const resolvedDir = resolve(trimmed)
    if (resolvedDir === shimDir) continue
    if (platform === 'linux' && (trimmed.startsWith('/mnt/') || resolvedDir.startsWith('/mnt/'))) continue
    for (const binName of binNames) {
      const candidate = join(trimmed, binName)
      if (isExecutableFile(candidate, platform)) pushUnique('system-path', candidate)
    }
  }

  const defaultDirs = platform === 'win32'
    ? [
      dirname(execPath),
      ...(env.APPDATA ? [join(env.APPDATA, 'npm')] : []),
      ...(options.extraWinDirs ?? []),
    ]
    : [
      dirname(execPath),
      ...nvmNodeBinDirs(homeDir),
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
