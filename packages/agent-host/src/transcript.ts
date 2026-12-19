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

/** Projects raw hosted execution events and optional attempt observation into a paginated transcript view. */
export function projectHostedTranscript(
  events: readonly ExecutionEvent[],
  obs: AttemptObservation | undefined,
  cursor?: string,
): TranscriptPage {
  const entries: TranscriptEntry[] = []
  const pendingUsers = new Map<string, TranscriptEntry[]>()
  let currentTurnId: string | undefined

  const flushUsers = (turnId: string | undefined) => {
    if (!turnId) return
    const list = pendingUsers.get(turnId)
    if (!list?.length) return
    entries.push(...list)
    pendingUsers.delete(turnId)
  }

  for (const event of events) {
    const { payload } = event
    if (payload.kind === 'user.input') {
      const entry: TranscriptEntry = {
        id: event.eventId,
        at: event.occurredAt,
        role: 'user',
        kind: 'message',
        text: payload.text,
        turnId: payload.turnId,
      }
      if (currentTurnId === payload.turnId) entries.push(entry)
      else pendingUsers.set(payload.turnId, [...(pendingUsers.get(payload.turnId) ?? []), entry])
    } else if (payload.kind === 'turn.started') {
      currentTurnId = payload.turnId
      entries.push({
        id: event.eventId,
        at: event.occurredAt,
        role: 'system',
        kind: 'turn-start',
        text: `Turn started: ${payload.turnId}`,
        turnId: payload.turnId,
      })
      flushUsers(payload.turnId)
    } else if (payload.kind === 'progress') {
      const turnId = payload.turnId ?? currentTurnId
      flushUsers(turnId)
      if (payload.tool) {
        mergeToolTranscriptEntry(entries, {
          id: event.eventId,
          at: event.occurredAt,
          role: 'tool',
          kind: 'tool',
          text: payload.text,
          ...(turnId ? { turnId } : {}),
          tool: { ...(payload.itemId ? { callId: payload.itemId } : {}), ...payload.tool },
        })
      } else {
        const legacyTool = parseLegacyToolProgress(payload.nativeKind, payload.text)
        if (legacyTool) {
          mergeToolTranscriptEntry(entries, {
            id: event.eventId,
            at: event.occurredAt,
            role: 'tool',
            kind: 'tool',
            text: payload.text,
            ...(turnId ? { turnId } : {}),
            tool: legacyTool,
          })
        } else if (payload.nativeKind === 'reasoning' || payload.nativeKind === 'thinking') {
          if (payload.text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) {
            entries.push({
              id: event.eventId,
              at: event.occurredAt,
              role: 'assistant',
              kind: 'reasoning',
              text: payload.text,
              ...(turnId ? { turnId } : {}),
            })
          }
        } else if (payload.text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) {
          entries.push({
            id: event.eventId,
            at: event.occurredAt,
            role: 'assistant',
            kind: 'message',
            text: payload.text,
            ...(turnId ? { turnId } : {}),
          })
        }
      }
    } else if (payload.kind === 'result.candidate') {
      const text = payload.content.map(c =>
        c.kind === 'text' ? c.text : c.kind === 'resource' ? `[resource:${c.uri}]` : `[${c.kind}:${c.path}]`,
      ).join('\n').trim()
      const lastAssistant = [...entries].reverse().find(e => e.role === 'assistant' && e.kind === 'message' && (!e.turnId || e.turnId === payload.turnId))
      if (text && lastAssistant?.text.trim() !== text) {
        entries.push({ id: event.eventId, at: event.occurredAt, role: 'assistant', kind: 'message', text, turnId: payload.turnId })
      }
    } else if (payload.kind === 'turn.ended') {
      flushUsers(payload.turnId)
      const exitMsg = obs?.exit?.error?.message
      const settledStatus: 'done' | 'error' = payload.status === 'failed'
        ? 'error'
        : payload.status === 'interrupted' && exitMsg !== 'completed' && exitMsg !== 'merged'
          ? 'error'
          : 'done'
      settleRunningToolEntries(entries, settledStatus, payload.turnId)
      entries.push({
        id: event.eventId,
        at: event.occurredAt,
        role: 'system',
        kind: 'turn-end',
        text: `Turn ${payload.status}${payload.error ? `: ${payload.error.message}` : ''}`,
        turnId: payload.turnId,
      })
    } else if (payload.kind === 'warning') {
      entries.push({
        id: event.eventId,
        at: event.occurredAt,
        role: 'system',
        kind: 'warning',
        text: `Warning (${payload.error.code}): ${payload.error.message}`,
        ...(currentTurnId ? { turnId: currentTurnId } : {}),
      })
    }
  }
  for (const remaining of pendingUsers.values()) entries.push(...remaining)
  pendingUsers.clear()
  if (obs && obs.state !== 'running' && obs.state !== 'starting') {
    const exitMsg = obs.exit?.error?.message
    const settledStatus: 'done' | 'error' = obs.exit?.kind === 'failure' || (obs.exit?.kind === 'cancelled' && exitMsg !== 'completed' && exitMsg !== 'merged')
      ? 'error'
      : 'done'
    settleRunningToolEntries(entries, settledStatus)
  }
  return sliceTranscriptPage(entries, cursor)
}
