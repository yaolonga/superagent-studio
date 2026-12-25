/** A contiguous window rooted at the cursor the reader explicitly opened. */
import type { TranscriptEntry, TranscriptPage } from '@superagent-studio/contracts'

interface History {
  latest: TranscriptPage
  entries: TranscriptEntry[]
  nextCursor?: string
  budget: number
}

function synthetic(entry: TranscriptEntry, attemptId?: string) {
  return attemptId && entry.role === 'user' && entry.turnId && entry.id === `user-${attemptId}-${entry.turnId}`
}

function combine(older: TranscriptEntry[], newer: TranscriptEntry[], attemptId?: string) {
  const entries = new Map(older.map(entry => [entry.id, entry]))
  for (const entry of newer) entries.set(entry.id, entry)
  // A turn split across pages can have a receipt-derived placeholder on one and the real user input on the other.
  for (const entry of entries.values()) {
    if (attemptId && entry.role === 'user' && entry.turnId && !synthetic(entry, attemptId)) {
      entries.delete(`user-${attemptId}-${entry.turnId}`)
    }
  }
  return [...entries.values()]
}

export function prependHistory(older: TranscriptPage, current: TranscriptPage | History, attemptId?: string): History {
  const entries = combine(older.entries, current.entries, attemptId)
  const latest = 'latest' in current ? current.latest : current
  // Explicit page loads can extend the window. Polling alone must never turn it into an unbounded log.
  return { latest, entries, nextCursor: older.nextCursor, budget: entries.length + 100 }
}

export function advanceHistory(history: History | undefined, latest: TranscriptPage | undefined, attemptId?: string): History | undefined {
  if (!history || !latest) return undefined
  if (history.latest === latest) return history
  const previous = history.latest
  if (!latest.nextCursor || (latest.total ?? Infinity) < (previous.total ?? 0)) return undefined
  const adjacent = previous.total !== undefined && latest.nextCursor === `before:${previous.total}`
  const ids = new Set(previous.entries.filter(e => !synthetic(e, attemptId)).map(e => e.id))
  // A refresh after a long pause can skip entire pages. Keep the server's new cursor, never join across a gap.
  if (!adjacent && !latest.entries.some(e => ids.has(e.id))) return undefined
  const entries = combine(history.entries, latest.entries, attemptId)
  return entries.length <= history.budget ? { ...history, latest, entries } : undefined
}
