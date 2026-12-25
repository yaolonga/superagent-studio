/**
 * Hosted attempt watcher, `consumed` input-read synchronization, and exponential backoff transient retry scheduler (`R03`, `R09`).
 */
import { randomUUID } from 'node:crypto'
import { latestAssignment, liveTicket, runningAssignment, type EngineForExecutor } from '@superagent-studio/core'
import { Later, type Effects } from '../../../app/effects.ts'
import type { Sessions } from '../../../app/sessions.ts'
import type { Store } from '../../../app/store.ts'
import { KV } from '../../../kv.ts'
import { transient } from '@superagent-studio/agent-host/transient-error'
import { attemptReference, matchesCommandReceipt, sameAttemptRef, type AttemptObservation, type AttemptRef, type ExecutionEvent, type ExecutionGateway, type ExecutionTurn } from '@superagent-studio/contracts/hosted'
import { stageRemoteSubmit, type SubmitCommand } from './remote-submit-command.ts'
import { sequenceHostedInputs } from './inputs.ts'
import { currentHostedReport, hostedHandedOff, settleHostedOutcome } from './outcome.ts'
import { projectRemoteEvents, recordHostedObservations, RecoveryNotices, RemoteContact, REMOTE_READ_RETRIES_BEFORE_NOTICE } from './observations.ts'
import type { WorkerSlots } from '../slots.ts'
import { freezeObservedWorkspace } from '../workspace-identity.ts'

const nowIso = (): string => new Date().toISOString()
const TRANSIENT_TRIES = 3, DEFAULT_TRANSIENT_BACKOFF_MS = 15_000, SLOT_WAIT_MS = 5000
const REMOTE_READ_MAX_BACKOFF_MS = 15_000
const REMOTE_LIVENESS_MS = 30_000

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    timer.unref?.()
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

export interface HostedWatcherDeps {
  readonly engine: Pick<EngineForExecutor, 'inputsRead' | 'turnEnded' | 'report'>
  readonly store: Pick<Store, 'tickets' | 'atomic' | 'execution'>
  readonly effects: Pick<Effects, 'enqueue'>
  readonly lifetime: AbortSignal
  readonly sessions: Pick<Sessions, 'relay'>
  readonly slots: WorkerSlots
  readonly gateway: Pick<ExecutionGateway, 'dispatch' | 'inspect' | 'readEvents' | 'reconcile'>
  readonly transientBackoffMs?: number
  readonly runningTickets: Set<string>
  closing(): boolean
  paused(): boolean
  onStartObserved?(ref: AttemptRef): void
  onError?(error: unknown): void
}

export interface RetryDiagnostic {
  attempt: number
  delayMs: number
  at: string
  error: string
}

/**
 * Synchronizes `inputsRead` domain state strictly from verified `consumed` evidence.
 * `includeCompletedTurnObserved` is restricted to historical pre-`consumed` attempts that have no native `consumed` events (`R16`).
 */
export function syncObservedInputsRead(
  deps: Pick<HostedWatcherDeps, 'store' | 'engine'>,
  ticketId: string,
  events: readonly ExecutionEvent[],
  includeCompletedTurnObserved = false,
): void {
  const ticket = deps.store.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return
  const unread = new Set(ticket.inputs.filter(i => i.kind === 'trigger' && !i.readAt).map(i => i.id))
  if (!unread.size) return
  const hasNativeConsumed = events.some(e => e.payload.kind === 'input.evidence' && e.payload.receipt.evidence === 'consumed')
  const completedTurnIds = includeCompletedTurnObserved && !hasNativeConsumed
    ? new Set(events.filter(e => e.payload.kind === 'turn.ended' && e.payload.status === 'completed').map(e => (e.payload as { turnId: string }).turnId))
    : undefined
  for (const ev of events) {
    if (ev.payload.kind !== 'input.evidence') continue
    const { evidence, inputIds, at, turnId } = ev.payload.receipt
    const consumed = evidence === 'consumed' || (evidence === 'turn-observed' && Boolean(completedTurnIds?.has(turnId)))
    if (!consumed) continue
    const matched = inputIds.filter(id => unread.has(id))
    if (!matched.length) continue
    for (const id of matched) unread.delete(id)
    deps.engine.inputsRead(ticketId, matched, at, { turnId, assignmentId: ev.ref.scope.assignmentId })
  }
}

