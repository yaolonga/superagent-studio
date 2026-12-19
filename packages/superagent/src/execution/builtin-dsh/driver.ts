/** Built-in DSH execution driver wrapping `DshExecutor` behind `ExecutionDriver`, `ExecutionReadPort`, and `LegacyExecutionResourcePort`. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { runningAssignment, type Assignment, type Ticket } from '@superagent-studio/core'
import { DshExecutor, type ExecutorHost } from '../../executor/dsh.ts'
import { workerSessionId } from '../application/ticket-execution.ts'
import { transcriptEntry } from '../../app/context.ts'
import { preview } from '../../app/cards.ts'
import type { Sessions } from '../../app/sessions.ts'
import type { Prompts } from '../../app/prompts.ts'
import type { Store } from '../../app/store.ts'
import { KV } from '../../kv.ts'
import type { AcceptedOutcome } from '../application/execution-service.ts'
import { compactToolArgs, mergeToolTranscriptEntry, settleRunningToolEntries, sliceTranscriptPage } from '@superagent-studio/contracts/transcript-page'
import type { ExecutionDriver, ExecutionInspection, ExecutionReadContext, ExecutionReadPort, LegacyExecutionResourcePort,
  PromptBinding, TranscriptEntry, TranscriptPage, TranscriptToolMeta } from '@superagent-studio/contracts'

function inferDshToolCategory(name: string): TranscriptToolMeta['category'] {
  const lower = name.toLowerCase()
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('exec') || lower.includes('command')) return 'command'
  if (lower.includes('orchestrator') || lower.includes('mcp')) return 'mcp'
  if (lower.includes('search') || lower.includes('grep') || lower.includes('glob') || lower.includes('find') || lower.includes('web')) return 'search'
  if (lower.includes('read') || lower.includes('write') || lower.includes('edit') || lower.includes('patch') || lower.includes('file')) return 'file'
  return 'tool'
}

function summarizeDshToolCall(name: string, rawArgs: string): { summary: string; detail?: string } {
  const compact = compactToolArgs(rawArgs)
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>
    const detail = JSON.stringify(parsed, null, 2)
    const headline = ['command', 'cmd', 'path', 'file', 'resource', 'query', 'url', 'ticket_id', 'question']
      .map(key => parsed[key])
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
    return { summary: headline ? compactToolArgs(headline, 120) : compact || name, detail }
  } catch {
    return { summary: compact || name, ...(rawArgs.trim() ? { detail: rawArgs } : {}) }
  }
}

function extractBlockTexts(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .map(block => block.type === 'text' && typeof block.text === 'string' ? block.text : '')
    .filter(Boolean)
    .join('\n')
    .trim()
}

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
        const all: TranscriptEntry[] = []
        let currentTurnId: string | undefined

        events.forEach((event, index) => {
          if (event.type === 'turn/start') {
            currentTurnId = `turn-${event.data.turn}`
            all.push({ id: `turn-start-${index}`, at: '', role: 'system', kind: 'turn-start', text: `Turn ${event.data.turn}`, turnId: currentTurnId })
            return
          }
          if (event.type === 'turn/end') {
            const rawReason = event.data.reason as string | { kind?: string } | undefined
            const reason = typeof rawReason === 'string'
              ? rawReason
              : (rawReason && typeof rawReason === 'object' && typeof rawReason.kind === 'string' ? rawReason.kind : 'ended')
            const failed = reason === 'error' || reason === 'failed' || reason === 'aborted'
            settleRunningToolEntries(all, failed ? 'error' : 'done', currentTurnId)
            all.push({ id: `turn-end-${index}`, at: '', role: 'system', kind: 'turn-end', text: `Turn ${reason}`, ...(currentTurnId ? { turnId: currentTurnId } : {}) })
            return
          }
          if (event.type === 'user/message') {
            const text = extractBlockTexts(event.data.content as ReadonlyArray<{ type: string; text?: string }>)
            if (text) all.push({ id: String(index), at: '', role: 'user', kind: 'message', text, ...(currentTurnId ? { turnId: currentTurnId } : {}) })
            return
          }
          if (event.type === 'assistant/message') {
            const turnId = `turn-${event.data.turn}`
            currentTurnId = turnId
            const blocks = event.data.message.content as ReadonlyArray<{
              type: string
              text?: string
              id?: string
              name?: string
              arguments?: string
            }>
            const reasoningTexts: string[] = []
            const messageTexts: string[] = []
            const flushText = (subIndex: number) => {
              if (reasoningTexts.length > 0) {
                all.push({ id: `${index}-r-${subIndex}`, at: '', role: 'assistant', kind: 'reasoning', text: reasoningTexts.splice(0).join('\n'), turnId })
              }
              if (messageTexts.length > 0) {
                all.push({ id: `${index}-m-${subIndex}`, at: '', role: 'assistant', kind: 'message', text: messageTexts.splice(0).join('\n'), turnId })
              }
            }
            blocks.forEach((block, blockIndex) => {
              if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) {
                reasoningTexts.push(block.text.trim())
              } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
                messageTexts.push(block.text.trim())
              } else if (block.type === 'tool-call' && typeof block.name === 'string') {
                flushText(blockIndex)
                const rawArgs = typeof block.arguments === 'string' ? block.arguments : ''
                const { summary, detail } = summarizeDshToolCall(block.name, rawArgs)
                mergeToolTranscriptEntry(all, {
                  id: `${index}-t-${blockIndex}`,
                  at: '',
                  role: 'tool',
                  kind: 'tool',
                  text: `${block.name}: ${summary}`,
                  turnId,
                  tool: {
                    ...(block.id ? { callId: block.id } : {}),
                    category: inferDshToolCategory(block.name),
                    name: block.name,
                    summary,
                    ...(detail ? { detail } : {}),
                    status: 'running',
                  },
                })
              }
            })
            flushText(blocks.length)
            return
          }
          if (event.type === 'tool/result') {
            const turnId = `turn-${event.data.turn}`
            const msg = event.data.message as { toolCallId?: string; isError?: boolean; content: ReadonlyArray<{ type: string; text?: string }> }
            const rawOut = extractBlockTexts(msg.content) || event.data.error?.reason || ''
            const output = rawOut.length > 8000 ? `${rawOut.slice(0, 8000)}\n…(truncated)` : rawOut
            const failed = Boolean(msg.isError || event.data.error)
            mergeToolTranscriptEntry(all, {
              id: String(index),
              at: '',
              role: 'tool',
              kind: 'tool',
              text: output || (failed ? 'Tool error' : 'Tool completed'),
              turnId,
              tool: {
                ...(msg.toolCallId ? { callId: msg.toolCallId } : {}),
                category: 'tool',
                name: 'Tool',
                summary: compactToolArgs(output, 120) || (failed ? 'error' : 'completed'),
                ...(output ? { output } : {}),
                status: failed ? 'error' : 'done',
              },
            })
          }
        })
        return sliceTranscriptPage(all, cursor)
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
