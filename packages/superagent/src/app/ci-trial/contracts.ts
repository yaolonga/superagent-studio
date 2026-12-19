import type { CiTrialPolicy } from './policy.ts'

/** Only typed evidence crosses into the controller. No log text, paths, argv or credentials. */
export interface CiTrialEvidence {
  exitCode: number
  outputSha256: string
  outputBytes: number
}

export interface CiTrialRecord {
  id: string
  triggerId: string
  origin: CiTrialPolicy['origin']
  branch: string
  sha: string
  check: string
  /** Binds the evidence to the exact command, sandbox image, runner, timeout and branch. */
  recipe: string
  startedAt: string
  endedAt?: string
  state: 'running' | 'reproduced' | 'passed' | 'interrupted' | 'timed-out' | 'unavailable'
  reason?: 'runner-error' | 'no-sandbox' | 'shutdown' | 'restart' | 'budget' | 'revoked'
  evidence?: CiTrialEvidence
  cleanupPending?: boolean
  runner: string
  /** Random, persisted before the sandbox is created. Never derived from repo or message text. */
  ownership: string
}

export interface CiTrialRunRequest {
  ownership: string
  sha: string
  policy: CiTrialPolicy
}

/** An injected runner must enforce isolation, a hard deadline and bounded resources independently of the host. */
export interface CiTrialRunner {
  readonly id: string
  readonly isolated: true
  run(request: CiTrialRunRequest, signal: AbortSignal): Promise<CiTrialEvidence>
  /** Idempotent, restricted to this sandbox. Reject if teardown cannot be confirmed. */
  cleanup(ownership: string): Promise<void>
}
