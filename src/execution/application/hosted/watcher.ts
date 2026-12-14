/**
 * Hosted attempt watcher, `consumed` input-read synchronization, and exponential backoff transient retry scheduler (`R03`, `R09`).
 */
import { randomUUID } from 'node:crypto'
import { latestAssignment, latestReport, liveTicket, runningAssignment, type EngineForExecutor } from '../../../core/index.ts'
import { Later, type Effects } from '../../../app/effects.ts'
import { resultRelay } from '../../../app/notices.ts'
import type { Sessions } from '../../../app/sessions.ts'
import type { Store } from '../../../app/store.ts'
import { KV } from '../../../kv.ts'
import { transient } from '../transient-error.ts'
import { attemptReference, matchesCommandReceipt, sameAttemptRef, type AttemptRef, type ExecutionEvent, type ExecutionGateway, type ExecutionTurn } from '../../contracts/hosted.ts'
import { stageRemoteSubmit, type SubmitCommand } from './remote-submit-command.ts'
import type { WorkerSlots } from '../slots.ts'

const nowIso = (): string => new Date().toISOString()
const TRANSIENT_TRIES = 3, DEFAULT_TRANSIENT_BACKOFF_MS = 15_000, SLOT_WAIT_MS = 5000
const REMOTE_READ_RETRIES_BEFORE_NOTICE = 3, REMOTE_READ_MAX_BACKOFF_MS = 15_000
const REMOTE_UNAVAILABLE_ESCALATIONS_MS = [0, 60_000, 5 * 60_000, 15 * 60_000] as const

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
  readonly gateway: Pick<ExecutionGateway, 'dispatch' | 'inspect' | 'readEvents'>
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

/** Records hosted turn end and optionally settles an un-reported Assignment outcome (`waiting` / `failed`) atomically with main-Session relay. */
export function settleHostedOutcome(
  deps: Pick<HostedWatcherDeps, 'store' | 'engine' | 'sessions'>,
  ticketId: string,
  assignmentId: string,
  outcome?: { state: 'waiting' | 'failed'; summary: string },
  relayOutcome = true,
): void {
  deps.engine.turnEnded(ticketId, assignmentId)
  if (!outcome) return
  const current = deps.store.tickets.get(ticketId)
  const latestAsg = current ? latestAssignment(current) : undefined
  if (!current || !liveTicket(current) || latestAsg?.id !== assignmentId || latestAsg.state === 'ended') return
  deps.store.atomic(() => {
    const updated = deps.engine.report(ticketId, outcome)
    if (relayOutcome) {
      const relay = resultRelay(updated, outcome.state, outcome.summary)
      deps.sessions.relay(relay.id, relay.text)
    }
  })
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
    deps.engine.inputsRead(ticketId, matched, at)
  }
}

/** Supervises active hosted turns, verifies fence/assignment ownership across awaits, and handles transient retries. */
export class HostedAttemptWatcher {
  private readonly watchers = new Map<string, AbortController>()
  private readonly watchedAttempts = new Map<string, string>()
  private readonly transientTries = new Map<string, number>()
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly modelRetries = new Map<string, RetryDiagnostic>()

  constructor(private readonly deps: HostedWatcherDeps & { store: Pick<Store, 'get' | 'set' | 'delete'> }) {}

  getRetry(ticketId?: string): RetryDiagnostic | undefined {
    return ticketId ? this.modelRetries.get(ticketId) : undefined
  }

