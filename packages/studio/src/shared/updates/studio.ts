export type StudioUpdatePhase =
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'restarting'
  | 'done'
  | 'failed'
  | 'rolled-back'

export type StudioUpdateRestoreState = 'pending' | 'restoring' | 'done' | 'partial'

export interface StudioUpdateRestoreFailure {
  name: string
  error: string
}

export interface StudioUpdateJob {
  id: string
  phase: StudioUpdatePhase
  from: string
  to: string
  startedAt: string
  endedAt: string | null
  log: string
  error: string | null
  stopAndRestore?: boolean
  restoreProfiles?: string[]
  restoreState?: StudioUpdateRestoreState
  restoreFailures?: StudioUpdateRestoreFailure[]
}

export interface StudioInstallation {
  kind: 'source' | 'release' | 'npm' | 'npx'
  packageRoot: string
  canUpdate: boolean
  canRestart: boolean
  reason: string | null
  manualCommand: string | null
}

export interface StudioUpdateStatus {
  currentVersion: string
  installation: StudioInstallation
  job: StudioUpdateJob | null
}
