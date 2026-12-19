/** Shared transcript pagination & tool summary formatting helpers across execution drivers. */
import type { TranscriptEntry, TranscriptPage, TranscriptToolMeta } from '../contracts/index.ts'

const DEFAULT_PAGE_SIZE = 50
const BEFORE_PREFIX = 'before:'

/**
 * Slices a chronological transcript entry array.
 * Without a cursor, returns the latest window (`pageSize` items) so long sessions focus on recent turns
 * and exposes `nextCursor: "before:<start>"` when earlier entries exist.
 */
export function sliceTranscriptPage(entries: TranscriptEntry[], cursor?: string, pageSize = DEFAULT_PAGE_SIZE): TranscriptPage {
  const total = entries.length
  if (total === 0) return { entries: [], total: 0 }

  if (cursor && !cursor.startsWith(BEFORE_PREFIX)) {
    const offset = Math.max(0, Number(cursor) || 0)
    const slice = entries.slice(offset, offset + pageSize)
    return {
      entries: slice,
      total,
      ...(offset + pageSize < total ? { nextCursor: String(offset + pageSize) } : {}),
    }
  }

  const end = cursor?.startsWith(BEFORE_PREFIX)
    ? Math.min(total, Math.max(0, Number(cursor.slice(BEFORE_PREFIX.length)) || 0))
    : total
  const start = Math.max(0, end - pageSize)
  const slice = entries.slice(start, end)
  return {
    entries: slice,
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
      const isGenericResult = incoming.tool.name === 'Tool' && incoming.tool.category === 'tool'
      entries[i] = {
        ...prev,
        at: incoming.at || prev.at,
        text: incoming.text || prev.text,
        tool: {
          ...prev.tool,
          ...incoming.tool,
          category: isGenericResult ? prev.tool.category : incoming.tool.category,
          name: isGenericResult ? prev.tool.name : incoming.tool.name,
          summary: isGenericResult && prev.tool.summary ? prev.tool.summary : incoming.tool.summary,
          detail: incoming.tool.detail ?? prev.tool.detail,
          output: incoming.tool.output ?? prev.tool.output,
        },
      }
      return
    }
  }
  entries.push(incoming)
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
