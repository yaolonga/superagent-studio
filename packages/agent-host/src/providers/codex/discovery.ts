/**
 * Read-only local Codex CLI runtime & model catalog discovery helper.
 * Completely decoupled from any external launcher directory layout.
 * Binary precedence:
 * 1. Explicit env override (`DSH_SUPERAGENT_CODEX_BIN` or `CODEX_BIN`)
 * 2. Native OS `PATH` entries (ignoring worker shims and cross-mounted `/mnt/*` Windows wrappers on Linux/WSL)
 * 3. Standard Node / nvm / package-manager / default Codex install locations
 * Catalog precedence (inside resolved `CODEX_HOME`):
 * 1. `model_catalog_json` referenced by `config.toml`
 * 2. `model_catalog.json` inside `codexHome`
 * 3. `models_cache.json` inside `codexHome`
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { resolveCliCandidates, type CliCandidate, type CliRuntimeSource } from '../shared/cli-candidates.ts'
import { defaultCliExecProbe, type CliExecProbe, type CliRuntimeStatusBase } from '../shared/discovery.ts'

export const CODEX_ENV_BIN = 'DSH_SUPERAGENT_CODEX_BIN'
export const CODEX_ALT_ENV_BIN = 'CODEX_BIN'
export const CODEX_ENV_HOME = 'DSH_SUPERAGENT_CODEX_HOME'

export type CodexRuntimeSource = CliRuntimeSource

export interface CodexModelOption {
  readonly slug: string
  readonly displayName?: string
  readonly description?: string
  readonly defaultReasoningLevel?: string
  readonly supportedReasoningLevels?: readonly string[]
}

export interface CodexRuntimeStatus extends CliRuntimeStatusBase {
  readonly source: CodexRuntimeSource
  readonly codexHome?: string
  readonly defaultModel?: string
  readonly models?: readonly CodexModelOption[]
}

export type CodexCandidate = CliCandidate

export function codexHomeOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const custom = env[CODEX_ENV_HOME]?.trim()
  return custom ? custom : undefined
}

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string {
  return codexHomeOverride(env) ?? (env.CODEX_HOME?.trim() || join(homeDir, '.codex'))
}

export function resolveCodexCandidates(options: {
  env?: NodeJS.ProcessEnv
  stateDir: string
  homeDir?: string
  platform?: NodeJS.Platform
  execPath?: string
}): CodexCandidate[] {
  const env = options.env ?? process.env
  return resolveCliCandidates({
    ...options,
    envBinKeys: [CODEX_ENV_BIN, CODEX_ALT_ENV_BIN],
    binNamesWin32: ['codex.exe', 'codex.cmd', 'codex'],
    binNamesPosix: ['codex'],
    extraWinDirs: env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'codex')] : [],
  })
}

export function detectCodexAuth(codexHome: string): CodexRuntimeStatus['authentication'] {
  const hasConfiguredToken = (content: string): boolean => {
    for (const rawLine of content.split(/\r?\n/)) {
      const stripped = rawLine.trim()
      if (!stripped || stripped.startsWith('#')) continue
      const match = /^experimental_bearer_token\s*=\s*(.+)$/.exec(stripped)
      if (!match) continue
      const value = unquoteTomlString(match[1]!.replace(/\s+#.*$/, '').trim())
      if (value) return true
    }
    return false
  }

  try {
    if (existsSync(join(codexHome, 'auth.json'))) return 'known-valid'
    try {
      const configPath = join(codexHome, 'config.toml')
      if (existsSync(configPath) && hasConfiguredToken(readFileSync(configPath, 'utf8'))) {
        return 'known-valid'
      }
    } catch { /* Ignore unreadable config.toml */ }
    return 'required'
  } catch {
    return 'unknown'
  }
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed) as string } catch { return trimmed.slice(1, -1) }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1)
  return trimmed
}

