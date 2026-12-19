/** Installed ACP CLI discovery and bounded session metadata inspection without prompting a model. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { isExecutableFile, resolveCliCandidates, type CliCandidate } from '../shared/cli-candidates.ts'
import { mergeCodeBuddyModels, readCodeBuddyLocalFallback } from '../codebuddy/discovery.ts'
import { portableModel } from '@superagent-studio/contracts/agent-defaults'
import { defaultCliExecProbe, type CliExecProbe, type ProviderRuntimeStatus } from '../shared/discovery.ts'
import type { AcpCliProvider, AcpSessionMetadata } from './catalog.ts'
import { probeAcpSessionMetadata } from './session-discovery.ts'

export interface AcpRuntimeDiscoveryOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly stateDir: string
  readonly homeDir?: string
  readonly platform?: NodeJS.Platform
  readonly execPath?: string
  readonly execProbe?: CliExecProbe
  readonly signal?: AbortSignal
  readonly metadataProbe?: typeof probeAcpSessionMetadata
}

const envKey = (id: string): string => id.replace(/[^a-z0-9]/gi, '_').toUpperCase()

function candidates(provider: AcpCliProvider, options: AcpRuntimeDiscoveryOptions): CliCandidate[] {
  const platform = options.platform ?? process.platform
  const override = (options.env ?? process.env)[`DSH_SUPERAGENT_${envKey(provider.id)}_BIN`]?.trim()
  if (override) {
    if (!isAbsolute(override) || (platform === 'win32' && !/\.(exe|cmd)$/i.test(override))) return []
    return isExecutableFile(override, platform) ? [{ path: override, source: 'env-override' }] : []
  }
  if (provider.explicitPathOnly) return []
  const names = [provider.binary, ...(provider.aliases ?? [])]
  const winNames = names.flatMap(name => [`${name}.exe`, `${name}.cmd`])
  return resolveCliCandidates({
    ...options,
    envBinKeys: [],
    binNamesWin32: winNames,
    binNamesPosix: names,
    platform,
  }).map(entry => ({ ...entry, path: resolve(entry.path) }))
}

/** A version alone does not confirm the installed CLI accepts the required startup flag. */
class MissingAcpFlag extends Error {
  constructor(readonly version: string) { super('CLI --help did not list --acp') }
}

/** Only trust metadata for the actual npm entry point to which this executable resolves. */
function installedNpmVersion(provider: AcpCliProvider, binary: string, platform: NodeJS.Platform): string | undefined {
  const npm = provider.npmBin
  if (!npm) return
  try {
    let directory: string
    if (platform === 'win32') {
      if (!binary.toLowerCase().endsWith('.cmd') || statSync(binary).size > 16_384) return
      const shim = readFileSync(binary, 'utf8').replaceAll('\\', '/').trimEnd()
      const prefix = ['node_modules', '..'].find(dir => shim.endsWith(`"%dp0%/${dir}/${npm.package}/${npm.entry}" %*`))
      if (!prefix) return
      directory = resolve(dirname(binary), prefix, npm.package)
      if (!statSync(join(directory, npm.entry)).isFile()) return
    } else {
      const target = realpathSync(binary)
      if (!target.endsWith(sep + join('node_modules', npm.package, npm.entry))) return
      directory = target.slice(0, -npm.entry.length)
    }
    const file = join(directory, 'package.json')
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 128 * 1024) return
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    if (manifest.name === npm.package && manifest.bin?.[provider.binary] === npm.entry && typeof manifest.version === 'string'
      && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(manifest.version) && manifest.version.length <= 160) return manifest.version
  } catch { /* Nonstandard installations still get the normal version probe. */ }
}

/** Only run documented read-only probes. Empty argv may start an interactive session. */
export async function probeAcpBinary(provider: AcpCliProvider, binary: string, signal?: AbortSignal,
  probe?: CliExecProbe, platform = process.platform): Promise<string | undefined> {
  signal?.throwIfAborted()
  if (!isExecutableFile(binary, platform)) throw new Error('CLI executable is unavailable')
  if (!provider.versionArgs?.length) return undefined
  const run = probe ?? defaultCliExecProbe({ ...process.env, ...provider.env }, provider.probeTimeoutMs)
  const version = installedNpmVersion(provider, binary, platform)
    ?? (await run(binary, [...provider.versionArgs], signal)).stdout.trim().split(/\r?\n/)[0]?.trim().slice(0, 160)
  if (!version) throw new Error('CLI version probe returned no output')
  if (provider.verifyAcpFlag) {
    signal?.throwIfAborted()
    const help = await run(binary, ['--help'], signal)
    if (!/(?:^|[\s,])--acp(?=[\s=,]|$)/.test(help.stdout)) throw new MissingAcpFlag(version)
  }
  return version
}

