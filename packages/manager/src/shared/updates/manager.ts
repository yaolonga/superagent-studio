export type ManagerUpdatePhase =
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'restarting'
  | 'done'
  | 'failed'
  | 'rolled-back'

export interface ManagerUpdateJob {
  id: string
  phase: ManagerUpdatePhase
  from: string
  to: string
  startedAt: string
  endedAt: string | null
  log: string
  error: string | null
}

export interface ManagerInstallation {
  kind: 'source' | 'release' | 'npm' | 'npx'
  packageRoot: string
  canUpdate: boolean
  canRestart: boolean
  reason: string | null
  manualCommand: string | null
}

export interface ManagerUpdateStatus {
  currentVersion: string
  installation: ManagerInstallation
  job: ManagerUpdateJob | null
}
