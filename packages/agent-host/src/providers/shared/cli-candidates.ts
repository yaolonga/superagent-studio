/**
 * Shared read-only CLI binary candidate resolution across hosted external agent providers.
 * Precedence: env overrides > native OS `PATH` (skipping worker shims & WSL `/mnt/*` wrappers) > default install dirs.
 */
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { workerBin } from '@superagent-studio/contracts/env'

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

export function managedCliBinDirs(stateDir: string, platform: NodeJS.Platform): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const pushDir = (dir: string) => {
    const trimmed = dir.trim()
    if (!trimmed) return
    const key = resolve(trimmed)
    if (seen.has(key)) return
    seen.add(key)
    dirs.push(trimmed)
  }

  // Recorded npm global / user-local prefixes written by AgentHost CLI installer (covers custom npm prefixes).
  const registryFile = join(resolve(stateDir), 'installed-cli.json')
  try {
    if (existsSync(registryFile)) {
      const parsed = JSON.parse(readFileSync(registryFile, 'utf8')) as Record<string, { prefix?: unknown }>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const entry of Object.values(parsed)) {
          if (typeof entry?.prefix !== 'string' || !entry.prefix.trim()) continue
          const prefix = entry.prefix.trim()
          if (platform === 'win32') {
            pushDir(prefix)
            pushDir(join(prefix, 'bin'))
          } else {
            pushDir(join(prefix, 'bin'))
            pushDir(prefix)
          }
        }
      }
    }
  } catch { /* ignore unreadable registry */ }

  // Legacy managed-cli directory kept for backward compatibility with earlier installs.
  const managedRoot = join(resolve(stateDir), 'managed-cli')
  try {
    if (existsSync(managedRoot)) {
      for (const entry of readdirSync(managedRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const dir = join(managedRoot, entry.name)
        if (platform === 'win32') {
          pushDir(dir)
          pushDir(join(dir, 'bin'))
        } else {
          pushDir(join(dir, 'bin'))
          pushDir(dir)
        }
      }
    }
  } catch { /* ignore */ }
  return dirs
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

  const managedDirs = managedCliBinDirs(options.stateDir, platform)
  for (const dir of managedDirs) {
    for (const binName of binNames) {
      const candidate = join(dir, binName)
      if (isExecutableFile(candidate, platform)) pushUnique('default-install', candidate)
    }
  }

  const npmPrefix = env.npm_config_prefix?.trim() || env.NPM_CONFIG_PREFIX?.trim()
  const defaultDirs = platform === 'win32'
    ? [
      dirname(execPath),
      ...(npmPrefix ? [npmPrefix, join(npmPrefix, 'bin')] : []),
      ...(env.APPDATA ? [join(env.APPDATA, 'npm')] : []),
      join(homeDir, '.npm-global'),
      ...(options.extraWinDirs ?? []),
    ]
    : [
      dirname(execPath),
      ...(npmPrefix ? [join(npmPrefix, 'bin'), npmPrefix] : []),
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