/** Supervises active hosted turns, verifies fence/assignment ownership across awaits, and handles transient retries. */
export class HostedAttemptWatcher {
  private readonly watchers = new Map<string, AbortController>()
  private readonly watchedAttempts = new Map<string, string>()
  private readonly transientTries = new Map<string, number>()
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly modelRetries = new Map<string, RetryDiagnostic>()

  readonly recoveries: RecoveryNotices
  constructor(private readonly deps: HostedWatcherDeps & { store: Pick<Store, 'get' | 'set' | 'delete'> }) {
    this.recoveries = new RecoveryNotices(deps.store, (id, text) => deps.sessions.relay(id, text),
      error => this.diagnostic(error), () => deps.closing() || deps.lifetime.aborted)
  }

  getRetry(ticketId?: string): RetryDiagnostic | undefined {
    return ticketId ? this.modelRetries.get(ticketId) : undefined
  }

  private diagnostic(error: unknown): void {
    try { this.deps.onError?.(error) } catch { /* Diagnostics must never stop reconciliation. */ }
  }

  hasRetry(ticketId: string): boolean {
    return this.modelRetries.has(ticketId)
  }

  isObserving(ticketId: string): boolean {
    return this.watchers.has(ticketId) || this.hasRetry(ticketId)
  }

  activeWatchedTicketIds(): string[] {
    return [...new Set([...this.watchers.keys(), ...this.modelRetries.keys()])]
  }

  abortTicket(ticketId: string): void {
    const controller = this.watchers.get(ticketId)
    controller?.abort()
    this.watchers.delete(ticketId)
    this.watchedAttempts.delete(ticketId)
  }

  clearAssignmentRetry(assignmentId: string): void {
    const existing = this.retryTimers.get(assignmentId)
    if (existing) {
      clearTimeout(existing)
      this.retryTimers.delete(assignmentId)
    }
    this.transientTries.delete(assignmentId)
    this.deps.store.delete(KV.hosted.retry(assignmentId))
  }

  /** A controller crash may occur while the node is already idle but the retry timer is still pending. */
  restoreRetry(ref: AttemptRef): boolean {
    const { assignmentId, ticketId } = ref.scope
    const { store } = this.deps
    const saved = store.get(KV.hosted.retry(assignmentId))
    if (!saved || !store.execution.isCurrentFence(ref)) return false
    this.transientTries.set(assignmentId, saved.tries)
    const { pending } = saved
    if (!pending || !sameAttemptRef(ref, pending.ref) || store.execution.pendingSubmit(ref.attemptId)) return false
    const ticket = store.tickets.get(ticketId)
    const asg = ticket && runningAssignment(ticket)
    if (asg?.id !== assignmentId || hostedHandedOff(asg, pending.turnId)) {
      this.clearAssignmentRetry(assignmentId)
      return false
    }
    this.scheduleRetry(pending.kind, ref, pending.afterSeq, pending.error, saved.tries, pending.turnId, Math.max(0, pending.due - Date.now()))
    return true
  }

  clearTicketRetryDiagnostic(ticketId: string): void {
    this.modelRetries.delete(ticketId)
  }

  clearAll(): void {
    for (const controller of this.watchers.values()) controller.abort()
    this.watchers.clear()
    this.watchedAttempts.clear()
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.transientTries.clear()
    this.modelRetries.clear()
  }

