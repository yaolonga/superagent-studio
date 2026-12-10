/**
 * Hosted attempt watcher, `consumed` input-read synchronization, and exponential backoff transient retry scheduler (`R03`, `R09`).
 */
import { randomUUID } from 'node:crypto'
import { latestAssignment, latestReport, liveTicket, runningAssignment, type EngineForExecutor } from '../../../core/index.ts'
import { Later, type Effects } from '../../../app/effects.ts'
import { resultRelay } from '../../../app/notices.ts'
import type { Sessions } from '../../../app/sessions.ts'
import type { Store } from '../../../app/store.ts'
import { transient } from '../transient-error.ts'
import type { AttemptRef, ExecutionEvent, ExecutionGateway, ExecutionTurn } from '../../contracts/hosted.ts'
import type { WorkerSlots } from '../slots.ts'

const nowIso = (): string => new Date().toISOString()
const TRANSIENT_TRIES = 3, DEFAULT_TRANSIENT_BACKOFF_MS = 15_000, SLOT_WAIT_MS = 5000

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
  private readonly transientTries = new Map<string, number>()
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly modelRetries = new Map<string, RetryDiagnostic>()

  constructor(private readonly deps: HostedWatcherDeps) {}

  getRetry(ticketId?: string): RetryDiagnostic | undefined {
    return ticketId ? this.modelRetries.get(ticketId) : undefined
  }

  hasRetry(ticketId: string): boolean {
    return this.modelRetries.has(ticketId)
  }

  activeWatchedTicketIds(): string[] {
    return [...new Set([...this.watchers.keys(), ...this.modelRetries.keys()])]
  }

  abortTicket(ticketId: string): void {
    const controller = this.watchers.get(ticketId)
    controller?.abort()
    this.watchers.delete(ticketId)
  }

  clearAssignmentRetry(assignmentId: string): void {
    const existing = this.retryTimers.get(assignmentId)
    if (existing) {
      clearTimeout(existing)
      this.retryTimers.delete(assignmentId)
    }
    this.transientTries.delete(assignmentId)
  }

  clearTicketRetryDiagnostic(ticketId: string): void {
    this.modelRetries.delete(ticketId)
  }

  clearAll(): void {
    for (const controller of this.watchers.values()) controller.abort()
    this.watchers.clear()
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.modelRetries.clear()
  }

  /** Attaches a fenced event poll loop for `ref`, bound to `assignmentId` and optional `expectedTurnId`. */
  watch(ref: AttemptRef, assignmentId: string, startAfterSeq: number, expectedTurnId?: string, recovering = false): void {
    const ticketId = ref.scope.ticketId
    this.watchers.get(ticketId)?.abort()
    const controller = new AbortController()
    this.watchers.set(ticketId, controller)
    const signal = AbortSignal.any([this.deps.lifetime, controller.signal])

    let afterSeq = startAfterSeq
    let candidateText = ''
    let finished = false
    let failedMsg: string | undefined
    let failedCode: string | undefined
    let failedRetryable = false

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
        } catch {
          // Remote node may be temporarily offline or an RPC timed out; keep watching until ownership ends.
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 1000)
            timer.unref?.()
          })
          continue
        }
        if (!stillOwnsWatch()) break
        afterSeq = page.throughSeq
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
              failedRetryable = exit.error?.retryable === true
            }
            const cur = this.deps.store.execution.getAttempt(ref.attemptId)
            if (cur && cur.nodeIncarnation === 'remote' && ev.seq >= cur.observation.lastEventSeq) {
              this.deps.store.execution.updateAttemptObservation(ref.attemptId, { ...ev.payload.observation, lastEventSeq: ev.seq })
            }
          }
        }

        if (page.hasMore) continue
        if (finished) {
          if (!stillOwnsWatch()) break
          this.deps.runningTickets.delete(ticketId)
          this.deps.slots.free(ticketId)

          const current = this.deps.store.tickets.get(ticketId)
          const latestAsg = current ? latestAssignment(current) : undefined
          if (current && liveTicket(current) && latestAsg?.id === assignmentId && latestAsg.state !== 'ended') {
            const report = latestAsg.report
            const handedOff = report && report.state !== 'progress' && report.state !== 'waiting'
            // The CLI adapters also label their catch-all exit errors retryable. Require a transient message for those.
            const retryableTurnFailure = failedCode === 'CODEX_TURN_TIMEOUT' || failedCode === 'CLAUDE_TURN_TIMEOUT'
              || (failedRetryable && failedCode !== 'CODEX_TURN_FAILED' && failedCode !== 'CLAUDE_TURN_FAILED')
              || transient(failedMsg)
            const tries = (this.transientTries.get(assignmentId) ?? 0) + 1
            if (!handedOff && failedMsg && retryableTurnFailure && tries <= TRANSIENT_TRIES) {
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
                this.scheduleTransientRetry(ref, assignmentId, page.throughSeq, failedMsg, tries)
                break
              }
            }
            if (!stillOwnsWatch()) break
            this.transientTries.delete(assignmentId)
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
            this.transientTries.delete(assignmentId)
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
      if (this.watchers.get(ticketId) === controller) this.watchers.delete(ticketId)
    })
  }

  private scheduleTransientRetry(
    ref: AttemptRef,
    assignmentId: string,
    afterSeq: number,
    failedMsg: string,
    tries: number,
  ): void {
    const ticketId = ref.scope.ticketId
    const existing = this.retryTimers.get(assignmentId)
    if (existing) {
      clearTimeout(existing)
      this.retryTimers.delete(assignmentId)
    }
    const baseMs = this.deps.transientBackoffMs ?? DEFAULT_TRANSIENT_BACKOFF_MS
    const schedule = (delayMs: number) => {
      this.modelRetries.set(ticketId, { attempt: tries, delayMs, at: nowIso(), error: failedMsg.slice(0, 200) })
      const timer = setTimeout(() => {
        this.retryTimers.delete(assignmentId)
        if (this.deps.closing()) return
        const ticket = this.deps.store.tickets.get(ticketId)
        if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId || !this.deps.store.execution.isCurrentFence(ref)) {
          this.modelRetries.delete(ticketId)
          return
        }
        if (this.deps.paused()) { schedule(SLOT_WAIT_MS); return }
        try { this.deps.slots.reserve(ticketId, 'wake') } catch (failure) {
          if (failure instanceof Later) { schedule(SLOT_WAIT_MS); return }
          this.transientTries.delete(assignmentId)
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
        void this.deps.gateway.dispatch({
          version: 1,
          commandId: `retry:${ref.attemptId}:${turn.id}`,
          ordinal: this.deps.store.execution.nextCommandOrdinal(ref.attemptId),
          ref,
          issuedAt: nowIso(),
          kind: 'submit',
          turn,
        }).then(receipt => {
          if (receipt.state === 'rejected') {
            this.deps.runningTickets.delete(ticketId)
            this.deps.slots.free(ticketId)
            this.transientTries.delete(assignmentId)
            this.failTransient(ticketId, assignmentId, receipt.error.message)
            return
          }
          this.watch(ref, assignmentId, afterSeq, turn.id)
        }).catch(err => {
          this.deps.runningTickets.delete(ticketId)
          this.deps.slots.free(ticketId)
          this.transientTries.delete(assignmentId)
          this.failTransient(ticketId, assignmentId, err instanceof Error ? err.message : String(err))
        })
      }, delayMs)
      timer.unref?.()
      this.retryTimers.set(assignmentId, timer)
    }
    schedule(baseMs * 2 ** (tries - 1))
  }

  private failTransient(ticketId: string, assignmentId: string, summary: string): void {
    settleHostedOutcome(this.deps, ticketId, assignmentId, { state: 'failed', summary })
  }
}
