/** Persistent snapshot store and aggregator for host (WSL) and remote AgentHost disk usage. */
import {
  STORAGE_SHARED_PROJECT_ID,
  STORAGE_UNATTRIBUTED_PROJECT_ID,
  parseNodeStorageUsageSnapshot,
  type NodeStorageUsageSnapshot,
  type StorageLocationReport,
  type StorageOverviewResponse,
} from '@superagent-studio/contracts/storage-usage'
import { readProject } from '../../infra/dsh-client.js'
import { PATHS } from '../../infra/exec.js'
import { IS_WIN_HOST, rtReadText, rtWriteTextAtomic } from '../../infra/runtime.js'
import type { ExecutionHub } from '../execution-hub/hub.js'
import { scanHostStorageUsage } from './host-scan.js'

const SNAPSHOT_FILE = `${PATHS.state}/storage-usage.json`
const SCAN_INTERVAL_MINUTES = 30
const LOW_DISK_THRESHOLD_BYTES = 10 * 1024 * 1024 * 1024

interface PersistedStorageState {
  version: 1
  scannedAt: string | null
  host: NodeStorageUsageSnapshot | null
  remotes: Record<string, { label: string; snapshot: NodeStorageUsageSnapshot }>
}

const EMPTY_STATE: PersistedStorageState = {
  version: 1,
  scannedAt: null,
  host: null,
  remotes: {},
}

let inFlight: Promise<StorageOverviewResponse> | null = null
let backgroundTimer: ReturnType<typeof setInterval> | null = null

function readState(): PersistedStorageState {
  try {
    const parsed = JSON.parse(rtReadText(SNAPSHOT_FILE)) as Partial<PersistedStorageState>
    if (parsed?.version !== 1) return { ...EMPTY_STATE, remotes: {} }
    const host = parsed.host ? parseNodeStorageUsageSnapshot(parsed.host) ?? null : null
    const remotes: PersistedStorageState['remotes'] = {}
    if (parsed.remotes && typeof parsed.remotes === 'object') {
      for (const [nodeId, entry] of Object.entries(parsed.remotes)) {
        if (!entry || typeof entry !== 'object') continue
        const snap = parseNodeStorageUsageSnapshot((entry as { snapshot?: unknown }).snapshot)
        const label = typeof (entry as { label?: unknown }).label === 'string' ? (entry as { label: string }).label : nodeId
        if (snap) remotes[nodeId] = { label, snapshot: snap }
      }
    }
    return {
      version: 1,
      scannedAt: typeof parsed.scannedAt === 'string' ? parsed.scannedAt : null,
      host,
      remotes,
    }
  } catch {
    return { ...EMPTY_STATE, remotes: {} }
  }
}

function writeState(state: PersistedStorageState): void {
  rtWriteTextAtomic(SNAPSHOT_FILE, `${JSON.stringify(state, null, 2)}\n`, 0o600)
}

function resolveProjectName(profileId: string): string {
  if (profileId === STORAGE_SHARED_PROJECT_ID) return '共享底座与随包'
  if (profileId === STORAGE_UNATTRIBUTED_PROJECT_ID) return '未归属（历史或外部）'
  try {
    return readProject(profileId).alias?.trim() || profileId
  } catch {
    return profileId
  }
}

function hostLabel(): string {
  return IS_WIN_HOST ? '主机 WSL' : '本机运行时'
}