  private relaySafely(id: string, payload: unknown): void {
    try {
      this.deps.sessions.relay(id, JSON.stringify(payload))
    } catch (error) {
      // A notification transport failure must not tear down the watcher that is
      // responsible for reconnecting and reconciling the remote attempt.
      try { this.deps.onError?.(error) } catch { /* diagnostics are best effort too */ }
    }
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
    if (asg?.id !== assignmentId || (asg.report && !['progress', 'waiting'].includes(asg.report.state))) {
      this.clearAssignmentRetry(assignmentId)
      return false
    }
    this.scheduleRetry(pending.kind, ref, pending.afterSeq, pending.error, saved.tries, Math.max(0, pending.due - Date.now()))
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
    let candidateText = ''
    let finished = false
    let failedMsg: string | undefined
    let failedCode: string | undefined
    let failedProviderCode: string | undefined
    let failedRetryable = false
    let checkRecoveredIdle = recovering && !expectedTurnId
    let checkStart = startAfterSeq === 0
    let consecutiveReadErrors = 0
    let remoteUnavailableSince: number | undefined
    let remoteReadErrorReported = false
    const reportedUnavailableLevels = new Set<number>()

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
        } catch (error) {
          // An unreachable node does not prove its process stopped; keep ownership and report uncertainty.
          consecutiveReadErrors++
          const attempt = this.deps.store.execution.getAttempt(ref.attemptId)
          if (attempt?.nodeIncarnation === 'remote' && consecutiveReadErrors >= REMOTE_READ_RETRIES_BEFORE_NOTICE) {
            remoteUnavailableSince ??= Date.now()
            const unavailableForMs = Date.now() - remoteUnavailableSince
            for (const [level, thresholdMs] of REMOTE_UNAVAILABLE_ESCALATIONS_MS.entries()) {
              if (unavailableForMs < thresholdMs || reportedUnavailableLevels.has(level)) continue
              const durationMinutes = Math.floor(unavailableForMs / 60_000)
              this.relaySafely(`hosted-remote:${ref.attemptId}:unavailable:${level}`, {
                kind: 'hosted_execution_unavailable',
                ticket_id: ticketId,
                attempt_id: ref.attemptId,
                unavailable_minutes: durationMinutes,
                detail: `远端执行节点已连续不可达 ${durationMinutes} 分钟，执行结果仍未知。系统会继续重连并对账，不会盲目启动新的写入任务。`,
              })
              reportedUnavailableLevels.add(level)
            }
            if (!remoteReadErrorReported) {
              remoteReadErrorReported = true
              try { this.deps.onError?.(error) } catch { /* diagnostics are best effort */ }
            }
            const delay = Math.min(1000 * 2 ** Math.min(consecutiveReadErrors - REMOTE_READ_RETRIES_BEFORE_NOTICE, 4), REMOTE_READ_MAX_BACKOFF_MS)
            await wait(delay, signal)
          } else {
            await wait(1000, signal)
          }
          continue
        }
        consecutiveReadErrors = 0
        remoteReadErrorReported = false
        if (remoteUnavailableSince !== undefined) {
          this.relaySafely(`hosted-remote:${ref.attemptId}:reconnected`, {
            kind: 'hosted_execution_reconnected',
            ticket_id: ticketId,
            attempt_id: ref.attemptId,
            detail: '已重新连接远端执行节点，正在继续对账。',
          })
          remoteUnavailableSince = undefined
          reportedUnavailableLevels.clear()
        }
        if (!stillOwnsWatch()) break
        afterSeq = page.throughSeq
        if (checkStart && page.events.length) {
          checkStart = false
          this.deps.onStartObserved?.(ref)
        }
        syncObservedInputsRead(this.deps, ticketId, page.events)

