/** Read projections (`ExecutionReadPort` & `LegacyExecutionResourcePort`) and paginated transcript enrichment for hosted agent attempts. */
import type { Prompts } from '../../../app/prompts.ts'
import type { Store } from '../../../app/store.ts'
import type {
  ExecutionInspection,
  ExecutionReadContext,
  ExecutionReadPort,
  LegacyExecutionResourcePort,
  PromptBinding,
  TranscriptEntry,
  TranscriptPage,
} from '@superagent-studio/contracts'
import type { ExecutionGateway } from '@superagent-studio/contracts/hosted'
import type { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'

export interface HostedReaderDeps {
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'execution'>
  readonly prompts: Pick<Prompts, 'current' | 'version'>
  readonly gateway: Pick<ExecutionGateway, 'readTranscript'>
  readonly readRetry: (ticketId?: string) => { attempt: number; delayMs: number; at: string; error: string } | undefined
}

/** Reads and enriches a single attempt transcript page with synthetic user entries when `user.input` was not emitted inline. */
export async function readAttemptTranscriptPage(
  deps: Pick<HostedReaderDeps, 'store' | 'gateway'>,
  ticketId: string,
  attempt: ReturnType<ExecutionLedgerStore['listAttemptsForTicket']>[number],
  cursor?: string,
): Promise<TranscriptPage> {
  const page = await deps.gateway.readTranscript(attempt, cursor)
  if (!page.entries.length) return page

  const turnsWithUser = new Set(
    page.entries.filter(e => e.role === 'user' && e.turnId).map(e => e.turnId!),
  )
  const ticket = deps.store.tickets.get(ticketId)
  const inputsById = new Map((ticket?.inputs ?? []).map(item => [item.id, item]))
  const turnInputs = new Map<string, { at: string; texts: string[] }>()
  const firstTurnId = page.entries.find(e => e.turnId)?.turnId

  const resolveInputText = (id: string): string | undefined => {
    if (id.startsWith('context-')) return undefined
    if (id.startsWith('resume-')) return attempt.startSpec?.brief.assignment || undefined
    const item = inputsById.get(id)
    if (item) {
      if (item.kind === 'text' || item.kind === 'note') return item.text.trim() || undefined
      if (item.kind === 'trigger') {
        const trigger = deps.store.triggers.get(item.triggerId)
        const base = trigger?.text.trim()
        if (base) return item.note ? `${base}\n${item.note}` : base
        return item.note?.trim() || undefined
      }
      return undefined
    }
    return deps.store.triggers.get(id)?.text.trim() || undefined
  }

  const events = deps.store.execution.readAllEvents(attempt)
  for (const ev of events) {
    if (ev.payload.kind !== 'input.evidence') continue
    const { turnId, inputIds, at } = ev.payload.receipt
    if (!turnId || turnsWithUser.has(turnId)) continue
    const slot = turnInputs.get(turnId) ?? { at, texts: [] }
    for (const id of inputIds) {
      const text = resolveInputText(id)
      if (text && !slot.texts.includes(text)) slot.texts.push(text)
    }
    if (!slot.at && at) slot.at = at
    turnInputs.set(turnId, slot)
  }

  if (firstTurnId && !turnsWithUser.has(firstTurnId)) {
    const existing = turnInputs.get(firstTurnId)
    if (!existing || !existing.texts.length) {
      const brief = attempt.startSpec?.brief.assignment?.trim() || attempt.startSpec?.brief.title?.trim()
      if (brief) turnInputs.set(firstTurnId, { at: existing?.at || attempt.createdAt, texts: [brief] })
    }
  }

  if (!turnInputs.size) return page
  const inserted = new Set<string>()
  const enriched: TranscriptEntry[] = []
  const maybePushUser = (turnId: string | undefined, fallbackAt: string) => {
    if (!turnId || turnsWithUser.has(turnId) || inserted.has(turnId)) return
    const info = turnInputs.get(turnId)
    if (!info?.texts.length) return
    inserted.add(turnId)
    enriched.push({
      id: `user-${attempt.attemptId}-${turnId}`,
      at: info.at || fallbackAt,
      role: 'user',
      kind: 'message',
      text: info.texts.join('\n\n'),
      turnId,
    })
  }
  for (const entry of page.entries) {
    if (entry.kind === 'turn-start') {
      enriched.push(entry)
      maybePushUser(entry.turnId, entry.at)
      continue
    }
    maybePushUser(entry.turnId, entry.at)
    enriched.push(entry)
  }
  return { ...page, entries: enriched }
}

/** Builds `ExecutionReadPort` and `LegacyExecutionResourcePort` backed by the execution ledger and gateway. */
export function createHostedReaders(deps: HostedReaderDeps): {
  reader: ExecutionReadPort
  legacyReader: LegacyExecutionResourcePort
} {
  const reader: ExecutionReadPort = {
    inspect: async (_ctx: ExecutionReadContext, ticketId: string): Promise<ExecutionInspection> => {
      const attempts = deps.store.execution.listAttemptsForTicket(ticketId).map(a => a.observation)
      const latestRun = deps.store.execution.listRunsForTicket(ticketId).at(-1)
      return {
        execution: { kind: 'agent-host', attempts },
        displayRef: { kind: 'execution', id: latestRun?.runId ?? ticketId },
      }
    },
    readTranscript: async (_ctx: ExecutionReadContext, ticketId: string, cursor?: string): Promise<TranscriptPage> => {
      const latestAttempt = deps.store.execution.listAttemptsForTicket(ticketId).at(-1)
      if (!latestAttempt) return { entries: [] }
      return readAttemptTranscriptPage(deps, ticketId, latestAttempt, cursor)
    },
    readPromptBindings: async (_ctx: ExecutionReadContext, ticketId: string): Promise<PromptBinding[]> => {
      const attempts = deps.store.execution.listAttemptsForTicket(ticketId)
      const seen = new Set<string>()
      for (const a of attempts) if (a.startSpec?.brief.prompt.revision) seen.add(a.startSpec.brief.prompt.revision)
      return [...seen].map(revision => ({ revision }))
    },
    readPromptVersion: async (context: ExecutionReadContext, revision: 'current' | string) => {
      if (revision === 'current') {
        const current = deps.prompts.current()
        return { revision: String(current.revision), body: current }
      }
      const num = Number(revision)
      if (!Number.isInteger(num) || num < 0) throw new Error('Unknown or inaccessible prompt version')
      const version = num === 0 && deps.prompts.current().revision === 0 ? deps.prompts.current() : deps.prompts.version(num)
      if (context.kind === 'worker') {
        const allowed = (await reader.readPromptBindings(context, context.ticketId)).some(b => b.revision === String(num))
        if (!allowed) throw new Error('Unknown or inaccessible prompt version')
      }
      return { revision: String(version.revision), body: version }
    },
  }

  const legacyReader: LegacyExecutionResourcePort = {
    readTranscriptIndex: async (context, ticketId) => {
      const page = await reader.readTranscript(context, ticketId)
      return page.entries.slice().reverse().map((entry, idx) => JSON.stringify({
        type: entry.role,
        preview: entry.text.replace(/\s+/g, ' ').slice(0, 80),
        chars: entry.text.length,
        read: `ticket/${ticketId}/message/${idx}`,
      })).join('\n')
    },
    readMessage: async (context, ticketId, legacyIndex) => {
      const page = await reader.readTranscript(context, ticketId)
      const entry = page.entries[legacyIndex]
      if (!entry) throw new Error('Unknown transcript entry')
      return entry
    },
    readModelRetry: (_context, ticketId) => {
      const retry = deps.readRetry(ticketId)
      return retry ? { model_retry: retry } : {}
    },
    workerSessionRef: () => '',
  }

  return { reader, legacyReader }
}
