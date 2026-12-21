export interface LifecycleIdentity {
  profile: string
  runtimeRoot: string
  projectCreatedAt: string | null
  stateDir: string
  port: number
}

export interface LifecycleRecord {
  identity: LifecycleIdentity
  desired: 'running' | 'stopped'
  revision: number
  updatedAt: string
  lastError?: string | null
}

export type ProfileServiceOrigin = 'user' | 'maintenance' | 'recovery'

export interface ProfileServiceResult {
  action: string
  ok: boolean
  output?: string
  error?: string
  state?: string
  verified?: boolean
  skipped?: boolean
}

export interface RecoveryServiceState {
  pids: number[]
  manuallyStopped: boolean
  attention?: 'setup' | 'component'
}
