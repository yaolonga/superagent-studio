/** Built-in DSH execution driver wrapping `DshExecutor` behind `ExecutionDriver` and `LegacyExecutionResourcePort`. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { runningAssignment, type Assignment, type Ticket } from '../../core/index.ts'
import { DshExecutor, workerSessionId, type ExecutorHost } from '../../executor/dsh.ts'
import { transcriptEntry } from '../../app/context.ts'
import { preview } from '../../app/cards.ts'
import type { Sessions } from '../../app/sessions.ts'
import type { Store } from '../../app/store.ts'
import type { AcceptedOutcome } from '../application/execution-service.ts'
import type { ExecutionDriver, ExecutionInspection, ExecutionReadContext, ExecutionReadPort, LegacyExecutionResourcePort } from '../contracts/index.ts'

export interface EmbeddedDshDriverHost extends ExecutorHost {
  readonly context: Context
  readonly store: ExecutorHost['store'] & Pick<Store, 'tickets'>
  readonly sessions: ExecutorHost['sessions'] & Pick<Sessions, 'modelRetry'>
  readonly masterId: string
}

export class EmbeddedDshDriver implements ExecutionDriver<Ticket, Assignment, AcceptedOutcome> {
  readonly kind = 'embedded-dsh' as const
  private readonly executor: DshExecutor
  readonly reader: ExecutionReadPort
  readonly legacyReader: LegacyExecutionResourcePort

  constructor(private readonly host: EmbeddedDshDriverHost) {
    this.executor = new DshExecutor(host)
    const inspectEvents = async (ticketId: string) =>
      (await host.context.sessionController.inspect(workerSessionId(ticketId) as SessionId)).events

    this.legacyReader = {
      readTranscriptIndex: async (_context, ticketId) => {
        const events = await inspectEvents(ticketId)
        return events.flatMap((event, index) => {
          const entry = transcriptEntry(event)
          const said = entry?.message.content.map(block => block.type === 'text' ? block.text : `[${block.type}]`).join(' ') ?? ''
          return entry ? [{ type: entry.type, preview: preview(said).slice(0, 80), chars: JSON.stringify(entry).length,
            read: `ticket/${ticketId}/message/${index}` }] : []
        }).reverse().map(event => JSON.stringify(event)).join('\n')
      },
      readMessage: async (_context, ticketId, legacyIndex) => {
        const events = await inspectEvents(ticketId)
        const event = events[legacyIndex]
        const entry = event && transcriptEntry(event)
        if (!entry) throw new Error('Unknown transcript entry')
        return entry
      },
      readModelRetry: (_context, ticketId) => {
        if (!ticketId) return {}
        const ticket = host.store.tickets.get(ticketId)
        const running = ticket && runningAssignment(ticket) ? workerSessionId(ticketId) : undefined
        return host.sessions.modelRetry(running)
      },
      workerSessionRef: ticketId => workerSessionId(ticketId),
    }

    this.reader = {
      inspect: async (_context: ExecutionReadContext, ticketId: string): Promise<ExecutionInspection> => {
        const sessionId = workerSessionId(ticketId)
        return {
          execution: { kind: 'embedded-dsh', sessionId },
          displayRef: { kind: 'dsh-session', id: sessionId },
        }
      },
    }
  }

  prepare(ticket: Ticket, outcome: AcceptedOutcome): Ticket {
    return this.executor.prepare(ticket, outcome)
  }

  start(ticket: Ticket, assignment: Assignment): void {
    this.executor.start(ticket, assignment)
  }

  deliver(ticket: Ticket, assignment: Assignment): void {
    this.executor.deliver(ticket, assignment)
  }

  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.executor.stop(ticket, assignment, reason)
  }

  install(): void {
    this.executor.install()
  }

  resume(): void {
    this.executor.resume()
  }

  activeCount(): number {
    return this.executor.activeCount()
  }

  cancelWorkers(): Promise<void> {
    const agents = this.host.store.tickets.list()
      .map(ticket => this.host.context.agents.get(workerSessionId(ticket.id) as SessionId))
      .filter((agent): agent is Agent => agent !== undefined)
    for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
    return Promise.allSettled(agents.map(agent => agent.whenIdle())).then(() => {})
  }

  async shutdown(): Promise<void> {
    await this.executor.shutdown()
  }

  dispose(): void {
    this.executor.dispose()
  }
}
