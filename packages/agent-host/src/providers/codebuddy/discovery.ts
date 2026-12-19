/** Read-only discovery helpers for CodeBuddy local configuration and ACP session metadata. */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { RemoteModelOption } from '@superagent-studio/contracts/remote-protocol'
import type { AcpSessionMetadata } from '../acp/catalog.ts'
import { portableModel } from '@superagent-studio/contracts/agent-defaults'

export const CODEBUDDY_ENV_HOME = 'DSH_SUPERAGENT_CODEBUDDY_HOME'
export const CODEBUDDY_NATIVE_ENV_HOME = 'CODEBUDDY_CONFIG_DIR'

const MAX_CODEBUDDY_MODELS = 500

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function cleanText(value: unknown, max = 200): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) return undefined
  return trimmed
}

function safeModelSlug(value: unknown): string | undefined {
  const cleaned = cleanText(value, 200)
  return cleaned ? portableModel.safeParse(cleaned).data : undefined
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Resolves the effective CodeBuddy config directory without creating files on disk. */
export function resolveCodeBuddyHome(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string {
  const managed = env[CODEBUDDY_ENV_HOME]?.trim()
  if (managed && isAbsolute(managed)) return managed
  const configured = env[CODEBUDDY_NATIVE_ENV_HOME]?.trim()
  if (configured && isAbsolute(configured)) return configured
  return join(homeDir, '.codebuddy')
}

/** Merges model option lists by `slug`, preferring richer display/description fields when present. */
export function mergeCodeBuddyModels(
  primary: readonly RemoteModelOption[] = [],
  secondary: readonly RemoteModelOption[] = [],
): RemoteModelOption[] {
  const merged = new Map<string, RemoteModelOption>()
  for (const list of [primary, secondary]) {
    for (const item of list) {
      if (merged.size >= MAX_CODEBUDDY_MODELS && !merged.has(item.slug)) break
      const existing = merged.get(item.slug)
      if (!existing) {
        merged.set(item.slug, item)
        continue
      }
      const displayName = existing.displayName ?? item.displayName
      const description = existing.description ?? item.description
      merged.set(item.slug, {
        slug: existing.slug,
        ...(displayName ? { displayName } : {}),
        ...(description ? { description } : {}),
      })
    }
  }
  return [...merged.values()]
}

/** Reads `settings.json` and `models.json` from the active CodeBuddy config directory. */
export function readCodeBuddyLocalFallback(options: {
  env?: NodeJS.ProcessEnv
  homeDir?: string
}): { homeDir: string; metadata: AcpSessionMetadata } {
  const env = options.env ?? process.env
  const homeDir = resolveCodeBuddyHome(env, options.homeDir ?? homedir())
  const settings = readJsonRecord(join(homeDir, 'settings.json'))
  const modelsJson = readJsonRecord(join(homeDir, 'models.json'))

  const defaultModel = safeModelSlug(settings?.model)
  const collected: RemoteModelOption[] = []
  const seen = new Set<string>()
  const push = (slugRaw: unknown, nameRaw?: unknown, vendorRaw?: unknown) => {
    if (collected.length >= MAX_CODEBUDDY_MODELS) return
    const slug = safeModelSlug(slugRaw)
    if (!slug || seen.has(slug)) return
    seen.add(slug)
    const displayName = cleanText(nameRaw, 160)
    const vendor = cleanText(vendorRaw, 80)
    collected.push({
      slug,
      ...(displayName && displayName !== slug ? { displayName } : {}),
      ...(vendor ? { description: vendor } : {}),
    })
  }

  if (Array.isArray(modelsJson?.models)) {
    for (const entry of modelsJson.models.slice(0, MAX_CODEBUDDY_MODELS)) {
      if (typeof entry === 'string') {
        push(entry)
      } else if (isRecord(entry)) {
        push(entry.id ?? entry.modelId ?? entry.slug, entry.name ?? entry.displayName, entry.vendor)
      }
    }
  }
  if (Array.isArray(modelsJson?.availableModels)) {
    for (const entry of modelsJson.availableModels.slice(0, MAX_CODEBUDDY_MODELS)) {
      if (typeof entry === 'string') {
        push(entry)
      } else if (isRecord(entry)) {
        push(entry.modelId ?? entry.id ?? entry.value ?? entry.slug, entry.name ?? entry.displayName, entry.description)
      }
    }
  }

  const models = defaultModel && !seen.has(defaultModel)
    ? [{ slug: defaultModel, displayName: defaultModel }, ...collected].slice(0, MAX_CODEBUDDY_MODELS)
    : collected

  return {
    homeDir,
    metadata: {
      ...(defaultModel ? { defaultModel } : {}),
      ...(models.length ? { models } : {}),
    },
  }
}

/** Extracts model options and default model from CodeBuddy ACP `session/new` responses. */
export function codeBuddySessionMetadata(result: unknown): AcpSessionMetadata {
  if (!isRecord(result)) return {}
  const state = isRecord(result.models) ? result.models : undefined
  const models: RemoteModelOption[] = []
  const seen = new Set<string>()
  const push = (slugRaw: unknown, nameRaw?: unknown, descRaw?: unknown) => {
    if (models.length >= MAX_CODEBUDDY_MODELS) return
    const slug = safeModelSlug(slugRaw)
    if (!slug || seen.has(slug)) return
    seen.add(slug)
    const displayName = cleanText(nameRaw, 160)
    const description = cleanText(descRaw, 500)
    models.push({
      slug,
      ...(displayName && displayName !== slug ? { displayName } : {}),
      ...(description ? { description } : {}),
    })
  }

  if (Array.isArray(state?.availableModels)) {
    for (const entry of state.availableModels.slice(0, MAX_CODEBUDDY_MODELS)) {
      if (typeof entry === 'string') {
        push(entry)
      } else if (isRecord(entry)) {
        push(entry.modelId ?? entry.id ?? entry.value ?? entry.slug, entry.name ?? entry.displayName, entry.description)
      }
    }
  }

  const defaultModel = safeModelSlug(state?.currentModelId)
  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({ slug: defaultModel })
  }
  return {
    ...(models.length ? { models } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  }
}