  /** Attaches a fenced event poll loop for `ref`, bound to `assignmentId` and optional `expectedTurnId`. */
  watch(ref: AttemptRef, assignmentId: string, startAfterSeq: number, expectedTurnId?: string, recovering = false): void {
    const ticketId = ref.scope.ticketId
    if (this.watchers.has(ticketId) && this.watchedAttempts.get(ticketId) === ref.attemptId) return
    this.watchers.get(ticketId)?.abort()
    const controller = new AbortController()
    this.watchers.set(ticketId, controller)
    this.watchedAttempts.set(ticketId, ref.attemptId)
    const signal = AbortSignal.any([this.deps.lifetime, controller.signal])

    let afterSeq = startAfterSeq
    let observedTurnId = expectedTurnId
    let candidateText = ''
    let finished = false
    let failedMsg: string | undefined
    let failedCode: string | undefined
    let failedProviderCode: string | undefined
    let failedRetryable = false
    let checkRecoveredIdle = recovering && !expectedTurnId
    let checkStart = startAfterSeq === 0
    const contact = this.deps.store.execution.getAttempt(ref.attemptId)?.nodeIncarnation === 'remote'
      ? new RemoteContact(this.deps.store, ref, (id, text) => this.deps.sessions.relay(id, text), error => this.diagnostic(error), this.recoveries) : undefined
    let consecutiveReadErrors = contact?.failures ?? 0
    let remoteReadErrorReported = false
    let checkLivenessAt = Date.now() + REMOTE_LIVENESS_MS
    let emptyPolls = 0

    // Poll with afterSeq, but leave the durable cursor before the result until its retry or
    // settlement commits. Reopening after a failed inspect then replays the unresolved tail.
    let projected: AttemptObservation | undefined
    const commitOutcome = (apply: () => void) => {
      const checkpoint = projected
      if (!checkpoint) return apply()
      this.deps.store.atomic(() => {
        this.deps.store.execution.updateAttemptObservation(ref.attemptId, checkpoint)
        apply()
      })
    }

    const stillOwnsWatch = (): boolean => {
      if (signal.aborted || this.deps.closing()) return false
      if (this.watchers.get(ticketId) !== controller) return false
      if (!this.deps.store.execution.isCurrentFence(ref)) return false
      const current = this.deps.store.tickets.get(ticketId)
      const latestAsg = current ? latestAssignment(current) : undefined
      return Boolean(current && liveTicket(current) && latestAsg?.id === assignmentId && latestAsg.state !== 'ended')
    }

    void (async () => {
      while (stillOwnsWatch()) {
        let page: Awaited<ReturnType<ExecutionGateway['readEvents']>>
        try {
          page = await this.deps.gateway.readEvents(ref, afterSeq, 100)
          if (!stillOwnsWatch()) break
          // An empty event page survives a host crash. It proves neither liveness nor a stopped writer.
          if (contact && !finished && !page.events.length && (consecutiveReadErrors || Date.now() >= checkLivenessAt)) {
            const rec = await this.deps.gateway.reconcile(ref)
            if (!stillOwnsWatch()) break
            const obs = rec.observation
            if (!sameAttemptRef(ref, rec.ref) || !sameAttemptRef(ref, obs?.ref) || !Number.isSafeInteger(obs.lastEventSeq) || obs.lastEventSeq < 0) {
              throw new Error('Invalid remote liveness response')
            }
            const missing = rec.disposition === 'unknown' && rec.evidence.includes('no-ledger-record')
            if (rec.disposition === 'orphaned' || missing) {
              const previous = this.deps.store.execution.getAttempt(ref.attemptId)!.observation
              this.deps.store.atomic(() => {
                this.deps.store.execution.updateAttemptObservation(ref.attemptId, { ...previous, ownedWork: 'unknown' })
                this.clearAssignmentRetry(assignmentId)
                settleHostedOutcome(this.deps, ticketId, assignmentId, { state: 'failed', summary: missing
                  ? '远端节点已丢失执行记录，无法确认旧进程是否停止。请检查原节点后再重试。'
                  : '远端节点重启后失去工作进程，无法确认旧进程是否停止。请检查原节点后再重试。' })
              })
              this.deps.runningTickets.delete(ticketId)
              this.deps.slots.free(ticketId)
              break
            }
            // A new event may have raced the read. Repeated gaps must back off and raise an outage.
            if (obs.lastEventSeq > afterSeq) throw new Error('The remote event stream is behind its reported cursor')
            const knownIdle = checkRecoveredIdle && this.deps.store.execution.getAttempt(ref.attemptId)?.observation.state === 'idle'
            if (!knownIdle && (rec.disposition === 'unknown' || obs.ownedWork === 'unknown' || obs.lastEventSeq < afterSeq)) {
              throw new Error('Remote execution state remains unconfirmed')
            }
            if (obs.state === 'terminal' && obs.ownedWork === 'confirmed-stopped' && obs.lastEventSeq === afterSeq
              && (rec.disposition === 'terminal' || rec.disposition === 'native-resumable')) {
              projected = obs
              finished = true
              // Preserve an explicit handoff, but a stopped process cannot establish successful delivery or review.
              if (obs.exit?.kind !== 'success' || !candidateText) {
                failedMsg = obs.exit?.error?.message || '远端进程已停止，未收到本轮完整的结束记录。请检查执行报告和工作区。'
              }
            }
            checkLivenessAt = Date.now() + REMOTE_LIVENESS_MS
          } else if (page.events.length) checkLivenessAt = Date.now() + REMOTE_LIVENESS_MS
        } catch (error) {
          // An unreachable node does not prove its process stopped; keep ownership and report uncertainty.
          if (!stillOwnsWatch()) break
          consecutiveReadErrors++
          try { contact?.unavailable() } catch (failure) { this.diagnostic(failure) }
          if (contact && consecutiveReadErrors >= REMOTE_READ_RETRIES_BEFORE_NOTICE) {
            if (!remoteReadErrorReported) {
              remoteReadErrorReported = true
              this.diagnostic(error)
            }
            const delay = Math.min(1000 * 2 ** Math.min(consecutiveReadErrors - REMOTE_READ_RETRIES_BEFORE_NOTICE, 4), REMOTE_READ_MAX_BACKOFF_MS)
            await wait(delay, signal)
          } else {
            await wait(1000, signal)
          }
          continue
        }
        if (!stillOwnsWatch()) break
        consecutiveReadErrors = 0
        remoteReadErrorReported = false
        if (contact) {
          try {
            contact.connected()
            if (page.events.length) recordHostedObservations(this.deps.store, ref, page.events)
          } catch (error) { this.diagnostic(error) }
        }
        if (!stillOwnsWatch()) break
        afterSeq = page.throughSeq
        if (checkStart && page.events.length) {
          checkStart = false
          this.deps.onStartObserved?.(ref)
        }
        syncObservedInputsRead(this.deps, ticketId, page.events)
        if (!stillOwnsWatch()) break
        if (contact && page.events.length) {
          const previous = projected ?? this.deps.store.execution.getAttempt(ref.attemptId)?.observation
          if (previous) {
            projected = projectRemoteEvents(previous, page.events)
            freezeObservedWorkspace(this.deps.store, ref, projected)
          }
        }

        for (const ev of page.events) {
          if (ev.payload.kind === 'turn.started') {
            if (!expectedTurnId) {
              observedTurnId = ev.payload.turnId
              finished = false
              failedMsg = undefined
              failedCode = undefined
              failedProviderCode = undefined
              failedRetryable = false
              candidateText = ''
            }
          } else if (ev.payload.kind === 'result.candidate') {
            if (!expectedTurnId || ev.payload.turnId === expectedTurnId) {
              candidateText = ev.payload.content.map(c => c.kind === 'text' ? c.text : '').join('\n').trim()
            }
          } else if (ev.payload.kind === 'turn.ended') {
            if (!expectedTurnId || ev.payload.turnId === expectedTurnId) {
              observedTurnId = ev.payload.turnId
              finished = true
              if (ev.payload.status === 'failed') {
                failedMsg = ev.payload.error?.message || 'Hosted execution turn failed'
                failedCode = ev.payload.error?.code
                failedProviderCode = ev.payload.error?.providerCode
                failedRetryable = ev.payload.error?.retryable === true
              }
            }
          } else if (ev.payload.kind === 'attempt.terminal') {
            finished = true
            const exit = ev.payload.observation.exit
            if (exit?.kind === 'failure') {
              failedMsg = exit.error?.message || `Hosted attempt failed (${exit.error?.code ?? 'UNKNOWN'})`
              failedCode = exit.error?.code
              failedProviderCode = exit.error?.providerCode
              failedRetryable = exit.error?.retryable === true
            }
          }
        }

        if (projected && !finished && !candidateText) {
          this.deps.store.execution.updateAttemptObservation(ref.attemptId, projected)
          projected = undefined
        }
        if (page.hasMore) continue
        if (checkRecoveredIdle && !finished && !page.events.length) {
          // A reconnect can be caught up already: the previous turn ended before the control plane stopped.
          // Only a fresh, confirmed idle observation lets us return the slot without replaying that turn's report.
          const stored = this.deps.store.execution.getAttempt(ref.attemptId)
          if (stored?.nodeIncarnation === 'remote' && stored.observation.state === 'idle') {
            let obs: Awaited<ReturnType<ExecutionGateway['inspect']>>
            try { obs = await this.deps.gateway.inspect(ref) } catch {
              await wait(1000, signal)
              continue
            }
            if (!stillOwnsWatch()) break
            if (!sameAttemptRef(ref, obs.ref) || !Number.isSafeInteger(obs.lastEventSeq) || obs.lastEventSeq !== afterSeq
              || obs.state === 'unknown' || obs.ownedWork === 'unknown') {
              await wait(1000, signal)
              continue
            }
            if (obs.state === 'idle' && obs.ownedWork === 'confirmed-stopped') {
              this.deps.runningTickets.delete(ticketId)
              this.deps.slots.free(ticketId)
              if (this.deps.store.tickets.get(ticketId)?.undelivered.length) {
                this.deps.effects.enqueue('hosted-delivery', ticketId, { ticketId })
              }
              break
            }
          }
          checkRecoveredIdle = false
        }
        if (finished) {
          if (!stillOwnsWatch()) break
          this.deps.runningTickets.delete(ticketId)
          this.deps.slots.free(ticketId)

          const current = this.deps.store.tickets.get(ticketId)
          const latestAsg = current ? latestAssignment(current) : undefined
          if (current && liveTicket(current) && latestAsg?.id === assignmentId && latestAsg.state !== 'ended') {
            const handedOff = hostedHandedOff(latestAsg, observedTurnId)
            const failureDetails = { code: failedCode, providerCode: failedProviderCode, message: failedMsg }
            // ACP adapters use the same transport/process lifecycle as the built-in
            // CLIs, but keep provider-specific error codes so diagnostics stay useful.
            // Only timeout and explicitly transient ACP failures may be retried here.
            const retryableTurnFailure = failedCode === 'CODEX_TURN_TIMEOUT' || failedCode === 'CLAUDE_TURN_TIMEOUT' || failedCode === 'ACP_TURN_TIMEOUT'
              || ((failedCode === 'CODEX_TURN_FAILED' || failedCode === 'CLAUDE_TURN_FAILED' || failedCode === 'ACP_TURN_FAILED') && failedRetryable && transient(failureDetails))
              || (failedCode === 'COMMAND_PREPARATION_FAILED' && failedRetryable && transient(failureDetails))
            const retryableStartFailure = (failedCode === 'COMMAND_PREPARATION_FAILED' && failedRetryable)
              || (failedCode === 'START_FAILED' && failedRetryable && transient(failureDetails))
              || (failedCode === 'SESSION_NOT_OPEN' && failedRetryable)
            const tries = (this.transientTries.get(assignmentId) ?? 0) + 1
            if (!handedOff && failedMsg && (retryableTurnFailure || retryableStartFailure) && tries <= TRANSIENT_TRIES) {
              let obs: Awaited<ReturnType<ExecutionGateway['inspect']>>
              try {
                obs = await this.deps.gateway.inspect(ref)
              } catch (error) {
                this.diagnostic(error)
                await wait(1000, signal)
                continue
              }
              if (!stillOwnsWatch()) break
              if (!sameAttemptRef(ref, obs.ref) || !Number.isSafeInteger(obs.lastEventSeq) || obs.lastEventSeq !== afterSeq) {
                await wait(1000, signal)
                continue
              }
              const kind = obs.state === 'idle' ? (obs.conversation?.nativeThreadId ? 'submit' : 'start')
                : retryableStartFailure && obs.state === 'terminal' ? 'start' : undefined
              if (kind && obs.ownedWork === 'confirmed-stopped') {
                const reason = failedMsg
                // A failed first turn can precede thread creation. Persist the verified stop before
                // replacing the attempt, including when the final status event has not been written.
                if (contact) projected = { ...obs, exit: obs.exit ?? projected?.exit }
                commitOutcome(() => {
                  this.transientTries.set(assignmentId, tries)
                  this.scheduleRetry(kind, ref, page.throughSeq, reason, tries, observedTurnId)
                })
                break
              }
            }
            if (!stillOwnsWatch()) break
            const summary = failedMsg || candidateText || currentHostedReport(latestAsg, observedTurnId)?.summary || 'Hosted execution ended without a status report.'
            commitOutcome(() => {
              this.clearAssignmentRetry(assignmentId)
              this.modelRetries.delete(ticketId)
              settleHostedOutcome(
                this.deps,
                ticketId,
                assignmentId,
                handedOff ? undefined : { state: failedMsg ? 'failed' : 'waiting', summary },
                !recovering || Boolean(failedMsg || candidateText),
              )
              if (current.undelivered.length) {
                this.deps.effects.enqueue('hosted-delivery', ticketId, { ticketId })
              }
            })
          } else {
            this.clearAssignmentRetry(assignmentId)
            this.modelRetries.delete(ticketId)
            this.deps.engine.turnEnded(ticketId, assignmentId)
          }
          break
        }
        emptyPolls = page.events.length ? 0 : emptyPolls + 1
        await wait(contact && emptyPolls > 5 ? 500 : 150, signal)
      }
    })().catch(error => {
      if (!signal.aborted && !this.deps.closing()) this.diagnostic(error)
    }).finally(() => {
      if (this.watchers.get(ticketId) === controller) {
        this.watchers.delete(ticketId)
        this.watchedAttempts.delete(ticketId)
      }
    })
  }

