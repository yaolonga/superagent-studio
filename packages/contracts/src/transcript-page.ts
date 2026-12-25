/** Shared transcript pagination & tool summary formatting helpers across execution drivers. */
import type { TranscriptEntry, TranscriptPage, TranscriptToolMeta } from './index.js'

const DEFAULT_PAGE_SIZE = 50
const BEFORE_PREFIX = 'before:'

/**
 * Slices a chronological transcript entry array.
 * Without a cursor, returns the latest window (`pageSize` items) so long sessions focus on recent turns
 * and exposes `nextCursor: "before:<start>"` when earlier entries exist.
 */
export function sliceTranscriptPage(entries: TranscriptEntry[], cursor?: string, pageSize = DEFAULT_PAGE_SIZE): TranscriptPage {
  const { start, end, ...page } = transcriptWindow(entries.length, cursor, pageSize)
  return { entries: entries.slice(start, end), ...page }
}

/** The same cursor contract for projections which fetch only the requested range from storage. */
export function transcriptWindow(total: number, cursor?: string, pageSize = DEFAULT_PAGE_SIZE) {
  if (total === 0) return { start: 0, end: 0, total }
  if (cursor && !cursor.startsWith(BEFORE_PREFIX)) {
    const offset = Math.max(0, Number(cursor) || 0)
    return {
      start: Math.min(total, Math.trunc(offset)), end: Math.min(total, Math.trunc(offset + pageSize)),
      total,
      ...(offset + pageSize < total ? { nextCursor: String(offset + pageSize) } : {}),
    }
  }

  const end = cursor?.startsWith(BEFORE_PREFIX)
    ? Math.min(total, Math.max(0, Number(cursor.slice(BEFORE_PREFIX.length)) || 0))
    : total
  const start = Math.max(0, end - pageSize)
  return {
    start: Math.trunc(start), end: Math.trunc(end),
    total,
    ...(start > 0 ? { nextCursor: `${BEFORE_PREFIX}${start}`, hasEarlier: true } : {}),
  }
}

/** Merges or appends a tool transcript entry, updating an existing `running` entry in place on completion. */
export function mergeToolTranscriptEntry(
  entries: TranscriptEntry[],
  incoming: TranscriptEntry & { tool: TranscriptToolMeta },
): void {
  const { callId, category, name, summary } = incoming.tool
  for (let i = entries.length - 1; i >= 0; i--) {
    const prev = entries[i]!
    if (prev.kind !== 'tool' || !prev.tool) continue
    const sameCall = callId && prev.tool.callId ? prev.tool.callId === callId : false
    const samePendingFallback = !callId && prev.tool.status === 'running'
      && prev.tool.category === category
      && prev.tool.name === name
      && (prev.tool.summary === summary || !summary)
    if (sameCall || samePendingFallback) {
      entries[i] = mergeMatchedTool({ ...prev, tool: prev.tool }, incoming)
      return
    }
  }
  entries.push(incoming)
}

/** Apply an update already matched to its original call, even when an adapter omits its call ID. */
export function mergeMatchedTool(
  previous: TranscriptEntry & { tool: TranscriptToolMeta },
  incoming: TranscriptEntry & { tool: TranscriptToolMeta },
) {
  const generic = incoming.tool.name === 'Tool' && incoming.tool.category === 'tool'
  return {
    ...previous,
    at: incoming.at || previous.at,
    text: incoming.text || previous.text,
    tool: {
      ...previous.tool,
      ...incoming.tool,
      category: generic ? previous.tool.category : incoming.tool.category,
      name: generic ? previous.tool.name : incoming.tool.name,
      summary: generic && previous.tool.summary ? previous.tool.summary : incoming.tool.summary,
      detail: incoming.tool.detail ?? previous.tool.detail,
      output: incoming.tool.output ?? previous.tool.output,
    },
  }
}

/** Formats concise one-line text for tool arguments or JSON payloads without dumping huge blobs. */
export function compactToolArgs(raw: string | undefined, max = 120): string {
  if (!raw) return ''
  const compact = raw.replace(/\s+/g, ' ').trim()
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact
}

/** Finalizes any still-`running` tool entries (scoped to `turnId` if supplied) once a turn or attempt is no longer active. */
export function settleRunningToolEntries(
  entries: TranscriptEntry[],
  status: 'done' | 'error',
  turnId?: string,
): void {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.kind !== 'tool' || !entry.tool || entry.tool.status !== 'running') continue
    if (turnId && entry.turnId && entry.turnId !== turnId) continue
    entries[i] = {
      ...entry,
      tool: { ...entry.tool, status },
    }
  }
}
