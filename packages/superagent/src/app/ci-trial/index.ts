/** A CI observation can produce evidence only. This service has no Ticket, Agent or delivery port. */
import { randomBytes } from 'node:crypto'
import { key, type Trigger } from '@superagent-studio/core'
import { KV } from '../../kv.ts'
import { observedBranchCi } from '../../sources/repo/github/trigger.ts'
import { canonicalRepoOrigin, sameRepoOrigin, type RepoOriginInput } from '../../sources/repo/identity.ts'
import type { Store } from '../store.ts'
import type { CiTrialEvidence, CiTrialRecord, CiTrialRunner } from './contracts.ts'
import { DockerCiTrialRunner } from './docker.ts'
import type { CiTrialPolicy } from './policy.ts'

export type { CiTrialRecord, CiTrialRunner, CiTrialEvidence, CiTrialRunRequest } from './contracts.ts'
export { CiTrialPolicySchema, type CiTrialPolicy } from './policy.ts'

interface TrialHost {
  store: Pick<Store, 'get' | 'set' | 'delete' | 'atomic' | 'afterCommit' | 'triggers'>
  policy(): CiTrialPolicy | undefined
  deployment(): (RepoOriginInput & { baseBranch?: string }) | undefined
  paused(): boolean
  runner?: CiTrialRunner
  report?(error: unknown): void
}

const fullSha = (value: unknown): value is string => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)
const now = () => new Date().toISOString()
const trialId = (policy: CiTrialPolicy, sha: string) => key('ci-observation', JSON.stringify(canonicalRepoOrigin(policy.origin)),
  sha.toLowerCase(), policy.check)
const recipe = (policy: CiTrialPolicy, runner: string) => key('ci-recipe', policy.branch, JSON.stringify(policy.argv),
  policy.docker?.image ?? '', policy.docker?.mirror ?? '', String(policy.timeoutSeconds), runner)

function evidenceOf({ exitCode, outputBytes, outputSha256 }: CiTrialEvidence): CiTrialEvidence {
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode >= 124 || !Number.isInteger(outputBytes) || outputBytes < 0
    || outputBytes > 1_048_576 || !/^[a-f0-9]{64}$/.test(outputSha256)) throw new Error('Unconfirmed check result')
  return { exitCode, outputBytes, outputSha256 }
}

/** A pending cleanup pins the slot across restarts. Never start a second sandbox while its predecessor is uncertain. */
export class CiTrials {
  private readonly docker = new DockerCiTrialRunner()
  private current?: { controller: AbortController; done: Promise<void> }
  private recovery?: Promise<void>
  private stopped = false
  constructor(private readonly host: TrialHost) {}

  private report(message: string): void {
    try { this.host.report?.(new Error(message)) } catch { /* A diagnostic must not interrupt startup or shutdown. */ }
  }

  private policy(): CiTrialPolicy | undefined {
    const policy = this.host.policy()
    if (!policy?.enabled || this.host.paused()) return undefined
    const current = this.host.deployment()
    if (!current || (current.baseBranch && current.baseBranch !== policy.branch)) return undefined
    if (!sameRepoOrigin(canonicalRepoOrigin(current), canonicalRepoOrigin(policy.origin))) return undefined
    return policy
  }

  /** Exact lookup for a subsequent explicit request. A different origin, recipe or image never reuses this result. */
  forCommit(sha: string): CiTrialRecord | undefined {
    const policy = this.policy()
    if (!policy || !fullSha(sha)) return undefined
    const record = this.host.store.get(KV.ciTrial.run(trialId(policy, sha)))
    const runner = this.host.runner?.id ?? (policy.docker ? this.docker.id : 'none')
    return record?.recipe === recipe(policy, runner) ? record : undefined
  }

  forTrigger(triggerId: string): CiTrialRecord | undefined {
    const trigger = this.host.store.triggers.get(triggerId)
    const policy = this.policy()
    if (trigger && policy && this.matches(trigger, policy)) return this.forCommit(String(trigger.meta.sha))
    return undefined
  }

  private matches(trigger: Trigger, policy: CiTrialPolicy): boolean {
    const { ci, sha, branch, failedChecks, origin } = trigger.meta
    return trigger.source === 'github' && !trigger.human && !trigger.channel && !trigger.meta.isPr && ci === true
      && fullSha(sha) && branch === policy.branch && Array.isArray(failedChecks) && failedChecks.includes(policy.check)
      && !!origin && typeof origin === 'object' && 'provider' in origin && (origin.provider === 'github' || origin.provider === 'gitea')
      && sameRepoOrigin(canonicalRepoOrigin(origin as RepoOriginInput), canonicalRepoOrigin(policy.origin))
  }

