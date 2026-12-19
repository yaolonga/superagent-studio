/** Runtime-local signals for transitions that cannot be reconstructed from current Ticket state. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { DomainEvent, OutboundMessage } from '@superagent-studio/core'
import { ticketOfSession } from '../execution/application/ticket-execution.ts'
import type { Store } from './store.ts'

export type ActivityKind = 'received' | 'evaluating' | 'direct' | 'routed' | 'ended' | 'reply'
  | 'input' | 'assistant' | 'tool' | 'turn' | 'warning'
export interface ActivitySignal {
  id: string
  at: string
  kind: ActivityKind
  ticketId?: string
  source?: string
  status?: 'running' | 'done' | 'error'
}

/** Never retain a SessionEvent, outbound text, tool arguments, or an entire domain event. */
export class MonitorActivity {
  private readonly signals: ActivitySignal[] = []
  private sequence = 0

  private add(signal: Omit<ActivitySignal, 'id'>) {
    this.signals.push({ ...signal, id: `live:${++this.sequence}` })
    if (this.signals.length > 96) this.signals.shift()
  }

  recent(): readonly ActivitySignal[] { return this.signals }

  /** Called after the transaction commits, including its subscription fan-out. */
  domain(store: Store, event: DomainEvent) {
    const { at } = event
    switch (event.type) {
      case 'trigger.received': {
        const { triggerId } = event.data
        const source = store.triggers.get(triggerId)?.source
        if (!source) return
        this.add({ at, kind: 'received', source })
        for (const ticketId of store.triggers.disposition(triggerId)?.fanout ?? []) {
          this.add({ at, kind: 'direct', source, ticketId })
        }
        break
      }
      case 'eval.started': this.add({ at, kind: 'evaluating' }); break
      case 'decision.recorded': {
        if (event.data.kind !== 'accept' && event.data.kind !== 'reopen') return
        const ticketId = store.decisions.get(event.data.decisionId)?.ticketId
        if (ticketId) this.add({ at, kind: 'routed', ticketId })
        break
      }
      case 'ticket.ended': this.add({ at, kind: 'ended', ticketId: event.data.ticketId }); break
    }
  }

  sent(message: Pick<OutboundMessage, 'channel' | 'ticketId'>) {
    this.add({ at: new Date().toISOString(), kind: 'reply', source: message.channel.source,
      ...(message.ticketId ? { ticketId: message.ticketId } : {}) })
  }

  listen(ctx: Context) {
    return ctx.on('session/event', (session, event) => {
      const ticketId = ticketOfSession(session.id)
      if (ticketId) this.embedded(ticketId, event)
    })
  }

  /** DSH transcript entries have no timestamp. Stamp only newly observed events, never replay history on poll. */
  embedded(ticketId: string, event: SessionEvent) {
    const at = new Date().toISOString()
    switch (event.type) {
      case 'turn/start': case 'turn/end': this.add({ ticketId, at, kind: 'turn' }); break
      case 'user/message': this.add({ ticketId, at, kind: 'input' }); break
      case 'assistant/message': {
        const tool = event.data.message.content.some(block => block.type === 'tool-call')
        this.add({ ticketId, at, ...(tool ? { kind: 'tool', status: 'running' } : { kind: 'assistant' }) })
        break
      }
      case 'tool/result': this.add({ ticketId, at, kind: 'tool', status: event.data.error || event.data.message.isError ? 'error' : 'done' }); break
    }
  }
}