const DEFAULT_GEMINI_MODELS = [
  { slug: 'auto-gemini-3', displayName: 'Auto (Gemini 3)' },
  { slug: 'auto-gemini-2.5', displayName: 'Auto (Gemini 2.5)' },
  { slug: 'gemini-3.1-pro-preview', displayName: 'gemini-3.1-pro-preview' },
  { slug: 'gemini-3-flash-preview', displayName: 'gemini-3-flash-preview' },
  { slug: 'gemini-2.5-pro', displayName: 'gemini-2.5-pro' },
  { slug: 'gemini-2.5-flash', displayName: 'gemini-2.5-flash' },
  { slug: 'gemini-2.5-flash-lite', displayName: 'gemini-2.5-flash-lite' },
] as const

const METADATA_CACHE_TTL_MS = 5 * 60_000
const FAST_METADATA_WAIT_MS = 1500
const metadataCache = new Map<string, { expiresAt: number; metadata?: AcpSessionMetadata }>()
const inFlightMetadata = new Map<string, Promise<AcpSessionMetadata | undefined>>()
const metadataQueue: Array<() => void> = []
let availableProbes = 2

// A directory refresh can discover many installed CLIs at once. Transfer the slot directly to the next waiter.
async function probeInSlot(provider: AcpCliProvider, binary: string, options: AcpRuntimeDiscoveryOptions) {
  if (availableProbes) availableProbes--
  else await new Promise<void>(resolve => metadataQueue.push(resolve))
  try {
    options.signal?.throwIfAborted()
    return await (options.metadataProbe ?? probeAcpSessionMetadata)(provider, binary, { env: options.env, signal: options.signal })
  } finally {
    const next = metadataQueue.shift()
    if (next) next()
    else availableProbes++
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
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

export function readGeminiLocalFallback(options: Pick<AcpRuntimeDiscoveryOptions, 'env' | 'homeDir'>): {
  metadata: AcpSessionMetadata
  authentication: ProviderRuntimeStatus['authentication']
} {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const geminiHome = join(env.DSH_SUPERAGENT_GEMINI_HOME?.trim() || env.GEMINI_CLI_HOME?.trim() || home, '.gemini')
  const settings = readJsonObject(join(geminiHome, 'settings.json'))
  const modelRecord = settings?.model && typeof settings.model === 'object' && !Array.isArray(settings.model)
    ? settings.model as Record<string, unknown>
    : undefined
  const rawModel = typeof modelRecord?.name === 'string' ? modelRecord.name.trim() : ''
  const defaultModel = rawModel ? portableModel.safeParse(rawModel).data : undefined
  const models = [
    ...(defaultModel && !DEFAULT_GEMINI_MODELS.some(entry => entry.slug === defaultModel)
      ? [{ slug: defaultModel, displayName: defaultModel }]
      : []),
    ...DEFAULT_GEMINI_MODELS,
  ]
  const security = settings?.security && typeof settings.security === 'object' && !Array.isArray(settings.security)
    ? settings.security as Record<string, unknown>
    : undefined
  const auth = security?.auth && typeof security.auth === 'object' && !Array.isArray(security.auth)
    ? security.auth as Record<string, unknown>
    : undefined
  const selectedType = typeof auth?.selectedType === 'string' ? auth.selectedType : undefined
  let dotEnvHasKey = false
  try {
    const dotEnvPath = join(geminiHome, '.env')
    if (existsSync(dotEnvPath)) {
      dotEnvHasKey = /^\s*(?:GEMINI_API_KEY|GOOGLE_API_KEY)\s*=\s*\S+/m.test(readFileSync(dotEnvPath, 'utf8'))
    }
  } catch { /* ignore unreadable .env */ }
  const hasApiKey = Boolean(env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || dotEnvHasKey)
  const hasOauth = existsSync(join(geminiHome, 'oauth_creds.json')) || existsSync(join(geminiHome, 'google_accounts.json'))
  const authentication: ProviderRuntimeStatus['authentication'] = hasApiKey || hasOauth
    ? 'known-valid'
    : selectedType === 'gemini-api-key' || selectedType === 'vertex-ai'
      ? 'required'
      : 'unknown'
  return {
    metadata: { ...(defaultModel ? { defaultModel } : {}), models },
    authentication,
  }
}

async function resolveSessionMetadata(
  provider: AcpCliProvider,
  binary: string,
  version: string | undefined,
  options: AcpRuntimeDiscoveryOptions,
): Promise<AcpSessionMetadata | undefined> {
  const env = options.env ?? process.env
  // Isolate account and runtime settings without retaining their values in cache keys.
  const key = createHash('sha256').update(JSON.stringify([provider.id, provider.args, binary, version,
    options.homeDir ?? homedir(), options.stateDir, Object.keys(env).sort().map(name => [name, env[name]])])).digest('hex')
  const cached = metadataCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.metadata
  let pending = inFlightMetadata.get(key)
  if (!pending) {
    pending = probeInSlot(provider, binary, options)
      .catch(() => undefined)
      .then(result => {
        if (!options.signal?.aborted) {
          const now = Date.now()
          for (const [id, item] of metadataCache) if (item.expiresAt <= now) metadataCache.delete(id)
          if (metadataCache.size >= 128) metadataCache.delete(metadataCache.keys().next().value!)
          const ttl = result?.models?.length || result?.defaultModel || result?.configuration ? METADATA_CACHE_TTL_MS : 15_000
          metadataCache.set(key, { expiresAt: now + ttl, metadata: result })
        }
        return result
      })
      .finally(() => { inFlightMetadata.delete(key) })
    inFlightMetadata.set(key, pending)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), FAST_METADATA_WAIT_MS)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function mergeSessionMetadata(
  providerId: string,
  base: AcpSessionMetadata,
  live: AcpSessionMetadata,
): AcpSessionMetadata {
  if (providerId !== 'codebuddy') return { ...base, ...live }
  const models = mergeCodeBuddyModels(base.models, live.models)
  const defaultModel = live.defaultModel ?? base.defaultModel
  return {
    ...base,
    ...live,
    ...(defaultModel ? { defaultModel } : {}),
    ...(models.length ? { models } : {}),
  }
}

/** Discovers one registered CLI without starting an agent turn. */
export async function discoverAcpRuntime(provider: AcpCliProvider, options: AcpRuntimeDiscoveryOptions): Promise<ProviderRuntimeStatus> {
  const checkedAt = new Date().toISOString()
  let authentication: ProviderRuntimeStatus['authentication'] = 'unknown'
  const found = candidates(provider, options)
  if (!found.length) return { state: 'missing', source: 'none', authentication, checkedAt }
  const env = provider.env ? { ...(options.env ?? process.env), ...provider.env } : options.env
  const probe = options.execProbe ?? defaultCliExecProbe(env, provider.probeTimeoutMs)
  let unsupported: ProviderRuntimeStatus | undefined
  for (const candidate of found) {
    try {
      const version = await probeAcpBinary(provider, candidate.path, options.signal, probe, options.platform)
      const localFallback = provider.id === 'gemini'
        ? readGeminiLocalFallback(options)
        : provider.id === 'codebuddy'
          ? readCodeBuddyLocalFallback(options)
          : undefined
      if (localFallback && 'authentication' in localFallback) authentication = localFallback.authentication
      const homeDir = localFallback && 'homeDir' in localFallback ? localFallback.homeDir : undefined
      let metadata: AcpSessionMetadata = {
        configuration: provider.executionConfiguration?.cliConfiguration,
        ...provider.sessionMetadata?.fallback,
        ...localFallback?.metadata,
      }
      if (provider.sessionMetadata && (options.metadataProbe || !options.execProbe)) {
        try {
          const live = await resolveSessionMetadata(provider, candidate.path, version, options)
          if (live) metadata = mergeSessionMetadata(provider.id, metadata, live)
        } catch { options.signal?.throwIfAborted() }
      }
      options.signal?.throwIfAborted()
      const { authentication: metadataAuth, ...metadataRest } = metadata
      return { state: 'available', binaryPath: candidate.path, source: candidate.source, authentication: metadataAuth ?? authentication,
        ...(version ? { binaryVersion: version } : {}), ...(homeDir ? { homeDir } : {}), ...metadataRest, checkedAt }
    } catch (error) {
      options.signal?.throwIfAborted()
      if (error instanceof MissingAcpFlag) unsupported ??= { state: 'misconfigured', authentication,
        binaryPath: candidate.path, source: candidate.source, binaryVersion: error.version, detail: error.message, checkedAt }
    }
  }
  return unsupported ?? { state: 'misconfigured', authentication, binaryPath: found[0]!.path, source: found[0]!.source,
    detail: 'CLI version check failed', checkedAt }
}

/** Resolves one installed ACP executable for AgentHost runtime construction. */
export function resolveAcpBinary(provider: AcpCliProvider, stateDir: string, options: Omit<AcpRuntimeDiscoveryOptions, 'stateDir'> = {}): string | undefined {
  return candidates(provider, { ...options, stateDir })[0]?.path
}