        for (const ev of page.events) {
          if (ev.payload.kind === 'attempt.started') {
            const cur = this.deps.store.execution.getAttempt(ref.attemptId)
            if (cur && cur.nodeIncarnation === 'remote' && ev.seq >= cur.observation.lastEventSeq) {
              this.deps.store.execution.updateAttemptObservation(ref.attemptId, {
                ...cur.observation,
                state: 'running',
                lastEventSeq: Math.max(cur.observation.lastEventSeq, ev.seq),
                conversation: ev.payload.conversation,
              })
            }
          } else if (ev.payload.kind === 'attempt.status') {
            const cur = this.deps.store.execution.getAttempt(ref.attemptId)
            if (cur && cur.nodeIncarnation === 'remote' && ev.seq >= cur.observation.lastEventSeq) {
              this.deps.store.execution.updateAttemptObservation(ref.attemptId, { ...ev.payload.observation, lastEventSeq: ev.seq })
            }
          } else if (ev.payload.kind === 'turn.started') {
            if (!expectedTurnId) {
              finished = false
              failedMsg = undefined
              failedCode = undefined
              failedProviderCode = undefined
              failedRetryable = false
              candidateText = ''
            }
            const cur = this.deps.store.execution.getAttempt(ref.attemptId)
            if (cur && cur.nodeIncarnation === 'remote' && ev.seq > cur.observation.lastEventSeq) {
              const { exit: _exit, ...observation } = cur.observation
              this.deps.store.execution.updateAttemptObservation(ref.attemptId, {
                ...observation, state: 'running', ownedWork: 'active', lastEventSeq: ev.seq,
              })
            }
          } else if (ev.payload.kind === 'result.candidate') {
            if (!expectedTurnId || ev.payload.turnId === expectedTurnId) {
              candidateText = ev.payload.content.map(c => c.kind === 'text' ? c.text : '').join('\n').trim()
            }
          } else if (ev.payload.kind === 'turn.ended') {
            if (!expectedTurnId || ev.payload.turnId === expectedTurnId) {
              finished = true
              if (ev.payload.status === 'failed') {
                failedMsg = ev.payload.error?.message || 'Hosted execution turn failed'
                failedCode = ev.payload.error?.code
                failedProviderCode = ev.payload.error?.providerCode
                failedRetryable = ev.payload.error?.retryable === true
              }
            }
            const cur = this.deps.store.execution.getAttempt(ref.attemptId)
            if (cur && cur.nodeIncarnation === 'remote' && ev.seq >= cur.observation.lastEventSeq) {
              this.deps.store.execution.updateAttemptObservation(ref.attemptId, {
                ...cur.observation,
                state: 'idle',
                lastEventSeq: Math.max(cur.observation.lastEventSeq, ev.seq),
                ...(ev.payload.status === 'failed'
                  ? { exit: { kind: 'failure', at: ev.occurredAt, error: ev.payload.error } }
                  : {}),
              })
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
            const cur = this.deps.store.execution.getAttempt(ref.attemptId)
            if (cur && cur.nodeIncarnation === 'remote' && ev.seq >= cur.observation.lastEventSeq) {
              this.deps.store.execution.updateAttemptObservation(ref.attemptId, { ...ev.payload.observation, lastEventSeq: ev.seq })
            }
          }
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
            if (obs.state === 'unknown' || obs.ownedWork === 'unknown' || obs.lastEventSeq > afterSeq) {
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
            const report = latestAsg.report
            const handedOff = report && report.state !== 'progress' && report.state !== 'waiting'
            const failureDetails = { code: failedCode, providerCode: failedProviderCode, message: failedMsg }
            const retryableTurnFailure = failedCode === 'CODEX_TURN_TIMEOUT' || failedCode === 'CLAUDE_TURN_TIMEOUT'
              || ((failedCode === 'CODEX_TURN_FAILED' || failedCode === 'CLAUDE_TURN_FAILED') && failedRetryable && transient(failureDetails))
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
                this.deps.onError?.(error)
                await new Promise(resolve => setTimeout(resolve, 1000).unref?.())
                continue
              }
              if (!stillOwnsWatch()) break
              if (obs.conversation?.nativeThreadId && obs.state === 'idle' && obs.ownedWork === 'confirmed-stopped') {
                this.transientTries.set(assignmentId, tries)
                this.scheduleRetry('submit', ref, page.throughSeq, failedMsg, tries)
                break
              }
              if (retryableStartFailure && obs.state === 'terminal' && obs.ownedWork === 'confirmed-stopped') {
                this.transientTries.set(assignmentId, tries)
                this.scheduleRetry('start', ref, page.throughSeq, failedMsg, tries)
                break
              }
            }
            if (!stillOwnsWatch()) break
            this.clearAssignmentRetry(assignmentId)
            this.modelRetries.delete(ticketId)
            const summary = failedMsg || candidateText || latestReport(current)?.summary || 'Hosted execution ended without a status report.'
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
          } else {
            this.clearAssignmentRetry(assignmentId)
            this.modelRetries.delete(ticketId)
            this.deps.engine.turnEnded(ticketId, assignmentId)
          }
          break
        }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 150)
          timer.unref?.()
        })
      }
    })().catch(error => {
      if (!signal.aborted && !this.deps.closing()) this.deps.onError?.(error)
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
        ref: attemptReference(ref), kind, afterSeq, due: Date.now() + delayMs, error: failedMsg.slice(0, 200),
      } })
      this.modelRetries.set(ticketId, { attempt: tries, delayMs, at: nowIso(), error: failedMsg.slice(0, 200) })
      const timer = setTimeout(() => {
        this.retryTimers.delete(assignmentId)
        if (this.deps.closing() || this.deps.lifetime.aborted) return
        const ticket = store.tickets.get(ticketId)
        const asg = ticket && runningAssignment(ticket)
        if (!ticket || !liveTicket(ticket) || asg?.id !== assignmentId || !store.execution.isCurrentFence(ref)
          || (asg.report && !['progress', 'waiting'].includes(asg.report.state))) {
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
            ticketSeq: ticket.inputs.length + tries,
            source: 'system-note',
            content: [{ kind: 'text', text: `Your last turn failed for a passing reason (${failedMsg.slice(0, 200)}). Continue the assignment where it stopped.` }],
          }],
          providedThroughSeq: ticket.inputs.length + tries,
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
