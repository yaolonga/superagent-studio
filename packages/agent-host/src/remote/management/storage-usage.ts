/** Read-only disk and worktree space scanner for one AgentHost state directory. */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { lstat, readdir, statfs } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'
import {
  STORAGE_UNATTRIBUTED_PROJECT_ID,
  STORAGE_USAGE_PROTOCOL_VERSION,
  type NodeStorageUsageSnapshot,
  type StorageCategoryItem,
  type StorageDiskInfo,
  type StorageProjectSlice,
  type StorageWorktreeItem,
  type StorageWorktreeState,
} from '@superagent-studio/contracts/storage-usage'
import { listAgentHostWorkspaces, type AgentHostWorkspace } from './workspaces.ts'

const DEPS_DIRS = new Set(['node_modules', '.venv', 'venv', '.pnpm-store', '.yarn', 'vendor'])
const BUILD_DIRS = new Set(['dist', 'build', '.next', '.nuxt', '.turbo', '.output', 'out', 'target', 'coverage'])
const MAX_FILES_TOTAL = 200_000
const SCAN_BUDGET_MS = 20_000
const MAX_WORKTREES_PER_PROJECT = 60

type Bucket = 'source' | 'deps' | 'build'

interface ScanState {
  seenInodes: Set<string>
  filesVisited: number
  deadline: number
  truncated: boolean
}

function classifyDir(name: string, current: Bucket): Bucket {
  if (current === 'deps') return 'deps'
  if (DEPS_DIRS.has(name)) return 'deps'
  if (BUILD_DIRS.has(name)) return 'build'
  return current
}

function fileBytes(stat: { size: bigint | number; blocks?: bigint | number }): number {
  const size = Number(stat.size)
  if (process.platform !== 'win32' && stat.blocks !== undefined) {
    const blocks = Number(stat.blocks)
    if (Number.isFinite(blocks) && blocks >= 0) {
      return Math.min(size, blocks * 512)
    }
  }
  return Number.isFinite(size) && size > 0 ? size : 0
}

async function scanTree(
  root: string,
  state: ScanState,
  initialBucket: Bucket = 'source',
): Promise<{ sourceBytes: number; depsBytes: number; buildBytes: number; truncated: boolean }> {
  let sourceBytes = 0
  let depsBytes = 0
  let buildBytes = 0
  let truncated = false
  if (!existsSync(root)) return { sourceBytes, depsBytes, buildBytes, truncated }

  const stack: Array<{ dir: string; bucket: Bucket }> = [{ dir: root, bucket: initialBucket }]
  while (stack.length) {
    if (Date.now() > state.deadline || state.filesVisited >= MAX_FILES_TOTAL) {
      state.truncated = true
      truncated = true
      break
    }
    const current = stack.pop()!
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (Date.now() > state.deadline || state.filesVisited >= MAX_FILES_TOTAL) {
        state.truncated = true
        truncated = true
        break
      }
      const fullPath = join(current.dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, bucket: classifyDir(entry.name, current.bucket) })
        continue
      }
      if (!entry.isFile()) continue
      state.filesVisited++
      try {
        const info = await lstat(fullPath, { bigint: true })
        if (info.isSymbolicLink() || !info.isFile()) continue
        if (info.ino > 0n) {
          const key = `${info.dev}:${info.ino}`
          if (state.seenInodes.has(key)) continue
          state.seenInodes.add(key)
        }
        const bytes = fileBytes(info)
        if (current.bucket === 'deps') depsBytes += bytes
        else if (current.bucket === 'build') buildBytes += bytes
        else sourceBytes += bytes
      } catch {
        continue
      }
    }
  }
  return { sourceBytes, depsBytes, buildBytes, truncated }
}

async function readDiskInfo(dir: string): Promise<StorageDiskInfo | undefined> {
  try {
    const info = await statfs(dir)
    const blockSize = Number(info.bsize)
    const totalBytes = Math.round(Number(info.blocks) * blockSize)
    const freeBytes = Math.round(Number(info.bavail) * blockSize)
    if (Number.isFinite(totalBytes) && totalBytes > 0 && Number.isFinite(freeBytes) && freeBytes >= 0) {
      return { totalBytes, freeBytes }
    }
  } catch {
    /* ignore unsupported filesystems */
  }
  return undefined
}

