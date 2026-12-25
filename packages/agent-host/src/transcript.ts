/**
 * Projects persisted `AgentHost` execution events and attempt observation into paginated UI `TranscriptPage` entries,
 * including legacy plain-text tool progress parsing and settling unfinished tool rows on terminal turns.
 */
import { mergeToolTranscriptEntry, settleRunningToolEntries, sliceTranscriptPage } from '@superagent-studio/contracts/transcript-page'
import type { TranscriptEntry, TranscriptPage, TranscriptToolMeta } from '@superagent-studio/contracts'
import type { AttemptObservation, ExecutionEvent } from '@superagent-studio/contracts/hosted'

/** Parses legacy plain-text Codex progress rows stored prior to structured `payload.tool` enrichment. */
function parseLegacyToolProgress(nativeKind: string | undefined, text: string): TranscriptToolMeta | undefined {
  if (nativeKind === 'command_execution' || text.startsWith('Running command: ') || text.startsWith('Command ')) {
    if (text.startsWith('Running command: ')) {
      const cmd = text.slice('Running command: '.length).trim()
      return { category: 'command', name: 'Shell', summary: cmd, detail: cmd, status: 'running' }
    }
    const match = /^Command\s+([a-zA-Z_-]+)(?:\s+\(exit\s+(-?\d+)\))?:\s*(.+)$/s.exec(text)
    if (match) {
      const statusText = match[1]!
      const exitCode = match[2] !== undefined ? Number(match[2]) : undefined
      const cmd = match[3]!.trim()
      const failed = statusText === 'failed' || statusText === 'error' || (exitCode !== undefined && exitCode !== 0)
      return {
        category: 'command',
        name: 'Shell',
        summary: cmd,
        detail: cmd,
        status: failed ? 'error' : 'done',
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
    }
    return { category: 'command', name: 'Shell', summary: text, detail: text, status: 'done' }
  }
  if (nativeKind === 'mcp_tool_call' || text.startsWith('Calling MCP ') || text.startsWith('MCP ')) {
    if (text.startsWith('Calling MCP ')) {
      const name = text.slice('Calling MCP '.length).trim()
      return { category: 'mcp', name, summary: name, status: 'running' }
    }
    const match = /^MCP\s+(\S+)\s+([a-zA-Z_-]+)(?::\s*(.+))?$/s.exec(text)
    if (match) {
      const name = match[1]!
      const statusText = match[2]!
      const output = match[3]?.trim()
      const failed = statusText === 'failed' || statusText === 'error' || Boolean(output && !text.includes('completed'))
      return { category: 'mcp', name, summary: name, ...(output ? { output } : {}), status: failed ? 'error' : 'done' }
    }
    return { category: 'mcp', name: 'MCP', summary: text, status: 'done' }
  }
  if (nativeKind === 'file_change' || text.startsWith('Files changed: ')) {
    const summary = text.replace(/^Files changed:\s*/, '').trim()
    return { category: 'file', name: 'Files', summary, detail: summary, status: 'done' }
  }
  if (nativeKind === 'web_search' || text.startsWith('Web search: ')) {
    const summary = text.replace(/^Web search:\s*/, '').trim()
    return { category: 'search', name: 'Web Search', summary, detail: summary, status: 'done' }
  }
  return undefined
}

/** Single-event rendering is shared by the full projection and the append-only page index. */
export function transcriptEntry(event: ExecutionEvent, currentTurnId?: string): TranscriptEntry | undefined {
  const { payload, eventId: id, occurredAt: at } = event
  switch (payload.kind) {
    case 'user.input': return { id, at, role: 'user', kind: 'message', text: payload.text, turnId: payload.turnId }
    case 'turn.started': return {
      id, at, role: 'system', kind: 'turn-start', text: `Turn started: ${payload.turnId}`, turnId: payload.turnId,
    }
    case 'turn.ended': return {
      id, at, role: 'system', kind: 'turn-end', turnId: payload.turnId,
      text: `Turn ${payload.status}${payload.error ? `: ${payload.error.message}` : ''}`,
    }
    case 'warning': return {
      id, at, role: 'system', kind: 'warning', text: `Warning (${payload.error.code}): ${payload.error.message}`,
      ...(currentTurnId ? { turnId: currentTurnId } : {}),
    }
    case 'result.candidate': {
      const text = payload.content.map(c =>
        c.kind === 'text' ? c.text : c.kind === 'resource' ? `[resource:${c.uri}]` : `[${c.kind}:${c.path}]`,
      ).join('\n').trim()
      if (text) return { id, at, role: 'assistant', kind: 'message', text, turnId: payload.turnId }
      return
    }
    case 'progress': {
      const turnId = payload.turnId ?? currentTurnId
      const base = { id, at, text: payload.text, ...(turnId ? { turnId } : {}) }
      const tool = payload.tool
        ? { ...(payload.itemId ? { callId: payload.itemId } : {}), ...payload.tool }
        : parseLegacyToolProgress(payload.nativeKind, payload.text)
      if (tool) return { ...base, role: 'tool', kind: 'tool', tool }
      if (!payload.text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) return
      const reasoning = payload.nativeKind === 'reasoning' || payload.nativeKind === 'thinking'
      return { ...base, role: 'assistant', kind: reasoning ? 'reasoning' : 'message' }
    }
  }
}

export function turnToolStatus(status: 'completed' | 'failed' | 'interrupted', obs?: AttemptObservation) {
  const exitMsg = obs?.exit?.error?.message
  return status === 'failed' || (status === 'interrupted' && exitMsg !== 'completed' && exitMsg !== 'merged') ? 'error' : 'done'
}

export function settleObservedTools(entries: TranscriptEntry[], obs?: AttemptObservation) {
  if (obs && obs.state !== 'running' && obs.state !== 'starting') {
    const exitMsg = obs.exit?.error?.message
    const failed = obs.exit?.kind === 'failure' || (obs.exit?.kind === 'cancelled' && exitMsg !== 'completed' && exitMsg !== 'merged')
    settleRunningToolEntries(entries, failed ? 'error' : 'done')
  }
}

/** Public full projection for callers that already have an event array. */
export function projectHostedTranscript(
  events: readonly ExecutionEvent[],
  obs: AttemptObservation | undefined,
  cursor?: string,
): TranscriptPage {
  const entries: TranscriptEntry[] = []
  const pendingUsers = new Map<string, TranscriptEntry[]>()
  let currentTurnId: string | undefined
  const flushUsers = (turnId?: string) => {
    if (!turnId) return
    const pending = pendingUsers.get(turnId)
    if (!pending) return
    for (const entry of pending) entries.push(entry)
    pendingUsers.delete(turnId)
  }
  for (const event of events) {
    const { payload } = event
    const entry = transcriptEntry(event, currentTurnId)
    if (payload.kind === 'progress') flushUsers(payload.turnId ?? currentTurnId)
    if (!entry) continue
    if (payload.kind === 'user.input' && currentTurnId !== payload.turnId) {
      const pending = pendingUsers.get(payload.turnId) ?? []
      pending.push(entry)
      pendingUsers.set(payload.turnId, pending)
      continue
    }
    if (entry.tool) {
      mergeToolTranscriptEntry(entries, { ...entry, tool: entry.tool })
      continue
    }
    if (payload.kind === 'result.candidate') {
      const last = entries.findLast(e => e.role === 'assistant' && e.kind === 'message' && (!e.turnId || e.turnId === payload.turnId))
      if (last?.text.trim() === entry.text) continue
    }
    if (payload.kind === 'turn.ended') {
      flushUsers(payload.turnId)
      settleRunningToolEntries(entries, turnToolStatus(payload.status, obs), payload.turnId)
    }
    entries.push(entry)
    if (payload.kind === 'turn.started') {
      currentTurnId = payload.turnId
      flushUsers(currentTurnId)
    }
  }
  for (const remaining of pendingUsers.values()) for (const entry of remaining) entries.push(entry)
  settleObservedTools(entries, obs)
  return sliceTranscriptPage(entries, cursor)
}