export function getStorageOverview(hub: ExecutionHub): StorageOverviewResponse {
  const state = readState()
  const liveNodes = hub.listManagementNodes()
  const liveById = new Map(liveNodes.map(node => [node.nodeId, node]))
  const projectNames: Record<string, string> = {
    [STORAGE_SHARED_PROJECT_ID]: '共享底座与随包',
    [STORAGE_UNATTRIBUTED_PROJECT_ID]: '未归属（历史或外部）',
  }

  const decorateProjects = (snapshot: NodeStorageUsageSnapshot) =>
    snapshot.projects.map(proj => {
      const projectName = resolveProjectName(proj.profileId)
      projectNames[proj.profileId] = projectName
      return { ...proj, projectName }
    })

  const locations: StorageLocationReport[] = []
  locations.push({
    id: 'host',
    label: hostLabel(),
    kind: 'host',
    online: true,
    snapshotState: state.host ? 'live' : 'unavailable',
    scannedAt: state.host?.scannedAt ?? null,
    ...(state.host ? {
      scanDurationMs: state.host.scanDurationMs,
      stateDir: state.host.stateDir,
      ...(state.host.disk ? { disk: state.host.disk } : {}),
      projects: decorateProjects(state.host),
      ...(state.host.truncated ? { truncated: true } : {}),
      ...(state.host.error ? { error: state.host.error } : {}),
    } : { projects: [] }),
  })

  const nodeIds = new Set<string>([...liveById.keys(), ...Object.keys(state.remotes)])
  for (const nodeId of nodeIds) {
    const live = liveById.get(nodeId)
    const cached = state.remotes[nodeId]
    const online = Boolean(live?.nodeConnected)
    const supported = !online || Boolean(live?.node.storageUsage)
    const label = live?.node.ip || live?.node.hostname || cached?.label || nodeId
    const snapshot = cached?.snapshot
    const snapshotState: StorageLocationReport['snapshotState'] = !online
      ? (snapshot ? 'cached' : 'unavailable')
      : !supported
        ? (snapshot ? 'cached' : 'unsupported')
        : (snapshot ? 'live' : 'unavailable')
    locations.push({
      id: nodeId,
      label,
      kind: 'remote',
      nodeId,
      online,
      snapshotState,
      ...(!online && !snapshot ? { error: '节点当前离线，且暂无历史扫描快照' } : {}),
      ...(online && !supported ? { error: '节点 AgentHost 版本较旧，升级后支持空间扫描' } : {}),
      scannedAt: snapshot?.scannedAt ?? null,
      ...(snapshot ? {
        scanDurationMs: snapshot.scanDurationMs,
        stateDir: snapshot.stateDir,
        ...(snapshot.disk ? { disk: snapshot.disk } : {}),
        projects: decorateProjects(snapshot),
        ...(snapshot.truncated ? { truncated: true } : {}),
        ...(snapshot.error ? { error: snapshot.error } : {}),
      } : { projects: [] }),
    })
  }

  return {
    scannedAt: state.scannedAt,
    scanning: Boolean(inFlight),
    scanIntervalMinutes: SCAN_INTERVAL_MINUTES,
    lowDiskThresholdBytes: LOW_DISK_THRESHOLD_BYTES,
    locations,
    projectNames,
  }
}

export function scanAllStorage(hub: ExecutionHub): Promise<StorageOverviewResponse> {
  if (inFlight) return inFlight
  inFlight = (async () => {
    const prev = readState()
    const nextRemotes: PersistedStorageState['remotes'] = { ...prev.remotes }
    let nextHost = prev.host

    const hostTask = scanHostStorageUsage()
      .then(snap => { nextHost = snap })
      .catch(error => {
        if (nextHost) {
          nextHost = { ...nextHost, error: error instanceof Error ? error.message : String(error) }
        }
      })

    const onlineNodes = hub.listManagementNodes().filter(node => node.nodeConnected && node.node.storageUsage)
    const remoteTasks = onlineNodes.map(async node => {
      const label = node.node.ip || node.node.hostname || node.nodeId
      try {
        const snap = await hub.storageUsageNode(node.nodeId)
        nextRemotes[node.nodeId] = { label, snapshot: snap }
      } catch (error) {
        const prevRemote = nextRemotes[node.nodeId]
        if (prevRemote) {
          nextRemotes[node.nodeId] = {
            ...prevRemote,
            label,
            snapshot: { ...prevRemote.snapshot, error: error instanceof Error ? error.message : String(error) },
          }
        }
      }
    })

    await Promise.all([hostTask, ...remoteTasks])
    const now = new Date().toISOString()
    writeState({
      version: 1,
      scannedAt: now,
      host: nextHost,
      remotes: nextRemotes,
    })
    return { ...getStorageOverview(hub), scanning: false }
  })().finally(() => {
    inFlight = null
  })
  return inFlight
}

export function startStorageBackgroundScan(hub: ExecutionHub): () => void {
  if (backgroundTimer) clearInterval(backgroundTimer)
  // Trigger one non-blocking initial scan if there is no snapshot yet.
  if (!readState().scannedAt) {
    void scanAllStorage(hub).catch(() => {})
  }
  backgroundTimer = setInterval(() => {
    void scanAllStorage(hub).catch(() => {})
  }, SCAN_INTERVAL_MINUTES * 60_000)
  backgroundTimer.unref?.()
  return () => {
    if (backgroundTimer) { clearInterval(backgroundTimer); backgroundTimer = null }
  }
}
