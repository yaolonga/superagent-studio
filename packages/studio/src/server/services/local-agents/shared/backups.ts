import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import type { LocalAgentBackupSummary, LocalAgentId } from '../../../../shared/types.js'
import type { LocalAgentRuntimeDeps, LocalAgentSavedConfig } from '../types.js'

const MAX_SWITCH_BACKUPS = 10
const VALID_BACKUP_ID_RE = /^[A-Za-z0-9._-]{1,80}$/

export interface StoredBackupManifest extends LocalAgentBackupSummary {
  authMode?: 'login' | 'provider'
  catalogModels?: string[] | null
}

function backupsRoot(deps: LocalAgentRuntimeDeps, agentId: LocalAgentId): string {
  return posix.join(deps.paths.agentsDir, agentId, 'backups')
}

function readTextIfPresent(deps: LocalAgentRuntimeDeps, filePath: string): string | null {
  if (!deps.exists(filePath)) return null
  if (deps.readText) {
    try {
      return deps.readText(filePath)
    } catch {
      return null
    }
  }
  const json = deps.readJson(filePath)
  return json !== undefined ? `${JSON.stringify(json, null, 2)}\n` : null
}

function makeBackupId(prefix: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `${stamp}-${prefix}-${randomBytes(3).toString('hex')}`
}

export function listAgentBackups(deps: LocalAgentRuntimeDeps, agentId: LocalAgentId): StoredBackupManifest[] {
  const root = backupsRoot(deps, agentId)
  if (!deps.exists(root)) return []
  const dirs = deps.listDirNames(root)
  const items: StoredBackupManifest[] = []
  for (const dir of dirs) {
    const manifestPath = posix.join(root, dir, 'manifest.json')
    const raw = deps.readJson<Record<string, unknown>>(manifestPath)
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !Array.isArray(raw.files)) continue
    const manifest = {
      ...raw,
      modelSource: raw.modelSource === 'provider' || raw.authMode === 'provider' ? 'provider' : 'cli',
    } as unknown as StoredBackupManifest
    items.push(manifest)
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function toPublicBackupSummaries(items: StoredBackupManifest[]): LocalAgentBackupSummary[] {
  return items.map(({ catalogModels: _ignored, authMode: _legacyAuthMode, ...summary }) => summary)
}

function collectFilesFromDir(
  deps: LocalAgentRuntimeDeps,
  dirPath: string,
  filenames: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of filenames) {
    const content = readTextIfPresent(deps, posix.join(dirPath, name))
    if (content !== null) out[name] = content
  }
  return out
}

function sameSnapshot(
  deps: LocalAgentRuntimeDeps,
  agentId: LocalAgentId,
  existing: StoredBackupManifest,
  candidateMeta: {
    modelSource?: 'cli' | 'provider'
    providerName: string | null
    model: string | null
  },
  candidateFiles: Record<string, string>,
): boolean {
  if (
    existing.modelSource !== (candidateMeta.modelSource ?? 'cli') ||
    existing.providerName !== candidateMeta.providerName ||
    existing.model !== candidateMeta.model
  ) {
    return false
  }
  const names = Object.keys(candidateFiles).sort()
  if (names.length !== existing.files.length) return false
  const sortedExisting = [...existing.files].sort()
  if (!names.every((n, idx) => n === sortedExisting[idx])) return false
  const filesDir = posix.join(backupsRoot(deps, agentId), existing.id, 'files')
  return names.every((name) => readTextIfPresent(deps, posix.join(filesDir, name)) === candidateFiles[name])
}