function worktreeStateOf(ws: AgentHostWorkspace): StorageWorktreeState {
  if (ws.ownedWork === 'active' || ws.state === 'starting' || ws.state === 'running' || ws.state === 'stopping') {
    return 'active'
  }
  if (ws.git?.kind === 'dirty') return 'dirty'
  const ended = ws.ownership === 'ledger'
    && (ws.state === 'terminal' || (ws.state === 'idle' && ws.ownedWork === 'confirmed-stopped'))
  if (ended && (ws.git?.kind === 'clean' || ws.git?.kind === 'not-git')) return 'clean'
  return 'unknown'
}

function formatRatioHint(deps: number, build: number, total: number): string {
  if (total <= 0) return '空目录'
  const depsPct = Math.round((deps / total) * 100)
  const buildPct = Math.round((build / total) * 100)
  if (depsPct >= 20 && buildPct >= 10) return `依赖约 ${depsPct}% · 产物约 ${buildPct}%`
  if (depsPct >= 20) return `node_modules 等依赖约 ${depsPct}%`
  if (buildPct >= 15) return `构建产物约 ${buildPct}%`
  return '以仓库源码为主'
}

function flatFileBytes(dir: string): number {
  let total = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      if (entry.name.endsWith('.sqlite') || entry.name.endsWith('.sqlite-wal') || entry.name.endsWith('.sqlite-shm') || entry.name.endsWith('.log') || entry.name.endsWith('.json')) {
        try { total += statSync(join(dir, entry.name)).size } catch { /* ignore */ }
      }
    }
  } catch {
    /* ignore */
  }
  return total
}

function ensureProjectBucket(map: Map<string, StorageProjectSlice>, profileId: string): StorageProjectSlice {
  let slice = map.get(profileId)
  if (!slice) {
    slice = { profileId, categories: [] }
    map.set(profileId, slice)
  }
  return slice
}