  private scheduleRetry(
    kind: 'submit' | 'start',
    ref: AttemptRef,
    afterSeq: number,
    failedMsg: string,
    tries: number,
    turnId?: string,
    remainingMs?: number,
  ): void {
    const { ticketId, assignmentId } = ref.scope
    const { store, gateway, effects } = this.deps
    const remote = store.execution.getAttempt(ref.attemptId)?.nodeIncarnation === 'remote'
    const retryKey = KV.hosted.retry(assignmentId)
    const existing = this.retryTimers.get(assignmentId)
    if (existing) {
      clearTimeout(existing)
      this.retryTimers.delete(assignmentId)
    }
    const baseMs = this.deps.transientBackoffMs ?? DEFAULT_TRANSIENT_BACKOFF_MS
    const schedule = (delayMs: number) => {
      if (remote) store.set(retryKey, { tries, pending: {
        ref: attemptReference(ref), kind, afterSeq, due: Date.now() + delayMs, error: failedMsg.slice(0, 200), turnId,
      } })
      this.modelRetries.set(ticketId, { attempt: tries, delayMs, at: nowIso(), error: failedMsg.slice(0, 200) })
      const timer = setTimeout(() => {
        this.retryTimers.delete(assignmentId)
        if (this.deps.closing() || this.deps.lifetime.aborted) return
        const ticket = store.tickets.get(ticketId)
        const asg = ticket && runningAssignment(ticket)
        if (!ticket || !liveTicket(ticket) || asg?.id !== assignmentId || !store.execution.isCurrentFence(ref)
          || hostedHandedOff(asg, turnId)) {
          this.clearAssignmentRetry(assignmentId)
          this.modelRetries.delete(ticketId)
          return
        }
        if (this.deps.paused()) { schedule(SLOT_WAIT_MS); return }
        if (kind === 'start') {
          this.modelRetries.delete(ticketId)
          try {
            store.atomic(() => {
              if (remote) store.set(retryKey, { tries })
              effects.enqueue('hosted-launch', assignmentId, { ticketId, assignmentId, replaceAttemptId: ref.attemptId })
            })
          } catch (error) { this.failTransient(ticketId, assignmentId, String(error)) }
          return
        }
        try { this.deps.slots.reserve(ticketId, 'wake') } catch (failure) {
          if (failure instanceof Later) { schedule(SLOT_WAIT_MS); return }
          this.modelRetries.delete(ticketId)
          this.failTransient(ticketId, assignmentId, String(failure))
          return
        }
        this.modelRetries.delete(ticketId)
        this.deps.runningTickets.add(ticketId)
        const turn: ExecutionTurn = {
          id: `retry-${tries}-${randomUUID().slice(0, 6)}`,
          mode: 'next-turn',
          inputs: [{
            id: `retry:${assignmentId}:${tries}`,
            ticketSeq: 0,
            source: 'system-note',
            content: [{ kind: 'text', text: `Your last turn failed for a passing reason (${failedMsg.slice(0, 200)}). Continue the assignment where it stopped.` }],
          }],
          providedThroughSeq: 0,
        }
        const current = () => {
          if (this.deps.closing() || this.deps.lifetime.aborted || !this.deps.runningTickets.has(ticketId)) return false
          const latest = store.tickets.get(ticketId)
          return latest && liveTicket(latest) && runningAssignment(latest)?.id === assignmentId && store.execution.isCurrentFence(ref)
        }
        const failed = (err: unknown) => {
          if (!current()) return
          this.deps.runningTickets.delete(ticketId)
          this.deps.slots.free(ticketId)
          this.failTransient(ticketId, assignmentId, err instanceof Error ? err.message : String(err))
        }
        try {
          turn.providedThroughSeq = sequenceHostedInputs(store, ticket, turn.inputs)
          const command: SubmitCommand = {
            version: 1, kind: 'submit', commandId: `retry:${ref.attemptId}:${turn.id}`,
            ordinal: store.execution.nextCommandOrdinal(ref.attemptId), ref: attemptReference(ref), issuedAt: nowIso(), turn,
          }
          if (remote) {
            store.atomic(() => {
              const rejected = stageRemoteSubmit(store, command, afterSeq)
              if (rejected) throw new Error(rejected.message)
              store.set(retryKey, { tries })
              effects.enqueue('hosted-delivery', ticketId, { ticketId })
            })
            this.deps.slots.free(ticketId)
            return
          }
          void gateway.dispatch(command).then(receipt => {
            if (!current()) return
            if (!matchesCommandReceipt(receipt, command.commandId, ref)) throw new Error('Mismatched retry receipt')
            if (receipt.state === 'rejected') throw new Error(receipt.error.message)
            this.watch(ref, assignmentId, afterSeq, turn.id)
          }).catch(failed)
        } catch (error) { failed(error) }
      }, delayMs)
      timer.unref?.()
      this.retryTimers.set(assignmentId, timer)
    }
    schedule(remainingMs ?? baseMs * 2 ** (tries - 1))
  }

  private failTransient(ticketId: string, assignmentId: string, summary: string): void {
    this.clearAssignmentRetry(assignmentId)
    settleHostedOutcome(this.deps, ticketId, assignmentId, { state: 'failed', summary })
  }
}