  /** The Source's live event is required to start. An imported Trigger or a matching text is never executable. */
  onTrigger(trigger: Trigger): void {
    if (!observedBranchCi(trigger) || this.stopped) return
    const { store } = this.host
    store.afterCommit(() => {
      const stored = store.triggers.get(trigger.id)
      const disposition = store.triggers.disposition(trigger.id)
      if (!stored || !disposition || disposition.filtered || disposition.fanout.length || this.current || this.stopped) return
      const allowed = this.policy()
      if (!allowed || !this.matches(stored, allowed)) return
      const policy = structuredClone(allowed)
      const sha = String(stored.meta.sha).toLowerCase()
      const id = trialId(policy, sha)
      const runner = this.host.runner ?? (policy.docker ? this.docker : undefined)
      const record: CiTrialRecord = { id, triggerId: trigger.id, origin: policy.origin, branch: policy.branch, sha, check: policy.check,
        startedAt: now(), state: 'running', runner: runner?.id ?? 'none', recipe: recipe(policy, runner?.id ?? 'none'),
        ownership: randomBytes(24).toString('hex') }
      const reserved = store.atomic(() => {
        if (store.get(KV.ciTrial.active) || store.get(KV.ciTrial.run(id))) return false
        const starts = (store.get(KV.ciTrial.starts) ?? []).filter(at => at > Date.now() - 86_400_000)
        if (starts.length >= 6) return false
        if (!runner?.isolated) {
          store.set(KV.ciTrial.run(id), { ...record, state: 'unavailable', reason: 'no-sandbox', endedAt: now() })
          return false
        }
        store.set(KV.ciTrial.starts, [...starts, Date.now()])
        store.set(KV.ciTrial.active, id)
        store.set(KV.ciTrial.run(id), record)
        return true
      })
      if (!reserved || !runner) return
      const controller = new AbortController()
      const done = this.execute(record, policy, controller, runner).catch(() => this.report('CI check settlement failed'))
        .finally(() => { this.current = undefined })
      this.current = { controller, done }
    })
  }

  /** Startup does not wait for Docker. The persisted slot remains reserved until cleanup is confirmed. */
  recover(): Promise<void> {
    if (this.recovery) return this.recovery
    if (this.current || this.stopped) return Promise.resolve()
    this.recovery = this.recoverActive().catch(() => this.report('CI check recovery failed'))
      .finally(() => { this.recovery = undefined })
    return this.recovery
  }

  private async recoverActive(): Promise<void> {
    const { store } = this.host
    const id = store.get(KV.ciTrial.active)
    if (!id) return
    const record = store.get(KV.ciTrial.run(id))
    if (!record || record.id !== id) throw new Error('Missing CI check ownership record')
    const runner = record.runner === this.docker.id ? this.docker : this.host.runner
    if (record.state === 'running') Object.assign(record, { state: 'interrupted', reason: 'restart', endedAt: now() })
    await this.finish(record, runner?.id === record.runner ? runner : undefined)
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.current?.controller.abort('shutdown')
    await this.idle()
  }
  async idle(): Promise<void> { await Promise.all([this.current?.done, this.recovery]) }

  private async execute(record: CiTrialRecord, policy: CiTrialPolicy, controller: AbortController, runner: CiTrialRunner): Promise<void> {
    const { signal } = controller
    const timeout = setTimeout(() => controller.abort('budget'), policy.timeoutSeconds * 1000)
    const snapshot = JSON.stringify(policy)
    const recheck = () => {
      try {
        if (JSON.stringify(this.policy()) !== snapshot) controller.abort('revoked')
      } catch { controller.abort('revoked') }
    }
    const check = setInterval(recheck, 1000)
    try {
      const abort = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      const result = await Promise.race([runner.run({ ownership: record.ownership, sha: record.sha, policy }, signal), abort])
      recheck()
      signal.throwIfAborted()
      record.evidence = evidenceOf(result)
      record.state = result.exitCode === 0 ? 'passed' : 'reproduced'
    } catch {
      record.reason = signal.aborted ? signal.reason : 'runner-error'
      record.state = record.reason === 'budget' ? 'timed-out' : signal.aborted ? 'interrupted' : 'unavailable'
    } finally {
      clearInterval(check)
      clearTimeout(timeout)
      record.endedAt = now()
      await this.finish(record, runner)
    }
  }

  private async finish(record: CiTrialRecord, runner?: CiTrialRunner): Promise<void> {
    const { store } = this.host
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      if (!runner?.isolated) throw new Error('Cannot confirm sandbox ownership')
      await Promise.race([runner.cleanup(record.ownership), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Sandbox cleanup timed out')), 15_000)
      })])
      delete record.cleanupPending
    } catch {
      record.cleanupPending = true
      this.report('CI sandbox cleanup pending. Further checks are paused until recovery succeeds.')
    }
    finally { clearTimeout(timeout) }
    store.atomic(() => {
      if (store.get(KV.ciTrial.active) !== record.id) return
      store.set(KV.ciTrial.run(record.id), record)
      if (!record.cleanupPending) store.delete(KV.ciTrial.active)
    })
  }
}
