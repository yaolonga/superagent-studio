/**
 * Read-only local Claude Code CLI runtime & model catalog discovery helper.
 * Precedence:
 * 1. Explicit env override (`DSH_SUPERAGENT_CLAUDE_BIN` or `CLAUDE_BIN`)
 * 2. Native OS `PATH` entries (ignoring worker shims and cross-mounted `/mnt/*` Windows wrappers on Linux/WSL)
 * 3. Standard Node / nvm / user-local / global npm install locations
 * Config & catalog lookup (inside `DSH_SUPERAGENT_CLAUDE_HOME` / `CLAUDE_CONFIG_DIR` / `~/.claude`):
 * - `settings.json` (`model`, `env.ANTHROPIC_MODEL`, `env.ANTHROPIC_AUTH_TOKEN`, `env.ANTHROPIC_API_KEY`)
 * - `.credentials.json` or `~/.claude.json` for OAuth login status
 * - `model_catalog.json` (if synced by manager) merged with well-known Anthropic model aliases
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execCliCommand } from '../../agent-host/process-tree.ts'
import { resolveCliCandidates, type CliCandidate, type CliRuntimeSource } from '../shared/cli-candidates.ts'

export const CLAUDE_ENV_BIN = 'DSH_SUPERAGENT_CLAUDE_BIN'
export const CLAUDE_ALT_ENV_BIN = 'CLAUDE_BIN'
export const CLAUDE_ENV_HOME = 'DSH_SUPERAGENT_CLAUDE_HOME'

export type ClaudeRuntimeSource = CliRuntimeSource
export type ClaudeCandidate = CliCandidate

export interface ClaudeModelOption {
  readonly slug: string
  readonly displayName?: string
  readonly description?: string
  readonly defaultEffortLevel?: string
  readonly supportedEffortLevels?: readonly string[]
}

export interface ClaudeRuntimeStatus {
  readonly state: 'available' | 'missing' | 'misconfigured'
  readonly source: ClaudeRuntimeSource
  readonly binaryPath?: string
  readonly binaryVersion?: string
  readonly authentication: 'known-valid' | 'required' | 'unknown'
  readonly claudeHome?: string
  readonly defaultModel?: string
  readonly defaultEffort?: string
  readonly models?: readonly ClaudeModelOption[]
  readonly detail?: string
  readonly checkedAt: string
}

export const DEFAULT_CLAUDE_MODELS: readonly ClaudeModelOption[] = [
  { slug: 'sonnet', displayName: 'Claude Sonnet (alias)' },
  { slug: 'opus', displayName: 'Claude Opus (alias)' },
  { slug: 'haiku', displayName: 'Claude Haiku (alias)' },
]

export function claudeHomeOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const custom = env[CLAUDE_ENV_HOME]?.trim() || env.CLAUDE_CONFIG_DIR?.trim()
  return custom ? custom : undefined
}

export function resolveClaudeHome(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string {
  return claudeHomeOverride(env) ?? join(homeDir, '.claude')
}

export function resolveClaudeCandidates(options: {
  env?: NodeJS.ProcessEnv
  stateDir: string
  homeDir?: string
  platform?: NodeJS.Platform
  execPath?: string
}): ClaudeCandidate[] {
  const env = options.env ?? process.env
  return resolveCliCandidates({
    ...options,
    envBinKeys: [CLAUDE_ENV_BIN, CLAUDE_ALT_ENV_BIN],
    binNamesWin32: ['claude.exe', 'claude.cmd', 'claude'],
    binNamesPosix: ['claude'],
    extraWinDirs: env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'claude')] : [],
  })
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

export function detectClaudeAuth(
  claudeHome: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
): ClaudeRuntimeStatus['authentication'] {
  try {
    const settings = readJsonRecord(join(claudeHome, 'settings.json'))
    const envBlock = settings?.env && typeof settings.env === 'object' ? settings.env as Record<string, unknown> : undefined
    if (
      (typeof envBlock?.ANTHROPIC_AUTH_TOKEN === 'string' && envBlock.ANTHROPIC_AUTH_TOKEN.trim())
      || (typeof envBlock?.ANTHROPIC_API_KEY === 'string' && envBlock.ANTHROPIC_API_KEY.trim())
    ) {
      return 'known-valid'
    }
    if (existsSync(join(claudeHome, '.credentials.json'))) return 'known-valid'
    if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()) return 'known-valid'
    if (!claudeHomeOverride(env) && existsSync(join(homeDir, '.claude.json'))) {
      const rootCfg = readJsonRecord(join(homeDir, '.claude.json'))
      if (rootCfg?.oauthAccount) return 'known-valid'
    }
    return 'required'
  } catch {
    return 'unknown'
  }
}

export function discoverClaudeCatalog(claudeHome: string): {
  defaultModel?: string
  defaultEffort?: string
  models: ClaudeModelOption[]
} {
  const settings = readJsonRecord(join(claudeHome, 'settings.json'))
  const envBlock = settings?.env && typeof settings.env === 'object' ? settings.env as Record<string, unknown> : undefined
  const settingsModel = (typeof settings?.model === 'string' && settings.model.trim())
    || (typeof envBlock?.ANTHROPIC_MODEL === 'string' && envBlock.ANTHROPIC_MODEL.trim())
    || (typeof envBlock?.ANTHROPIC_DEFAULT_SONNET_MODEL === 'string' && envBlock.ANTHROPIC_DEFAULT_SONNET_MODEL.trim())
    || undefined
  const settingsEffort = (typeof settings?.effortLevel === 'string' && settings.effortLevel.trim())
    || (typeof envBlock?.CLAUDE_CODE_EFFORT_LEVEL === 'string' && envBlock.CLAUDE_CODE_EFFORT_LEVEL.trim())
    || undefined

  const catalogRaw = readJsonRecord(join(claudeHome, 'model_catalog.json'))
  const out: ClaudeModelOption[] = []
  const seen = new Set<string>()
  const push = (opt: ClaudeModelOption) => {
    const slug = opt.slug.trim()
    if (!slug || seen.has(slug)) return
    seen.add(slug)
    out.push({ ...opt, slug })
  }

  let defaultModel = settingsModel
  if (typeof catalogRaw?.defaultModel === 'string' && catalogRaw.defaultModel.trim() && !defaultModel) {
    defaultModel = catalogRaw.defaultModel.trim()
  }
  if (Array.isArray(catalogRaw?.models)) {
    for (const raw of catalogRaw.models) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      if (item.visibility === 'hide') continue
      const slug = typeof item.slug === 'string' ? item.slug : typeof item.id === 'string' ? item.id : ''
      if (!slug.trim()) continue
      const defaultEffortLevel = typeof item.defaultEffortLevel === 'string' && item.defaultEffortLevel.trim()
        ? item.defaultEffortLevel.trim()
        : typeof item.default_reasoning_level === 'string' && item.default_reasoning_level.trim()
          ? item.default_reasoning_level.trim()
          : undefined
      const rawLevels = Array.isArray(item.supportedEffortLevels)
        ? item.supportedEffortLevels
        : Array.isArray(item.supported_reasoning_levels)
          ? item.supported_reasoning_levels
          : []
      const supportedEffortLevels = rawLevels
        .map(entry => (typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? String((entry as Record<string, unknown>).effort ?? '') : '').trim())
        .filter(Boolean)
      push({
        slug,
        ...(typeof item.display_name === 'string' && item.display_name.trim() ? { displayName: item.display_name.trim() } : typeof item.displayName === 'string' && item.displayName.trim() ? { displayName: item.displayName.trim() } : {}),
        ...(typeof item.description === 'string' && item.description.trim() ? { description: item.description.trim() } : {}),
        ...(defaultEffortLevel ? { defaultEffortLevel } : {}),
        ...(supportedEffortLevels.length ? { supportedEffortLevels } : {}),
      })
    }
  }
  if (defaultModel) push({ slug: defaultModel })
  for (const preset of DEFAULT_CLAUDE_MODELS) push(preset)

  return {
    ...(defaultModel ? { defaultModel } : {}),
    ...(settingsEffort ? { defaultEffort: settingsEffort } : {}),
    models: out,
  }
}

export async function discoverClaudeRuntime(options: {
  stateDir: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
  platform?: NodeJS.Platform
  execPath?: string
  signal?: AbortSignal
  execProbe?: (binaryPath: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string }>
}): Promise<ClaudeRuntimeStatus> {
  const checkedAt = new Date().toISOString()
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const claudeHome = resolveClaudeHome(env, homeDir)
  const authentication = detectClaudeAuth(claudeHome, env, homeDir)
  const catalog = discoverClaudeCatalog(claudeHome)
  const candidates = resolveClaudeCandidates(options)

  const runProbe = options.execProbe ?? (async (binaryPath: string, args: string[], signal?: AbortSignal) => {
    const { stdout } = await execCliCommand(binaryPath, args, {
      timeout: 8000,
      ...(signal ? { signal } : {}),
      env: {
        ...env,
        ...(claudeHomeOverride(env) ? { CLAUDE_CONFIG_DIR: claudeHome } : {}),
      },
    })
    return { stdout }
  })

  if (!candidates.length) {
    return {
      state: 'missing',
      source: 'none',
      authentication,
      claudeHome,
      ...catalog,
      detail: 'No Claude Code CLI binary found in env override, PATH, or default install locations.',
      checkedAt,
    }
  }

  let firstFailure: { candidate: ClaudeCandidate; reason: string } | undefined
  for (const candidate of candidates) {
    try {
      const { stdout } = await runProbe(candidate.path, ['--version'], options.signal)
      const binaryVersion = stdout.trim().split(/\r?\n/)[0]?.trim() || 'claude'
      return {
        state: 'available',
        source: candidate.source,
        binaryPath: candidate.path,
        binaryVersion,
        authentication,
        claudeHome,
        ...catalog,
        checkedAt,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (!firstFailure) firstFailure = { candidate, reason }
      if (candidate.source === 'env-override') {
        return {
          state: 'misconfigured',
          source: 'env-override',
          binaryPath: candidate.path,
          authentication,
          claudeHome,
          ...catalog,
          detail: `Configured ${CLAUDE_ENV_BIN} failed validation: ${reason}`,
          checkedAt,
        }
      }
    }
  }

  return {
    state: 'misconfigured',
    source: firstFailure!.candidate.source,
    binaryPath: firstFailure!.candidate.path,
    authentication,
    claudeHome,
    ...catalog,
    detail: `Claude CLI probe failed: ${firstFailure!.reason}`,
    checkedAt,
  }
}