function parseTopLevelConfigToml(content: string): { model?: string; modelCatalogJson?: string } {
  let inSection = false
  let model: string | undefined
  let modelCatalogJson: string | undefined
  for (const rawLine of content.split(/\r?\n/)) {
    const stripped = rawLine.trim()
    if (!stripped || stripped.startsWith('#')) continue
    if (stripped.startsWith('[')) {
      inSection = true
      continue
    }
    if (inSection) continue
    const match = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(stripped)
    if (!match) continue
    const key = match[1]!
    const valueRaw = match[2]!.replace(/\s+#.*$/, '').trim()
    if (key === 'model') {
      const val = unquoteTomlString(valueRaw)
      if (val) model = val
    } else if (key === 'model_catalog_json') {
      const val = unquoteTomlString(valueRaw)
      if (val) modelCatalogJson = val
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(modelCatalogJson ? { modelCatalogJson } : {}),
  }
}

function parseCatalogModels(filePath: string): CodexModelOption[] {
  try {
    if (!existsSync(filePath)) return []
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { models?: unknown[] }
    if (!Array.isArray(parsed?.models)) return []
    const out: CodexModelOption[] = []
    const seen = new Set<string>()
    for (const raw of parsed.models) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      if (item.visibility === 'hide') continue
      const slug = typeof item.slug === 'string' && item.slug.trim() ? item.slug.trim()
        : typeof item.id === 'string' && item.id.trim() ? item.id.trim()
        : ''
      if (!slug || seen.has(slug)) continue
      seen.add(slug)
      const displayName = typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim() : undefined
      const description = typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined
      const defaultReasoningLevel = typeof item.default_reasoning_level === 'string' && item.default_reasoning_level.trim()
        ? item.default_reasoning_level.trim() : undefined
      const supportedReasoningLevels = Array.isArray(item.supported_reasoning_levels)
        ? item.supported_reasoning_levels
          .map(lvl => (lvl && typeof lvl === 'object' && typeof (lvl as Record<string, unknown>).effort === 'string')
            ? ((lvl as Record<string, unknown>).effort as string).trim()
            : typeof lvl === 'string' ? lvl.trim() : '')
          .filter(Boolean)
        : undefined
      out.push({
        slug,
        ...(displayName ? { displayName } : {}),
        ...(description ? { description } : {}),
        ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
        ...(supportedReasoningLevels?.length ? { supportedReasoningLevels } : {}),
      })
    }
    return out
  } catch {
    return []
  }
}

/** Reads `config.toml` and available model catalog JSON files inside `codexHome` without mutating disk. */
export function discoverCodexCatalog(codexHome: string): { defaultModel?: string; models: CodexModelOption[] } {
  let defaultModel: string | undefined
  let catalogOverride: string | undefined
  const configPath = join(codexHome, 'config.toml')
  try {
    if (existsSync(configPath)) {
      const parsed = parseTopLevelConfigToml(readFileSync(configPath, 'utf8'))
      defaultModel = parsed.model
      catalogOverride = parsed.modelCatalogJson
    }
  } catch { /* Ignore unreadable config.toml */ }

  const catalogFiles = [
    ...(catalogOverride ? [isAbsolute(catalogOverride) ? catalogOverride : resolve(codexHome, catalogOverride)] : []),
    join(codexHome, 'model_catalog.json'),
    join(codexHome, 'models_cache.json'),
  ]
  for (const filePath of catalogFiles) {
    const models = parseCatalogModels(filePath)
    if (models.length) {
      return { ...(defaultModel ? { defaultModel } : {}), models }
    }
  }
  return { ...(defaultModel ? { defaultModel } : {}), models: [] }
}

export async function discoverCodexRuntime(options: {
  env?: NodeJS.ProcessEnv
  stateDir: string
  homeDir?: string
  platform?: NodeJS.Platform
  execPath?: string
  signal?: AbortSignal
  execProbe?: CliExecProbe
}): Promise<CodexRuntimeStatus> {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const platform = options.platform ?? process.platform
  const codexHome = resolveCodexHome(env, homeDir)
  const authentication = detectCodexAuth(codexHome)
  const catalog = discoverCodexCatalog(codexHome)
  const checkedAt = new Date().toISOString()

  const runProbe = options.execProbe ?? defaultCliExecProbe()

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
        ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
        models: catalog.models,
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
      ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
      models: catalog.models,
      detail: `Explicit Codex binary override failed probe: ${overrideFailure}`,
      checkedAt,
    }
  }

  return {
    state: 'missing',
    source: 'none',
    authentication,
    codexHome,
    ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
    models: catalog.models,
    detail: 'No native codex CLI detected in PATH, default install directories, or env override.',
    checkedAt,
  }
}
