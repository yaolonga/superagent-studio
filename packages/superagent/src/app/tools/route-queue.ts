import { key, threadKey } from '@superagent-studio/core'
import type { QueuedAcceptance } from '../../execution/application/route-policy.ts'
import type { Store } from '../store.ts'

const ROUTING_LIMIT = 4

type Request = { triggerId: string; accept: boolean; ticketId?: string }
type Entry = {
  keys: string[]
  directAccept: boolean
  missingTicket: boolean
  running: boolean
  start(): void
}

/** One queue for both routing tools of the main Session, including overlapping tool calls. */
export class RouteQueue {
  private readonly entries = new Set<Entry>()

  constructor(private readonly store: Pick<Store, 'triggers' | 'threads' | 'tickets'>, private readonly requestPass: () => void,
    private readonly lifetime?: AbortSignal) {}

  async run<T>({ triggerId, accept, ticketId }: Request, caller: AbortSignal,
    decide: (signal: AbortSignal, queued: QueuedAcceptance) => Promise<T>): Promise<T> {
    const signal = this.lifetime ? AbortSignal.any([caller, this.lifetime]) : caller
    signal.throwIfAborted()
    const queued = performance.now()
    const trigger = this.store.triggers.get(triggerId)
    const threads = trigger?.threads.map(threadKey) ?? []
    const evaluation = threads[0] ? this.store.threads.get(threads[0])?.evaluating : undefined
    const batch = evaluation?.triggerIds.includes(triggerId) ? evaluation : undefined
    const evalId = batch?.id
    // Accept subscribes the ticket to every thread of every trigger in the Eval, including secondary references.
    if (accept && batch) {
      for (const id of batch.triggerIds) {
        if (id === triggerId) continue
        for (const ref of this.store.triggers.get(id)?.threads ?? []) threads.push(threadKey(ref))
      }
    }
    const keys = ['trigger:' + triggerId, ...threads.map(id => 'thread:' + id)]
    // A later attach/stop may name the ticket that this Eval is about to create.
    if (accept && evalId) keys.push('ticket:' + key('ticket', evalId))
    if (ticketId) keys.push('ticket:' + ticketId)
    const turn = Promise.withResolvers<void>()
    const entry = {
      keys, directAccept: accept && !evalId, missingTicket: !!ticketId && !this.store.tickets.get(ticketId),
      running: false, start: turn.resolve,
    }
    this.entries.add(entry)
    const cancel = () => turn.reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      this.advance()
      await turn.promise
      signal.throwIfAborted()
      return await decide(signal, { queueMs: Math.round(performance.now() - queued), evalId })
    } finally {
      signal.removeEventListener('abort', cancel)
      this.entries.delete(entry)
      this.advance()
      // Effects.enqueue already wakes accepted workers. An extra evaluateDue during dispatch can replace a direct Eval.
      if (!this.entries.size && !signal.aborted) this.requestPass()
    }
  }

  private advance(): void {
    let free = ROUTING_LIMIT - [...this.entries].filter(entry => entry.running).length
    const claimed = new Set<string>()
    let directAccept = false
    for (const entry of this.entries) {
      if (!free) break
      // Direct accept IDs depend on the commit time. Only unresolved targets need to wait for them.
      const blocked = (directAccept && entry.missingTicket) || entry.keys.some(id => claimed.has(id))
      if (!entry.running && !blocked) {
        entry.running = true
        entry.start()
        free--
      }
      // A waiting entry reserves its keys, but never occupies a slot. A→B then B→C must remain ordered.
      for (const id of entry.keys) claimed.add(id)
      directAccept ||= entry.directAccept
    }
  }
}
