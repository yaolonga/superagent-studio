/** Shared contracts for host and remote AgentHost disk/worktree usage reporting. */

export const STORAGE_USAGE_PROTOCOL_VERSION = 1
export const STORAGE_SHARED_PROJECT_ID = '__studio_shared__'
export const STORAGE_UNATTRIBUTED_PROJECT_ID = '__unattributed__'

export type StorageCategoryKind =
  | 'worktrees'
  | 'repos'
  | 'artifacts'
  | 'state'
  | 'runtime'
  | 'toolchain'

export type StorageWorktreeState = 'active' | 'clean' | 'dirty' | 'offline' | 'unknown'

export interface StorageDiskInfo {
  totalBytes: number
  freeBytes: number
}

export interface StorageWorktreeItem {
  id: string
  path: string
  name: string
  profileId?: string
  ticketId?: string
  branch?: string
  state: StorageWorktreeState
  /** Allocated/deduplicated bytes on disk when available; falls back to logical bytes. */
  bytes: number
  sourceBytes: number
  depsBytes: number
  buildBytes: number
  lastActivityAt?: string
  truncated?: boolean
}

export interface StorageCategoryItem {
  kind: StorageCategoryKind
  label: string
  bytes: number
  count: number
  hint: string
  worktrees?: StorageWorktreeItem[]
}

export interface StorageProjectSlice {
  profileId: string
  categories: StorageCategoryItem[]
}

export interface NodeStorageUsageSnapshot {
  version: 1
  scannedAt: string
  scanDurationMs: number
  stateDir: string
  disk?: StorageDiskInfo
  projects: StorageProjectSlice[]
  truncated?: boolean
  error?: string
}

export interface StorageLocationReport {
  id: string
  label: string
  kind: 'host' | 'remote'
  nodeId?: string
  online: boolean
  snapshotState: 'live' | 'cached' | 'unsupported' | 'unavailable'
  error?: string
  scannedAt: string | null
  scanDurationMs?: number
  stateDir?: string
  disk?: StorageDiskInfo
  projects: Array<StorageProjectSlice & { projectName: string }>
  truncated?: boolean
}

export interface StorageOverviewResponse {
  scannedAt: string | null
  scanning: boolean
  scanIntervalMinutes: number
  lowDiskThresholdBytes: number
  locations: StorageLocationReport[]
  projectNames: Record<string, string>
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.round(value)
}

function validCategoryKind(value: unknown): value is StorageCategoryKind {
  return value === 'worktrees' || value === 'repos' || value === 'artifacts'
    || value === 'state' || value === 'runtime' || value === 'toolchain'
}

function validWorktreeState(value: unknown): value is StorageWorktreeState {
  return value === 'active' || value === 'clean' || value === 'dirty'
    || value === 'offline' || value === 'unknown'
}

export function readStorageUsageCapability(value: unknown): { version: 1 } | undefined {
  if (!isRecord(value) || value.version !== STORAGE_USAGE_PROTOCOL_VERSION) return undefined
  return { version: STORAGE_USAGE_PROTOCOL_VERSION }
}

/** Validates an untrusted RPC reply from a remote AgentHost before caching or serving it. */
export function parseNodeStorageUsageSnapshot(value: unknown): NodeStorageUsageSnapshot | undefined {
  if (!isRecord(value) || value.version !== STORAGE_USAGE_PROTOCOL_VERSION) return undefined
  if (typeof value.scannedAt !== 'string' || !Number.isFinite(Date.parse(value.scannedAt))) return undefined
  const scanDurationMs = nonNegInt(value.scanDurationMs)
  if (scanDurationMs === undefined || typeof value.stateDir !== 'string' || !value.stateDir.trim()) return undefined
  if (!Array.isArray(value.projects) || value.projects.length > 64) return undefined

  let disk: StorageDiskInfo | undefined
  if (value.disk !== undefined) {
    if (!isRecord(value.disk)) return undefined
    const totalBytes = nonNegInt(value.disk.totalBytes)
    const freeBytes = nonNegInt(value.disk.freeBytes)
    if (totalBytes !== undefined && freeBytes !== undefined) {
      disk = { totalBytes, freeBytes }
    }
  }

  const projects: StorageProjectSlice[] = []
  for (const rawProj of value.projects) {
    if (!isRecord(rawProj) || typeof rawProj.profileId !== 'string' || !rawProj.profileId.trim()) return undefined
    if (!Array.isArray(rawProj.categories) || rawProj.categories.length > 16) return undefined
    const categories: StorageCategoryItem[] = []
    for (const rawCat of rawProj.categories) {
      if (!isRecord(rawCat) || !validCategoryKind(rawCat.kind)) return undefined
      const bytes = nonNegInt(rawCat.bytes)
      const count = nonNegInt(rawCat.count)
      if (bytes === undefined || count === undefined || typeof rawCat.label !== 'string') return undefined
      let worktrees: StorageWorktreeItem[] | undefined
      if (rawCat.worktrees !== undefined) {
        if (!Array.isArray(rawCat.worktrees) || rawCat.worktrees.length > 120) return undefined
        worktrees = []
        for (const rawWt of rawCat.worktrees) {
          if (!isRecord(rawWt) || typeof rawWt.id !== 'string' || typeof rawWt.path !== 'string'
            || typeof rawWt.name !== 'string' || !validWorktreeState(rawWt.state)) return undefined
          const wtBytes = nonNegInt(rawWt.bytes)
          const sourceBytes = nonNegInt(rawWt.sourceBytes)
          const depsBytes = nonNegInt(rawWt.depsBytes)
          const buildBytes = nonNegInt(rawWt.buildBytes)
          if (wtBytes === undefined || sourceBytes === undefined || depsBytes === undefined || buildBytes === undefined) {
            return undefined
          }
          worktrees.push({
            id: rawWt.id.slice(0, 64),
            path: rawWt.path.slice(0, 400),
            name: rawWt.name.slice(0, 120),
            ...(typeof rawWt.profileId === 'string' && rawWt.profileId ? { profileId: rawWt.profileId.slice(0, 128) } : {}),
            ...(typeof rawWt.ticketId === 'string' && rawWt.ticketId ? { ticketId: rawWt.ticketId.slice(0, 128) } : {}),
            ...(typeof rawWt.branch === 'string' && rawWt.branch ? { branch: rawWt.branch.slice(0, 120) } : {}),
            state: rawWt.state,
            bytes: wtBytes,
            sourceBytes,
            depsBytes,
            buildBytes,
            ...(typeof rawWt.lastActivityAt === 'string' && rawWt.lastActivityAt ? { lastActivityAt: rawWt.lastActivityAt.slice(0, 64) } : {}),
            ...(rawWt.truncated === true ? { truncated: true } : {}),
          })
        }
      }
      categories.push({
        kind: rawCat.kind,
        label: rawCat.label.slice(0, 64),
        bytes,
        count,
        hint: typeof rawCat.hint === 'string' ? rawCat.hint.slice(0, 160) : '',
        ...(worktrees ? { worktrees } : {}),
      })
    }
    projects.push({ profileId: rawProj.profileId.slice(0, 128), categories })
  }

  return {
    version: STORAGE_USAGE_PROTOCOL_VERSION,
    scannedAt: value.scannedAt,
    scanDurationMs,
    stateDir: value.stateDir.slice(0, 400),
    ...(disk ? { disk } : {}),
    projects,
    ...(value.truncated === true ? { truncated: true } : {}),
    ...(typeof value.error === 'string' && value.error ? { error: value.error.slice(0, 240) } : {}),
  }
}