/** Scans AgentHost state directories (worktrees, repos, inbound artifacts, sqlite/logs) without mutating anything. */
export async function scanAgentHostStorageUsage(inputStateDir: string): Promise<NodeStorageUsageSnapshot> {
  const startedAt = Date.now()
  const stateDir = resolve(inputStateDir)
  const state: ScanState = {
    seenInodes: new Set(),
    filesVisited: 0,
    deadline: startedAt + SCAN_BUDGET_MS,
    truncated: false,
  }

  const [disk, inventory] = await Promise.all([
    readDiskInfo(stateDir),
    listAgentHostWorkspaces(stateDir).catch(() => ({ stateDir, ledgerAvailable: false, truncated: false, workspaces: [] as AgentHostWorkspace[] })),
  ])

  const projects = new Map<string, StorageProjectSlice>()
  const namespaceToProfile = new Map<string, string>()
  const worktreesByProject = new Map<string, StorageWorktreeItem[]>()

  for (const ws of inventory.workspaces) {
    if (ws.controllerId && ws.profileId) {
      const ns = canonicalDigest([ws.controllerId, ws.profileId]).slice(0, 32)
      namespaceToProfile.set(ns, ws.profileId)
    }
    if (!ws.exists) continue
    const profileId = ws.profileId || STORAGE_UNATTRIBUTED_PROJECT_ID
    const scanned = await scanTree(ws.directory, state, 'source')
    const total = scanned.sourceBytes + scanned.depsBytes + scanned.buildBytes
    const item: StorageWorktreeItem = {
      id: ws.id || createHash('sha256').update(ws.directory).digest('hex').slice(0, 20),
      path: ws.directory.slice(0, 400),
      name: ws.git?.branch || basename(ws.directory),
      ...(ws.profileId ? { profileId: ws.profileId } : {}),
      ...(ws.ticketId ? { ticketId: ws.ticketId } : {}),
      ...(ws.git?.branch ? { branch: ws.git.branch } : {}),
      state: worktreeStateOf(ws),
      bytes: total,
      sourceBytes: scanned.sourceBytes,
      depsBytes: scanned.depsBytes,
      buildBytes: scanned.buildBytes,
      ...(ws.lastActivityAt ? { lastActivityAt: ws.lastActivityAt } : {}),
      ...(scanned.truncated ? { truncated: true } : {}),
    }
    const list = worktreesByProject.get(profileId) ?? []
    list.push(item)
    worktreesByProject.set(profileId, list)
  }

  for (const [profileId, list] of worktreesByProject.entries()) {
    list.sort((a, b) => b.bytes - a.bytes)
    const totalBytes = list.reduce((sum, item) => sum + item.bytes, 0)
    const totalDeps = list.reduce((sum, item) => sum + item.depsBytes, 0)
    const totalBuild = list.reduce((sum, item) => sum + item.buildBytes, 0)
    const kept = list.slice(0, MAX_WORKTREES_PER_PROJECT)
    if (list.length > MAX_WORKTREES_PER_PROJECT) state.truncated = true
    ensureProjectBucket(projects, profileId).categories.push({
      kind: 'worktrees',
      label: 'Worktree 工作树',
      bytes: totalBytes,
      count: list.length,
      hint: formatRatioHint(totalDeps, totalBuild, totalBytes),
      worktrees: kept,
    })
  }

  // Scan repos-by-owner/<namespace> once per namespace, attributed back to profileId when known.
  const reposRoot = join(stateDir, 'repos-by-owner')
  if (existsSync(reposRoot)) {
    const repoTotals = new Map<string, { bytes: number; count: number }>()
    let namespaces: string[] = []
    try { namespaces = readdirSync(reposRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) } catch { /* ignore */ }
    for (const ns of namespaces) {
      const profileId = namespaceToProfile.get(ns) ?? STORAGE_UNATTRIBUTED_PROJECT_ID
      const nsDir = join(reposRoot, ns)
      let repoDirs: string[] = []
      try { repoDirs = readdirSync(nsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(nsDir, e.name)) } catch { /* ignore */ }
      if (!repoDirs.length) continue
      let nsBytes = 0
      for (const repoDir of repoDirs) {
        const res = await scanTree(repoDir, state, 'source')
        nsBytes += res.sourceBytes + res.depsBytes + res.buildBytes
      }
      const prev = repoTotals.get(profileId) ?? { bytes: 0, count: 0 }
      repoTotals.set(profileId, { bytes: prev.bytes + nsBytes, count: prev.count + repoDirs.length })
    }
    for (const [profileId, info] of repoTotals.entries()) {
      ensureProjectBucket(projects, profileId).categories.push({
        kind: 'repos',
        label: '基础仓库镜像',
        bytes: info.bytes,
        count: info.count,
        hint: 'repos-by-owner 共享对象池，不重复计入 Worktree',
      })
    }
  }

  // Scan inbound artifacts cache.
  const artifactsDir = join(stateDir, 'inbound-artifacts')
  if (existsSync(artifactsDir)) {
    const res = await scanTree(artifactsDir, state, 'source')
    const bytes = res.sourceBytes + res.depsBytes + res.buildBytes
    if (bytes > 0) {
      let count = 0
      try { count = readdirSync(artifactsDir).length } catch { /* ignore */ }
      ensureProjectBucket(projects, STORAGE_UNATTRIBUTED_PROJECT_ID).categories.push({
        kind: 'artifacts',
        label: '入站附件缓存',
        bytes,
        count,
        hint: 'inbound-artifacts/',
      })
    }
  }

  // State DB & logs under stateDir.
  const stateBytes = flatFileBytes(stateDir)
  if (stateBytes > 0) {
    ensureProjectBucket(projects, STORAGE_UNATTRIBUTED_PROJECT_ID).categories.push({
      kind: 'state',
      label: '节点账本与日志',
      bytes: stateBytes,
      count: 1,
      hint: 'agent-host.sqlite / 日志',
    })
  }

  return {
    version: STORAGE_USAGE_PROTOCOL_VERSION,
    scannedAt: new Date().toISOString(),
    scanDurationMs: Math.max(0, Date.now() - startedAt),
    stateDir,
    ...(disk ? { disk } : {}),
    projects: [...projects.values()],
    ...(state.truncated ? { truncated: true } : {}),
  }
}