export async function captureAgentBackup(
  deps: LocalAgentRuntimeDeps,
  agentId: LocalAgentId,
  params: {
    origin: 'system-baseline' | 'before-switch'
    label: string
    sourceDir: string
    filenames: readonly string[]
    savedConfig: Partial<Pick<LocalAgentSavedConfig, 'modelSource'>>
      & Pick<LocalAgentSavedConfig, 'providerName' | 'model' | 'catalogModels'>
    pinned?: boolean
    dedupeAgainstLatest?: boolean
  },
): Promise<StoredBackupManifest | null> {
  const files = collectFilesFromDir(deps, params.sourceDir, params.filenames)
  const fileNames = Object.keys(files)
  if (!fileNames.length) return null

  const existing = listAgentBackups(deps, agentId)
  if (params.origin === 'system-baseline' && existing.some((item) => item.origin === 'system-baseline')) {
    return null
  }
  if (params.dedupeAgainstLatest !== false) {
    const latestSameOrigin = existing.find((item) => item.origin === params.origin)
    if (latestSameOrigin && sameSnapshot(deps, agentId, latestSameOrigin, params.savedConfig, files)) {
      return latestSameOrigin
    }
  }

  const root = backupsRoot(deps, agentId)
  deps.mkdir(root)
  deps.chmod?.(root, 0o700)

  const id = makeBackupId(params.origin === 'system-baseline' ? 'baseline' : 'switch')
  const entryDir = posix.join(root, id)
  const filesDir = posix.join(entryDir, 'files')
  deps.mkdir(entryDir)
  deps.chmod?.(entryDir, 0o700)
  deps.mkdir(filesDir)
  deps.chmod?.(filesDir, 0o700)

  for (const [name, content] of Object.entries(files)) {
    deps.writeText(posix.join(filesDir, name), content, 0o600)
  }

  const manifest: StoredBackupManifest = {
    id,
    createdAt: new Date().toISOString(),
    origin: params.origin,
    label: params.label,
    modelSource: params.savedConfig.modelSource ?? 'cli',
    providerName: params.savedConfig.providerName,
    model: params.savedConfig.model,
    catalogModels: params.savedConfig.catalogModels ?? null,
    files: fileNames,
    configHome: params.sourceDir,
    pinned: Boolean(params.pinned ?? params.origin === 'system-baseline'),
  }
  deps.writeText(posix.join(entryDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 0o600)

  // Keep only the newest MAX_SWITCH_BACKUPS unpinned snapshots.
  const unpinned = listAgentBackups(deps, agentId).filter((item) => !item.pinned)
  if (unpinned.length > MAX_SWITCH_BACKUPS) {
    for (const stale of unpinned.slice(MAX_SWITCH_BACKUPS)) {
      await deps.removeTree(posix.join(root, stale.id)).catch(() => {})
    }
  }
  return manifest
}

export function loadAgentBackup(
  deps: LocalAgentRuntimeDeps,
  agentId: LocalAgentId,
  backupId: string,
): { manifest: StoredBackupManifest; files: Record<string, string> } {
  const cleanId = backupId.trim()
  if (!VALID_BACKUP_ID_RE.test(cleanId)) {
    throw new Error(`非法的备份标识：${backupId}`)
  }
  const entryDir = posix.join(backupsRoot(deps, agentId), cleanId)
  const manifestPath = posix.join(entryDir, 'manifest.json')
  if (!deps.exists(manifestPath)) {
    throw new Error(`找不到配置备份：${cleanId}`)
  }
  const raw = deps.readJson<Record<string, unknown>>(manifestPath)
  if (!raw || !Array.isArray(raw.files)) {
    throw new Error(`配置备份元数据损坏：${cleanId}`)
  }
  const manifest = {
    ...raw,
    modelSource: raw.modelSource === 'provider' || raw.authMode === 'provider' ? 'provider' : 'cli',
  } as unknown as StoredBackupManifest
  const filesDir = posix.join(entryDir, 'files')
  const files: Record<string, string> = {}
  for (const name of manifest.files) {
    const safeName = posix.basename(String(name))
    const content = readTextIfPresent(deps, posix.join(filesDir, safeName))
    if (content !== null) {
      files[safeName] = content
    }
  }
  return { manifest, files }
}
