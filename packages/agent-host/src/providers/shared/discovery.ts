/**
 * Shared building blocks for local CLI provider discovery: common status vocabulary, the default `--version` probe, and a
 * refreshable status cache, so each provider's discovery module only holds what is specific to that CLI.
 */
import { homedir } from 'node:os'
import { execCliCommand } from '../../process-tree.ts'
import type { RemoteModelOption } from '@superagent-studio/contracts/remote-protocol'
import type { CliConfigurationCapabilities } from '@superagent-studio/contracts/agent-defaults'
import type { CliRuntimeSource } from './cli-candidates.ts'

/** Whether a local CLI could be run: found and answering, not found, or found but failing (for example a bad override). */
export type CliRuntimeState = 'available' | 'missing' | 'misconfigured'
/** Whether the CLI is known to be signed in; `unknown` when the check itself failed. */
export type CliAuthentication = 'known-valid' | 'required' | 'unknown'

/** The fields every local CLI provider reports about its runtime; providers extend it with their own home and model fields. */
export interface CliRuntimeStatusBase {
  readonly state: CliRuntimeState
  readonly source: CliRuntimeSource
  readonly binaryPath?: string
  readonly binaryVersion?: string
  readonly authentication: CliAuthentication
  readonly detail?: string
  readonly checkedAt: string
}

/** Runtime metadata known to a provider's discovery strategy. It is projected separately for each audience. */
export interface ProviderRuntimeStatus extends CliRuntimeStatusBase {
  readonly homeDir?: string
  readonly defaultModel?: string
  readonly defaultEffort?: string
  readonly models?: readonly RemoteModelOption[]
  readonly configuration?: CliConfigurationCapabilities
}

/** Runs a CLI with arguments and returns its stdout; injectable so tests can avoid spawning real binaries. */
export type CliExecProbe = (binaryPath: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string }>

/** Ensures POSIX child processes always receive an absolute HOME even under systemd services. */
export function withDefaultHomeEnv(
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  fallbackHome: () => string = homedir,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...(env ?? process.env) }
  if (platform !== 'win32' && !merged.HOME?.trim()) {
    const resolved = fallbackHome()
    if (resolved) merged.HOME = resolved
  }
  return merged
}

/** Runs a version check with a bounded timeout, defaulting to eight seconds. */
export function defaultCliExecProbe(env?: NodeJS.ProcessEnv, timeout = 8000): CliExecProbe {
  return async (binaryPath, args, signal) => {
    const { stdout } = await execCliCommand(binaryPath, args, {
      timeout,
      ...(signal ? { signal } : {}),
      env: withDefaultHomeEnv(env),
    })
    return { stdout }
  }
}

/**
 * Caches the latest status of one provider's discovery and shares a single in-flight probe between callers.
 * Runtime holds one per provider; a refresh starts a new probe even while one is already running.
 */
export class RuntimeStatusCache<T> {
  private latest?: T
  private inFlight?: Promise<T>
  private generation = 0
  private completedAt = 0

  constructor(private readonly discover: () => Promise<T>) {}

  /** The last completed status, if any probe has finished yet. */
  get cached(): T | undefined { return this.latest }

  get pending(): boolean { return this.inFlight !== undefined }
  get settled(): T | undefined { return this.inFlight ? undefined : this.latest }

  fresh(maxAgeMs: number): Promise<T> {
    return this.get(!this.inFlight && Date.now() - this.completedAt > maxAgeMs)
  }

  /** Returns the cached status, or probes when none exists or `refresh` is set; concurrent callers share one probe. */
  get(refresh = false): Promise<T> {
    if (!refresh && this.inFlight) return this.inFlight
    if (!refresh && this.latest !== undefined) return Promise.resolve(this.latest)
    if (!this.inFlight || refresh) {
      const generation = ++this.generation
      const probe = this.discover()
        .then(status => {
          if (generation === this.generation) {
            this.latest = status
            this.completedAt = Date.now()
          }
          return status
        }, error => {
          // A rejected refresh cannot authorize a later dispatch using the previous installation.
          if (generation === this.generation) this.latest = undefined
          throw error
        })
        .finally(() => { if (this.inFlight === probe) this.inFlight = undefined })
      this.inFlight = probe
    }
    return this.inFlight
  }
}
