/** Built-in DSH execution driver wrapping `DshExecutor` behind `ExecutionDriver`, `ExecutionReadPort`, and `LegacyExecutionResourcePort`. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { runningAssignment, type Assignment, type Ticket } from '../../core/index.ts'
import { DshExecutor, workerSessionId, type ExecutorHost } from '../../executor/dsh.ts'
import { transcriptEntry } from '../../app/context.ts'
import { preview } from '../../app/cards.ts'
import type { Sessions } from '../../app/sessions.ts'
import type { Prompts } from '../../app/prompts.ts'
import type { Store } from '../../app/store.ts'
import { KV } from '../../kv.ts'
import type { AcceptedOutcome } from '../application/execution-service.ts'
import type { ExecutionDriver, ExecutionInspection, ExecutionReadContext, ExecutionReadPort, LegacyExecutionResourcePort,
  PromptBinding, TranscriptEntry, TranscriptPage } from '../contracts/index.ts'

export interface EmbeddedDshDriverHost extends ExecutorHost {
  readonly context: Context
  readonly store: ExecutorHost['store'] & Pick<Store, 'tickets' | 'get'>
  readonly sessions: ExecutorHost['sessions'] & Pick<Sessions, 'modelRetry' | 'promptVersion' | 'mayRead'>
  readonly prompts?: Pick<Prompts, 'current' | 'version'>
  readonly masterId: string
}

/** Built-in DSH ExecutionDriver adapter delegating ticket lifecycle and read ports to DshExecutor. */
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
      readTranscript: async (_context: ExecutionReadContext, ticketId: string, cursor?: string): Promise<TranscriptPage> => {
        const events = await inspectEvents(ticketId)
        const all: TranscriptEntry[] = events.flatMap((event, index) => {
          const entry = transcriptEntry(event)
          if (!entry) return []
          const text = entry.message.content.map(block => block.type === 'text' ? block.text : `[${block.type}]`).join(' ')
          const role = entry.type === 'user/message' ? 'user' : entry.type === 'assistant/message' ? 'assistant' : 'system'
          return [{ id: String(index), at: '', role, text }]
        })
        const offset = cursor ? Math.max(0, Number(cursor) || 0) : 0
        const pageSize = 50
        const entries = all.slice(offset, offset + pageSize)
        return { entries, ...(offset + pageSize < all.length ? { nextCursor: String(offset + pageSize) } : {}) }
      },
      readPromptBindings: async (_context: ExecutionReadContext, ticketId: string): Promise<PromptBinding[]> => {
        const revisions = host.store.get(KV.sessions.prompts(workerSessionId(ticketId))) ?? []
        return revisions.map(revision => ({ revision: String(revision) }))
      },
      readPromptVersion: async (context: ExecutionReadContext, revision: 'current' | string) => {
        const subject = context.kind === 'worker' ? context.subjectKey : host.masterId
        if (revision === 'current') {
          const current = host.sessions.promptVersion(subject)
          return { revision: String(current.revision), body: current }
        }
        const num = Number(revision)
        if (!Number.isInteger(num) || num < 0 || !host.prompts) throw new Error('Unknown or inaccessible prompt version')
        if (context.kind === 'worker' && !host.sessions.mayRead(subject, num)) {
          throw new Error('Unknown or inaccessible prompt version')
        }
        const version = num === 0 && host.prompts.current().revision === 0 ? host.prompts.current() : host.prompts.version(num)
        return { revision: String(version.revision), body: version }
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

  runningTicketIds(): string[] {
    return this.executor.runningTicketIds()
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
