import { posix } from 'node:path'
import type { LocalAgentConfigInput, LocalAgentId } from '../../../../shared/types.js'
import type { LocalAgentRuntimeDeps, LocalAgentSavedConfig } from '../types.js'

const DEFAULT_SAVED_CONFIG: LocalAgentSavedConfig = {
  modelSource: 'cli',
  providerName: null,
  model: null,
  catalogModels: null,
  updatedAt: null,
}

function readConfigObject(deps: LocalAgentRuntimeDeps): Record<string, any> {
  const cfg = deps.readJson<Record<string, any>>(deps.paths.configFile)
  return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? { ...cfg } : {}
}

export function readLocalAgentConfig(deps: LocalAgentRuntimeDeps, id: LocalAgentId): LocalAgentSavedConfig {
  const cfg = readConfigObject(deps)
  const raw = cfg.localAgents?.[id]
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SAVED_CONFIG }
  }
  const modelSource = raw.modelSource === 'provider' || raw.authMode === 'provider' ? 'provider' : 'cli'
  const providerName =
    typeof raw.providerName === 'string' && raw.providerName.trim() ? raw.providerName.trim() : null
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null
  const catalogModels = Array.isArray(raw.catalogModels)
    ? [...new Set<string>(raw.catalogModels.map((m: unknown) => String(m ?? '').trim()).filter(Boolean))]
    : null
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : null
  return {
    modelSource,
    providerName,
    model,
    catalogModels: catalogModels?.length ? catalogModels : null,
    updatedAt,
  }
}

export function writeLocalAgentConfig(
  deps: LocalAgentRuntimeDeps,
  id: LocalAgentId,
  next: LocalAgentConfigInput & { updatedAt?: string | null },
): LocalAgentSavedConfig {
  const cfg = readConfigObject(deps)
  const catalogModels = Array.isArray(next.catalogModels)
    ? [...new Set(next.catalogModels.map((m) => String(m ?? '').trim()).filter(Boolean))]
    : null
  const modelSource = next.modelSource === 'provider' || next.authMode === 'provider' ? 'provider' : 'cli'
  const saved: LocalAgentSavedConfig = {
    modelSource,
    providerName: next.providerName?.trim() || null,
    model: next.model?.trim() || null,
    catalogModels: catalogModels?.length ? catalogModels : null,
    updatedAt: next.updatedAt ?? new Date().toISOString(),
  }
  const existingMap = cfg.localAgents && typeof cfg.localAgents === 'object' ? { ...cfg.localAgents } : {}
  existingMap[id] = saved
  cfg.localAgents = existingMap
  deps.mkdir(posix.dirname(deps.paths.configFile))
  deps.writeText(deps.paths.configFile, `${JSON.stringify(cfg, null, 2)}\n`)
  return saved
}
