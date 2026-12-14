/**
 * Shared building blocks for local CLI provider discovery: common status vocabulary, the default `--version` probe, and a
 * refreshable status cache, so each provider's discovery module only holds what is specific to that CLI.
 */
import { execCliCommand } from '../../agent-host/process-tree.ts'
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

/** Runs a CLI with arguments and returns its stdout; injectable so tests can avoid spawning real binaries. */
export type CliExecProbe = (binaryPath: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string }>

/** Builds the default probe: runs the binary through the cross-platform process helper with an 8 second timeout and optional extra env. */
export function defaultCliExecProbe(env?: NodeJS.ProcessEnv): CliExecProbe {
  return async (binaryPath, args, signal) => {
    const { stdout } = await execCliCommand(binaryPath, args, {
      timeout: 8000,
      ...(signal ? { signal } : {}),
      ...(env ? { env } : {}),
    })
    return { stdout }
  }
}

/**
 * Caches the latest status of one provider's discovery and shares a single in-flight probe between callers.
 * Runtime holds one per provider; a refresh starts a new probe even while one is already running.
 */
export class RuntimeStatusCache<T extends { readonly state: CliRuntimeState }> {
  private latest?: T
  private inFlight?: Promise<T>
  private generation = 0

  constructor(private readonly discover: () => Promise<T>) {}

  /** The last completed status, if any probe has finished yet. */
  get cached(): T | undefined { return this.latest }

  /** Returns the cached status, or probes when none exists or `refresh` is set; concurrent callers share one probe. */
  get(refresh = false): Promise<T> {
    if (!refresh && this.latest) return Promise.resolve(this.latest)
    if (!this.inFlight || refresh) {
      const generation = ++this.generation
      const probe = this.discover()
        .then(status => {
          if (generation === this.generation) this.latest = status
          return status
        })
        .finally(() => { if (this.inFlight === probe) this.inFlight = undefined })
      this.inFlight = probe
    }
    return this.inFlight
  }
}
